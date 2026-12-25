// 把正式環境的程式退回之前部署過的版本（Cloudflare 保留的版本，不重新建置）。只動程式，不動資料庫。
//
//   npm run rollback:production -w apps/api -- [--to <commit>] [--dry-run] [--emergency]
//
// * 要在 main、和遠端相同、沒有還沒 commit 的改動（這樣才查得到兩版之間差了什麼）。不要求雲端測試通過：就是新版壞了才要撤回。
// * 目標用 Cloudflare 的實際部署紀錄找，要真的在正式環境跑過、比現在舊；
//   線上現在這版、要退的那版、設定檔三個連的要是同一個 Hyperdrive，而且它真的連到設定檔寫的資料庫。
//   沒寫 --to 就退回最近部署過的、比較舊的那個 commit。
// * 會列出這兩版之間新增的 migration，說明退程式後要不要處理資料庫。
// * 有活動時預設擋下。現場已經壞掉、撤回是唯一的救法時才加 --emergency，並逐一輸入每一場的活動代碼。
// * 這支工具跑不動時，改到 Cloudflare 後台退版（docs/runbook/production.md）。
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectionOf, describeMigration, localMigrations, withDatabase } from './ops/database.mjs';
import { appHyperdriveProblem, cloudflare, readBackUntil } from './ops/deploy.mjs';
import { missingHeaders, workerName } from './ops/env-checks.mjs';
import { loadConfig } from './ops/env-config.mjs';
import { command, confirmText, gitWith, parseFlags, realIo, ROOT, tail } from './ops/io.mjs';
import { assertMain, blockingEvents, confirmEvents, deployments, productionConfig, recordEmergency } from './ops/production.mjs';
import { assertUsable, restoreState } from './ops/restore-state.mjs';

const REDEPLOY = '不能直接撤回。請在 main 用 git revert 退掉有問題的改動，再照平常的關卡部署。';

/** 一個版本實際綁定的東西：哪個 commit、哪個 Hyperdrive、哪個環境。查不到的欄位是 null，不猜。 */
async function versionOf(io, config, id) {
  const v = await cloudflare(io, config, `/workers/scripts/${workerName()}/versions/${id}`);
  const list = Array.isArray(v?.resources?.bindings) ? v.resources.bindings : [];
  const one = (type, name, field) => { const hit = list.filter((b) => b.type === type && b.name === name); return hit.length === 1 && typeof hit[0][field] === 'string' ? hit[0][field] : null; };
  const commit = one('plain_text', 'BUILD_COMMIT', 'text');
  return { id, commit: /^[0-9a-f]{40}$/.test(commit ?? '') ? commit : null, hyperdrive: one('hyperdrive', 'HYPERDRIVE', 'id'), environment: one('plain_text', 'DEPLOY_ENV', 'text') };
}

/** 房間物件（Durable Object）的遷移紀錄：Cloudflare 不接受退到遷移比較少的版本 */
const objectMigrations = (wrangler) => [...wrangler.replace(/^\s*\/\/.*$/gm, '').matchAll(/"tag":\s*"([^"]+)"/g)].map((m) => m[1]).join('、');

