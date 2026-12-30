import { isHead, SEAT_COLS_MAX, SEAT_MARK_SIZE, SEAT_ROWS_MAX, SEAT_TABLES_MAX, SEAT_W, type SeatMap, type SeatMark, type SeatMarkKind, type SeatPlan, type SeatTable } from './seats.js';

/**
 * 排桌不會亂（AC-SEA-13～17）：設定者決定排法、每排幾桌、誰在哪一格，座標都由這裡算。
 * 所有動作都回傳一份新的座位圖；做不到（排不下）就回 null，原本的不動。
 */
export interface SeatSpot { x: number; y: number; /** 第幾排（從 0） */ row: number }
type Drawn = SeatMap & { plan: SeatPlan };
const sum = (a: readonly number[]) => a.reduce((n, v) => n + v, 0);
const seatsOf = (m: Pick<SeatMap, 'tables'>) => m.tables.filter((t) => !t.head);
/** 半徑照桌與桌的距離算；太小在手機上看不清楚，太大會碰在一起 */
const radius = (gap: number) => Math.round(Math.min(70, Math.max(20, gap * 0.4)));
/** 桌與桌再近，圓圈就碰在一起了 */
const GAP_MIN = 46;
const TOP = 130, BOTTOM = 90, H_MAX = 2000, H_MIN = 400;

function frame(heads: number, plan: SeatPlan) {
  const cols = Math.max(3, ...plan.rows);
  const gap = SEAT_W / (cols + [0, 0.8, 1.2][plan.a]! + (plan.k === 'stagger' ? 0.5 : 0) + 0.4);
  const lift = plan.k === 'fan' ? 0.9 : 0;
  // 主桌大一點，和前後左右多留一些
  const per = Math.max(1, Math.floor((SEAT_W / gap - 0.4) / 1.1)), front = Math.ceil(heads / per);
  const lines = front + plan.rows.length, tall = Math.max(0, lines - 1) + lift + 1.2;
  const dy = Math.min(gap, (H_MAX - TOP - BOTTOM) / tall);
  if (dy < GAP_MIN || gap < GAP_MIN) return null;
  return { cols, gap, dy, lift, per, front, h: Math.max(H_MIN, Math.min(H_MAX, Math.round(TOP + tall * dy + BOTTOM))), r: radius(Math.min(gap, dy)), top: TOP + 0.6 * dy };
}
type Frame = NonNullable<ReturnType<typeof frame>>;

function cellsOf(f: Frame, plan: SeatPlan): SeatSpot[] {
  return plan.rows.flatMap((n, row) => Array.from({ length: n }, (_, j) => {
    // 棋盤：短的那一排也對到上下排的格子；其他排法置中
    const at = j + 0.5 + (plan.k === 'grid' ? Math.floor((f.cols - n) / 2) : (f.cols - n) / 2);
    let x = at - f.cols / 2 + (plan.k === 'stagger' ? (row % 2 ? 0.25 : -0.25) : 0);
    if (plan.a === 1) x += at < f.cols / 2 ? -0.4 : at > f.cols / 2 ? 0.4 : 0;
    if (plan.a === 2) x += at < f.cols / 4 ? -0.6 : at > f.cols * 0.75 ? 0.6 : 0;
    const q = x / (f.cols / 2);
    return { row, x: Math.round(SEAT_W / 2 + x * f.gap), y: Math.round(f.top + (f.front + row + f.lift * Math.max(0, 1 - q * q)) * f.dy) };
  }));
}

/** 舞台、入口這些只放在最上面或最下面那一條，不和桌子混在一起；同一條上不互相蓋住 */
function band(marks: readonly SeatMark[], h: number, was: number): SeatMark[] {
  const out: SeatMark[] = [];
  const clash = (k: SeatMarkKind, x: number, y: number) => out.some((m) => m.y === y && Math.abs(m.x - x) < (SEAT_MARK_SIZE[m.k][0] + SEAT_MARK_SIZE[k][0]) / 2 + 6);
  for (const m of marks) {
    const w = SEAT_MARK_SIZE[m.k][0] / 2, bands = m.y < was / 2 ? [60, h - 45] : [h - 45, 60];
    let put: SeatMark | null = null;
    for (const y of bands) {
      const xs = Array.from({ length: 101 }, (_, i) => i * 10).filter((x) => x >= w && x <= SEAT_W - w && !clash(m.k, x, y)).sort((a, b) => Math.abs(a - m.x) - Math.abs(b - m.x));
      if (xs[0] !== undefined) { put = { k: m.k, x: xs[0], y }; break; }
    }
    out.push(put ?? { k: m.k, x: Math.round(Math.min(SEAT_W - w, Math.max(w, m.x))), y: bands[0]! });
  }
  return out;
}

