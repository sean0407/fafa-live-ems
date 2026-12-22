// 部署到測試環境。
// 順序：確認已 push → Hyperdrive 快取關閉 → 部署保護 → 建置前端 → 部署（連同密鑰）→ 線上讀回。
// 網址、帳號代號與金鑰位置從 repo 以外的設定檔讀（scripts/staging-config.mjs），不印出、不寫進 repo。
// 各步驟和正式環境共用（scripts/ops/deploy.mjs）；正式環境另外多幾道關卡，見 scripts/deploy-production.mjs。
import { assertClean, assertPushed, baseWranglerConfig, cloudflare, hyperdriveProblem, readBackUntil, withHyperdrive, workerSecrets, wranglerDeploy } from './ops/deploy.mjs';
import { gitWith, realIo } from './ops/io.mjs';
import { loadStaging } from './staging-config.mjs';

const staging = loadStaging();
const fail = (msg) => {
  console.error(`部署中止：${msg}`);
  process.exit(1);
};
// 建置與部署的輸出照原樣顯示；連網路不設逾時（wrangler 剛部署完，第一次回應可能比較慢）
const io = { ...realIo, fetch: (url, init) => fetch(url, init), run: (cmd, args, opts) => realIo.run(cmd, args, { show: cmd !== 'git', ...opts }) };
const git = gitWith(io);

try {
  // 1. 部署的內容要跟已 push 的 commit 一致
  assertClean(git);
  git('fetch', '-q', 'origin');
  const head = assertPushed(git, () => git('rev-parse', 'origin/main'));
  staging.secret('supabaseToken'); // 後面才用到，缺了現在就停，不必等建置完

  // 2. Hyperdrive 必須關閉查詢快取、連到測試環境的資料庫
  const problem = hyperdriveProblem(await cloudflare(io, staging, `/hyperdrive/configs/${staging.hyperdriveId}`), staging.supabaseRef, '測試環境');
  if (problem) fail(problem);

  // 3. 部署保護（有活動進行中或 3 小時內要開始就拒絕）
  const guard = io.run('node', ['scripts/deploy-guard.mjs'], { env: { FAFA_DEPLOY_URL: staging.url } });
  if (guard.status !== 0) process.exit(guard.status ?? 1);

  // 4. 建置前端
  if (io.run('npm', ['run', 'build']).status !== 0) fail('前端建置失敗。');

  // 5. 部署。wrangler.jsonc 裡的 Hyperdrive 代號是佔位的 0，換成測試環境的
  const secrets = await workerSecrets(io, staging);
  const wranglerConfig = withHyperdrive(baseWranglerConfig(), staging.hyperdriveId);
  if (wranglerDeploy(io, { config: staging, environment: 'staging', wranglerConfig, secrets, head }).status !== 0) fail('wrangler deploy 失敗。');

  // 6. 線上讀回（新的 workers.dev 網址生效可能要一兩分鐘，最多重試 90 秒）
  const result = await readBackUntil(io, staging.url, head);
  console.log(`已部署 commit ${head.slice(0, 7)} 到 ${staging.url}`);
  console.log(`讀回：${result.ok ? '網站、API、資料庫連線都正常，線上就是這個 commit' : `失敗（線上版本：${result.version ?? '讀不到'}）`}；安全標頭 ${result.csp ? '有' : '沒有'}`);
  if (!result.ok || !result.csp) process.exit(1);
} catch (e) {
  fail(e instanceof Error ? e.message : String(e));
}
