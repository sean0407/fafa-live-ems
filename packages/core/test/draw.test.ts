import { describe, expect, it } from 'vitest';
import { DEFAULT_RULES, isEligible, parseRules, pickWinners, poolFingerprint, secureRandom, uniformInt, type DrawCandidate, type RandomBytes } from '../src/draw';

/** 照順序吐出指定的位元組；用完就丟例外（代表這一串亂數被拒絕、需要更多）。 */
class Exhausted extends Error {}
function scripted(bytes: number[]): RandomBytes {
  let i = 0;
  return (n) => {
    if (i + n > bytes.length) throw new Exhausted();
    const out = Uint8Array.from(bytes.slice(i, i + n));
    i += n;
    return out;
  };
}

describe('不偏差的抽選（AC-DRW-01）', () => {
  it('窮舉：亂數來源的 256 種輸出全部跑一遍，1 到 256 人的每一種獎池大小，每個號碼被選到的次數完全相同', () => {
    for (let n = 1; n <= 256; n++) {
      const hits = new Array<number>(n).fill(0);
      let rejected = 0;
      for (let b = 0; b < 256; b++) {
        try { hits[uniformInt(n, scripted([b]))]! += 1; } catch (e) { if (!(e instanceof Exhausted)) throw e; rejected += 1; }
      }
      const expected = Math.floor(256 / n);
      expect(hits.every((h) => h === expected), `n=${n}`).toBe(true);
      // 被丟掉重取的，正好是會造成偏差的那一段
      expect(rejected).toBe(n === 1 ? 256 - 256 : 256 % n);
    }
  });

  it('窮舉會抓到取餘數的偏差：直接取餘數的寫法過不了同一個檢查', () => {
    const naive = (n: number, b: number) => b % n;
    const hits = new Array<number>(6).fill(0);
    for (let b = 0; b < 256; b++) hits[naive(6, b)]! += 1;
    expect(new Set(hits).size).toBeGreaterThan(1);
  });

  it('窮舉（兩個位元組）：257 到 300 人、以及 1000、4096、65535、65536 人，每個號碼次數完全相同', () => {
    for (const n of [...Array.from({ length: 44 }, (_, i) => 257 + i), 1000, 4096, 65535, 65536]) {
      const hits = new Uint32Array(n);
      for (let v = 0; v < 65536; v++) {
        try { hits[uniformInt(n, scripted([v >> 8, v & 255]))]! += 1; } catch (e) { if (!(e instanceof Exhausted)) throw e; }
      }
      const expected = Math.floor(65536 / n);
      expect(hits.every((h) => h === expected), `n=${n}`).toBe(true);
    }
  });

  it('窮舉：5 人抽 2 位，所有亂數序列跑一遍，20 種「第一位、第二位」的結果次數完全相同；每個人中獎的次數也相同', () => {
    const pool = ['a', 'b', 'c', 'd', 'e'];
    const outcomes = new Map<string, number>();
    const wins = new Map<string, number>();
    for (let x = 0; x < 256; x++) for (let y = 0; y < 256; y++) {
      let got: string[];
      try { got = pickWinners(pool, 2, scripted([x, y])); } catch (e) { if (!(e instanceof Exhausted)) throw e; continue; }
      outcomes.set(got.join(), (outcomes.get(got.join()) ?? 0) + 1);
      for (const w of got) wins.set(w, (wins.get(w) ?? 0) + 1);
    }
    expect(outcomes.size).toBe(20);
    expect(new Set(outcomes.values()).size).toBe(1);
    expect(wins.size).toBe(5);
    expect(new Set(wins.values()).size).toBe(1);
  });

  it('窮舉：3 人全部抽完，6 種排列次數完全相同', () => {
    const outcomes = new Map<string, number>();
    for (let x = 0; x < 256; x++) for (let y = 0; y < 256; y++) {
      let got: number[];
      try { got = pickWinners([1, 2, 3], 3, scripted([x, y])); } catch (e) { if (!(e instanceof Exhausted)) throw e; continue; }
      outcomes.set(got.join(), (outcomes.get(got.join()) ?? 0) + 1);
    }
    expect(outcomes.size).toBe(6);
    expect(new Set(outcomes.values()).size).toBe(1);
  });

  it('真亂數抽樣：1,000 人的獎池抽 100,000 次，每個人被抽中的次數通過均勻性檢定（卡方，p > 0.000001）', () => {
    const pool = Array.from({ length: 1000 }, (_, i) => i);
    // 自由度 999、p = 0.000001 的臨界值約 1223.6（Wilson–Hilferty 近似：999 × (1 − 2/8991 + 4.7534 × √(2/8991))³）
    const CRITICAL = 1224;
    const run = () => {
      const hits = new Uint32Array(1000);
      for (let i = 0; i < 100_000; i++) hits[pickWinners(pool, 1, secureRandom)[0]!]! += 1;
      let chi = 0;
      for (const h of hits) chi += (h - 100) ** 2 / 100;
      return chi;
    };
    // 沒過自動重跑一次，連兩次沒過才算失敗（真亂數本來就有極小的機率超過）
    let chi = run();
    if (chi > CRITICAL) chi = run();
    expect(chi).toBeLessThanOrEqual(CRITICAL);
  }, 60_000);

  it('真亂數抽樣：一次抽 10 位（共 20,000 次），每個人中獎的次數同樣均勻；一次抽出的人不會重複', () => {
    const pool = Array.from({ length: 200 }, (_, i) => i);
    const hits = new Uint32Array(200);
    for (let i = 0; i < 20_000; i++) {
      const got = pickWinners(pool, 10, secureRandom);
      expect(new Set(got).size).toBe(10);
      for (const w of got) hits[w]! += 1;
    }
    let chi = 0;
    for (const h of hits) chi += (h - 1000) ** 2 / 1000;
    // 自由度 199、p = 0.000001 的臨界值約 303
    expect(chi).toBeLessThanOrEqual(310);
  }, 60_000);

  it('邊界：抽 0 位、全部抽完、名額比獎池多、不改動原本的陣列', () => {
    const pool = ['a', 'b', 'c'];
    expect(pickWinners(pool, 0, secureRandom)).toEqual([]);
    expect(pickWinners(pool, 3, secureRandom).sort()).toEqual(['a', 'b', 'c']);
    expect(pool).toEqual(['a', 'b', 'c']);
    expect(() => pickWinners(pool, 4, secureRandom)).toThrow('名額比獎池人數多');
    expect(() => pickWinners(pool, -1, secureRandom)).toThrow();
    expect(() => pickWinners(pool, 1.5, secureRandom)).toThrow();
    expect(() => uniformInt(0, secureRandom)).toThrow();
    expect(() => uniformInt(3, () => new Uint8Array(0))).toThrow('長度不對');
  });
});