/** 照排法算出每一桌的位置（全部歸位）。排不下回 null。 */
function settle(map: SeatMap, plan: SeatPlan): Drawn | null {
  if (plan.rows.length > SEAT_ROWS_MAX || plan.rows.some((n) => n < 1 || n > SEAT_COLS_MAX)) return null;
  const heads = map.tables.filter((t) => t.head), rest = seatsOf(map);
  const f = frame(heads.length, plan);
  if (!f) return null;
  const spots = cellsOf(f, plan).filter((_, i) => plan.cells[i] === 't');
  if (spots.length !== rest.length) return null;
  const front = heads.map((t, i): SeatTable => {
    const line = Math.floor(i / f.per), n = Math.min(f.per, heads.length - line * f.per);
    return { n: t.n, head: true, x: Math.round(SEAT_W / 2 + ((i % f.per) - (n - 1) / 2) * f.gap * 1.1), y: Math.round(f.top + line * f.dy) };
  });
  const { bg: _, ...keep } = map;
  return { ...keep, h: f.h, r: f.r, plan, tables: [...front, ...rest.map((t, i) => ({ n: t.n, x: spots[i]!.x, y: spots[i]!.y }))], marks: band(map.marks, f.h, map.h) };
}

/** 每一格的位置；沒有排法就是空的 */
export function seatSpots(map: SeatMap): SeatSpot[] {
  if (!map.plan) return [];
  const f = frame(map.tables.length - seatsOf(map).length, map.plan);
  return f ? cellsOf(f, map.plan) : [];
}
/** 全部歸位之後的樣子（自由微調時拿來比） */
const neat = (map: SeatMap) => (map.plan ? settle(map, map.plan) : null);
const near = (v: number, at: number, most: number) => Math.round(Math.min(at + most, Math.max(at - most, v)));
/** 自由微調：最多離開原位這麼遠；相鄰兩桌各往對方挪到底也不會疊到 */
const slack = (r: number) => Math.floor(r * 0.4);

/** 換成新的排法；自由微調過的，挪開的距離留著 */
function next(map: SeatMap, plan: SeatPlan, tables = map.tables): Drawn | null {
  const base = settle({ ...map, tables }, plan);
  const was = plan.free && map.plan?.free ? neat(map) : null;
  if (!base || !was) return base;
  const off = new Map(map.tables.map((t) => { const w = was.tables.find((o) => o.n === t.n)!; return [t.n, [t.x - w.x, t.y - w.y] as const]; }));
  return { ...base, tables: base.tables.map((t) => { const o = off.get(t.n); return o ? { ...t, x: near(t.x + o[0], t.x, slack(base.r)), y: near(t.y + o[1], t.y, slack(base.r)) } : t; }) };
}

/** 每一格是哪一張桌子（tables 的第幾個）；空著或不放是 -1 */
export function seatCells(map: SeatMap): number[] {
  const ids = map.tables.flatMap((t, i) => (t.head ? [] : [i]));
  let k = 0;
  return [...(map.plan?.cells ?? '')].map((c) => (c === 't' ? ids[k++]! : -1));
}
/** 從「每一格是哪一張」寫回桌子的順序與格子 */
function write(map: SeatMap, at: readonly number[], x = new Set([...map.plan!.cells].flatMap((c, i) => (c === 'x' ? [i] : [])))): Drawn | null {
  const heads = map.tables.filter((t) => t.head), rest = at.filter((i) => i >= 0).map((i) => map.tables[i]!);
  return next(map, trim({ ...map.plan!, cells: at.map((i, c) => (i >= 0 ? 't' : x.has(c) ? 'x' : '.')).join('') }), [...heads, ...rest]);
}
/** 最後面整排都沒有桌子的拿掉 */
function trim(plan: SeatPlan): SeatPlan {
  const rows = [...plan.rows]; let cells = plan.cells;
  while (rows.length && !cells.slice(-rows[rows.length - 1]!).includes('t')) cells = cells.slice(0, cells.length - rows.pop()!);
  return { ...plan, rows, cells };
}
/** 桌子照順序一格一格放，跳過不放的格子；不夠就先加長最後一排，再往後開新的一排。fixed 是剛指定桌數的那一排，不加長；keep 是中間留的空格不補 */
function pour(count: number, rows: number[], cells: string, fixed = -1, keep = false): Pick<SeatPlan, 'rows' | 'cells'> {
  let left = count, out = '';
  const end = keep ? cells.lastIndexOf('t') : -1;
  for (const [i, c] of [...cells].entries()) { if (c === 'x') out += 'x'; else if (left > 0 && (c === 't' || i > end)) { out += 't'; left--; } else out += '.'; }
  const more = [...rows], wide = Math.max(3, ...rows);
  const last = more.length - 1;
  if (left > 0 && last >= 0 && last !== fixed) { const n = Math.min(left, wide - more[last]!); more[last]! += n; out += 't'.repeat(n); left -= n; }
  while (left > 0) { const n = Math.min(left, wide); more.push(n); out += 't'.repeat(n); left -= n; }
  return { rows: more, cells: out };
}

