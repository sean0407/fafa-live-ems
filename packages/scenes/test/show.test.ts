import { describe, expect, it } from 'vitest';
import { contrast } from '@fafa/core/color';
import { bigLines, lit, pinTo, rolling } from '../src/show';

// 立體場景共用的小工具：大字怎麼折行、字怎麼貼到場內的大螢幕上、轉動時顯示誰。

describe('LED 牆的大字怎麼折行', () => {
  it('短的一行；有空格先照空格折；中文太長從字中間折；英文字不切斷', () => {
    expect(bigLines('王小明', 240, 135, 3, 14)).toEqual(['王小明']);
    expect(bigLines('2027 春酒晚會', 240, 135, 2, 14)).toEqual(['2027', '春酒晚會']);
    expect(bigLines('年度績優表揚典禮', 240, 135, 3, 14)).toEqual(['年度績優', '表揚典禮']);
    expect(bigLines('Alexandria', 240, 135, 3, 14)).toEqual(['Alexandria']);
  });
  it('字太多、排進去會看不清楚：回 null（改用一般的字）；空白也是', () => {
    expect(bigLines('長'.repeat(100), 240, 135, 3, 14)).toBeNull();
    expect(bigLines('   ', 240, 135, 3, 14)).toBeNull();
    expect(bigLines('Montgomery-Wellington-Featherstonehaugh', 240, 135, 3, 14)).toBeNull();
  });
  it('排出來的字一個都沒少', () => {
    for (const s of ['歐陽菲菲菲菲・Alexandria', '頭獎 雙人來回機票與住宿券', '𠮷田𠮷田𠮷田𠮷田']) {
      expect(bigLines(s, 240, 135, 3, 8)!.join('').replace(/ /g, '')).toBe(s.replace(/ /g, ''));
    }
  });
});

describe('把字貼到場內的大螢幕上', () => {
  /** 照 CSS matrix3d 的算法算一個點落在哪裡 */
  const at = (css: string, x: number, y: number) => {
    const m = /matrix3d\((.*)\)/.exec(css)![1]!.split(',').map(Number);
    const w = m[3]! * x + m[7]! * y + m[15]!;
    return [(m[0]! * x + m[4]! * y + m[12]!) / w, (m[1]! * x + m[5]! * y + m[13]!) / w];
  };
  it('長方形的四個角剛好對到指定的四個點（正面、斜的都對）', () => {
    for (const to of [[[10, 20], [210, 20], [210, 130], [10, 130]], [[40, 30], [300, 60], [290, 200], [60, 180]]] as [number, number][][]) {
      const css = pinTo(960, 540, to);
      [[0, 0], [960, 0], [960, 540], [0, 540]].forEach(([x, y], i) => {
        const [px, py] = at(css, x!, y!);
        expect(px).toBeCloseTo(to[i]![0], 1);
        expect(py).toBeCloseTo(to[i]![1], 1);
      });
    }
  });
});

it('LED 牆的大字：深色的主色會調亮到看得清楚，夠亮的不動', () => {
  expect(lit('#ff3b30')).toBe('#ff3b30');
  for (let n = 0; n < 4096; n += 5) {
    const c = `#${n.toString(16).padStart(3, '0').replace(/./g, '$&$&')}`;
    expect(contrast(lit(c), '#0a0206'), c).toBeGreaterThanOrEqual(4.5);
  }
});

it('轉動時照順序輪流；伺服器沒給名字就不顯示', () => {
  expect([0, 1, 2, 3].map((i) => rolling(['甲', '乙', '丙'], i))).toEqual(['甲', '乙', '丙', '甲']);
  expect(rolling(['甲', '乙'], -1)).toBe('乙');
  expect(rolling([], 5)).toBeNull();
});
