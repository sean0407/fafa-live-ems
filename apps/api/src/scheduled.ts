import type { Env } from './env.js';
import { queryOnce } from './db.js';
import { wipeRooms } from './app.js';
import type { JobKey, Outcome } from './alert-rules.js';
import { jobOutcome, reportJobs } from './alerts.js';
import { recordError } from './errors.js';

/** 每小時的這一分鐘跑資料刪除（其他分鐘只跑使用期限） */
export const RETENTION_MINUTE = 23;

export interface RetentionResult {
  trials: number; events: number; winners: number; failed: number; short: Record<string, number>;
  wipe: { id: string; shards: number }[]; cleared: boolean; retried: number;
}

/**
 * 每分鐘的排程（wrangler.jsonc 的 triggers）：
 * - 開通的活動過了使用期限轉成唯讀，只能看與匯出（AC-PLT-05）。
 * - 每小時一次（第 23 分）照資料分類表刪除到期的資料（AC-PLT-06），再清掉這些活動的房間暫存。
 *   刪除冪等：沒刪完的下一小時接著做。之前沒清到的房間（room_wipes）也在這時候再試。
 * 做完把每件工作的結果報給系統通知（alerts.ts）。
 */
export async function runScheduled(env: Env, at: number = Date.now()): Promise<{ expired: number; retention: RetentionResult | null }> {
  const jobs: Partial<Record<JobKey, Outcome>> = {};
  const [row] = await queryOnce<{ n: number }>(env, 'select app.expire_events_now() as n', []).then((rows) => { jobs.expire = 'ok'; return rows; }, async (e: unknown) => {
    // 使用期限失敗不能擋住刪除
    jobs.expire = jobOutcome(e);
    await recordError(env, 'scheduled', 'scheduled/expire', e);
    return [] as { n: number }[];
  });
  let retention: RetentionResult | null = null;
  try {
    if (new Date(at).getUTCMinutes() === RETENTION_MINUTE) {
      retention = await runRetention(env);
      jobs.retention = retention.failed > 0 ? 'failed' : 'ok';
      jobs.wipe = retention.cleared ? 'ok' : 'failed';
    }
  } catch (e) {
    // 失敗時先寫錯誤紀錄，再往外丟：排程本身照樣顯示失敗
    jobs.retention = jobOutcome(e);
    await recordError(env, 'scheduled', 'scheduled/retention', e);
    throw e;
  } finally {
    await reportJobs(env, jobs);
  }
  return { expired: row?.n ?? 0, retention };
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