/** 自動排好：舞台在上面正中，主桌一排在前，其他照棋盤一排一排往後，入口在最下面。 */
export function autoSeats(names: readonly string[]): SeatMap {
  const list = names.slice(0, SEAT_TABLES_MAX);
  const heads = list.filter(isHead);
  // 沒有叫主桌的：第一桌當主桌
  return seatsWith(list, heads.length ? heads : list.slice(0, 1))
    // 叫主桌、VIP 的多到前面排不下：前幾桌當主桌，其他照一般的排
    ?? seatsWith(list, heads.slice(0, 5)) ?? seatsWith(list, heads.slice(0, 1))!;
}
function seatsWith(list: readonly string[], front: readonly string[]): SeatMap | null {
  const rest = list.filter((n) => !front.includes(n));
  const wide = Math.min(SEAT_COLS_MAX, Math.max(3, Math.ceil(Math.sqrt(list.length * 1.1))));
  const tables: SeatTable[] = [...front.map((n) => ({ n, x: 0, y: 0, head: true as const })), ...rest.map((n) => ({ n, x: 0, y: 0 }))];
  const rows = Array.from({ length: Math.ceil(rest.length / wide) }, (_, i) => Math.min(wide, rest.length - i * wide));
  return settle({ h: 1000, r: 20, tables, marks: [{ k: 'stage', x: SEAT_W / 2, y: 0 }, { k: 'door', x: SEAT_W / 2, y: 999 }] }, { k: 'grid', a: 0, rows, cells: 't'.repeat(rest.length) });
}

/** 換排法、走道，或開關自由微調；桌子的前後順序不變 */
export const setLayout = (map: SeatMap, patch: Partial<Pick<SeatPlan, 'k' | 'a'>>): SeatMap | null => (map.plan ? next(map, { ...map.plan, ...patch }) : null);
export function setFree(map: SeatMap, on: boolean): SeatMap | null {
  if (!map.plan) return null;
  const { free: _, ...plan } = map.plan;
  return on ? { ...map, plan: { ...plan, free: true } } : settle(map, plan);
}
/** 整理對齊：有排法的全部歸位；自己擺的照現在的位置認出一排一排，變成棋盤 */
export function tidy(map: SeatMap): SeatMap | null {
  if (map.plan) return settle(map, map.plan);
  const lines: SeatTable[][] = [];
  for (const t of seatsOf(map).sort((a, b) => a.y - b.y)) {
    const line = lines[lines.length - 1];
    if (line && t.y - line[0]!.y <= map.r * 1.3 && line.length < SEAT_COLS_MAX) line.push(t); else lines.push([t]);
  }
  for (const l of lines) l.sort((a, b) => a.x - b.x);
  const tables = [...map.tables.filter((t) => t.head).sort((a, b) => a.x - b.x), ...lines.flat()];
  const count = lines.flat().length;
  const plan = (rows: number[]): SeatPlan => ({ k: 'grid', a: 0, rows, cells: 't'.repeat(count) });
  // 擺得太散、排數太多：改用自動算的每排桌數
  const wide = Math.min(SEAT_COLS_MAX, Math.max(3, Math.ceil(Math.sqrt(count * 1.1))));
  return settle({ ...map, tables }, plan(lines.map((l) => l.length))) ?? settle({ ...map, tables }, plan(Array.from({ length: Math.ceil(count / wide) }, (_, i) => Math.min(wide, count - i * wide))));
}
/** 平面圖墊底：離開格子，自己擺 */
export function loosen(map: SeatMap): SeatMap { const { plan: _, ...rest } = map; return rest; }