describe('獎池指紋', () => {
  it('和順序無關；多一人、少一人、換一人都不一樣；空的獎池也有固定的值', async () => {
    const a = await poolFingerprint(['b', 'a', 'c']);
    expect(a).toBe(await poolFingerprint(['c', 'b', 'a']));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(await poolFingerprint(['a', 'b']));
    expect(a).not.toBe(await poolFingerprint(['a', 'b', 'd']));
    // 「a\nb\nc」的 SHA-256
    expect(a).toBe('ea7fb08b7a2dc4619ffb7c7bb38d95a2047935fa165d71b12efd3852a2e6d0cc');
    expect(await poolFingerprint([])).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
});

describe('資格規則（AC-DRW-03）', () => {
  const base: DrawCandidate = { lotteryEligible: true, category: 'employee', department: '業務部', tags: ['資深'], hireDate: '2020-01-05', checkedIn: true, alreadyWon: false };
  const rules = (over: Partial<typeof DEFAULT_RULES>) => ({ ...DEFAULT_RULES, ...over });

  it('預設：要有抽獎資格、要已報到、中過獎的不再抽', () => {
    expect(isEligible(base, DEFAULT_RULES)).toBe(true);
    expect(isEligible({ ...base, lotteryEligible: false }, DEFAULT_RULES)).toBe(false);
    expect(isEligible({ ...base, checkedIn: false }, DEFAULT_RULES)).toBe(false);
    expect(isEligible({ ...base, alreadyWon: true }, DEFAULT_RULES)).toBe(false);
    expect(isEligible({ ...base, lotteryEligible: false }, rules({ requireEligible: false }))).toBe(true);
    expect(isEligible({ ...base, checkedIn: false }, rules({ requireCheckedIn: false }))).toBe(true);
    expect(isEligible({ ...base, alreadyWon: true }, rules({ excludeWinners: false }))).toBe(true);
  });

  it('身分類別、部門、標籤、到職日', () => {
    expect(isEligible(base, rules({ categories: ['family', 'guest'] }))).toBe(false);
    expect(isEligible(base, rules({ categories: ['employee'] }))).toBe(true);
    expect(isEligible(base, rules({ departments: ['工程部'] }))).toBe(false);
    expect(isEligible({ ...base, department: null }, rules({ departments: ['業務部'] }))).toBe(false);
    expect(isEligible(base, rules({ tags: ['主管'] }))).toBe(false);
    expect(isEligible({ ...base, tags: ['新人', '主管'] }, rules({ tags: ['主管', '資深'] }))).toBe(true);
    expect(isEligible(base, rules({ hiredOnOrBefore: '2020-01-05' }))).toBe(true);
    expect(isEligible(base, rules({ hiredOnOrBefore: '2020-01-04' }))).toBe(false);
    // 有設定到職日條件時，沒填到職日的人不符合
    expect(isEligible({ ...base, hireDate: null }, rules({ hiredOnOrBefore: '2030-01-01' }))).toBe(false);
  });

  it('整理主辦送來的規則：沒寫的用預設；內容不對就擋下', () => {
    expect(parseRules(undefined)).toEqual(DEFAULT_RULES);
    expect(parseRules({})).toEqual(DEFAULT_RULES);
    expect(parseRules({ categories: ['employee', 'employee'], departments: [' 業務部 '], tags: ['資深'], hiredOnOrBefore: '2024-12-31', requireCheckedIn: false }))
      .toEqual({ ...DEFAULT_RULES, categories: ['employee'], departments: ['業務部'], tags: ['資深'], hiredOnOrBefore: '2024-12-31', requireCheckedIn: false });
    expect(parseRules({ hiredOnOrBefore: '' })).toEqual(DEFAULT_RULES);
    for (const bad of [[], 'x', { departments: ['A\u0000B'] }, { tags: ['\ud800'] }, { categories: ['boss'] }, { categories: 'employee' }, { departments: [1] }, { departments: [''] }, { tags: ['x'.repeat(201)] }, { hiredOnOrBefore: '2026-02-30' }, { hiredOnOrBefore: '2025-02-29' }, { hiredOnOrBefore: '2026-04-31' },
      { hiredOnOrBefore: '2024/12/31' }, { hiredOnOrBefore: '2024-13-01' }, { requireCheckedIn: 'yes' }, { excludeWinners: 1 }, { departments: Array.from({ length: 201 }, (_, i) => `d${i}`) }]) {
      expect(parseRules(bad), JSON.stringify(bad).slice(0, 40)).toBeNull();
    }
  });

  it('規則裡沒有任何能指定某個人的欄位（AC-DRW-07）', () => {
    expect(Object.keys(DEFAULT_RULES).sort()).toEqual(['categories', 'departments', 'excludeWinners', 'hiredOnOrBefore', 'requireCheckedIn', 'requireEligible', 'tags']);
    // 多塞的欄位（例如想指定員工編號）會被丟掉
    expect(parseRules({ employeeNo: 'E001', winner: 'x', attendeeIds: ['a'] })).toEqual(DEFAULT_RULES);
  });
});
