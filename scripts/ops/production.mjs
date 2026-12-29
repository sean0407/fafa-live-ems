// 正式環境的關卡：部署（scripts/deploy-production.mjs）與撤回（scripts/rollback-production.mjs）共用。
import { randomUUID } from 'node:crypto';
import { deployWindow } from '../deploy-guard.mjs';
import { assertClean, assertPushed } from './deploy.mjs';
import { workerName } from './env-checks.mjs';
import { assertSeparate } from './env-config.mjs';
import { confirmText } from './io.mjs';
import { tablesWithData } from './restore.mjs';
import { assertUsable, restoreState } from './restore-state.mjs';

/** 雲端測試的四個工作（.github/workflows/test.yml 的 name；測試會核對兩邊相同） */
export const CI_JOBS = ['型別與單元測試', '流程測試 1/4 前半', '流程測試 1/4 後半', '流程測試 2/4', '流程測試 3/4', '流程測試 4/4', '版面檢查'];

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
 * Cloudflare 上這個 Worker 在不在，和它的部署紀錄（由新到舊）。
 * exists 是 false 只有一種情況：Cloudflare 回 404，而且明確說沒有這個 Worker（代碼 10007）。
 * Worker 在、部署紀錄是空的，是 exists: true；連不上、其他錯誤、格式不對一律停，不猜。
 */
export async function deployments(io, config) {
  const res = await io.fetch(`https://api.cloudflare.com/client/v4/accounts/${config.accountId}/workers/scripts/${workerName()}/deployments`, { headers: { authorization: `Bearer ${config.secret('cloudflareToken')}` } });
  const v = await res.json().catch(() => null);
  if (res.status === 404 && v?.success === false && Array.isArray(v.errors) && v.errors.some((e) => e?.code === 10007)) return { exists: false, list: [] };
  if (res.status !== 200 || v?.success !== true || !Array.isArray(v.result?.deployments) || !v.result.deployments.every((d) => typeof d?.created_on === 'string' && Array.isArray(d.versions))) throw new Error('查不到 Cloudflare 的部署紀錄。');
  return { exists: true, list: [...v.result.deployments].sort((a, b) => b.created_on.localeCompare(a.created_on)) };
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
  // 只算真的要辦的（已開通、不是彩排分身）。函式也有同樣的條件；這裡再寫一次，還沒套用那個 migration 的資料庫也適用
  const rows = await query(`select distinct e.code, e.status, e.event_date::text as date, e.starts_at from public.events e
    join app.deploy_window_events() w on w.status = e.status and w.event_date = e.event_date and w.starts_at is not distinct from e.starts_at
    where e.activated_at is not null and e.rehearsal_of is null order by e.code`);
  return rows.filter((r) => rule([{ status: r.status, eventDate: r.date, startsAt: r.starts_at ? new Date(r.starts_at) : null }], now) !== null).map((r) => r.code);
}

/**
 * 有應用資料的表。系統自己寫的執行紀錄與錯誤紀錄不算：第一次部署出錯的那幾分鐘也會留下，不代表有人用過；
 * 但刪除紀錄裡只要有任何一場活動，就是有人用過。
 */
async function customerData(query) {
  const filled = (await tablesWithData(query)).filter((t) => !['public.error_events', 'public.error_minutes'].includes(t));
  if (!filled.includes('public.deletion_log')) return filled;
  const [{ used }] = await query('select exists (select 1 from public.deletion_log where event_id is not null or org_id is not null) as used');
  return used ? filled : filled.filter((t) => t !== 'public.deletion_log');
}

const WAIT = '請等活動結束；現場已經壞掉、只能靠這次部署修好時，才用緊急放行（--emergency "<原因>"，見 docs/runbook/production.md）。';

/**
 * 緊急放行的原因：一句話。會印出來，也寫進這台電腦的紀錄檔與 Cloudflare 的部署紀錄；那個欄位有長度上限，所以限 25 個字。
 * 不可以寫活動名稱、人名或金鑰。沒有帶這個參數回 null。
 */
export function emergencyReason(flags) {
  if (flags.emergency === undefined) return null;
  const why = flags.emergency.trim();
  if (why.length < 4 || why.length > 25 || /[\r\n]/.test(why)) throw new Error('--emergency 後面要寫原因：一句話，4 到 25 個字。');
  return why;
}

/**
 * 部署保護。真的要辦的活動正在進行或 3 小時內開始就擋。mode：
 *   normal         線上端點與資料庫都要說沒有活動
 *   first          第一次部署：Cloudflare 明確說沒有這個 Worker、資料庫沒有任何應用資料，兩個都成立才算；
 *                  連不上網址只是「還沒設定網域」的樣子，本身不能證明什麼
 *   after-restore  資料庫剛還原、人已經確認過：線上接的還是舊資料庫，答不出來不算問題，看還原好的資料庫
 * emergency：緊急放行，只放行「有活動」這一關，其他照擋。回傳擋著的活動代碼 codes，和 mismatch：線上端點說有活動、資料庫卻一場也列不出來。
 */