/** 改某一排的格數；後面的桌子依序遞補 */
export function setRow(map: SeatMap, row: number, n: number): SeatMap | null {
  const p = map.plan;
  if (!p || p.rows[row] === undefined || n < 1 || n > SEAT_COLS_MAX) return null;
  const from = sum(p.rows.slice(0, row)), had = p.rows[row]!;
  // 前面幾排與刻意留的空格都不動：加寬的格子由後面的桌子依序遞補，縮短時多出來的接到最後面
  const mine = p.cells.slice(from, from + had).padEnd(n, 't').slice(0, n);
  const rows = p.rows.map((v, i) => (i === row ? n : v));
  const out = trim({ ...p, ...pour(seatsOf(map).length, rows, p.cells.slice(0, from) + mine + p.cells.slice(from + had), row, true) });
  // 後面因為遞補空出來的收掉，最後一排才會置中；自己加寬的那一排不收
  const last = out.rows.length - 1;
  if (last > row) { const extra = /\.*$/.exec(out.cells)![0].length; out.rows[last]! -= extra; out.cells = out.cells.slice(0, out.cells.length - extra); }
  return next(map, out);
}
/** 把空格補滿：後面的桌子往前遞補 */
export function closeGaps(map: SeatMap): SeatMap | null {
  return map.plan ? next(map, trim({ ...map.plan, ...pour(seatsOf(map).length, map.plan.rows, map.plan.cells) })) : null;
}
/** 中間有沒有空著的格子（最後一桌後面的不算） */
export const hasGaps = (map: SeatMap): boolean => /\..*t/.test(map.plan?.cells ?? '');

