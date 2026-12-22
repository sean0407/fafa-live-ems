// 把正式環境的程式退回之前部署過的版本（Cloudflare 保留的版本，不重新建置）。只動程式，不動資料庫。
//
//   npm run rollback:production -w apps/api -- [--to <commit>] [--dry-run]
//
// * 沒寫 --to 就退回現在這版之前、最近部署過的另一個 commit。
// * 會列出這兩版之間新增的 migration，說明退程式後要不要處理資料庫。
// * 退版一樣會切斷現場連線：有活動時要輸入活動代碼才放行。
// * 資料庫連不上、這支工具跑不動時，改到 Cloudflare 後台退版（docs/runbook/production.md）。
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectionOf, describeMigration, localMigrations, withDatabase } from './ops/database.mjs';
import { readBackUntil } from './ops/deploy.mjs';
import { missingHeaders, workerName } from './ops/env-checks.mjs';
import { loadConfig } from './ops/env-config.mjs';
import { command, confirmText, gitWith, parseFlags, realIo, ROOT, tail } from './ops/io.mjs';
import { blockingEvents, confirmEvents, productionConfig } from './ops/production.mjs';

/** 部署腳本替每個版本留的說明是「commit <前 7 碼>」：靠它認出是哪一版。由新到舊。 */
export function deployedVersions(json) {
  let list;
  try { list = JSON.parse(json); } catch { throw new Error('看不懂 Cloudflare 的版本清單。'); }
  return list
    .map((v) => ({ id: v.id, at: v.metadata?.created_on ?? '', commit: /^commit ([0-9a-f]{7})$/.exec(v.annotations?.['workers/message'] ?? '')?.[1] }))
    .filter((v) => v.commit)
    .sort((a, b) => b.at.localeCompare(a.at));
}

/** 要退回哪一版：指定的 commit，或現在這版之前最近的另一個 commit。 */
export function pickVersion(versions, current, to) {
  if (to) {
    const hit = versions.find((v) => v.commit === to.slice(0, 7));
    if (!hit) throw new Error('Cloudflare 最近 10 個版本裡沒有這個 commit。請從現有程式重新部署，或到 Cloudflare 後台找更早的版本。');
    return hit;
  }
  const at = versions.findIndex((v) => v.commit === current?.slice(0, 7));
  if (at === -1) throw new Error('讀不到線上現在是哪一版，請用 --to 指定要退回的 commit。');
  const hit = versions.slice(at).find((v) => v.commit !== versions[at].commit);
  if (!hit) throw new Error('沒有更早的版本可以退。');
  return hit;
}

export async function rollbackProduction(argv, { io = realIo, load = loadConfig, database = withDatabase, files = localMigrations() } = {}) {
  const flags = parseFlags(argv, { values: ['to'], switches: ['dry-run'] });
  if (flags.to && !/^[0-9a-f]{7,40}$/.test(flags.to)) throw new Error('--to 要是 commit 編號（至少前 7 碼）。');
  const dry = flags['dry-run'] === true;
  if (!dry && !io.interactive()) throw new Error('撤回正式環境要有人在終端機前確認，排程、CI 或管線裡不能執行。');
  const { production } = productionConfig(load);
  const values = [production.accountId, production.supabaseRef, production.hyperdriveId, production.dbHost, production.secret('cloudflareToken')];
  const wrangler = (args) => io.run('npx', ['wrangler', ...args, '--name', workerName()], {
    cwd: join(ROOT, 'apps/api'), env: { CLOUDFLARE_API_TOKEN: production.secret('cloudflareToken'), CLOUDFLARE_ACCOUNT_ID: production.accountId },
  });

  const listed = wrangler(['versions', 'list', '--json']);
  if (listed.status !== 0) throw new Error('查不到 Cloudflare 的版本清單。');
  const health = await io.fetch(`${production.url}/api/health`, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const current = typeof health?.version === 'string' ? health.version : null;
  const to = pickVersion(deployedVersions(listed.out), current, flags.to);
  if (current?.startsWith(to.commit)) throw new Error('線上已經是這個版本。');
  io.log(`線上現在：${current?.slice(0, 7) ?? '讀不到'}；要退回：${to.commit}`);

  const git = gitWith(io);
  const full = git('rev-parse', '--verify', `${to.commit}^{commit}`);
  const describe = (path) => {
    const file = path.split('/').at(-1);
    return describeMigration({ file, version: file.split('_')[0] }, files, git('show', `${current}:${path}`));
  };
  if (current) {
    const added = git('diff', '--name-only', '--diff-filter=A', `${full}..${current}`, '--', 'supabase/migrations').split('\n').filter(Boolean);
    io.log(added.length
      ? `這兩版之間新增的 migration（資料庫不會跟著退）：\n${added.map((f) => `  ${describe(f)}`).join('\n')}`
      : '這兩版之間沒有新增 migration，退程式就好。');
  } else io.log('讀不到線上版本，沒辦法列出這段期間的 migration，請自己核對。');

  const codes = await database(connectionOf(production), (query) => blockingEvents(query, io.now()));
  if (dry) {
    io.log(`${codes.length ? `有 ${codes.length} 場活動正在進行或 3 小時內開始，執行時要輸入活動代碼。` : '目前沒有進行中或即將開始的活動。'}\n預演結束，沒有改動任何東西。`);
    return 0;
  }
  await confirmEvents(io, codes);
  await confirmText(io, `撤回正式環境到 ${to.commit}`);
  const done = wrangler(['rollback', to.id, '--message', `rollback to ${to.commit}`, '--yes']);
  if (done.status !== 0) { io.log(tail(done, values)); throw new Error('Cloudflare 退版失敗，線上應該還是原本的版本。'); }
  // wrangler 自己取消時也會正常結束，所以一定要讀回
  const back = await readBackUntil(io, production.url, full);
  const missing = missingHeaders(back.headers);
  if (!back.ok || missing.length) {
    io.log(`退版後讀回不對（線上版本：${back.version?.slice(0, 7) ?? '讀不到'}）。請到 Cloudflare 後台確認目前的版本。`);
    return 1;
  }
  io.log(`已退回 commit ${to.commit}，讀回正常。接著執行 npm run check:env -- --target production。`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await command(() => rollbackProduction(process.argv.slice(2)));
