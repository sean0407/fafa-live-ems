import { describe, expect, it } from 'vitest';
import { contrast } from '@fafa/core/color';
import { bigLines, drawKey, hallWords, introMood, introWho, lit, newcomers, pinTo, rolling, seatOrder, ticketNames, type Show, type ShowDraw } from '../src/show';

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

describe('畫在場景裡的名字', () => {
  const draw: ShowDraw = { id: 'd1', phase: 'spinning', prize: '頭獎', image: false, single: true, name: null, voided: false, live: 0, sample: ['王小明', '林志強'] };
  const show = (over: Partial<Show>): Show => ({ photo: null, font: null, view: 'standby', title: '春酒', hello: '歡迎光臨', bare: false, n: 3, total: 9, recent: ['陳美麗'], qr: false, brand: '#c8200f', draw: null, intro: null, ...over });
  it('摸彩券只印現在可以出現的人：收回待機、關掉姓名、問答時一個都不留', () => {
    expect(ticketNames(show({ view: 'welcome' }))).toEqual(['陳美麗']);
    expect(ticketNames(show({ view: 'welcome', recent: [] }))).toEqual([]);
    expect(ticketNames(show({ view: 'draw', draw }))).toEqual(['王小明', '林志強']);
    for (const view of ['standby', 'board', 'rest'] as const) expect(ticketNames(show({ view, draw })), view).toEqual([]);
    expect(ticketNames(show({ view: 'draw', draw: { ...draw, phase: 'revealed', name: '王小明' } }))).toEqual([]);
  });
  it('開場第一位報到的人也掉券；中途重開舞台時本來就有的不重演', () => {
    expect(newcomers(['王小明'], null)).toEqual([]);
    expect(newcomers(['王小明'], [])).toEqual(['王小明']);
    expect(newcomers(['丙', '乙', '甲'], ['甲'])).toEqual(['乙', '丙']);
  });
  it('多一張椅子：其他人坐的位子和順序都不變', () => {
    const a = seatOrder(300, 1800), b = seatOrder(301, 1800);
    expect([...a].sort((x, y) => x - y)).toEqual(Array.from({ length: 300 }, (_, i) => i));
    expect(b.filter((i) => i !== 300)).toEqual(a);
  });
  it('同一輪改成遮名：燈牆要重畫；沒變就不重畫', () => {
    const won = { ...draw, phase: 'revealed', name: '王小明', sample: [], live: 1 } as const;
    expect(drawKey({ ...won })).toBe(drawKey(won));
    expect(drawKey({ ...won, name: '王○明' })).not.toBe(drawKey(won));
    expect(drawKey({ ...won, voided: true })).not.toBe(drawKey(won));
    expect(drawKey({ ...draw, sample: ['王○明', '林○強'] })).not.toBe(drawKey(draw));
  });
});

describe('出場', () => {
  it('審查回歸：減少動態時宴會廳不掃燈、賓客不跳；平常表演才掃燈', () => {
    for (const kind of ['host', 'show', 'guest'] as const) expect(introMood(kind, true)).toEqual({ sweep: false, cheer: 0 });
    expect(introMood('show', false)).toEqual({ sweep: true, cheer: 4.5 });
    expect(introMood('host', false).sweep).toBe(false);
  });
  it('審查回歸：同一位改了名稱、照片晚到，不算換一位', () => {
    const at = (id: string, big: string | null) => introWho({ view: 'intro', intro: { id, kind: 'show', big } });
    expect(at('a', null)).toBe(at('a', '勁舞社'));
    expect(at('b', '勁舞社')).not.toBe(at('a', '勁舞社'));
    // 中間去抽獎再回來：要再進場
    expect(introWho({ view: 'draw', intro: null })).toBe('');
  });
});

describe('宴會廳場內那面螢幕寫什麼', () => {
  it('平常寫招呼或人數；鏡頭在正前方、或主辦自己排的畫面不寫', () => {
    const at = { view: 'welcome', bare: false, n: 12, total: 100, hello: '歡迎光臨' } as const;
    expect(hallWords(at)).toEqual(['12', '已報到，共 100 位']);
    expect(hallWords({ ...at, total: 0 })).toEqual(['歡迎光臨', '']);
    expect(hallWords({ ...at, bare: true })).toEqual(['', '']);
    expect(hallWords({ ...at, view: 'draw' })).toEqual(['', '']);
  });
});