export async function guardEvents(io, config, query, mode = 'normal', { takeover = false, emergency = false } = {}) {
  assertUsable(await restoreState(query), { afterRestore: mode === 'after-restore', takeover });
  if (mode === 'first') {
    if ((await deployments(io, config)).exists) throw new Error('Cloudflare 上已經有這個 Worker，不是第一次，請拿掉 --first。');
    const filled = await customerData(query);
    if (filled.length) throw new Error(`資料庫已經有資料（${filled.length} 張表），不是第一次部署，請拿掉 --first。`);
  }
  const web = await deployWindow(config.url, io.fetch);
  if (web.state === 'blocked' && !emergency) throw new Error(`線上有活動正在進行或 3 小時內開始，不能部署。${WAIT}`);
  if (mode === 'first' && web.state === 'ok') throw new Error('這個網址上已經有系統在跑，不是第一次部署，請拿掉 --first。');
  if (mode === 'first' && web.state === 'error') throw new Error(`這個網址有東西回應，但不對（${web.reason}），不能當成第一次部署。先弄清楚是什麼。`);
  if (mode === 'normal' && web.state !== 'ok' && web.state !== 'blocked') throw new Error(`問不到線上現在有沒有活動（${web.state === 'missing' ? '找不到檢查端點' : web.state === 'error' ? web.reason : '連不上'}），為了安全不部署。`);
  const codes = await blockingEvents(query, io.now(), { fresh: mode === 'first' });
  if (codes.length && !emergency) throw new Error(`有 ${codes.length} 場活動正在進行或 3 小時內開始，不能部署。${WAIT}`);
  return { codes, mismatch: web.state === 'blocked' && codes.length === 0 };
}

/** 還原後的部署模式：--after-restore，可以再加 --takeover 接手沒做完的那一次 */
export function restoreMode(flags) {
  if (flags.takeover && !flags['after-restore']) throw new Error('--takeover 要和 --after-restore 一起用。');
  return { afterRestore: flags['after-restore'] === true, takeover: flags.takeover === true };
}

/**
 * 接手沒做完的還原後部署：先看線上到底是哪個版本，再由人確認沒有別的部署在進行。
 * 程式看不到別的電腦上有沒有人在部署，只能把看得到的都列出來。回傳要接的那一次的識別；確認期間線上或資格變了就停。
 */
export async function confirmTakeover(io, config, query) {
  const look = async () => {
    const state = await restoreState(query);
    if (state?.status !== 'deploying') throw new Error('沒有做到一半的部署可以接手。');
    const res = await io.fetch(`${config.url}/api/health`, { cache: 'no-store' }).catch(() => null);
    const version = res?.status === 200 ? (await res.json().catch(() => null))?.version : null;
    const { list } = await deployments(io, config);
    return { claim: state.claim, minutes: state.claim_minutes, commit: state.claim_commit, version: typeof version === 'string' ? version : null, latest: list[0] ? JSON.stringify([list[0].created_on, list[0].versions]) : null, at: list[0]?.created_on ?? null };
  };
  const before = await look();
  io.log(`上一次的還原後部署：${before.minutes} 分鐘前開始，commit ${before.commit?.slice(0, 7)}。`);
  io.log(`線上現在：${before.version ? `commit ${before.version.slice(0, 7)}${before.version === before.commit ? '（就是那一次要部署的，可能只差最後的確認）' : '（不是那一次要部署的）'}` : '讀不到版本'}；Cloudflare 最近一次部署：${before.at ? before.at.slice(0, 16).replace('T', ' ') : '沒有'}（UTC）。`);
  await confirmText(io, '沒有別的部署在進行，由我接手');
  const after = await look();
  if (after.claim !== before.claim || after.version !== before.version || after.latest !== before.latest) throw new Error('確認的時候線上或部署資格變了，代表還有別的部署在進行，停止。');
  return before.claim;
}

/** 線上說有活動、資料庫卻列不出是哪幾場：沒有代碼可以逐一確認，要先說清楚為什麼會不一樣，再由人另外確認。 */
export async function confirmMismatch(io) {
  io.log(['兩邊說的不一樣：線上的檢查說有活動正在進行或 3 小時內開始，資料庫裡卻查不到是哪一場。可能是：',
    '  - 線上還是舊版，把試用或示範活動也算進去了。',
    '  - 資料庫剛還原，或線上連的是另一個資料庫：查不到的那一場可能是真的。',
    '先問現場與主辦，確定沒有人正在辦活動，或已經切到離線，再繼續。'].join('\n'));
  await confirmText(io, '線上說有活動，資料庫查不到，確定要部署');
}

/**
 * 緊急放行的紀錄：一行一筆，寫在這台電腦（位置見 docs/runbook/production.md）。start 在第一個會改到正式環境的步驟之前寫，寫不進去就停；
 * 回傳的函式在做完或失敗時加上結果。只有 start、沒有 end 的，就是中途斷掉、結果不明。只記原因、時間、版本、活動代碼，不記錯誤原文。
 */
export function recordEmergency(io, config, { action = 'deploy', reason, commit, scope, migrations }) {
  const id = randomUUID();
  const write = (entry) => io.append(config.logPath, JSON.stringify({ at: io.now().toISOString(), action, id, ...entry }));
  try { write({ step: 'start', commit, reason, scope, migrations }); } catch { throw new Error('緊急放行的紀錄寫不進去，正式環境沒有任何改動。先確認設定檔的資料夾可以寫入。'); }
  return (result) => {
    try { write({ step: 'end', commit, ...result }); } catch { io.log(`注意：這次的結果沒有記進緊急放行的紀錄（${result.result === 'ok' ? '成功' : '失敗'}），請自己補記。`); }
  };
}

/** 緊急撤回與緊急放行：逐一輸入每一場活動的代碼。不列出代碼，要自己去查，確定知道會中斷哪一場。 */
export async function confirmEvents(io, codes, action = '撤回') {
  io.log(`有 ${codes.length} 場活動正在進行或 3 小時內開始，${action}會切斷現場連線。請輸入這 ${codes.length} 場的活動代碼（在各活動的報到連結裡），用空格分開。`);
  const typed = (await io.ask('活動代碼：')).split(/[\s,、]+/).filter(Boolean);
  if (new Set(typed).size !== codes.length || !codes.every((c) => typed.includes(c))) throw new Error('輸入的活動代碼不對，停止。');
}
