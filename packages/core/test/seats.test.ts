import { describe, expect, it } from 'vitest';
import { seatGaps, seatKey, seatNames, seatOf, seatOverlaps, seatShort, toSeatMap, SEAT_W } from '../src/seats';
import { autoSeats } from '../src/seat-plan';

describe('座位圖', () => {
  it('同一桌的不同寫法認得出來，不同桌不會混在一起', () => {
    for (const s of ['3', '03', '第3桌', '第 3 桌', '３', '3號桌', '3 桌', '3號']) expect(seatKey(s), s).toBe('3');
    expect(seatKey('A12桌')).toBe(seatKey('ａ12'));
    expect(seatKey('主桌')).not.toBe(seatKey('1'));
    expect(seatKey('13')).not.toBe(seatKey('3'));
    expect(seatKey('桌')).toBe('桌');
    expect(['第 12 桌', '主桌', '貴賓一桌', '國際行銷部桌', 'A12'].map(seatShort)).toEqual(['12', '主桌', '貴賓一', '國際行…', 'A12']);
  });

  it('桌名先用名單上的，主桌在前、數字照大小，不夠的補上沒用過的號碼', () => {
    const labels = ['10', '2', '第2桌', '主桌', ''].map((t) => ({ t, n: 10 }));
    expect(seatNames(labels, 5)).toEqual(['主桌', '2', '10', '1', '3']);
    expect(seatNames(labels, 2)).toEqual(['主桌', '2']);
    expect(seatNames([], 3)).toEqual(['1', '2', '3']);
  });

  it('AC-SEA-01、03 填桌數就排好：從 1 桌到 200 桌都在畫面裡、不重疊；50 桌在手機上半徑至少 9 點', () => {
    for (const n of [1, 2, 3, 7, 20, 50, 80, 120, 200]) {
      const m = autoSeats(seatNames([], n));
      expect(m.tables, `${n}`).toHaveLength(n);
      expect(toSeatMap(JSON.parse(JSON.stringify(m))), `${n}`).toEqual(m);
      expect(seatOverlaps(m), `${n}`).toEqual([]);
      for (const t of m.tables) { expect(t.x - m.r).toBeGreaterThanOrEqual(0); expect(t.x + m.r).toBeLessThanOrEqual(SEAT_W); expect(t.y + m.r).toBeLessThanOrEqual(m.h); }
      expect(m.tables[0]!.head).toBe(true);
    }
    expect(autoSeats(seatNames([], 50)).r * 0.256).toBeGreaterThanOrEqual(9); // 320 寬的手機，圖寬 256
  });

  it('AC-SEA-02 對不上的列出桌名與人數；沒填桌次的另外算', () => {
    const m = autoSeats(['1', '2', '3']);
    expect(seatGaps(m, [{ t: '第1桌', n: 10 }, { t: '21', n: 4 }, { t: '第 21 桌', n: 2 }, { t: '', n: 5 }, { t: ' ', n: 1 }])).toEqual({ missing: [{ t: '21', n: 6 }], none: 6, empty: ['2', '3'] });
    expect(seatOf(m, '第 2 桌')).toBe(m.tables.findIndex((t) => t.n === '2'));
    for (const t of [null, '', ' ', '21']) expect(seatOf(m, t)).toBe(-1);
  });

  it('不對的資料不收，多的欄位拿掉', () => {
    const m = autoSeats(['1', '2']);
    const bad = (x: object) => toSeatMap({ ...m, ...x });
    for (const x of [{ h: 99 }, { r: 1.5 }, { tables: [] }, { tables: [{ n: '1', x: 1, y: 1 }, { n: '第1桌', x: 9, y: 9 }] }, { tables: [{ n: 'x'.repeat(21), x: 1, y: 1 }] }, { tables: [{ n: '1', x: -1, y: 1 }] }, { tables: [null] }, { marks: [{ k: 'constructor', x: 1, y: 1 }] }, { marks: 5 }]) expect(bad(x), JSON.stringify(x)).toBeNull();
    for (const x of [null, 5, 'x', []]) expect(toSeatMap(x)).toBeNull();
    expect(bad({ people: ['王小明'], tables: [{ n: '1', x: 1, y: 1, who: '王小明' }] })).toEqual({ ...m, tables: [{ n: '1', x: 1, y: 1 }] });
  });
});
