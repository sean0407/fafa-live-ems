import { describe, expect, it } from 'vitest';
import { SEAT_LAYOUTS, SEAT_MARK_SIZE, SEAT_W, seatNames, seatOverlaps, toSeatMap, type SeatLayout, type SeatMap } from '../src/seats';
import { addTables, autoSeats, blockCell, cellToward, closeGaps, dropAt, dropTable, hasGaps, insertAt, loosen, moveMark, moveTo, nudge, seatCells, seatSpots, setFree, setHead, setLayout, setRow, swapHeads, tidy } from '../src/seat-plan';

const KINDS = Object.keys(SEAT_LAYOUTS) as SeatLayout[];
const names = (m: SeatMap) => m.tables.map((t) => t.n);
const make = (n: number) => autoSeats(seatNames([], n));
/** 固定種子的亂數：每次測一樣的東西 */
const dice = (seed: number) => () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
function fine(m: SeatMap | null, why: string): SeatMap {
  expect(m, why).not.toBeNull();
  expect(toSeatMap(JSON.parse(JSON.stringify(m))), why).toEqual(m);
  m!.tables.forEach((a, i) => m!.tables.slice(i + 1).forEach((b) => expect(Math.hypot(a.x - b.x, a.y - b.y), `${why}：${a.n} 和 ${b.n}`).toBeGreaterThanOrEqual(m!.r * 2)));
  const r = m!.r * 1.15;
  for (const t of m!.tables) { expect(Math.min(t.x, SEAT_W - t.x), `${why} ${t.n} 左右`).toBeGreaterThanOrEqual(t.head ? r : m!.r); expect(Math.min(t.y, m!.h - t.y)).toBeGreaterThanOrEqual(r); }
  for (const k of m!.marks) for (const t of m!.tables) { const [w, h] = SEAT_MARK_SIZE[k.k]; expect(Math.hypot(Math.max(0, Math.abs(k.x - t.x) - w / 2), Math.max(0, Math.abs(k.y - t.y) - h / 2)), `${why} ${k.k} 壓到 ${t.n}`).toBeGreaterThanOrEqual(m!.r); }
  return m!;
}
const onSpots = (m: SeatMap) => { const s = new Set(seatSpots(m).map((p) => `${p.x},${p.y}`)); for (const t of m.tables) if (!t.head) expect(s.has(`${t.x},${t.y}`), t.n).toBe(true); };

