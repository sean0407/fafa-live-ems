// 手機抖抖樂的規則（AC-GAM-05）：怎樣算搖一下、每秒最多算幾下、各桌怎麼排名。手機、分片、房間都用這一份。
import { seatKey, tableText } from './seats.js';

/** 每秒最多算幾下：手搖得再快也差不多這樣；用程式送很大的數字也佔不到便宜 */
export const SHAKE_PER_SECOND = 8;
/** 手機多久回報一次、分片多久彙整一次 */
export const SHAKE_EVERY_MS = 1_000;

/** 到這一刻為止最多能搖幾下（多給一秒：兩邊時鐘差一點、或剛好卡在整秒） */
export const shakeCap = (now: number, at: number, end: number): number => {
  const all = Math.max(0, Math.round(((end - at) / 1000) * SHAKE_PER_SECOND));
  return Math.max(0, Math.min(all, Math.floor(((Math.min(now, end) - at) / 1000 + 1) * SHAKE_PER_SECOND)));
};

/** 搖動偵測：力道超過門檻算一下，放下來之後才能算下一下；太近的算同一下 */
export interface ShakeSense { up: boolean; at: number }
export const newSense = (): ShakeSense => ({ up: false, at: -1e9 });
const ON = 8, OFF = 4, GAP_MS = 100;
/** force：扣掉重力之後的加速度大小（公尺每秒平方）。回傳這一次算不算一下。 */
export function senseShake(s: ShakeSense, force: number, now: number): boolean {
  if (!Number.isFinite(force)) return false;
  if (s.up) { if (force < OFF) s.up = false; return false; }
  if (force < ON || now - s.at < GAP_MS) return false;
  s.up = true;
  s.at = now;
  return true;
}
/** 手機給的加速度 → 力道。有些手機只給含重力的，扣掉一個重力。 */
export function forceOf(a: { x: number | null; y: number | null; z: number | null } | null, withGravity: { x: number | null; y: number | null; z: number | null } | null): number {
  const size = (v: { x: number | null; y: number | null; z: number | null }) => Math.hypot(v.x ?? 0, v.y ?? 0, v.z ?? 0);
  if (a && (a.x !== null || a.y !== null || a.z !== null)) return size(a);
  return withGravity && withGravity.x !== null ? Math.abs(size(withGravity) - 9.81) : 0;
}

/** 一桌的成績：桌名、分數、名次（同分同名次） */
export type ShakeRow = [table: string, score: number, rank: number];
/**
 * 各桌排名。people 是已經報到、有桌次的人；沒有桌次的不列入。
 * avg：除以這一桌已報到的人數（不是有搖的人數：一桌只有一個人拚命搖，不會變成平均最高）。
 */
export function rankTables(count: ReadonlyMap<string, number>, people: readonly { a: string; t: string | null }[], avg: boolean): ShakeRow[] {
  const by = new Map<string, { name: string; sum: number; n: number }>();
  for (const p of people) {
    if (!p.t?.trim()) continue;
    const k = seatKey(p.t);
    const t = by.get(k) ?? { name: tableText(p.t), sum: 0, n: 0 };
    t.sum += count.get(p.a) ?? 0;
    t.n += 1;
    by.set(k, t);
  }
  const list = [...by.entries()].map(([k, t]) => ({ k, name: t.name, s: avg ? Math.round((t.sum / t.n) * 10) / 10 : t.sum }))
    .sort((a, b) => b.s - a.s || a.k.localeCompare(b.k, 'zh-Hant', { numeric: true }));
  let rank = 0;
  return list.map((t, i) => { if (i === 0 || t.s < list[i - 1]!.s) rank = i + 1; return [t.name, t.s, rank]; });
}
/** 這個人那一桌的成績；沒有桌次或不在榜上是 null */
export const rowOf = (rows: readonly ShakeRow[], table: string | null | undefined): ShakeRow | null =>
  (table?.trim() ? rows.find((r) => seatKey(r[0]) === seatKey(table)) : undefined) ?? null;
