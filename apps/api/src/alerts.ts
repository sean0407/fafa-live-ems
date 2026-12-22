import type { JobKey, Report, Seen, Service, Snapshot } from './alert-rules.js';
import { parseWebhook } from './alert-rules.js';
import type { DeskStatus, TestResult } from './alert-desk.js';
import { queryWithin } from './db.js';
import type { Env } from './env.js';
import { recordError } from './errors.js';
import { withTimeout } from './shard-core.js';

// 系統通知（Worker 這一側）：每分鐘的排程來看一次狀況，報給 AlertBox；要不要送由它決定（alert-rules.ts）。
// 沒有設定 ALERT_WEBHOOK_URL 時什麼都不做，連資料庫都不多查一次。這裡的失敗都不往外丟。

/** 讀錯誤筆數最多跑這麼久（資料庫端中止） */
const SNAPSHOT_MS = 5_000;
/** 確認資料庫還在不在：select 1 最多等這麼久；沒回應隔一下再試一次，兩次都不行才算連不上 */
const PING_MS = 3_000;
const PING_RETRY_MS = 3_000;
/** 資料庫端的時限到了之後，這一端再多等這麼久 */
const GRACE_MS = 2_000;
/** 等 AlertBox 最多這麼久（它送一則最多 5 秒，前面可能還有一則在排） */
const BOX_WAIT_MS = 15_000;
/** 平台後台送測試的總時限：排隊 6 秒、送 5 秒，再加一點 */
const TEST_TOTAL_MS = 13_000;
/** 測試用：把等待縮短 */
export interface Waits { snapshotMs?: number; pingMs?: number; retryMs?: number; graceMs?: number; boxMs?: number }

const box = (env: Env) => env.ALERT_BOX.get(env.ALERT_BOX.idFromName('main'), { locationHint: 'apac' });
const isOn = (env: Env): boolean => parseWebhook(env.ALERT_WEBHOOK_URL).state === 'ready';

const seen = (result: Seen['result']): Seen => ({ result, at: Date.now() });

/** 資料庫有沒有在回答。只看最便宜的一句，和其他查詢慢不慢、壞不壞無關。 */
async function dbAnswers(env: Env, { pingMs = PING_MS, retryMs = PING_RETRY_MS, graceMs = GRACE_MS }: Waits): Promise<boolean> {
  for (let i = 0; i < 2; i += 1) {
    if (i > 0) await new Promise((r) => setTimeout(r, retryMs));
    try { await queryWithin(env, 'select 1', [], pingMs, graceMs); return true; } catch { /* 再試一次 */ }
  }
  return false;
}

async function send(env: Env, report: Report, { boxMs = BOX_WAIT_MS }: Waits): Promise<void> {
  try {
    await withTimeout(box(env).report(report) as Promise<void>, boxMs, '通知逾時');
  } catch {
    await recordError(env, 'scheduled', 'scheduled/alerts', Object.assign(new Error('alerts'), { name: 'AlertBoxFailed' }));
  }
}

/**
 * 看一次狀況：資料庫連不連得上、最近的錯誤有多少、有沒有活動在進行。
 * 讀錯誤筆數失敗（太慢、函式壞了）不等於資料庫斷線：另外用 select 1 確認，連得上就只算「讀不到錯誤紀錄」。
 */
export async function checkAlerts(env: Env, waits: Waits = {}): Promise<void> {
  if (!isOn(env)) return;
  let report: Report;
  try {
    const [row] = await queryWithin<{ v: Snapshot }>(env, 'select app.alert_snapshot() as v', [], waits.snapshotMs ?? SNAPSHOT_MS, waits.graceMs ?? GRACE_MS);
    report = { from: 'watch', outcomes: { db: seen('ok'), check: seen('ok') }, snapshot: row!.v };
  } catch (e) {
    const failed = seen('failed');
    if (await dbAnswers(env, waits)) {
      await recordError(env, 'scheduled', 'scheduled/alert_snapshot', e);
      report = { from: 'watch', outcomes: { db: seen('ok'), check: failed } };
    } else {
      report = { from: 'watch', outcomes: { db: seen('failed') } };
    }
  }
  await send(env, report, waits);
}

export type Jobs = Partial<Record<JobKey, Seen>>;
/** 記一件工作的結果與做完的時間 */
export const jobDone = (ok: boolean): Seen => seen(ok ? 'ok' : 'failed');

/**
 * 排程的工作做完了，報結果。有失敗的先確認資料庫還在不在：在就是工作自己壞了，要通知；
 * 不在就只說資料庫連不上（AlertBox 在資料庫連不上時不收工作的結果）。不看錯誤的種類猜原因。
 */
export async function reportJobs(env: Env, jobs: Jobs, waits: Waits = {}): Promise<void> {
  if (!isOn(env)) return;
  const outcomes = { ...jobs };
  if (Object.values(jobs).some((j) => j.result === 'failed')) outcomes.db = seen(await dbAnswers(env, waits) ? 'ok' : 'failed');
  await send(env, { from: 'jobs', outcomes }, waits);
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
    return { setup: 'ready', service: hook.service, reachable: false, last: null, checkedAt: null, dbDown: false, jobsAt: null, waiting: [] };
  }
}

/** 送一則測試。有總時限：AlertBox 一直沒回應時回 busy（它輪到時發現等太久也不會再送）。 */
export async function sendTest(env: Env, totalMs = TEST_TOTAL_MS): Promise<TestResult> {
  const hook = parseWebhook(env.ALERT_WEBHOOK_URL);
  if (hook.state !== 'ready') return { sent: false, why: hook.state };
  try {
    return await withTimeout(box(env).test() as Promise<TestResult>, totalMs, '通知逾時');
  } catch {
    return { sent: false, why: 'busy' };
  }
}
