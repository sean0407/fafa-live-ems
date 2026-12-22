import type { JobKey, Outcome, Report, SendResult, Service, Snapshot } from './alert-rules.js';
import { parseWebhook } from './alert-rules.js';
import type { DeskStatus } from './alert-desk.js';
import { queryOnce } from './db.js';
import type { Env } from './env.js';
import { recordError } from './errors.js';
import { withTimeout } from './shard-core.js';

// 系統通知（Worker 這一側）：每分鐘的排程來看一次狀況，報給 AlertBox；要不要送由它決定（alert-rules.ts）。
// 沒有設定 ALERT_WEBHOOK_URL 時什麼都不做，連資料庫都不多查一次。這裡的失敗都不往外丟。

/** 問資料庫最多等這麼久；連不上隔一下再試一次，兩次都不行才算 */
const DB_WAIT_MS = 10_000;
const DB_RETRY_MS = 3_000;
const DB_TRIES = 2;
/** 等 AlertBox 最多這麼久（它送一則最多 5 秒，前面可能還有一則在排） */
const BOX_WAIT_MS = 15_000;

const box = (env: Env) => env.ALERT_BOX.get(env.ALERT_BOX.idFromName('main'), { locationHint: 'apac' });
const isOn = (env: Env): boolean => parseWebhook(env.ALERT_WEBHOOK_URL).state === 'ready';

/**
 * 這個錯誤是不是「資料庫連不上」：沒有資料庫錯誤代碼的（連線被拒、斷線、逾時），
 * 或代碼屬於連線、登入、資源用完、關機、系統錯誤這幾類。其他代碼代表資料庫有在回答，只是這一句失敗。
 */
export function isDbDown(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code !== 'string' || !/^(?=.*\d)[0-9A-Z]{5}$/.test(code)) return true;
  return /^(08|28|3D|53|57P|58|XX)/.test(code);
}
export const jobOutcome = (e: unknown): Outcome => (isDbDown(e) ? 'unknown' : 'failed');

async function send(env: Env, report: Report): Promise<void> {
  try {
    await withTimeout(box(env).report(report) as Promise<void>, BOX_WAIT_MS, '通知逾時');
  } catch {
    await recordError(env, 'scheduled', 'scheduled/alerts', Object.assign(new Error('alerts'), { name: 'AlertBoxFailed' }));
  }
}

/** 看一次狀況：資料庫連不連得上、最近的錯誤有多少、有沒有活動在進行 */
export async function checkAlerts(env: Env, { waitMs = DB_WAIT_MS, retryMs = DB_RETRY_MS } = {}): Promise<void> {
  if (!isOn(env)) return;
  let report: Report = { outcomes: { db: 'failed' } };
  for (let i = 1; i <= DB_TRIES; i += 1) {
    try {
      const [row] = await withTimeout(queryOnce<{ v: Snapshot }>(env, 'select app.alert_snapshot() as v', []), waitMs, '資料庫沒有回應');
      report = { outcomes: { db: 'ok', check: 'ok' }, snapshot: row!.v };
      break;
    } catch (e) {
      if (!isDbDown(e)) {
        report = { outcomes: { db: 'ok', check: 'failed' } };
        await recordError(env, 'scheduled', 'scheduled/alert_snapshot', e);
        break;
      }
      if (i < DB_TRIES) await new Promise((r) => setTimeout(r, retryMs));
    }
  }
  await send(env, report);
}

/** 排程的工作做完了，報結果 */
export async function reportJobs(env: Env, outcomes: Partial<Record<JobKey, Outcome>>): Promise<void> {
  if (isOn(env)) await send(env, { outcomes });
}

export type AlertsView = { setup: 'none' | 'bad' } | ({ setup: 'ready'; service: Service; reachable: boolean } & DeskStatus);

/** 平台後台看的：有沒有設定、最近一次送出的結果。不含網址。 */
export async function alertsView(env: Env): Promise<AlertsView> {
  const hook = parseWebhook(env.ALERT_WEBHOOK_URL);
  if (hook.state !== 'ready') return { setup: hook.state };
  try {
    const s = await withTimeout(box(env).status() as Promise<DeskStatus>, 3_000, '通知逾時');
    return { setup: 'ready', service: hook.service, reachable: true, ...s };
  } catch {
    return { setup: 'ready', service: hook.service, reachable: false, last: null, checkedAt: null };
  }
}

export const sendTest = (env: Env) =>
  box(env).test() as Promise<{ sent: false; why: 'off' | 'limited' } | { sent: true; result: SendResult }>;
