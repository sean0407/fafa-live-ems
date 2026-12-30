import { describe, expect, it } from 'vitest';
import { BINGO_FREE, BINGO_ROWS, bingoCard, bingoJudge, bingoLines, bingoMarks, bingoMissing, bingoRest } from '../src/bingo.js';
import { applyParty, callNumber, newPartyFlow, partyCanEnd, partyCanWrap, partyDone, partyMain, PARTY_DEFAULTS, toPartyOptions, type PartyFlow } from '../src/party.js';

describe('賓果卡（AC-GAM-06）', () => {
  it('每個人的卡不同，同一個人同一場永遠是同一張；換一場就換一張', () => {
    const cards = new Set(Array.from({ length: 3000 }, (_, i) => bingoCard('g1', `p${i}`).join()));
    expect(cards.size).toBe(3000);
    expect(bingoCard('g1', 'p7')).toEqual(bingoCard('g1', 'p7'));
    expect(bingoCard('g2', 'p7')).not.toEqual(bingoCard('g1', 'p7'));
  });
  it('每一直行各自的 15 個號碼、不重複，正中間是免費格；每個號碼出現的機會差不多', () => {
    const seen = new Map<number, number>();
    for (let i = 0; i < 3000; i++) {
      const card = bingoCard('g', `x${i}`);
      expect(card[BINGO_FREE]).toBe(0);
      expect(new Set(card).size).toBe(25);
      card.forEach((n, k) => { if (n) { expect(Math.floor((n - 1) / 15)).toBe(k % 5); seen.set(n, (seen.get(n) ?? 0) + 1); } });
    }
    expect(seen.size).toBe(75);
    // 一般直行每個號碼期望 1000 次，中間那行 800 次
    for (const [n, k] of seen) expect(Math.abs(k - (n > 30 && n <= 45 ? 800 : 1000)), String(n)).toBeLessThan(150);
  });
  it('連線和人工一格一格核對的一致；差幾個也一致', () => {
    const manual = (on: boolean[]) => {
      const g = [0, 1, 2, 3, 4].map((r) => on.slice(r * 5, r * 5 + 5)), all = (f: (i: number) => boolean) => [0, 1, 2, 3, 4].every(f);
      return g.filter((r) => r.every(Boolean)).length + [0, 1, 2, 3, 4].filter((c) => all((r) => g[r]![c]!)).length + (all((i) => g[i]![i]!) ? 1 : 0) + (all((i) => g[i]![4 - i]!) ? 1 : 0);
    };
    expect(BINGO_ROWS).toHaveLength(12);
    for (let i = 0; i < 400; i++) {
      const card = bingoCard('m', String(i)), called = new Set(bingoCard('n', String(i)).concat(bingoCard('o', String(i)), bingoCard('p', String(i))));
      const marks = bingoMarks(card, called), lines = manual(card.map((n) => n === 0 || called.has(n)));
      expect(bingoLines(marks)).toBe(lines);
      for (const goal of [1, 2, 3]) expect(bingoMissing(marks, goal) === 0).toBe(lines >= goal);
    }
    expect(bingoMissing(bingoMarks(bingoCard('m', '1'), new Set()), 1)).toBe(4);
  });
  it('同一個號碼一起連線的都算；先賓果的排前面；沒報到的不算', () => {
    const people = ['a', 'b', 'c', 'd'], called: number[] = [];
    let won: string[] = [];
    while (won.length < 2) {
      called.push(bingoRest(called)[0]!);
      const next = bingoJudge('g', people, called, 1, won);
      expect(next.won.slice(0, won.length)).toEqual(won);
      expect(next.won.slice(won.length)).toEqual(people.filter((p) => !won.includes(p) && bingoLines(bingoMarks(bingoCard('g', p), new Set(called))) >= 1));
      won = next.won;
    }
    expect(bingoJudge('g', people.filter((p) => p !== won[0]), called, 1, won).won).toEqual(won.slice(1));
  });
});

describe('賓果的流程', () => {
  const o = { ...PARTY_DEFAULTS, keep: 2 };
  const call = (f: PartyFlow, n: number, won: number) => { const r = callNumber(f, n, won, o); if (typeof r === 'string') throw new Error(r); return r; };
  it('一次開一個、不能重複；人數夠了就公布贏家，不能再開', () => {
    let f = newPartyFlow(5, 75);
    expect(partyMain(f, o, 'bingo')!.label).toBe('開第 1 個號碼');
    f = call(f, 12, 0);
    expect(f).toMatchObject({ phase: 'reveal', round: 6, no: 1, called: [12], won: 0 });
    expect(partyMain(f, o, 'bingo')!.label).toBe('開第 2 個號碼');
    expect(callNumber(f, 12, 0, o)).toBe('bad_state');
    expect([partyCanEnd(f, o), partyCanWrap(f, o)]).toEqual([true, false]);
    f = call(f, 40, 1);
    // 有人賓果了：不能當作沒有贏家，但可以收在這裡
    expect([partyDone(f, o), partyCanEnd(f, o), partyCanWrap(f, o)]).toEqual([false, false, true]);
    expect(applyParty(f, 'end', f.step, 0, o)).toBe('bad_state');
    expect(applyParty(f, 'close', f.step, 0, o)).toMatchObject({ phase: 'final' });
    f = call(f, 41, 3);
    expect(partyMain(f, o, 'bingo')!.label).toBe('公布贏家');
    expect(callNumber(f, 1, 3, o)).toBe('bad_state');
    expect(applyParty(f, 'next', f.step, 0, o)).toMatchObject({ phase: 'final' });
  });
  it('75 個都開完就結束；設定只收認得的', () => {
    expect(partyDone({ left: null, called: bingoRest([]), won: 1 }, { keep: 10 })).toBe(true);
    expect(toPartyOptions({ lines: 3, keep: 10 })).toMatchObject({ lines: 3, keep: 10 });
    for (const bad of [{ lines: 4 }, { lines: 0 }, { keep: 4 }]) expect(toPartyOptions(bad)).toBeNull();
  });
});