describe('排桌不會亂', () => {
  it('AC-SEA-14 三種排法 × 三種走道，1～200 桌都不重疊、不出界、不壓到舞台；預設是棋盤', () => {
    for (const n of [1, 2, 6, 26, 50, 120, 200]) {
      const m = make(n);
      expect(m.plan).toMatchObject({ k: 'grid', a: 0 });
      for (const k of KINDS) for (const a of [0, 1, 2] as const) { const x = fine(setLayout(m, { k, a }), `${n} 桌 ${k} 走道 ${a}`); onSpots(x); expect(names(x)).toEqual(names(m)); }
    }
  });
  it('棋盤的短排也對到上下排的格子；交錯隔排錯開半格；扇形兩側比中間靠舞台', () => {
    const m = setRow(make(26), 1, 4)!;
    const xs = new Set(m.tables.filter((t) => !t.head).map((t) => t.x));
    expect(xs.size).toBeLessThanOrEqual(Math.max(...m.plan!.rows));
    const s = seatSpots(setLayout(make(26), { k: 'stagger' })!), row = (i: number) => s.filter((p) => p.row === i);
    expect(Math.abs((row(1)[0]!.x - row(0)[0]!.x) / (row(0)[1]!.x - row(0)[0]!.x) - 0.5)).toBeLessThan(0.03);
    const f = seatSpots(setLayout(make(26), { k: 'fan' })!).filter((p) => p.row === 0);
    expect(f[0]!.y).toBeLessThan(f[3]!.y); expect(f.at(-1)!.y).toBeLessThan(f[2]!.y);
  });
  it('AC-SEA-13 26 桌亂拖 200 次：都在格子上、不重疊、一桌都沒少；拖出去不動', () => {
    const roll = dice(7);
    for (const k of KINDS) {
      let m = setLayout(make(26), { k, a: 1 })!;
      const all = [...names(m)].sort();
      for (let i = 0; i < 200; i++) {
        const seats = seatCells(m).filter((v) => v >= 0), who = seats[Math.floor(roll() * seats.length)]!;
        const at = dropAt(m, roll() * SEAT_W, roll() * m.h);
        const next = at && (at.insert ? insertAt(m, who, at.cell) : moveTo(m, who, at.cell));
        if (next) m = next;
        onSpots(m);
      }
      fine(m, k);
      expect([...names(m)].sort()).toEqual(all);
    }
    expect(dropAt(make(26), 500, 5)).toBeNull();
  });
  it('放到另一桌上只有兩桌互換；插到中間，後面的往後推；放到空格就移過去', () => {
    const m = make(10), seats = (x: SeatMap) => names(x).slice(1);
    expect(seats(m)).toEqual(['2', '3', '4', '5', '6', '7', '8', '9', '10']);
    expect(seats(moveTo(m, 1, 4)!)).toEqual(['6', '3', '4', '5', '2', '7', '8', '9', '10']);
    expect(seats(insertAt(m, 1, 4)!)).toEqual(['3', '4', '5', '2', '6', '7', '8', '9', '10']);
    expect(seats(insertAt(m, 5, 1)!)).toEqual(['2', '6', '3', '4', '5', '7', '8', '9', '10']);
    expect(insertAt(m, 1, 1)).toBeNull();
    const hole = dropTable(m, 3)!;
    expect(hole.plan!.cells[2]).toBe('.'); expect(hasGaps(hole)).toBe(true);
    const moved = moveTo(hole, hole.tables.findIndex((t) => t.n === '10'), 2)!;
    expect(seats(moved)).toEqual(['2', '3', '10', '5', '6', '7', '8', '9']);
    expect(hasGaps(moved)).toBe(false);
    expect(hasGaps(closeGaps(hole)!)).toBe(false);
  });
  it('AC-SEA-15 改每排桌數、標不放桌子的格子：其他桌遞補，一桌都不少，順序不變', () => {
    for (const k of KINDS) {
      const m = setLayout(make(26), { k, a: 2 })!;
      let x = fine(setRow(m, 0, 3), k); expect(names(x)).toEqual(names(m)); expect(x.plan!.rows[0]).toBe(3);
      x = fine(setRow(x, 1, 9), k); expect(names(x)).toEqual(names(m));
      x = fine(blockCell(x, 4, true), k); expect(names(x)).toEqual(names(m)); expect(x.plan!.cells[4]).toBe('x');
      x = fine(setRow(x, 0, 4), k); expect(names(x)).toEqual(names(m)); expect(x.plan!.cells).toContain('x');
      const c = x.plan!.cells.indexOf('x');
      expect(moveTo(x, 1, c)).toBeNull();
      expect(closeGaps(blockCell(x, c, false)!)!.plan!.cells).not.toContain('x');
    }
    // 多出來的先補進最後一排，不會一桌一排往下掉
    expect(setRow(setRow(make(26), 0, 5)!, 0, 4)!.plan!.rows).toEqual([4, 6, 6, 6, 3]);
    expect(setRow(make(25), 3, 4)!.plan!.rows).toEqual([6, 6, 6, 4, 2]);
    expect(setRow(make(26), 0, 15)).toBeNull();
    expect(setRow(make(26), 0, 0)).toBeNull();
    // 一桌一排排到底：太多排就不讓再縮，不會擠成一團
    let y = make(60);
    for (let i = 0; i < 60; i++) { const n = setRow(y, i, 1); if (!n) break; y = fine(n, `第 ${i} 排`); }
    expect(y.tables).toHaveLength(60);
  });
  it('AC-SEA-16 換排法再換回來和原本一樣', () => {
    const m = blockCell(setRow(make(33), 1, 4)!, 2, true)!;
    expect(setLayout(setLayout(setLayout(m, { k: 'fan', a: 2 })!, { k: 'stagger' })!, { k: 'grid', a: 0 })).toEqual(m);
  });
  it('加桌、設主桌、取消主桌、主桌互換', () => {
    let m = fine(addTables(make(26), Array.from({ length: 14 }, (_, i) => `新${i}`)), '加 14 桌');
    expect(m.tables).toHaveLength(40);
    m = fine(setHead(m, 5, true), '設主桌'); expect(m.tables.filter((t) => t.head).map((t) => t.n)).toEqual(['1', '6']);
    m = fine(swapHeads(m, 0, 1), '互換'); expect(names(m).slice(0, 2)).toEqual(['6', '1']);
    m = fine(setHead(m, 0, false), '取消'); expect(names(m).at(-1)).toBe('6');
    let one = make(2); one = fine(dropTable(one, 0), '拿掉主桌'); expect(names(one)).toEqual(['2']);
    fine(addTables(dropTable(make(2), 1)!, ['9']), '只剩主桌再加');
    let vip = make(30); for (let i = 1; i < 12; i++) vip = fine(setHead(vip, i, true), `主桌 ${i + 1} 張`);
  });
  it('自由微調最多離開半格、不會疊在一起；整理對齊全部歸位；換排法時挪開的距離留著', () => {
    const neat = make(20), m = setFree(neat, true)!;
    const far = nudge(m, 3, 0, 0)!;
    expect(seatOverlaps(far)).toEqual([]);
    expect(Math.abs(far.tables[3]!.x - m.tables[3]!.x)).toBeLessThanOrEqual(m.r);
    expect(far.tables[3]).not.toEqual(m.tables[3]);
    expect(tidy(far)!.tables).toEqual(neat.tables);
    expect(setFree(far, false)).toEqual(neat);
    const aisle = setLayout(far, { a: 1 })!, plain = setLayout(m, { a: 1 })!;
    expect(aisle.tables[3]).not.toEqual(plain.tables[3]); expect(aisle.tables[4]).toEqual(plain.tables[4]);
    expect(nudge(neat, 3, 0, 0)).toBeNull();
  });
  it('整理對齊：墊著平面圖亂擺的，認出一排一排變成棋盤', () => {
    const roll = dice(3), m = loosen(make(26));
    const messy: SeatMap = { ...m, bg: true, tables: m.tables.map((t) => ({ ...t, x: Math.round(t.x + (roll() - 0.5) * m.r), y: Math.round(t.y + (roll() - 0.5) * m.r * 0.6) })) };
    const t = fine(tidy(messy), '整理');
    expect(names(t)).toEqual(names(m)); expect(t.bg).toBeUndefined(); expect(t.plan!.k).toBe('grid');
    // 完全沒有章法的也排得出來
    const wild = fine(tidy({ ...m, h: 2000, tables: m.tables.map((x) => ({ ...x, x: Math.round(roll() * SEAT_W), y: Math.round(roll() * 2000) })) }), '亂放');
    expect(wild.tables).toHaveLength(26);
  });
  it('舞台、入口只在上下兩條，不互相蓋住', () => {
    let m = make(20);
    m = { ...m, marks: [...m.marks, { k: 'wc', x: 500, y: m.h - 45 }] };
    const door = moveMark(m, 2, 500, m.h - 40);
    fine(door, '廁所');
    expect(door.marks[2]).toMatchObject({ x: 500 }); expect(Math.abs(door.marks[1]!.x - 500)).toBeGreaterThanOrEqual(150);
    expect(moveMark(m, 1, 100, m.h * 0.4).marks[1]!.y).toBe(60);
  });
  it('方向鍵找得到隔壁那一格，跳過不放的', () => {
    const m = blockCell(make(26), 1, true)!;
    expect(cellToward(m, 0, 1, 0)).toBe(2); expect(cellToward(m, 0, -1, 0)).toBe(-1);
    expect(cellToward(m, 0, 0, 1)).toBe(m.plan!.rows[0]); expect(cellToward(m, 0, 0, -1)).toBe(-1);
  });
  it('改一排的桌數：別排刻意留的空格不動，前面幾排也不動', () => {
    const base = make(26), w = base.plan!.rows[0]!, last = base.plan!.cells.length;
    // 第一排拿掉一桌留空，再改第三排
    const hole = fine(moveTo({ ...base }, seatCells(base)[1]!, last) ?? dropTable(base, seatCells(base)[1]!), '留空');
    expect(hole.plan!.cells[1]).toBe('.');
    for (const n of [w - 1, w - 2]) {
      const m = fine(setRow(hole, 2, n), `第三排 ${n}`);
      expect(m.plan!.cells.slice(0, w * 2)).toBe(hole.plan!.cells.slice(0, w * 2));
      expect(names(m)).toEqual(names(hole));
    }
  });
  it('每一桌都叫 VIP 也排得出來', () => {
    for (const n of [70, 100, 200]) { const m = fine(autoSeats(Array.from({ length: n }, (_, i) => `VIP ${i + 1}`)), `${n} 桌`); expect(m.tables).toHaveLength(n); }
  });
  it('自由微調：相鄰兩桌各往對方挪到底也不疊', () => {
    for (const n of [6, 26, 100, 200]) for (const k of KINDS) {
      let m = setFree(setLayout(make(n), { k })!, true)!;
      const at = seatCells(m), a = at[0]!, b = at[1]!;
      for (const [t, dx] of [[a, 1], [b, -1]] as const) m = nudge(m, t, m.tables[t]!.x + dx * 500, m.tables[t]!.y) ?? m;
      expect(seatOverlaps(m), `${n} ${k}`).toEqual([]);
    }
  });
  it('排法寫錯的不收', () => {
    const m = make(6), bad = (plan: unknown) => toSeatMap({ ...m, plan });
    for (const p of [null, 5, { ...m.plan, k: 'x' }, { ...m.plan, a: 3 }, { ...m.plan, rows: [99] }, { ...m.plan, cells: 't' }, { ...m.plan, cells: m.plan!.cells.replace('t', '.') }, { ...m.plan, cells: m.plan!.cells.replace('t', '王') }]) expect(bad(p), JSON.stringify(p)).toBeNull();
    expect(bad({ ...m.plan, who: '王小明' })).toEqual(m);
  });
});