/** 桌子移到某一格：那格有桌子就互換，空著就移過去；不放的格子不動 */
export function moveTo(map: SeatMap, table: number, cell: number): SeatMap | null {
  const at = seatCells(map), from = at.indexOf(table);
  if (from < 0 || at[cell] === undefined || cell === from || map.plan!.cells[cell] === 'x') return null;
  [at[from], at[cell]] = [at[cell]!, table];
  return write(map, at);
}
/** 插到某一格前面（cell 等於格數就是最後面）；中間的依序往後推，空著和不放的格子留在原處 */
export function insertAt(map: SeatMap, table: number, cell: number): SeatMap | null {
  const at = seatCells(map), from = at.indexOf(table);
  if (from < 0) return null;
  const order = at.filter((i) => i >= 0 && i !== table);
  order.splice(at.slice(0, cell).filter((i) => i >= 0 && i !== table).length, 0, table);
  let k = 0;
  const out = at.map((i) => (i >= 0 ? order[k++]! : -1));
  return out.every((v, i) => v === at[i]) ? null : write(map, out);
}
/** 這格不放／可以放。原本有桌子的，後面的依序往後推一格 */
export function blockCell(map: SeatMap, cell: number, on: boolean): SeatMap | null {
  const p = map.plan, was = p?.cells[cell];
  if (!p || !was || (was === 'x') === on) return null;
  const cells = [...p.cells], rows = [...p.rows];
  cells[cell] = on ? 'x' : '.';
  if (was === 't') {
    const free = cells.indexOf('.', cell), wide = Math.max(3, ...rows);
    if (free >= 0) cells[free] = 't';
    else if (rows[rows.length - 1]! < wide) { rows[rows.length - 1]!++; cells.push('t'); }
    else { rows.push(1); cells.push('t'); }
  }
  return next(map, trim({ ...p, rows, cells: cells.join('') }));
}
/** 加幾桌：接在最後一桌後面 */
export function addTables(map: SeatMap, names: readonly string[]): SeatMap | null {
  if (!map.plan || map.tables.length + names.length > SEAT_TABLES_MAX) return null;
  const rows = [...map.plan.rows], wide = Math.max(3, Math.min(SEAT_COLS_MAX, Math.ceil(Math.sqrt((map.tables.length + names.length) * 1.1))), ...rows);
  let cells = map.plan.cells;
  for (let i = 0; i < names.length; i++) {
    const free = cells.indexOf('.', cells.lastIndexOf('t') + 1);
    if (free >= 0) cells = `${cells.slice(0, free)}t${cells.slice(free + 1)}`;
    else { if (rows.length && rows[rows.length - 1]! < wide) rows[rows.length - 1]!++; else rows.push(1); cells += 't'; }
  }
  return next(map, { ...map.plan, rows, cells }, [...map.tables, ...names.map((n) => ({ n, x: 0, y: 0 }))]);
}
/** 拿掉一桌：那格空著，其他桌不動 */
export function dropTable(map: SeatMap, table: number): SeatMap | null {
  if (!map.plan || map.tables.length < 2) return null;
  if (map.tables[table]?.head) return next(map, map.plan, map.tables.filter((_, i) => i !== table));
  return write(map, seatCells(map).map((i) => (i === table ? -1 : i)));
}
/** 設成主桌就移到最前面那一排；取消就接在最後 */
export function setHead(map: SeatMap, table: number, on: boolean): SeatMap | null {
  const t = map.tables[table];
  if (!map.plan || !t || !!t.head === on) return null;
  if (!on) { const rest = map.tables.filter((_, i) => i !== table); return addTables({ ...map, tables: rest }, [t.n]); }
  const cells = seatCells(map).map((i, c) => (i === table ? '.' : map.plan!.cells[c]!)).join('');
  const heads = map.tables.filter((o) => o.head);
  return next(map, trim({ ...map.plan, cells }), [...heads, { ...t, head: true }, ...map.tables.filter((o, i) => !o.head && i !== table)]);
}
/** 主桌之間換順序 */
export function swapHeads(map: SeatMap, a: number, b: number): SeatMap | null {
  const x = map.tables[a], y = map.tables[b];
  if (!map.plan || a === b || !x?.head || !y?.head) return null;
  return next(map, map.plan, map.tables.map((t, i) => (i === a ? y : i === b ? x : t)));
}
/** 自由微調時挪一張桌子：最多離開原位半格 */
export function nudge(map: SeatMap, table: number, x: number, y: number): SeatMap | null {
  const at = map.plan?.free ? neat(map)?.tables[table] : null;
  return at ? { ...map, tables: map.tables.map((t, i) => (i === table ? { ...t, x: near(x, at.x, slack(map.r)), y: near(y, at.y, slack(map.r)) } : t)) } : null;
}
/** 舞台、入口移到別處：上面或下面那一條 */
export function moveMark(map: SeatMap, mark: number, x: number, y: number): SeatMap {
  const first = { ...map.marks[mark]!, x, y };
  const [moved, ...rest] = band([first, ...map.marks.filter((_, i) => i !== mark)], map.h, map.h);
  let k = 0;
  return { ...map, marks: map.marks.map((_, i) => (i === mark ? moved! : rest[k++]!)) };
}
/** 方向鍵：那個方向最近的一格；沒有是 -1 */
export function cellToward(map: SeatMap, from: number, dx: number, dy: number): number {
  const spots = seatSpots(map), a = spots[from];
  let best = -1, least = Infinity;
  if (a) spots.forEach((s, i) => {
    if (map.plan!.cells[i] === 'x' || (dy ? (s.row - a.row) * dy <= 0 : s.row !== a.row || (s.x - a.x) * dx <= 0)) return;
    const d = dy ? Math.abs(s.row - a.row) * SEAT_W + Math.abs(s.x - a.x) : Math.abs(s.x - a.x);
    if (d < least) { least = d; best = i; }
  });
  return best;
}
/** 放手的地方是哪一格上面（互換或移過去），還是哪兩格中間（插進去） */
export interface SeatDrop { cell: number; insert: boolean; /** 提示畫在哪裡 */ x: number; y: number }
export function dropAt(map: SeatMap, x: number, y: number): SeatDrop | null {
  const spots = seatSpots(map);
  if (!spots.length) return null;
  const by = (s: SeatSpot) => Math.hypot(s.x - x, s.y - y);
  let cell = 0;
  spots.forEach((s, i) => { if (by(s) < by(spots[cell]!)) cell = i; });
  const s = spots[cell]!, on = { cell, insert: false, x: s.x, y: s.y };
  if (by(s) <= map.r * 0.95) return on;
  // 離得太遠（舞台上、會場外）：不動
  if (Math.abs(s.y - y) > map.r * 1.6 || Math.abs(s.x - x) > map.r * 3) return null;
  return Math.abs(s.y - y) > map.r * 1.1 ? on : { cell: x > s.x ? cell + 1 : cell, insert: true, x: Math.round(s.x + Math.sign(x - s.x) * map.r * 1.25), y: s.y };
}
