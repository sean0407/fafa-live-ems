// 部署到正式環境。
//
//   npm run deploy:production -w apps/api -- [--dry-run] [--first | --after-restore [--takeover]] [--emergency "<原因>"]
//
// 關卡（任何一項不過就停）：設定檔和測試環境分開 → 有人在終端機前 → 在 main、和 origin/main 相同 → 這個 commit 的雲端測試全過
//   → 同一個 commit 已經在測試環境 → Hyperdrive → migration 預演 → 資料庫可以用、沒有進行中或 3 小時內開始的活動 → 輸入確認文字。
// 之後：建置 → 再確認一次程式與活動 → 套用 migration → 部署程式 → 線上讀回。migration 失敗就不部署程式。
// * 真的要辦的活動（已開通、不是彩排）正在進行或 3 小時內開始就擋。沒有任何環境變數可以略過關卡。
// * --emergency "<原因>"：現場已經壞掉、只能靠這次部署修好時才用。只放行「有活動」這一關；要輸入每一場活動的代碼；
//   線上說有活動、資料庫卻列不出來時，要另外確認。原因、時間、版本、哪幾場在動手前先寫進這台電腦的紀錄檔，做完再記結果；
//   原因也會寫進 Cloudflare 的部署紀錄。不能和 --first 一起用。
// * --dry-run：只跑關卡並印出每一項的結果，不建置、不寫入任何東西。
// * --first：第一次部署。Cloudflare 上沒有這個 Worker、資料庫也沒有任何資料，才接受。
// * --after-restore：資料庫剛從備份還原，而且 db:restore-confirm 確認過。動手前先拿到這一次的資格，同時跑兩個只有一個拿得到；
//   線上讀回全部通過才算用掉。沒做完或結果不明時，要加 --takeover，核對線上版本、由人確認沒有別的部署在進行才能接手。
// * 撤回見 scripts/rollback-production.mjs 與 docs/runbook/production.md。
import { fileURLToPath } from 'node:url';
import { applyMigrations, appliedMigrations, connectionOf, describeMigration, localMigrations, planMigrations, pushMigrations, withDatabase } from './ops/database.mjs';
import { appHyperdriveProblem, baseWranglerConfig, cloudflare, nearLine, productionWranglerConfig, readBackUntil, workerSecrets, wranglerDeploy } from './ops/deploy.mjs';
import { attempt, missingHeaders, scheduleCheck } from './ops/env-checks.mjs';
import { loadConfig } from './ops/env-config.mjs';
import { command, confirmText, gitWith, parseFlags, plainError, realIo, tail } from './ops/io.mjs';
import { assertCiPassed, assertMain, assertOnStaging, confirmEvents, confirmMismatch, confirmTakeover, emergencyReason, guardEvents, productionConfig, recordEmergency, restoreMode } from './ops/production.mjs';
import { claimDeploy, finishDeploy, holdsClaim } from './ops/restore-state.mjs';

const undo = (head, applied) => [
  '撤回步驟：',
  '  1. 執行 npm run rollback:production -w apps/api，退回上一個版本的程式。',
  applied.length
    ? `  2. 這次套用了 ${applied.length} 個 migration。上面標「退程式就好」的不必動資料庫；標「要先看說明」的，先看檔案開頭的「回滾」。`
    : '  2. 這次沒有改資料庫，退程式就好。',
  '  3. 執行 npm run check:env -- --target production 確認。',
].join('\n');

const AGAIN = '這一次的還原後部署還沒算完成。查清楚原因後，確定沒有別的部署在進行，再加 --after-restore --takeover 接手重跑。';

