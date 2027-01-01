import type { Env } from './env.js';
import { queryOnce } from './db.js';
import { wipeRooms } from './app.js';
import { jobDone, reportJobs, type Jobs } from './alerts.js';
import { recordError } from './errors.js';
import { sendInquiryNotice } from './inquiry.js';
import { withTimeout } from './shard-core.js';

/** 每小時的這一分鐘跑資料刪除（其他分鐘只跑使用期限） */
export const RETENTION_MINUTE = 23;

export interface RetentionResult {
  trials: number; events: number; winners: number; failed: number; short: Record<string, number>;
  wipe: { id: string; shards: number }[]; cleared: boolean; retried: number;
}

/**
 * 每分鐘的排程（wrangler.jsonc 的 triggers）：
 * - 開通的活動過了使用期限轉成唯讀，只能看與匯出（AC-PLT-05）。
 * - 官網有新洽詢時寄一封通知（inquiry.ts）。寄不到只記錯誤，不擋其他工作。
 * - 設了定時開放報到的，到時間就開放，並通知等在頁面上的手機。
 * - 每小時一次（第 23 分）照資料分類表刪除到期的資料（AC-PLT-06），再清掉這些活動的房間暫存。
 *   刪除冪等：沒刪完的下一小時接著做。之前沒清到的房間（room_wipes）也在這時候再試。
 * 做完把每件工作的結果報給系統通知（alerts.ts）。
 */
export async function runScheduled(env: Env, at: number = Date.now()): Promise<{ expired: number; opened: number; retention: RetentionResult | null }> {
  const jobs: Jobs = {};
  const [row] = await queryOnce<{ n: number }>(env, 'select app.expire_events_now() as n', []).then((rows) => { jobs.expire = jobDone(true); return rows; }, async (e: unknown) => {
    // 使用期限失敗不能擋住刪除
    jobs.expire = jobDone(false);
    await recordError(env, 'scheduled', 'scheduled/expire', e);
    return [] as { n: number }[];
  });
  await tidyRounds(env).catch((e: unknown) => recordError(env, 'scheduled', 'scheduled/rounds', e));
  // 失敗不能擋住刪除。房間沒回應不算失敗：資料庫已經開放了，下一分鐘會再通知一次
  const opened = await noticeOpened(env).then((n) => { jobs.open = jobDone(true); return n; }, async (e: unknown) => {
    jobs.open = jobDone(false);
    await recordError(env, 'scheduled', 'scheduled/open_notice', e);
    return 0;
  });
  await sendInquiryNotice(env).catch((e: unknown) => recordError(env, 'scheduled', 'scheduled/inquiry_mail', e));
  let retention: RetentionResult | null = null;
  try {
    if (new Date(at).getUTCMinutes() === RETENTION_MINUTE) {
      retention = await runRetention(env);
      jobs.retention = jobDone(retention.failed === 0);
      jobs.wipe = jobDone(retention.cleared);
    }
  } catch (e) {
    // 失敗時先寫錯誤紀錄，再往外丟：排程本身照樣顯示失敗
    jobs.retention = jobDone(false);
    await recordError(env, 'scheduled', 'scheduled/retention', e);
    throw e;
  } finally {
    await reportJobs(env, jobs);
  }
  return { expired: row?.n ?? 0, opened, retention };
}

/**
 * 退回並清除的善後（AC-ONE-11、12）：滿 7 天的備份刪掉；正式那一場有了第一筆紀錄，彩排就清掉；
 * 剛換過一輪、房間沒清到的再清一次（清過的會略過）。
 */
export async function tidyRounds(env: Env): Promise<void> {
  const [row] = await queryOnce<{ v: { wipe: { id: string; shards: number }[]; reset: { id: string; round: number; shards: number }[] } }>(env, 'select app.rounds_tidy_now() as v', []);
  const { wipe = [], reset = [] } = row?.v ?? {};
  if (wipe.length > 0) await wipeRooms(env, wipe);
  await Promise.allSettled(reset.map((r) =>
    withTimeout(env.EVENT_ROOM.get(env.EVENT_ROOM.idFromName(r.id), { locationHint: 'apac' }).reset(r.id, r.shards, r.round), 8_000, '房間沒有回應')));
}

/**
 * 定時開放報到：到時間的先開放，再告訴房間。剛手動開放的也再通知一次（第一次沒送到的在這裡補）。
 * 回傳通知了幾場；同一場三分鐘內會通知到兩三次，都送到了之後房間會略過。
 */
export async function noticeOpened(env: Env): Promise<number> {
  const rows = await queryOnce<{ id: string }>(env, 'select id from app.opened_recently()', []);
  const sent = await Promise.allSettled(rows.map(({ id }) =>
    withTimeout(env.EVENT_ROOM.get(env.EVENT_ROOM.idFromName(id), { locationHint: 'apac' }).checkinOpened(id), 5_000, '房間沒有回應')));
  return sent.filter((r) => r.status === 'fulfilled').length;
}

export async function runRetention(env: Env): Promise<RetentionResult> {
  const [row] = await queryOnce<{ v: Omit<RetentionResult, 'cleared' | 'retried'> }>(env, 'select app.retention_run_now() as v', []);
  const v = row!.v;
  if (v.failed > 0) await recordError(env, 'scheduled', 'scheduled/retention_partial', Object.assign(new Error('partial'), { name: 'RetentionPartial' }));
  const { cleared, retried } = await retryRoomWipes(env);
  return { ...v, cleared, retried };
}

/** 這次刪的房間已經記在 room_wipes：和之前沒清完的一起取出來清（一次最多 100 間） */
export async function retryRoomWipes(env: Env): Promise<{ cleared: boolean; retried: number }> {
  const [p] = await queryOnce<{ v: { id: string; shards: number }[] }>(env, 'select app.room_wipes_pending(100) as v', []);
  const pending = p?.v ?? [];
  const cleared = pending.length === 0 ? true : await wipeRooms(env, pending).catch(() => false);
  if (!cleared) await recordError(env, 'scheduled', 'scheduled/room_wipe', Object.assign(new Error('incomplete'), { name: 'RoomWipeIncomplete' }));
  return { cleared, retried: pending.length };
}
