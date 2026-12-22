// 正式環境的關卡：部署（scripts/deploy-production.mjs）與撤回（scripts/rollback-production.mjs）共用。
import { deployWindow } from '../deploy-guard.mjs';
import { assertSeparate } from './env-config.mjs';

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

/** 這個 commit 最近一次雲端測試：四個工作都要通過。查不到、還在跑、被取消都算沒過。 */
export function assertCiPassed(io, head) {
  const gh = (args, what) => {
    const r = io.run('gh', args);
    if (r.missing) throw new Error('找不到 gh 指令，查不到雲端測試的結果。');
    if (r.status !== 0) throw new Error(`查不到${what}（gh 失敗）。`);
    try { return JSON.parse(r.out); } catch { throw new Error(`看不懂${what}。`); }
  };
  // pull_request 跑的是合併後的樣子，不是這個 commit 本身
  const runs = gh(['run', 'list', '--commit', head, '--workflow', 'test.yml', '--limit', '50', '--json', 'databaseId,status,conclusion,event,createdAt'], '雲端測試的紀錄')
    .filter((r) => r.event === 'push' || r.event === 'workflow_dispatch')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (!runs.length) throw new Error('這個 commit 沒有雲端測試的紀錄。');
  if (runs[0].status !== 'completed') throw new Error('這個 commit 的雲端測試還沒跑完。');
  const { jobs } = gh(['run', 'view', String(runs[0].databaseId), '--json', 'jobs'], '雲端測試的工作');
  const bad = CI_JOBS.filter((name) => !jobs?.some((j) => j.name === name && j.conclusion === 'success'));
  if (bad.length) throw new Error(`這個 commit 最近一次的雲端測試沒有全過：${bad.join('、')}。`);
  return `${CI_JOBS.length} 個工作都通過`;
}

export async function assertOnStaging(io, staging, head) {
  const res = await io.fetch(`${staging.url}/api/health`, { cache: 'no-store' }).catch(() => null);
  const version = res?.ok ? (await res.json().catch(() => null))?.version : null;
  if (version !== head) throw new Error(`測試環境不是同一版（線上版本：${typeof version === 'string' ? version.slice(0, 7) : '讀不到'}）。先部署到測試環境並看過。`);
  return '測試環境就是這個 commit';
}

/** 現在擋住部署的活動代碼（進行中、或 3 小時內開始）。判斷規則和 /api/ops/deploy-check 同一份。 */
export async function blockingEvents(query, now) {
  const [{ ready }] = await query("select to_regprocedure('app.deploy_window_events()') is not null as ready");
  if (!ready) return []; // 全新的資料庫，還沒有活動
  let rule;
  try { rule = (await import('../../packages/core/src/deploy.ts')).deployBlockReason; } catch { throw new Error('這個工具要用 Node 22.18 以上執行。'); }
  const rows = await query(`select distinct e.code, e.status, e.event_date::text as date, e.starts_at from public.events e
    join app.deploy_window_events() w on w.status = e.status and w.event_date = e.event_date and w.starts_at is not distinct from e.starts_at order by e.code`);
  return rows.filter((r) => rule([{ status: r.status, eventDate: r.date, startsAt: r.starts_at ? new Date(r.starts_at) : null }], now) !== null).map((r) => r.code);
}

/** 有活動時，要輸入每一場的活動代碼才放行。沒有環境變數可以略過；不列出代碼，要自己去查，確定知道會中斷哪一場。 */
export async function confirmEvents(io, codes) {
  if (!codes.length) return;
  const reason = `有 ${codes.length} 場活動正在進行或 3 小時內開始，現在換版會切斷現場連線。`;
  if (!io.interactive()) throw new Error(reason);
  io.log(`${reason}\n最好等活動結束。真的非做不可，請輸入這 ${codes.length} 場的活動代碼（在各活動的報到連結裡），用空格分開。`);
  const typed = (await io.ask('活動代碼：')).split(/[\s,、]+/).filter(Boolean);
  if (new Set(typed).size !== codes.length || !codes.every((c) => typed.includes(c))) throw new Error(`${reason}輸入的活動代碼不對，停止。`);
}

/**
 * 部署保護：線上端點與資料庫都要說可以。回傳擋住部署、但已經用代碼確認過的活動。
 * first：網址上還沒有系統，或舊的資料庫壞了、線上端點答不出來；這時只看資料庫。
 * allowed：不再問人，只放行這幾場（預演給空的；動手前的再次確認給剛才確認過的）。
 */
export async function guardEvents(io, config, query, { first = false, allowed = null } = {}) {
  const web = await deployWindow(config.url, io.fetch);
  const codes = await blockingEvents(query, io.now());
  if (first && (web.state === 'ok' || web.state === 'blocked')) throw new Error('這個網址上已經有系統在跑，不是第一次部署，請拿掉 --first。');
  if (!first && (web.state === 'missing' || web.state === 'unknown')) throw new Error('問不到正式環境現在有沒有活動，為了安全不部署。第一次部署，或剛還原到新的資料庫、網站還連不上時，才加 --first。');
  if (web.state === 'blocked' && !codes.length) throw new Error('正式環境說有活動，資料庫卻查不到。可能剛結束，等 1 分鐘再試。');
  if (allowed === null) await confirmEvents(io, codes);
  else {
    const others = codes.filter((c) => !allowed.includes(c));
    if (others.length) throw new Error(`有 ${others.length} 場活動正在進行或 3 小時內開始。`);
  }
  return codes;
}
