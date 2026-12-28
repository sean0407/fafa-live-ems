import { describe, expect, it } from 'vitest';
import { ADDON_SCOPE, ADDONS, EARLY_BIRD_END, isListed, ntd, quote, tierFor, TIERS, usableUntil, type TierKey } from '../src/index.js';

// AC-PLT-04：每個級距的邊界人數、加購、折扣組合、早鳥截止前後一分鐘。

const AFTER = Date.parse('2027-06-01T12:00:00+08:00');
const BEFORE = Date.parse('2027-01-10T12:00:00+08:00');

describe('級距', () => {
  it('價格與 spec 5.2 一致', () => {
    expect(TIERS.map((t) => [t.min, t.max, t.price])).toEqual([
      [1, 100, 34000], [101, 300, 64000], [301, 500, 94000], [501, 1000, 144000], [1001, 2000, 214000], [2001, 3000, 294000],
    ]);
    expect(ADDONS.map((a) => [a.key, a.price])).toEqual([['setup', 15000], ['remote', 30000], ['onsite', 75000]]);
  });

  it('只公開 300 人以內的價格，超過的客製洽談', () => {
    expect(TIERS.filter(isListed).map((t) => t.key)).toEqual(['t100', 't300']);
  });

  it('每個級距的邊界人數', () => {
    const cases: [number, TierKey | null][] = [
      [0, 't100'], [1, 't100'], [100, 't100'], [101, 't300'], [300, 't300'], [301, 't500'], [500, 't500'],
      [501, 't1000'], [1000, 't1000'], [1001, 't2000'], [2000, 't2000'], [2001, 't3000'], [3000, 't3000'], [3001, null], [10000, null],
    ];
    for (const [n, key] of cases) expect(tierFor(n)?.key ?? null, `${n} 人`).toBe(key);
  });
});

describe('金額', () => {
  it('沒有折扣：場次費加上加購', () => {
    expect(quote({ tier: 't300', addons: [], orgDiscount: 'none', at: AFTER })).toMatchObject({ base: 64000, discount: null, sessionFee: 64000, addonTotal: 0, total: 64000 });
    expect(quote({ tier: 't3000', addons: ['setup', 'remote', 'onsite'], orgDiscount: 'none', at: AFTER }))
      .toMatchObject({ sessionFee: 294000, addonTotal: 120000, total: 414000, addons: ['setup', 'remote', 'onsite'] });
  });

  it('早鳥 8 折只打在場次費，不含加購', () => {
    expect(quote({ tier: 't100', addons: ['remote'], orgDiscount: 'none', at: BEFORE }))
      .toMatchObject({ discount: 'early', rate: 0.8, sessionFee: 27200, addonTotal: 30000, total: 57200 });
  });

  it('早鳥看下單時間：截止前一分鐘有、截止後一分鐘沒有', () => {
    const minuteBefore = Date.parse('2027-03-31T23:59:00+08:00');
    const minuteAfter = Date.parse('2027-04-01T00:01:00+08:00');
    expect(minuteBefore).toBeLessThan(EARLY_BIRD_END);
    expect(quote({ tier: 't500', addons: [], orgDiscount: 'none', at: minuteBefore }).discount).toBe('early');
    expect(quote({ tier: 't500', addons: [], orgDiscount: 'none', at: Date.parse('2027-03-31T23:59:59.999+08:00') }).discount).toBe('early');
    expect(quote({ tier: 't500', addons: [], orgDiscount: 'none', at: EARLY_BIRD_END }).discount).toBe(null);
    expect(quote({ tier: 't500', addons: [], orgDiscount: 'none', at: minuteAfter })).toMatchObject({ discount: null, total: 94000 });
  });

  it('組織折扣：5 場 8 折、10 場 7 折', () => {
    expect(quote({ tier: 't1000', addons: [], orgDiscount: 'five', at: AFTER })).toMatchObject({ discount: 'five', sessionFee: 115200 });
    expect(quote({ tier: 't1000', addons: ['setup'], orgDiscount: 'ten', at: AFTER })).toMatchObject({ discount: 'ten', sessionFee: 100800, total: 115800 });
  });

  it('兩種折扣都符合時不疊加，取較優惠的一個', () => {
    // 早鳥 8 折 vs 10 場 7 折 → 7 折
    expect(quote({ tier: 't2000', addons: [], orgDiscount: 'ten', at: BEFORE })).toMatchObject({ discount: 'ten', rate: 0.7, sessionFee: 149800 });
    // 一樣 8 折：標示早鳥，金額一樣，不會變成 64 折
    expect(quote({ tier: 't2000', addons: [], orgDiscount: 'five', at: BEFORE })).toMatchObject({ discount: 'early', rate: 0.8, sessionFee: 171200 });
  });

  it('折後四捨五入到元', () => {
    // 所有級距 × 所有折扣都是整數元；各自檢查四捨五入的結果
    for (const t of TIERS) {
      for (const rate of [0.8, 0.7]) {
        const kind = rate === 0.8 ? 'five' : 'ten';
        expect(quote({ tier: t.key, addons: [], orgDiscount: kind, at: AFTER }).sessionFee).toBe(Math.round(t.price * rate));
      }
    }
  });

  it('不認得的加購項目不算錢；重複的只算一次', () => {
    expect(quote({ tier: 't100', addons: ['setup', 'setup', 'x' as never], orgDiscount: 'none', at: AFTER })).toMatchObject({ addons: ['setup'], addonTotal: 15000 });
  });

  it('沒有的級距丟錯', () => {
    expect(() => quote({ tier: 't9999' as TierKey, addons: [], orgDiscount: 'none', at: AFTER })).toThrow();
  });
});

describe('使用期限', () => {
  it('活動日後第 7 天結束（台北時間）', () => {
    const end = usableUntil('2027-01-22');
    expect(new Date(end).toISOString()).toBe('2027-01-29T16:00:00.000Z'); // 台北 1/30 00:00
    expect(end - 1).toBe(Date.parse('2027-01-29T23:59:59.999+08:00'));
    // 跨月
    expect(new Date(usableUntil('2027-02-25')).toISOString()).toBe('2027-03-04T16:00:00.000Z');
  });

  it('金額顯示', () => {
    expect(ntd(58800)).toBe('NT$58,800');
  });

  // 2026-12-24 定案的工作範圍寫死在這裡：官網、條款、下單頁都照它說，改之前要先問過
  it('加購各做什麼：代客設定只管活動前；遠端顧場不含匯入名單、由主辦操作；到場控台由我們操作', () => {
    expect(ADDON_SCOPE.map((r) => [r.task, r.by.setup, r.by.remote, r.by.onsite])).toEqual([
      ['匯入名單，設好獎項與題目', true, false, false],
      ['活動前彩排一次', false, '視訊', true],
      ['入席前 1 小時確認設備連線', false, '線上', '到場'],
      ['活動中待命，排除問題', false, '線上', '到場'],
      ['操作控台的人', false, '你', '我們'],
      ['散場後確認中獎清冊', false, true, true],
    ]);
  });
});
