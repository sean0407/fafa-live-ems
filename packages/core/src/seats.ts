/**
 * 座位圖（AC-SEA-01～05）：每一桌在會場的哪裡。後台排一次，手機、報到站、大螢幕都用這一份。
 * 座標：寬固定 1000，高是 h。只有桌名與位置，沒有任何人的資料。
 */
export const SEAT_W = 1000;
export const SEAT_TABLES_MAX = 200;
export const SEAT_NAME_MAX = 20;
export const SEAT_MARKS_MAX = 30;
export const SEAT_MARKS = { stage: '舞台', door: '入口', wc: '廁所', food: '餐台' } as const;
export type SeatMarkKind = keyof typeof SEAT_MARKS;
export const SEAT_MARK_SIZE: Record<SeatMarkKind, [number, number]> = { stage: [360, 80], door: [150, 60], wc: [150, 60], food: [220, 60] };
export interface SeatTable { n: string; x: number; y: number; /** 主桌：畫大一點 */ head?: true }
export interface SeatMark { k: SeatMarkKind; x: number; y: number }
export interface SeatMap {
  h: number; /** 一般桌子的半徑 */ r: number; tables: SeatTable[]; marks: SeatMark[];
  /** 用上傳的座位圖墊在下面 */ bg?: true;
  /** 排好了，給賓客看 */ on?: true;
}
/** 名單上的一個桌次：寫法與人數 */
export interface SeatLabel { t: string; n: number }

/** 比對用的桌名：「第 3 桌」「3」「03」「3號桌」是同一桌，全形半形、大小寫、空白不分。 */
export function seatKey(name: string): string {
  const s = name.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
  const n = /^第?0*(\d{1,9})(?:號桌|桌|號)?$/.exec(s);
  if (n) return n[1]!;
  return s.replace(/桌$/, '') || s;
}
/** 圓圈裡寫的短名：數字只寫數字，其他最多四個字 */
export function seatShort(name: string): string {
  const k = seatKey(name);
  if (/^\d+$/.test(k)) return k;
  const s = [...name.trim().replace(/\s+/g, '')];
  const t = s.length > 2 && s[s.length - 1] === '桌' ? s.slice(0, -1) : s;
  return t.length > 4 ? `${t.slice(0, 3).join('')}…` : t.join('');
}
/** 這個人的桌在圖上的哪一個；沒有桌次、圖上沒有是 -1 */
export function seatOf(map: Pick<SeatMap, 'tables'>, table: string | null | undefined): number {
  if (!table?.trim()) return -1;
  const k = seatKey(table);
  return map.tables.findIndex((t) => seatKey(t.n) === k);
}
const isHead = (n: string) => /主桌|貴賓|vip/i.test(n.normalize('NFKC'));

/** 名單上的桌次排成一份桌名：主桌在前，再照數字、文字；同一桌的不同寫法算一個。不夠 total 桌的補上數字。 */
export function seatNames(labels: readonly SeatLabel[], total: number): string[] {
  const seen = new Map<string, string>();
  for (const { t } of labels) if (t.trim() && !seen.has(seatKey(t))) seen.set(seatKey(t), t.trim());
  const names = [...seen.values()].sort((a, b) => Number(isHead(b)) - Number(isHead(a)) || seatKey(a).localeCompare(seatKey(b), 'zh-Hant', { numeric: true }));
  for (let i = 1; names.length < total; i++) if (!seen.has(String(i))) names.push(String(i));
  return names.slice(0, Math.max(0, total));
}
/** 半徑照桌與桌的距離算；太小在手機上看不清楚，太大會碰在一起 */
const radius = (gap: number) => Math.round(Math.min(70, Math.max(20, gap * 0.4)));