export async function rollbackProduction(argv, { io = realIo, load = loadConfig, database = withDatabase, files = localMigrations() } = {}) {
  const flags = parseFlags(argv, { values: ['to'], switches: ['dry-run', 'emergency'] });
  if (flags.to && !/^[0-9a-f]{7,40}$/.test(flags.to)) throw new Error('--to 要是 commit 編號（至少前 7 碼）。');
  const dry = flags['dry-run'] === true;
  if (!dry && !io.interactive()) throw new Error('撤回正式環境要有人在終端機前確認，排程、CI 或管線裡不能執行。');
  const { production } = productionConfig(load);
  const values = [production.accountId, production.supabaseRef, production.hyperdriveId, production.dbHost, production.secret('cloudflareToken')];
  const git = gitWith(io);
  const main = assertMain(git);
  /** a 是不是 b 的祖先（或同一個） */
  const isAncestor = (a, b) => {
    const { status } = io.run('git', ['merge-base', '--is-ancestor', a, b]);
    if (status !== 0 && status !== 1) throw new Error('git 查不到這個 commit 的關係，先 git fetch 再試。');
    return status === 0;
  };

  const history = async () => {
    const { list } = await deployments(io, production);
    if (!list.length) throw new Error('Cloudflare 上沒有部署紀錄。');
    if (list[0].versions.length !== 1 || list[0].versions[0].percentage !== 100) throw new Error('線上正在分流，同時跑兩個版本。請先到 Cloudflare 後台處理。');
    return list;
  };
  const past = await history();
  const [currentId, ...olderIds] = new Set(past.filter((d) => d.versions.length === 1 && d.versions[0].percentage === 100).map((d) => d.versions[0].version_id));
  const current = await versionOf(io, production, currentId);
  if (!current.commit) throw new Error('看不出線上現在是哪個 commit，不能判斷要退到哪裡。請到 Cloudflare 後台處理。');

  // 指定的 commit 先換成完整編號：git 找不到、或開頭有好幾個相同的，都停
  let full = null;
  if (flags.to) {
    const found = io.run('git', ['rev-parse', '--verify', '--quiet', `${flags.to}^{commit}`]);
    if (found.status !== 0) throw new Error('git 找不到這個 commit，或這個開頭不只一個。請給完整的編號。');
    full = found.out.trim();
    if (full === current.commit) throw new Error('線上已經是這個版本。');
  }
  // 由新到舊一個一個看，找到就停；別的舊版本讀不到不影響，跳過並說明
  let to = null;
  let unreadable = 0;
  for (const id of olderIds) {
    const v = await versionOf(io, production, id).catch(() => null);
    if (!v?.commit) { unreadable += 1; continue; }
    if (full ? v.commit === full : v.commit !== current.commit && isAncestor(v.commit, current.commit)) { to = v; break; }
  }
  const skipped = unreadable ? `有 ${unreadable} 個版本讀不到是哪個 commit，已跳過。` : '';
  if (!to) throw new Error(full ? `最近的部署紀錄裡沒有這個 commit。${skipped}${REDEPLOY}` : `沒有更舊的版本可以退。${skipped}`);
  if (skipped) io.log(skipped);
  if (!isAncestor(to.commit, main)) throw new Error(`這個版本不在 main 的歷史裡。${REDEPLOY}`);
  if (!isAncestor(to.commit, current.commit)) throw new Error('只能退回比現在舊的版本。');
  if (to.environment !== 'production') throw new Error(`確認不了這個版本是為正式環境部署的。${REDEPLOY}`);
  if (current.hyperdrive !== production.hyperdriveId) throw new Error('線上現在這版連的 Hyperdrive 和設定檔寫的不同，或查不到：設定檔可能是舊的。先弄清楚線上連的是哪個資料庫。');
  if (to.hyperdrive !== production.hyperdriveId) throw new Error(`這個版本連的資料庫和現在的不同，或查不到它連哪裡（例如它是資料庫還原之前的版本）。${REDEPLOY}`);
  const wrong = appHyperdriveProblem(await cloudflare(io, production, `/hyperdrive/configs/${production.hyperdriveId}`), production, '正式環境');
  if (wrong) throw new Error(wrong);
  const [now, then] = [current.commit, to.commit].map((c) => objectMigrations(git('show', `${c}:apps/api/wrangler.jsonc`)));
  if (now !== then) throw new Error(`兩版之間改過房間物件的遷移（wrangler.jsonc 的 migrations：${then} → ${now}），Cloudflare 會拒絕退回。${REDEPLOY}`);

  io.log(`線上現在：${current.commit.slice(0, 7)}；要退回：${to.commit.slice(0, 7)}`);
  const describe = (path) => {
    const file = path.split('/').at(-1);
    return describeMigration({ file, version: file.split('_')[0] }, files, git('show', `${current.commit}:${path}`));
  };
  const added = git('diff', '--name-only', '--diff-filter=A', `${to.commit}..${current.commit}`, '--', 'supabase/migrations').split('\n').filter(Boolean);
  io.log(added.length
    ? `這兩版之間新增的 migration（資料庫不會跟著退）：\n${added.map((f) => `  ${describe(f)}`).join('\n')}`
    : '這兩版之間沒有新增 migration，退程式就好。');

  const events = () => database(connectionOf(production), async (query) => { assertUsable(await restoreState(query)); return blockingEvents(query, io.now()); });
  const codes = await events();
  if (codes.length && !flags.emergency) {
    throw new Error(`有 ${codes.length} 場活動正在進行或 3 小時內開始，撤回會切斷現場連線。能等就等活動結束；現場已經壞掉、只能靠撤回時，加 --emergency 並輸入活動代碼。`);
  }
  if (dry) {
    io.log(`${codes.length ? `有 ${codes.length} 場活動，執行時要輸入活動代碼。` : '目前沒有進行中或即將開始的活動。'}\n預演結束，沒有改動任何東西。`);
    return 0;
  }
  if (codes.length) await confirmEvents(io, codes);
  await confirmText(io, `撤回正式環境到 ${to.commit.slice(0, 7)}`);
  // 等待輸入的時間裡，活動可能開始或結束：和剛才確認的不同就停，重新來過
  if (JSON.stringify(await events()) !== JSON.stringify(codes)) throw new Error('確認之後，進行中的活動變了，沒有撤回。請重新執行。');
  if (JSON.stringify((await history())[0]) !== JSON.stringify(past[0])) throw new Error('確認之後，線上的版本變了，沒有撤回。請重新執行。');

  // 有活動時撤回：留一筆紀錄（和緊急部署同一個檔案）。這是救火，寫不進去只提醒，不擋
  let record = () => {};
  if (codes.length) {
    try { record = recordEmergency(io, production, { action: 'rollback', reason: '緊急撤回', commit: to.commit, scope: { codes, mismatch: false }, migrations: [] }); } catch { io.log('注意：這次撤回沒有寫進緊急放行的紀錄，請自己補記。'); }
  }
  const done = io.run('npx', ['wrangler', 'rollback', to.id, '--message', `rollback to ${to.commit.slice(0, 7)}`, '--yes', '--name', workerName()], {
    cwd: join(ROOT, 'apps/api'), env: { CLOUDFLARE_API_TOKEN: production.secret('cloudflareToken'), CLOUDFLARE_ACCOUNT_ID: production.accountId },
  });
  if (done.status !== 0) { record({ result: 'failed' }); io.log(tail(done, values)); throw new Error('Cloudflare 退版失敗，線上應該還是原本的版本。'); }
  // 兩版之間換過密鑰時，wrangler 會提示名稱；沒有人在它的終端機前，它會直接繼續，所以要替它講出來
  const secrets = /The following secrets have changed[^\n]*\n((?:\s*\* \w+\s*\n?)+)/.exec(`${done.out}\n${done.err}`)?.[1].match(/\w+/g);
  if (secrets) io.log(`注意：這兩版之間換過密鑰（${secrets.join('、')}），退版後用的是舊的那一份。連線憑證可能失效；如果當初是外洩才換的，請改用 git revert 重新部署。`);
  // wrangler 自己取消時也會正常結束，所以一定要讀回
  const back = await readBackUntil(io, production.url, to.commit);
  if (!back.ok || missingHeaders(back.headers).length) {
    record({ result: 'failed' });
    io.log(`退版後讀回不對（線上版本：${back.version?.slice(0, 7) ?? '讀不到'}）。請到 Cloudflare 後台確認目前的版本。`);
    return 1;
  }
  record({ result: 'ok' });
  io.log(`已退回 commit ${to.commit.slice(0, 7)}，讀回正常。接著執行 npm run check:env -- --target production。`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await command(() => rollbackProduction(process.argv.slice(2)));
