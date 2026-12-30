// 前奏搶答的規則（AC-GAM-08）：誰先搶到、答對幾首。手機、分片、房間、控台都用這一份。
import { isOwnTrack, OWN_LIMIT } from './music.js';

/** 每首最多放幾秒 */
export const SONG_LIMITS = [20, 30, 60] as const;
/** 第一個人按下之後再等多久：比的是「從前奏開始到按下」，不是誰的網路快 */
export const BUZZ_WAIT_MS = 600;
/** 手機說的時間最多能比送到的時間早多少：網路慢的人不吃虧，也不能隨便說自己很早就按了 */
export const BUZZ_LAG_MS = 1_500;
/** 一次最多記幾個搶答的人 */
export const BUZZ_KEEP = 20;

/** 這個人是前奏開始後幾毫秒按的；還沒開始就按的不算（null）。arrived：伺服器收到時過了幾毫秒 */
export function buzzMs(said: number, arrived: number): number | null {
  if (!Number.isFinite(said) || arrived < 0) return null;
  return Math.round(Math.max(0, arrived - BUZZ_LAG_MS, Math.min(said, arrived)));
}

/** 搶答的順序：反應快的在前。同一個人只留第一次；答過這一首的（tried）不能再搶 */
export type Buzz = readonly [attendee: string, ms: number];
export function mergeBuzz(queue: readonly Buzz[], add: readonly Buzz[], tried: readonly string[]): Buzz[] {
  const seen = new Set([...tried, ...queue.map(([a]) => a)]);
  const fresh = add.filter(([a]) => !seen.has(a) && !!seen.add(a));
  return fresh.length === 0 ? [...queue] : [...queue, ...fresh].sort((x, y) => x[1] - y[1] || (x[0] < y[0] ? -1 : 1)).slice(0, BUZZ_KEEP);
}

/** 答對幾首的名次（同分同名次） */
export function rankSongs<T extends { c: number }>(got: readonly T[]): (T & { r: number })[] {
  return [...got].sort((a, b) => b.c - a.c).map((x) => ({ ...x, r: 1 + got.filter((y) => y.c > x.c).length }));
}

/** 控台選的歌：自己加的音樂、不重複、最多 20 首 */
export const isSongList = (v: unknown): v is string[] => Array.isArray(v) && v.length <= OWN_LIMIT && v.every(isOwnTrack) && new Set(v).size === v.length;
