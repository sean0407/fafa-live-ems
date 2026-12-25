import { describe, expect, it } from 'vitest';
import { commonRules, DEFAULT_RULES, drawGroups, drawTotals, drawTotalsText, percentText, poolNotes, prizeRulesText, quarterText, roundNotes, summaryTime, type SummaryDraw } from '../src/index';

// 活動成果與抽獎說明：數字怎麼寫、規則與經過怎麼用白話說。

const draw = (p: Partial<SummaryDraw> = {}): SummaryDraw => ({
  n: 1, at: '2027-01-22T11:32:00Z', prize: '頭獎', prizeId: 'a', type: 'normal', round: 1, redraw: false, count: 1, pool: 80, offline: false,
  rules: DEFAULT_RULES, attendance: null, state: 'revealed', cancelReason: null, voids: {}, absent: 0, gone: 0, accepted: 0, over: 0, basis: null, quiz: null, ...p,
});

describe('百分比', () => {
  it('一位小數；沒有全部到不會寫 100%，有人到不會寫 0%；沒有分母就沒有數字', () => {
    expect(percentText(43, 45)).toBe('95.6%');
    expect(percentText(1, 2)).toBe('50%');
    expect(percentText(45, 45)).toBe('100%');
    expect(percentText(0, 45)).toBe('0%');
    expect(percentText(4999, 5000)).toBe('99.9%');
    expect(percentText(1, 5000)).toBe('不到 0.1%');
    expect(percentText(0, 0)).toBeNull();
  });
});

describe('時間（台北）', () => {
  it('活動當天只寫時間，不是當天的加日期', () => {
    expect(summaryTime('2027-01-22T11:32:00Z', '2027-01-22')).toBe('19:32');
    expect(summaryTime('2027-01-22T16:05:00Z', '2027-01-22')).toBe('1/23 00:05');
  });
  it('尖峰是 15 分鐘的一段，跨午夜也對', () => {
    expect(quarterText('2027-01-22T10:15:00Z', '2027-01-22')).toBe('18:15–18:30');
    expect(quarterText('2027-01-22T15:45:00Z', '2027-01-22')).toBe('23:45–00:00');
    expect(quarterText('2027-01-20T10:15:00Z', '2027-01-22')).toBe('1/20 18:15–18:30');
  });
});

describe('資格規則的白話', () => {
  it('後台的寫法不變', () => {
    expect(prizeRulesText(DEFAULT_RULES)).toBe('要已報到；中過獎的不再抽');
    expect(prizeRulesText({ ...DEFAULT_RULES, requireEligible: false, requireCheckedIn: false, excludeWinners: false, categories: ['employee'], departments: ['業務部'], tags: ['夜班'], hiredOnOrBefore: '2026-06-30' }))
      .toBe('不必在場；可以重複中獎；包含名單上不參加抽獎的人；只限員工；只限業務部；標籤：夜班；2026-06-30（含）以前到職');
  });
  it('給員工看的多寫主辦排除的人；離線時全部算已到要照實寫，不能寫成要已報到', () => {
    expect(prizeRulesText(DEFAULT_RULES, { full: true })).toBe('要已報到；中過獎的不再抽；不含名單上不參加抽獎的人');
    expect(prizeRulesText(DEFAULT_RULES, { full: true, attendance: 'all' })).toContain('這輪把名單上的人都當作已報到');
    expect(prizeRulesText(DEFAULT_RULES, { full: true, attendance: 'all' })).not.toContain('要已報到');
    // 紀錄只證明用了這個模式，證明不了當時有沒有網路、有沒有報到資料
    expect([prizeRulesText(DEFAULT_RULES, { full: true, attendance: 'all' }), ...roundNotes(draw({ offline: true }))].join()).not.toMatch(/沒有網路|沒有報到資料/);
    expect(prizeRulesText(DEFAULT_RULES, { full: true, attendance: 'synced' })).toContain('要已報到');
  });
});

describe('每一輪的經過', () => {
  it('一般揭曉、什麼都沒發生：不加註', () => expect(roundNotes(draw())).toEqual([]));
  it('作廢、重抽、離線、沒報到、已不在名單都寫出來', () => {
    expect(roundNotes(draw({ redraw: true, offline: true, voids: { absent: 2, declined: 1 }, absent: 1, gone: 2 }))).toEqual([
      '重抽，補作廢空出來的名額', '這輪用離線模式，由主控電腦抽出', '作廢 3 位：不在場 2 位、放棄 1 位', '1 位得獎者沒有報到紀錄', '2 位得獎者已不在名單上，查不到有沒有報到',
    ]);
  });
  it('取消與還沒揭曉', () => {
    expect(roundNotes(draw({ state: 'cancelled', cancelReason: 'host', absent: null, gone: null }))).toEqual(['沒有揭曉就取消：主持人要求重來']);
    // 早期的取消沒有記原因
    expect(roundNotes(draw({ state: 'cancelled', absent: null, gone: null }))).toEqual(['沒有揭曉就取消，沒有記錄原因']);
    expect(roundNotes(draw({ state: 'pending', absent: null, gone: null }))).toEqual(['還沒揭曉']);
  });
  it('問答頒獎：前幾名、沒有頒的名次', () => {
    expect(roundNotes(draw({ type: 'contest', count: 2, quiz: { name: '尾牙知識王', top: 3, skipped: [2] } }))).toEqual(['問答「尾牙知識王」的前 3 名', '第 2 名有 1 位沒有頒']);
    // 並列的名次只頒一部分：寫幾位，不能寫成整個名次沒頒；同名次好幾位也要算對
    expect(roundNotes(draw({ type: 'contest', count: 2, quiz: { name: '王', top: 3, skipped: [1, 3, 3] } }))[1]).toBe('第 1 名有 1 位、第 3 名有 2 位沒有頒');
  });
});

