import { describe, expect, it } from 'vitest';
import { columns, HERO_TWO_LINES_OVER, lookRetryMs, nameUnits, nameWraps, tightWrap, optionLong, PROVIDER_LONG_OVER, WIDE_OVER } from '@fafa/ui/stage-fit';

// 舞台的字級與欄數判斷（T02b）。不需要資料庫、不需要瀏覽器。

describe('舞台：名單排幾欄', () => {
  it('5 位以內一欄、10 位以內兩欄、20 位以內四欄，再多五欄', () => {
    expect([1, 5].map(columns)).toEqual([1, 1]);
    expect([6, 10].map(columns)).toEqual([2, 2]);
    expect([11, 20].map(columns)).toEqual([4, 4]);
    expect([21, 50].map(columns)).toEqual([5, 5]);
  });

  it('超過 10 位才把票根收成一行（兩欄以內留著票根）', () => {
    expect(WIDE_OVER).toBe(10);
    expect(columns(WIDE_OVER)).toBe(2);
    expect(columns(WIDE_OVER + 1)).toBe(4);
  });
});

describe('舞台：只抽一位時名字的寬度', () => {
  it('中文一個字算一格；兩個字的姓名也當三格（不會大到頂到邊）', () => {
    expect(nameUnits('王明')).toBe(3);
    expect(nameUnits('林志強')).toBe(3);
    expect(nameUnits('歐陽志強')).toBe(4);
    expect(nameUnits('')).toBe(3);
  });

  it('英數比半個字寬（粗體），長的英文姓名會算得夠寬，字縮小而不是被截掉', () => {
    expect(nameUnits('Alexander Wang-Chen')).toBeCloseTo(13.7, 1);
    expect(nameUnits('王 A')).toBe(3);
    // 同樣字數，英文不會比中文寬
    expect(nameUnits('ABCDEFGH')).toBeLessThan(nameUnits('一二三四五六七八'));
  });

  it('一般的中文姓名（含複姓、原住民族姓名的間隔號）排一行；英文全名排兩行', () => {
    for (const name of ['林志強', '歐陽志強', '瓦歷斯・諾幹', '張簡淑芬美玲']) expect(nameUnits(name), name).toBeLessThanOrEqual(HERO_TWO_LINES_OVER);
    for (const name of ['Alexander Wang-Chen', 'Maria Garcia Lopez']) expect(nameUnits(name), name).toBeGreaterThan(HERO_TWO_LINES_OVER);
  });
});

describe('舞台：選項文字多長要縮字', () => {
  it('7 個字以內用大字；8 到 22 個字縮一級；更長再縮一級', () => {
    expect(optionLong('十五年')).toBeUndefined();
    expect(optionLong('一二三四五六七')).toBeUndefined();
    expect(optionLong('一二三四五六七八')).toBe('');
    expect(optionLong('字'.repeat(22))).toBe('');
    expect(optionLong('字'.repeat(23))).toBe('2');
    expect(optionLong('字'.repeat(40))).toBe('2');
  });
});

describe('舞台：伺服器忙的時候隔多久再問主視覺', () => {
  it('沒說就 5 秒起跳、每次加倍、最多一分鐘；伺服器有說秒數就照它的', () => {
    expect([0, 1, 2, 3, 4, 9].map((n) => lookRetryMs(n, 0, 0))).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
    expect(lookRetryMs(0, 30, 0)).toBe(30_000);
    expect(lookRetryMs(0, 600, 0)).toBe(60_000);
  });
  it('加一點隨機（最多多三成），全場的舞台不會同一刻一起問', () => {
    expect(lookRetryMs(0, 0, 1)).toBe(6_500);
    expect(lookRetryMs(0, 0, 0.5)).toBeGreaterThan(lookRetryMs(0, 0, 0));
  });
});

describe('舞台：提供者多長算長', () => {
  it('超過 18 個字就縮字（上限 60 個字，縮字後四行放得完）', () => {
    expect(PROVIDER_LONG_OVER).toBe(18);
  });
});

describe('舞台：一頁很多位時，長名字排成一、二、三行各要多寬', () => {
  it('中文可以在任何地方換行：兩行大約一半寬', () => {
    expect(nameWraps('歐陽菲菲')).toEqual([4, 2, 2]);
    expect(nameWraps('字'.repeat(21))).toEqual([21, 11, 7]);
  });
  it('英文不拆字：至少要放得下最長的那個字；連字號後面可以換行', () => {
    const [one, two, three] = nameWraps('Christopher Bartholomew Featherstonehaugh');
    expect(one).toBeGreaterThan(two);
    expect(two).toBeGreaterThan(three);
    expect(three).toBeGreaterThanOrEqual(nameWraps('Featherstonehaugh')[0]);
    expect(nameWraps('Montgomery-Wellington')[1]).toBeLessThan(nameWraps('MontgomeryzWellington')[0] * 0.65);
  });
  it('間隔號不會排在行首：跟著前一個字走', () => {
    // 兩行各 3 格：「瓦歷斯・」要 4 格放同一行，不能把「・」換到下一行開頭
    expect(nameWraps('瓦歷斯・諾幹')[1]).toBe(4);
  });
  it('空白的名字也有寬度，不會除以零', () => {
    expect(Math.min(...nameWraps(''))).toBeGreaterThan(0);
  });
});

it('兩行高的格子：照字換行排不下的長英文名改成排滿就換，短的與中文名照舊', () => {
  expect(tightWrap('林小明')).toBeNull();
  expect(tightWrap('歐陽上官諸葛司馬3號')).toBeNull();
  const name = 'Christopher Bartholomew Montgomery 47';
  const [total, two] = nameWraps(name);
  expect(tightWrap(name)).toBeLessThan(two);
  expect(tightWrap(name)! * 2).toBeGreaterThanOrEqual(total);
});