/** 自動排好：舞台在上面正中，主桌一排在前，其他一排一排往後，最後一排置中，入口在最下面。 */
export function autoSeats(names: readonly string[]): SeatMap {
  const list = names.slice(0, SEAT_TABLES_MAX);
  const heads = list.filter(isHead);
  // 沒有叫主桌的：第一桌當主桌
  const front = heads.length ? heads : list.slice(0, 1);
  const rest = list.filter((n) => !front.includes(n));
  const cols = Math.min(14, Math.max(3, Math.ceil(Math.sqrt(list.length * 1.1))));
  const gap = SEAT_W / (cols + 0.4);
  const rows: { n: string; head?: true }[][] = [];
  for (let i = 0; i < front.length; i += cols) rows.push(front.slice(i, i + cols).map((n) => ({ n, head: true })));
  for (let i = 0; i < rest.length; i += cols) rows.push(rest.slice(i, i + cols).map((n) => ({ n })));
  const top = 130 + gap * 0.6;
  const tables = rows.flatMap((row, y) => row.map((t, x) => ({ ...t, x: Math.round(SEAT_W / 2 + (x - (row.length - 1) / 2) * gap), y: Math.round(top + y * gap) })));
  const h = Math.min(2000, Math.max(400, Math.round(top + (rows.length - 1) * gap + gap * 0.6 + 90)));
  return { h, r: radius(gap), tables: tables.map((t) => ({ ...t, y: Math.min(t.y, h - 60) })), marks: [{ k: 'stage', x: SEAT_W / 2, y: 60 }, { k: 'door', x: SEAT_W / 2, y: h - 45 }] };
}

/** 名單和圖對不上的：圖上沒有的桌次（附人數）、還沒填桌次的人數、圖上有但名單沒人的桌 */
export function seatGaps(map: Pick<SeatMap, 'tables'>, labels: readonly SeatLabel[]): { missing: SeatLabel[]; none: number; empty: string[] } {
  const on = new Set(map.tables.map((t) => seatKey(t.n)));
  const missing = new Map<string, SeatLabel>();
  const used = new Set<string>();
  let none = 0;
  for (const l of labels) {
    if (!l.t.trim()) { none += l.n; continue; }
    const k = seatKey(l.t);
    used.add(k);
    if (on.has(k)) continue;
    const m = missing.get(k);
    if (m) m.n += l.n; else missing.set(k, { t: l.t.trim(), n: l.n });
  }
  return { missing: [...missing.values()], none, empty: map.tables.filter((t) => !used.has(seatKey(t.n))).map((t) => t.n) };
}

/** 疊在一起的桌子（一對一對） */
export function seatOverlaps(map: SeatMap): [number, number][] {
  const out: [number, number][] = [];
  map.tables.forEach((a, i) => map.tables.slice(i + 1).forEach((b, j) => { if (Math.hypot(a.x - b.x, a.y - b.y) < map.r * 1.5) out.push([i, i + 1 + j]); }));
  return out;
}

const int = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
/** 送來的座位圖對不對；不對回 null。只留認得的欄位 */
export function toSeatMap(v: unknown): SeatMap | null {
  const m = v as Partial<SeatMap> | null;
  if (!m || typeof m !== 'object' || !int(m.h, 400, 2000) || !int(m.r, 15, 90)) return null;
  if (!Array.isArray(m.tables) || m.tables.length === 0 || m.tables.length > SEAT_TABLES_MAX || !Array.isArray(m.marks) || m.marks.length > SEAT_MARKS_MAX) return null;
  const tables: SeatTable[] = [];
  for (const t of m.tables as Partial<SeatTable>[]) {
    if (!t || typeof t.n !== 'string' || !t.n.trim() || t.n.length > SEAT_NAME_MAX || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(t.n) || !int(t.x, 0, SEAT_W) || !int(t.y, 0, m.h)) return null;
    tables.push({ n: t.n.trim(), x: t.x, y: t.y, ...(t.head === true ? { head: true } : {}) });
  }
  if (new Set(tables.map((t) => seatKey(t.n))).size !== tables.length) return null;
  const marks: SeatMark[] = [];
  for (const k of m.marks as Partial<SeatMark>[]) {
    if (!k || typeof k.k !== 'string' || !Object.hasOwn(SEAT_MARKS, k.k) || !int(k.x, 0, SEAT_W) || !int(k.y, 0, m.h)) return null;
    marks.push({ k: k.k, x: k.x, y: k.y });
  }
  return { h: m.h, r: m.r, tables, marks, ...(m.bg === true ? { bg: true } : {}), ...(m.on === true ? { on: true } : {}) };
}