describe('獎池另外的規則', () => {
  const none = { assigned: false, contest: false, returned: false, kept: false, barred: false, mistake: false };
  it('只列這場真的用到的', () => {
    expect(poolNotes([draw(), draw({ basis: none })])).toEqual([]);
    expect(poolNotes([draw({ basis: { ...none, contest: true } })])).toEqual(['問答頒獎不算中過獎，得獎者還是可以抽獎。']);
    expect(poolNotes([draw({ basis: { ...none, assigned: true } }), draw({ n: 2, basis: { ...none, contest: true, barred: true } })]))
      .toEqual(['指定頒獎、問答頒獎不算中過獎，得獎者還是可以抽獎。', '作廢的人不會再抽中同一個獎項。']);
  });
  it('作廢：放回獎池、沒放回、操作錯誤的例外各寫各的', () => {
    expect(poolNotes([draw({ basis: { ...none, returned: true, kept: true, barred: true, mistake: true } })])).toEqual([
      '作廢後放回獎池的人，可以再抽別的獎項。', '作廢後沒有放回獎池的人，當作中過獎。', '作廢的人不會再抽中同一個獎項；因操作錯誤作廢又放回獎池的例外。',
    ]);
    expect(poolNotes([draw({ basis: { ...none, mistake: true } })])).toEqual(['因操作錯誤作廢又放回獎池的人，可以再抽同一個獎項。']);
  });
  it('主辦保留了與資格不符的離線得獎者：寫明幾位', () => {
    expect(roundNotes(draw({ offline: true, accepted: 2 }))).toEqual(['這輪用離線模式，由主控電腦抽出', '有 2 位與資格不符，主辦決定保留']);
    expect(roundNotes(draw({ over: 1 }))).toEqual(['有 1 位超出名額，主辦決定保留']);
  });
});

describe('共用的資格', () => {
  it('「這輪把名單上的人都當作已報到」是那一輪的事，不拉到共用那一句', () => {
    expect(commonRules(drawGroups([draw({ attendance: 'all', offline: true }), draw({ n: 2, prizeId: 'b', attendance: 'all', offline: true })]).prizes)).toBeNull();
  });
  it('兩個以上獎項一樣才拉出來寫一次；每個都不同時不拉', () => {
    const other = { ...DEFAULT_RULES, requireCheckedIn: false };
    const g = (rules: (typeof DEFAULT_RULES)[]) => drawGroups(rules.map((r, i) => draw({ n: i + 1, prizeId: String(i), rules: r }))).prizes;
    expect(commonRules(g([other, DEFAULT_RULES, DEFAULT_RULES]))).toBe('要已報到；中過獎的不再抽；不含名單上不參加抽獎的人');
    expect(commonRules(g([other, DEFAULT_RULES]))).toBeNull();
    expect(commonRules([])).toBeNull();
  });
});

describe('整場', () => {
  const list = [
    draw({ n: 1 }), draw({ n: 2, prizeId: 'b', prize: '二獎', state: 'cancelled', cancelReason: 'mistake' }), draw({ n: 3, type: 'assigned', prizeId: 'c', prize: '貢獻獎', voids: { mistake: 1 } }),
    draw({ n: 4, prizeId: 'b', prize: '二獎', round: 2, voids: { absent: 2 }, count: 3 }), draw({ n: 5, prizeId: 'b', prize: '二獎', round: 3, redraw: true, count: 2, offline: true }),
    draw({ n: 6, type: 'contest', prizeId: 'd', prize: '問答獎' }),
  ];
  it('抽獎照獎項分組、照先後排；指定與問答頒獎分開，不算抽獎', () => {
    const g = drawGroups(list);
    expect(g.prizes.map((p) => [p.prize, p.rounds.map((r) => r.n)])).toEqual([['頭獎', [1]], ['二獎', [2, 4, 5]]]);
    expect(g.awards.map((r) => r.n)).toEqual([3, 6]);
    expect(drawTotals(list)).toEqual({ rounds: 4, revealed: 3, cancelled: 1, pending: 0, voided: 2, redraws: 1, offline: 1 });
  });
  it('一句話：沒有發生的也寫明', () => {
    expect(drawTotalsText(drawTotals(list))).toBe('共抽獎 4 次，揭曉 3 次，取消 1 次。作廢 2 位得獎者，重抽 1 次。離線模式抽的 1 次。');
    expect(drawTotalsText(drawTotals([draw()]))).toBe('共抽獎 1 次，揭曉 1 次，沒有取消。沒有作廢，沒有重抽。');
    expect(drawTotalsText(drawTotals([draw({ state: 'pending' })]))).toContain('1 次還沒揭曉');
  });
  it('獎項改過名：同一組，但標出來，讓每一輪寫當時的名稱', () => {
    const [g] = drawGroups([draw({ prize: '頭獎' }), draw({ n: 2, prize: '特獎' })]).prizes;
    expect(g).toMatchObject({ prize: '特獎', renamed: true, rounds: [{ prize: '頭獎' }, { prize: '特獎' }] });
    expect(drawGroups([draw(), draw({ n: 2 })]).prizes[0]!.renamed).toBe(false);
  });
  it('同一個獎項每一輪規則一樣時只寫一次，改過就每一輪各寫', () => {
    expect(drawGroups([draw(), draw({ n: 2, round: 2 })]).prizes[0]!.rules).toBe('要已報到；中過獎的不再抽；不含名單上不參加抽獎的人');
    expect(drawGroups([draw(), draw({ n: 2, round: 2, rules: { ...DEFAULT_RULES, excludeWinners: false } })]).prizes[0]!.rules).toBeNull();
  });
});
