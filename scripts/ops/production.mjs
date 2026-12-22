// 正式環境的關卡：部署（scripts/deploy-production.mjs）與撤回（scripts/rollback-production.mjs）共用。
import { deployWindow } from '../deploy-guard.mjs';
import { assertClean, assertPushed } from './deploy.mjs';
import { workerName } from './env-checks.mjs';
import { assertSeparate } from './env-config.mjs';
import { tablesWithData } from './restore.mjs';
import { assertUsable, restoreState } from './restore-state.mjs';

/** 雲端測試的四個工作（.github/workflows/test.yml 的 name；測試會核對兩邊相同） */
export const CI_JOBS = ['型別與單元測試', '流程測試 1/2', '流程測試 2/2', '版面檢查'];

/** 正式環境的設定，並確認和測試環境完全分開。測試環境的設定讀不到也停：沒辦法比就不能確定沒拿錯。 */
export function productionConfig(load) {
  const production = load('production');
  const staging = load('staging');
  assertSeparate(production, staging);
  // 簽連線憑證的金鑰相同時，測試環境簽的憑證在正式環境也會通過
  if (production.secret('roomSecret') === staging.secret('roomSecret')) throw new Error('正式環境和測試環境用了同一把 roomSecret，請重新產生正式環境的。');
  return { production, staging };
}

/** 不改動本機的 git 紀錄：直接問遠端 main 現在是哪個 commit。 */
export function remoteMain(git) {
  const line = git('ls-remote', 'origin', 'refs/heads/main');
  const sha = /^([0-9a-f]{40})\s/.exec(line)?.[1];
  if (!sha) throw new Error('問不到 origin/main 現在的 commit。');
  return sha;
}

/** 工作區乾淨、在 main、和遠端的 main 相同。回傳這個 commit。 */
export function assertMain(git) {
  assertClean(git);
  if (git('rev-parse', '--abbrev-ref', 'HEAD') !== 'main') throw new Error('不在 main 分支。');
  return assertPushed(git, () => remoteMain(git));
}

/** 這個 commit 在 main 上最近一次雲端測試：整次成功，而且四個工作都成功。查不到、還在跑、被取消都算沒過。 */
export function assertCiPassed(io, head) {
  const gh = (args, what) => {
    const r = io.run('gh', args);
    if (r.missing) throw new Error('找不到 gh 指令，查不到雲端測試的結果。');
    if (r.status !== 0) throw new Error(`查不到${what}（gh 失敗）。`);
    try { return JSON.parse(r.out); } catch { throw new Error(`看不懂${what}。`); }
  };
  // 只算 main 上、就是這個 commit 的：pull_request 跑的是合併後的樣子，別的分支可能用不同的測試設定
  const runs = gh(['run', 'list', '--commit', head, '--branch', 'main', '--workflow', 'test.yml', '--limit', '50', '--json', 'databaseId,status,conclusion,event,createdAt,headBranch,headSha'], '雲端測試的紀錄')
    .filter((r) => (r.event === 'push' || r.event === 'workflow_dispatch') && r.headBranch === 'main' && r.headSha === head)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (!runs.length) throw new Error('這個 commit 在 main 上沒有雲端測試的紀錄。');
  const [last] = runs;
  if (last.status !== 'completed') throw new Error('這個 commit 的雲端測試還沒跑完。');
  if (last.conclusion !== 'success') throw new Error('這個 commit 最近一次的雲端測試整體沒有成功。');
  const { jobs } = gh(['run', 'view', String(last.databaseId), '--json', 'jobs'], '雲端測試的工作');
  const bad = CI_JOBS.filter((name) => !jobs?.some((j) => j.name === name && j.conclusion === 'success'));
  if (bad.length) throw new Error(`這個 commit 最近一次的雲端測試沒有全過：${bad.join('、')}。`);
  return `${CI_JOBS.length} 個工作都通過`;
}

export async function assertOnStaging(io, staging, head) {
  const res = await io.fetch(`${staging.url}/api/health`, { cache: 'no-store' }).catch(() => null);
  const version = res?.status === 200 ? (await res.json().catch(() => null))?.version : null;
  if (version !== head) throw new Error(`測試環境不是同一版（線上版本：${typeof version === 'string' ? version.slice(0, 7) : '讀不到'}）。先部署到測試環境並看過。`);
  return '測試環境就是這個 commit';
}

/**
 * Cloudflare 上這個 Worker 的部署紀錄，由新到舊。從來沒部署過回空的：
 * 只有 Cloudflare 明確說「沒有這個 Worker」才算，連不上、其他錯誤、格式不對都停。
 */
