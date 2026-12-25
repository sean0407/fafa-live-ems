import { describe, expect, it } from 'vitest';
import { breaksAtDot, columns, HERO_TWO_LINES_OVER, lookRetryMs, nameUnits, nameWraps, fitName, NAME_MIN, optionLong, PROVIDER_LONG_OVER, WIDE_OVER } from '@fafa/ui/stage-fit';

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

describe('舞台：一頁很多位時，名字的開頭永遠有畫面高度的 4%，放不下的後段才用小字（AC-DRW-04）', () => {
  // 50 位一頁：最窄的主題一格大約 15.4×3.15（畫面寬度的 1%）
  const cell = { w: 15.4, h: 3.15, max: 2.5 };
  it('NAME_MIN 是 16:9 畫面高度的 4%', () => {
    expect(NAME_MIN / 56.25).toBeGreaterThanOrEqual(0.04);
  });
  it('一般的中文名、遮名、六個字的複姓都整個照大字', () => {
    for (const name of ['林明', '王小明', '歐陽志強', '張簡淑芬', '歐陽菲菲菲菲', '林○○○君']) expect(fitName(name, cell), name).toMatchObject({ head: name, rest: '', lines: 1 });
    expect(fitName('王小明', cell).size).toBe(2.5);
  });
  it('特別長的名字：開頭六個字以上照 4%，後段接在下面，合起來一個字都沒少；不同人的後段看得到尾碼', () => {
    for (const name of ['歐陽菲菲菲菲・Alexandria Montgomery-Wellington 57', 'Christopher Bartholomew Montgomery 47', '歐陽上官諸葛司馬3號', '瓦歷斯・諾幹・家豪']) {
      const fit = fitName(name, cell);
      expect(fit.head + fit.rest, name).toBe(name);
      expect(fit.size, name).toBeGreaterThanOrEqual(NAME_MIN);
      expect(fit.restSize, name).toBeGreaterThan(0.75);
      expect(/^[A-Z]/.test(name) ? fit.head.trim() === 'Christopher' : [...fit.head].length >= 6, `${name} → ${fit.head}`).toBe(true);
    }
    expect(fitName('歐陽上官諸葛司馬3號', cell, 5.3, 3.5).head.length).toBeGreaterThanOrEqual(6);
  });
  it('後段不會只剩一個字，也不會從「・」開頭以外的地方少字', () => {
    expect(fitName('一二三四五六七八', { ...cell, w: 16 }).rest).toBe('七八');
    expect(fitName('歐陽菲菲菲菲・某某', { ...cell, w: 14 })).toMatchObject({ head: '歐陽菲菲菲菲', rest: '・某某' });
  });
  it('右邊有「已作廢」時，多出來的開頭不伸到它上面，但六個字一定留著', () => {
    expect(fitName('歐陽上官諸葛司馬8號', { ...cell, w: 16.3 }, 5.3, 3.6).head).toBe('歐陽上官諸葛');
  });
  it('有間隔號的名字排兩行時，能在間隔號後面換行就不從名字中間斷開', () => {
    expect(breaksAtDot('瓦歷斯・諾幹・淑芬', 6)).toBe(true);
    expect(breaksAtDot('瓦歷斯・諾幹・淑芬', 4)).toBe(false);
    expect(breaksAtDot('歐陽上官諸葛', 6)).toBe(false);
  });
  it('遮名、六個字以內的名字不會為了更大的字拆成兩行', () => {
    expect(fitName('歐○○○菲', { w: 19.8, h: 12, max: 4.6 })).toMatchObject({ lines: 1, rest: '' });
  });
  it('格子夠高時寧可排兩行大字；第一個英文字就放不下時才從中間斷開', () => {
    expect(fitName('歐陽上官諸葛司馬3號', { w: 18, h: 5.4, max: 3.2 })).toMatchObject({ lines: 2, rest: '' });
    const long = fitName('Featherstonehaughworthington 9', cell);
    expect(long.head.length).toBeGreaterThanOrEqual(8);
    expect(long.head + long.rest).toBe('Featherstonehaughworthington 9');
  });
});
