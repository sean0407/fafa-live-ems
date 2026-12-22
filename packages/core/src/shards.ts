/**
 * 參加者手機分散到幾個分片房間（RoomShard），每個分片承載一群連線。
 * 分片數＝名單人數 ÷ 每片目標人數，無條件進位；同一個人永遠落在同一片。
 */

/** 每個分片的目標連線數（design.md 5.6；T03 探針會修正這個數字）。 */
export const SHARD_TARGET = 400;
/** 分片數上限：一場最多 4,500 人時約 12 片，留足餘裕。 */
export const MAX_SHARDS = 32;

export function shardCount(rosterSize: number): number {
  if (!Number.isFinite(rosterSize) || rosterSize <= 0) return 1;
  return Math.min(MAX_SHARDS, Math.max(1, Math.ceil(rosterSize / SHARD_TARGET)));
}

/** FNV-1a 32 位元雜湊，分佈均勻且不需要非同步的 crypto。 */
function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function shardFor(attendeeId: string, count: number): number {
  const n = Math.max(1, Math.min(MAX_SHARDS, Math.floor(count)));
  return fnv1a(attendeeId) % n;
}
