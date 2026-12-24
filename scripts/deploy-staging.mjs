// 部署到測試環境。
//
//   npm run deploy:staging -w apps/api [-- --after-restore [--takeover]]
//
// 順序：確認已 push → Hyperdrive 快取關閉 → 資料庫不是還沒確認的還原 → 部署保護 → 建置前端 → 部署（連同密鑰）→ 線上讀回。
// 網址、帳號代號與金鑰位置從 repo 以外的設定檔讀（scripts/staging-config.mjs），不印出、不寫進 repo。
// 各步驟和正式環境共用（scripts/ops/deploy.mjs）；正式環境另外多幾道關卡，見 scripts/deploy-production.mjs。
// --after-restore：資料庫剛從備份還原、而且確認過，第一次把網站接過來時才用；規則和正式環境相同。
import { connectionOf, withDatabase } from './ops/database.mjs';
import { assertClean, assertPushed, baseWranglerConfig, cloudflare, hyperdriveProblem, nearLine, readBackUntil, withHyperdrive, workerSecrets, wranglerDeploy } from './ops/deploy.mjs';
import { confirmText, gitWith, parseFlags, plainError, realIo } from './ops/io.mjs';
import { confirmTakeover, guardEvents, restoreMode } from './ops/production.mjs';
import { assertUsable, claimDeploy, finishDeploy, holdsClaim, restoreState } from './ops/restore-state.mjs';
import { loadStaging } from './staging-config.mjs';

const staging = loadStaging();
const fail = (msg) => {
  console.error(`部署中止：${msg}`);
  process.exit(1);
};
// 建置與部署的輸出照原樣顯示；連網路不設逾時（wrangler 剛部署完，第一次回應可能比較慢）
const io = { ...realIo, fetch: (url, init) => fetch(url, init), run: (cmd, args, opts) => realIo.run(cmd, args, { show: cmd !== 'git', ...opts }) };
const git = gitWith(io);
const AGAIN = '還原後的部署還沒算完成：確定沒有別的部署在進行，再加 --after-restore --takeover 接手重跑。';

try {
  const { afterRestore, takeover } = restoreMode(parseFlags(process.argv.slice(2), { switches: ['after-restore', 'takeover'] }));

  // 1. 部署的內容要跟已 push 的 commit 一致
  assertClean(git);
  git('fetch', '-q', 'origin');
  const head = assertPushed(git, () => git('rev-parse', 'origin/main'));
  staging.secret('supabaseToken'); // 後面才用到，缺了現在就停，不必等建置完

  // 2. Hyperdrive 必須關閉查詢快取、連到測試環境的資料庫
  const hyperdrive = await cloudflare(io, staging, `/hyperdrive/configs/${staging.hyperdriveId}`);
  const problem = hyperdriveProblem(hyperdrive, staging.supabaseRef, '測試環境');
  if (problem) fail(problem);

  // 3. 資料庫不能是還原到一半、或還沒有人確認的。設定檔沒寫 dbHost 時，用上面剛核對過的 Hyperdrive 的主機；
  //    密碼用設定檔本來就有的 dbPassword（建立假資料的工具也用它）
  let conn;
  try { conn = connectionOf({ ...staging, dbHost: staging.dbHost ?? hyperdrive.origin.host }); } catch (e) { fail(`沒辦法查測試環境資料庫的還原狀態：${e.message}`); }
  const inDatabase = (fn) => withDatabase(conn, fn);
  const state = await inDatabase(restoreState).catch((e) => fail(`查不到測試環境資料庫的還原狀態，不能確定它能不能用，停止。${plainError(e)}請檢查設定檔的 dbPassword，以及這台電腦連不連得到資料庫。`));
  assertUsable(state, { afterRestore, takeover });

  // 4. 部署保護（有活動進行中或 3 小時內要開始就拒絕）。資料庫剛還原時，線上接的還是舊資料庫，改查還原好的那一個
  let previous = null;
  if (afterRestore) {
    await inDatabase((query) => guardEvents(io, staging, query, 'after-restore', { takeover }));
    if (takeover) previous = await inDatabase((query) => confirmTakeover(io, staging, query));
    else await confirmText(io, `把測試環境接到還原好的資料庫 ${head.slice(0, 7)}`);
  } else {
    const guard = io.run('node', ['scripts/deploy-guard.mjs'], { env: { FAFA_DEPLOY_URL: staging.url } });
    if (guard.status !== 0) process.exit(guard.status ?? 1);
  }

  // 5. 建置前端
  if (io.run('npm', ['run', 'build']).status !== 0) fail('前端建置失敗。');

  // 6. 部署。wrangler.jsonc 裡的 Hyperdrive 代號是佔位的 0，換成測試環境的
  const secrets = await workerSecrets(io, staging);
  const wranglerConfig = withHyperdrive(baseWranglerConfig(), staging.hyperdriveId);
  // 等人確認與建置可能過了好一陣子：換上去之前再看一次活動
  if (afterRestore) await inDatabase((query) => guardEvents(io, staging, query, 'after-restore', { takeover }));
  const claim = afterRestore ? await inDatabase((query) => claimDeploy(query, head, previous)) : null;
  if (claim) await inDatabase((query) => holdsClaim(query, claim));
  const deploy = wranglerDeploy(io, { config: staging, environment: 'staging', wranglerConfig, secrets, head });
  if (deploy.status !== 0) fail(`wrangler deploy 失敗。${claim ? AGAIN : ''}`);

  // 7. 線上讀回（新的 workers.dev 網址生效可能要一兩分鐘，最多重試 90 秒）
  const result = await readBackUntil(io, staging.url, head, 10, deploy);
  console.log(`已部署 commit ${head.slice(0, 7)} 到 ${staging.url}`);
  console.log(`讀回：${result.ok ? '網站、API、資料庫連線都正常，線上就是這個 commit' : `失敗（線上版本：${result.version ?? '讀不到'}）`}；安全標頭 ${result.csp ? '有' : '沒有'}`);
  console.log(nearLine(result.near));
  if (!result.ok || !result.csp) { if (claim) console.error(AGAIN); process.exit(1); }
  if (claim) await inDatabase((query) => finishDeploy(query, claim)).catch((e) => fail(`程式已經部署、讀回正常，但沒辦法記下「還原後已經部署過」：${plainError(e)}${AGAIN}`));
} catch (e) {
  fail(e instanceof Error ? e.message : String(e));
}