export async function deployProduction(argv, { io = realIo, load = loadConfig, database = withDatabase, files = localMigrations() } = {}) {
  const flags = parseFlags(argv, { values: ['emergency'], switches: ['dry-run', 'first', 'after-restore', 'takeover'] });
  const reason = emergencyReason(flags);
  const { afterRestore, takeover } = restoreMode(flags);
  if (flags.first && afterRestore) throw new Error('--first 和 --after-restore 只能選一個。');
  if (flags.first && reason) throw new Error('--first 不能和 --emergency 一起用。');
  const dry = flags['dry-run'] === true;
  const mode = flags.first ? 'first' : afterRestore ? 'after-restore' : 'normal';
  const git = gitWith(io);
  let values = [];
  const failed = [];
  /** 一道關卡：預演時沒過也往下跑，全部列出來；正式執行時馬上停 */
  const gate = async (name, fn) => {
    try {
      const { detail, value } = await fn();
      io.log(`通過　${name}${detail ? `：${detail}` : ''}`);
      return value;
    } catch (e) {
      const why = plainError(e, values);
      if (!dry) throw new Error(`${name}——${why}`);
      io.log(`沒過　${name}：${why}`);
      failed.push(name);
      return undefined;
    }
  };

  const config = await gate('設定檔是正式環境的，而且和測試環境完全分開', async () => ({ value: productionConfig(load) }));
  if (!config) { io.log('設定檔沒過，後面的關卡都沒有檢查。'); return 1; }
  const { production, staging } = config;
  values = [production, staging].flatMap((c) => [c.accountId, c.supabaseRef, c.hyperdriveId, c.dbHost]).concat(['cloudflareToken', 'supabaseToken', 'roomSecret', 'dbPassword'].map((n) => { try { return production.secret(n); } catch { return undefined; } }));
  if (dry) io.log('略過　有人在終端機前確認（預演不需要）');
  else await gate('有人在終端機前確認', async () => { if (!io.interactive()) throw new Error('排程、CI 或管線裡不能部署正式環境。'); return {}; });

  const head = await gate('程式在 main，和 origin/main 相同', async () => { const sha = assertMain(git); return { value: sha, detail: `commit ${sha.slice(0, 7)}` }; });
  const sha = head ?? git('rev-parse', 'HEAD'); // 只有預演會用到後面這個：程式沒過也把其他關卡列出來
  await gate('這個 commit 的雲端測試全過', async () => ({ detail: assertCiPassed(io, sha) }));
  await gate('同一個 commit 已經在測試環境', async () => ({ detail: await assertOnStaging(io, staging, sha) }));
  await gate('Hyperdrive 用應用程式角色連到正式資料庫、快取關閉', async () => {
    const problem = appHyperdriveProblem(await cloudflare(io, production, `/hyperdrive/configs/${production.hyperdriveId}`), production, '正式環境');
    if (problem) throw new Error(problem);
    return {};
  });
  const conn = connectionOf(production);
  const plan = (query) => appliedMigrations(query).then((applied) => {
    const { pending, problem } = planMigrations(files, applied);
    if (problem) throw new Error(problem);
    return pending;
  });
  const pending = await gate('資料庫 migration 預演', async () => {
    const list = await database(conn, plan);
    if (!list.length) return { value: list, detail: '沒有要套用的' };
    const names = pushMigrations(io, conn, files, { dryRun: true });
    if (JSON.stringify(names) !== JSON.stringify(list.map((f) => f.file))) throw new Error('supabase CLI 說要套用的和資料庫紀錄算出來的不同。');
    return { value: list, detail: `會套用 ${list.length} 個\n${list.map((f) => `        ${describeMigration(f, files)}`).join('\n')}` };
  });
  if (reason) io.log(`緊急放行，原因：${reason}`);
  const held = await gate('資料庫可以用，沒有進行中或 3 小時內開始的活動', async () => {
    const now = await database(conn, (query) => guardEvents(io, production, query, mode, { takeover, emergency: reason !== null }));
    if (now.codes.length) return { value: now, detail: `有 ${now.codes.length} 場活動，緊急放行；執行時要輸入活動代碼` };
    return { value: now, detail: now.mismatch ? '線上說有活動，資料庫查不到是哪一場；緊急放行，執行時要另外確認' : reason ? '沒有活動擋著' : '' };
  });

  if (dry) {
    io.log(failed.length ? `預演結束：${failed.length} 項沒過，現在不能部署。沒有改動任何東西。` : '預演結束：全部通過。沒有改動任何東西。');
    return failed.length ? 1 : 0;
  }

  if (pending.length) io.log('這次會改資料庫：先確認今天已經備份過正式環境（npm run db:backup）。');
  if (held.codes.length) await confirmEvents(io, held.codes, '部署');
  if (held.mismatch) await confirmMismatch(io);
  const previous = takeover ? await database(conn, (query) => confirmTakeover(io, production, query)) : null;
  await confirmText(io, `部署正式環境 ${sha.slice(0, 7)}`);

  io.log('建置前端……');
  const build = io.run('npm', ['run', 'build']);
  if (build.status !== 0) { io.log(tail(build, values)); throw new Error('前端建置失敗，正式環境沒有任何改動。'); }
  // 等待輸入與建置的時間裡，程式和活動都可能變：動手前再看一次
  if (assertMain(git) !== sha) throw new Error('確認之後程式變了，正式環境沒有任何改動。請重新執行。');
  const secrets = await workerSecrets(io, production);
  const wranglerConfig = productionWranglerConfig(baseWranglerConfig(), production);
  let claim = null;
  /** 緊急放行：把結果加進紀錄檔；一般部署沒有這個紀錄。step 是現在做到哪一步 */
  let record = () => {};
  let step = 'migration';
  try {
    await database(conn, async (query) => {
      // 緊急放行只放行剛才逐一確認過的那幾場
      const now = await guardEvents(io, production, query, mode, { takeover, emergency: reason !== null });
      if (now.codes.some((c) => !held.codes.includes(c)) || (now.mismatch && !held.mismatch)) throw new Error('確認之後，進行中的活動變了，正式環境沒有任何改動。請重新執行。');
      const list = await plan(query);
      if (JSON.stringify(list.map((f) => f.file)) !== JSON.stringify(pending.map((f) => f.file))) throw new Error('確認之後資料庫的 migration 變了，請重新執行。');
      if (reason) record = recordEmergency(io, production, { reason, commit: sha, scope: { codes: now.codes, mismatch: now.mismatch }, migrations: list.map((f) => f.file) });
      if (afterRestore) claim = await claimDeploy(query, sha, previous);
      if (list.length) {
        io.log(`套用 ${list.length} 個 migration……`);
        await applyMigrations(io, conn, files, query).catch((e) => { throw new Error(`${plainError(e, values)}程式沒有部署，線上還是原本的版本。${afterRestore ? AGAIN : ''}`); });
      }
      if (claim) await holdsClaim(query, claim);
    });

    step = 'deploy';
    io.log('部署程式……');
    const deploy = wranglerDeploy(io, { config: production, environment: 'production', wranglerConfig, secrets, head: sha, note: reason ? `緊急：${reason}` : '' });
    if (deploy.status !== 0) {
      io.log(tail(deploy, values));
      throw new Error(`wrangler deploy 失敗，線上應該還是原本的版本${pending.length ? '，但 migration 已經套用' : ''}。用 check:env 確認後再決定重試或撤回。${claim ? AGAIN : ''}`);
    }

    step = 'check';
    // 自訂網域第一次生效要等憑證，給久一點
    const back = await readBackUntil(io, production.url, sha, mode === 'first' ? 40 : 10, deploy);
    const missing = missingHeaders(back.headers);
    const checks = [
      { name: '線上就是這個 commit', ok: back.version === sha, detail: back.version === sha ? '' : `線上版本：${typeof back.version === 'string' ? back.version.slice(0, 7) : '讀不到'}` },
      { name: '後台頁面打得開', ok: back.page, detail: '' },
      ...await Promise.all([['/', '官網'], ['/live/', '控台']].map(([path, name]) => attempt(`${name}頁面打得開`, async () => ({ ok: (await io.fetch(`${production.url}${path}`)).status === 200, detail: '' })))),
      { name: '安全標頭齊全', ok: missing.length === 0, detail: missing.length ? `少了 ${missing.join('、')}` : '' },
      { name: '新版連得到資料庫', ok: back.database, detail: '' },
      await attempt('排程有在跑', () => database(conn, (query) => scheduleCheck(io, production, query, { first: mode !== 'normal' })), values),
    ];
    for (const c of checks) io.log(`${c.ok ? '通過' : '沒過'}　${c.name}${c.detail ? `：${c.detail}` : ''}`);
    io.log(nearLine(back.near));
    if (checks.some((c) => !c.ok)) {
      record({ result: 'failed', failedAt: step });
      io.log(`部署失敗：程式已經送上去，但讀回有 ${checks.filter((c) => !c.ok).length} 項不對。\n${claim ? AGAIN : undo(sha, pending)}`);
      return 1;
    }
    if (claim) {
      try { await database(conn, (query) => finishDeploy(query, claim)); } catch (e) {
        throw new Error(`程式已經部署，讀回都正常，但沒辦法記下「還原後已經部署過」：${plainError(e, values)}${AGAIN}`);
      }
    }
    record({ result: 'ok' });
    io.log(`正式環境已部署 commit ${sha.slice(0, 7)}，讀回都正常。`);
    return 0;
  } catch (e) {
    record({ result: 'failed', failedAt: step });
    throw e;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await command(() => deployProduction(process.argv.slice(2)));
