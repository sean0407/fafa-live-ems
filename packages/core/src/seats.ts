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
  /** 排法：有的話，桌子都在格子上（座標照它算出來）；沒有就是墊著平面圖自己擺的 */ plan?: SeatPlan;
  /** 用上傳的座位圖墊在下面 */ bg?: true;
  /** 大螢幕歡迎：一般與主桌各播幾秒，off 是不播；沒寫是 5 秒與 12 秒 */ show?: { s: number; h: number; off?: true };
  /** 排好了，給賓客看 */ on?: true;
}
/** 棋盤：直橫對齊；交錯：隔排錯半格；扇形：兩側往舞台靠 */
export const SEAT_LAYOUTS = { grid: '棋盤', stagger: '交錯', fan: '扇形' } as const;
export type SeatLayout = keyof typeof SEAT_LAYOUTS;
export const SEAT_AISLES = ['無', '中間', '左右'] as const;
/** 一排最多幾格、最多幾排：再多桌子會小到看不清楚 */
export const SEAT_COLS_MAX = 14;
export const SEAT_ROWS_MAX = 40;
export interface SeatPlan {
  k: SeatLayout; /** 走道：0 無、1 中間、2 左右 */ a: 0 | 1 | 2;
  /** 每一排幾格（主桌另外排在最前面，不算在內） */ rows: number[];
  /** 每一格一個字，照排接著寫：t 有桌子、. 空著、x 這格不放。第幾個 t 就是第幾張一般桌（照 tables 的順序） */ cells: string;
  /** 自由微調：桌子可以離開格子一點點 */ free?: true;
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
export const isHead = (n: string) => /主桌|貴賓|vip/i.test(n.normalize('NFKC'));

/** 名單上的桌次排成一份桌名：主桌在前，再照數字、文字；同一桌的不同寫法算一個。不夠 total 桌的補上數字。 */
export function seatNames(labels: readonly SeatLabel[], total: number): string[] {
  const seen = new Map<string, string>();
  for (const { t } of labels) if (t.trim() && !seen.has(seatKey(t))) seen.set(seatKey(t), t.trim());
  const names = [...seen.values()].sort((a, b) => Number(isHead(b)) - Number(isHead(a)) || seatKey(a).localeCompare(seatKey(b), 'zh-Hant', { numeric: true }));
  for (let i = 1; names.length < total; i++) if (!seen.has(String(i))) names.push(String(i));
  return names.slice(0, Math.max(0, total));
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

function toPlan(v: unknown, seats: number): SeatPlan | null {
  const p = v as Partial<SeatPlan> | null;
  if (!p || typeof p !== 'object' || typeof p.k !== 'string' || !Object.hasOwn(SEAT_LAYOUTS, p.k) || !int(p.a, 0, 2) || !Array.isArray(p.rows) || p.rows.length > SEAT_ROWS_MAX || !p.rows.every((n) => int(n, 1, SEAT_COLS_MAX))) return null;
  if (typeof p.cells !== 'string' || !/^[t.x]*$/.test(p.cells) || p.cells.length !== p.rows.reduce((a, b) => a + b, 0) || p.cells.split('t').length - 1 !== seats) return null;
  return { k: p.k, a: p.a as 0 | 1 | 2, rows: [...p.rows], cells: p.cells, ...(p.free === true ? { free: true } : {}) };
}
const int = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
/** 給賓客手機與報到站的那一份：只有畫圖要用的 */
export function guestSeats(v: unknown): SeatMap | null {
  const m = toSeatMap(v);
  if (!m) return null;
  const { plan: _, show: __, on: ___, ...rest } = m;
  return rest;
}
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
  // 墊著平面圖的是自己擺的，沒有排法
  const plan = m.plan === undefined || m.bg === true ? undefined : toPlan(m.plan, tables.filter((t) => !t.head).length);
  if (plan === null) return null;
  const show = m.show;
  if (show !== undefined && (!show || typeof show !== 'object' || !int(show.s, 3, 20) || !int(show.h, 3, 60))) return null;
  return { h: m.h, r: m.r, tables, marks, ...(show ? { show: { s: show.s, h: show.h, ...(show.off === true ? { off: true as const } : {}) } } : {}), ...(plan ? { plan } : {}), ...(m.bg === true ? { bg: true } : {}), ...(m.on === true ? { on: true } : {}) };
}

/** 大螢幕寫的桌次：只有數字的補上「第 N 桌」，自己取名的（主桌、第 12 桌靠舞台）照名單 */
export const tableText = (t: string): string => (/^\d+$/.test(t.trim()) ? `第 ${t.trim()} 桌` : t.trim());