export async function deployments(io, config) {
  const res = await io.fetch(`https://api.cloudflare.com/client/v4/accounts/${config.accountId}/workers/scripts/${workerName()}/deployments`, { headers: { authorization: `Bearer ${config.secret('cloudflareToken')}` } });
  const v = await res.json().catch(() => null);
  if (res.status === 404 && Array.isArray(v?.errors) && v.errors.some((e) => e.code === 10007 || e.code === 10090)) return [];
  if (res.status !== 200 || !Array.isArray(v?.result?.deployments) || !v.result.deployments.every((d) => typeof d.created_on === 'string' && Array.isArray(d.versions))) throw new Error('查不到 Cloudflare 的部署紀錄。');
  return [...v.result.deployments].sort((a, b) => b.created_on.localeCompare(a.created_on));
}

/** 現在擋住部署的活動代碼（進行中、或 3 小時內開始）。判斷規則和 /api/ops/deploy-check 同一份。fresh：已經確認是全新的資料庫。 */
export async function blockingEvents(query, now, { fresh = false } = {}) {
  const [{ ready }] = await query("select to_regprocedure('app.deploy_window_events()') is not null as ready");
  if (!ready) {
    if (fresh) return []; // 還沒有任何資料，不會有活動
    throw new Error('資料庫少了檢查活動的函式，沒辦法確認有沒有活動，停止。');
  }
  let rule;
  try { rule = (await import('../../packages/core/src/deploy.ts')).deployBlockReason; } catch { throw new Error('這個工具要用 Node 22.18 以上執行。'); }
  const rows = await query(`select distinct e.code, e.status, e.event_date::text as date, e.starts_at from public.events e
    join app.deploy_window_events() w on w.status = e.status and w.event_date = e.event_date and w.starts_at is not distinct from e.starts_at order by e.code`);
  return rows.filter((r) => rule([{ status: r.status, eventDate: r.date, startsAt: r.starts_at ? new Date(r.starts_at) : null }], now) !== null).map((r) => r.code);
}

/**
 * 部署保護。有活動一律擋，沒有放行的方法。mode：
 *   normal         線上端點與資料庫都要說沒有活動
 *   first          第一次部署：Cloudflare 明確說沒有這個 Worker、資料庫沒有任何應用資料，兩個都成立才算；
 *                  連不上網址只是「還沒設定網域」的樣子，本身不能證明什麼
 *   after-restore  資料庫剛還原、人已經確認過：線上接的還是舊資料庫，答不出來不算問題，看還原好的資料庫
 */
export async function guardEvents(io, config, query, mode = 'normal') {
  assertUsable(await restoreState(query), { afterRestore: mode === 'after-restore' });
  if (mode === 'first') {
    if ((await deployments(io, config)).length) throw new Error('Cloudflare 上已經部署過，不是第一次，請拿掉 --first。');
    const filled = await tablesWithData(query);
    if (filled.length) throw new Error(`資料庫已經有資料（${filled.length} 張表），不是第一次部署，請拿掉 --first。`);
  }
  const web = await deployWindow(config.url, io.fetch);
  if (web.state === 'blocked') throw new Error('正式環境有活動正在進行或 3 小時內開始，不能部署。請等活動結束。');
  if (mode === 'first' && web.state === 'ok') throw new Error('這個網址上已經有系統在跑，不是第一次部署，請拿掉 --first。');
  if (mode === 'first' && web.state === 'error') throw new Error(`這個網址有東西回應，但不對（${web.reason}），不能當成第一次部署。先弄清楚是什麼。`);
  if (mode === 'normal' && web.state !== 'ok') throw new Error(`問不到正式環境現在有沒有活動（${web.state === 'missing' ? '找不到檢查端點' : web.state === 'error' ? web.reason : '連不上'}），為了安全不部署。`);
  const codes = await blockingEvents(query, io.now(), { fresh: mode === 'first' });
  if (codes.length) throw new Error(`有 ${codes.length} 場活動正在進行或 3 小時內開始，不能部署。請等活動結束。`);
}

/** 緊急撤回：逐一輸入每一場活動的代碼。不列出代碼，要自己去查，確定知道會中斷哪一場。 */
export async function confirmEvents(io, codes) {
  io.log(`有 ${codes.length} 場活動正在進行或 3 小時內開始，撤回會切斷現場連線。請輸入這 ${codes.length} 場的活動代碼（在各活動的報到連結裡），用空格分開。`);
  const typed = (await io.ask('活動代碼：')).split(/[\s,、]+/).filter(Boolean);
  if (new Set(typed).size !== codes.length || !codes.every((c) => typed.includes(c))) throw new Error('輸入的活動代碼不對，停止。');
}
