import { describe, expect, it } from 'vitest';
import { applyParty, autoRange, choicesOf, closeParty, newPartyFlow, PARTY_DEFAULTS, partyMain, rpsResult, settleRound, survives, tickParty, toPartyOptions, type PartyFlow, type PartyPick } from '../src/party';

const O = PARTY_DEFAULTS;
const ok = (f: PartyFlow | string): PartyFlow => { expect(typeof f, String(f)).toBe('object'); return f as PartyFlow; };
/** 走到這一輪截止 */
const toClosed = (f: PartyFlow, now = 0) => {
  const ready = f.phase === 'ready' ? f : ok(applyParty(f, 'next', f.step, now, O));
  const open = tickParty(ready, ready.readyUntil!, 'rps', O, 300, 1000)!;
  expect(open.phase).toBe('open');
  return closeParty(tickParty(open, open.end!, 'rps', O, 300, 1000)!);
};

describe('猜拳', () => {
  it('石頭贏剪刀、布贏石頭、剪刀贏布；一樣是平手', () => {
    expect([[1, 0], [2, 1], [0, 2]].map(([a, b]) => rpsResult(a!, b!))).toEqual([1, 1, 1]);
    expect([[0, 1], [1, 2], [2, 0]].map(([a, b]) => rpsResult(a!, b!))).toEqual([-1, -1, -1]);
    expect([0, 1, 2].map((x) => rpsResult(x, x))).toEqual([0, 0, 0]);
  });
  it('平手預設也坐下；主辦可以改成平手留下', () => {
    expect(survives('rps', 1, 1, O)).toBe(false);
    expect(survives('rps', 1, 1, { ...O, tie: true })).toBe(true);
    expect(survives('rps', 0, 1, { ...O, tie: true })).toBe(false);
  });
  it('一輪的結果：各出了幾個、誰留下；沒出的人不在裡面就是淘汰', () => {
    const picks: PartyPick[] = [['a', 0], ['b', 1], ['c', 2], ['d', 2]];
    expect(settleRound('rps', O, 3, picks, 1)).toEqual({ round: { sys: 1, dist: [1, 1, 2], kept: 2, void: false }, kept: ['c', 'd'] });
    expect(settleRound('rps', O, 3, [['a', 0]], 1)).toEqual({ round: { sys: 1, dist: [1, 0, 0], kept: 0, void: true }, kept: [] });
    expect(settleRound('rps', O, 3, [], 1).round.void).toBe(true);
  });
});

describe('終極密碼', () => {
  it('猜中的留下', () => {
    expect(settleRound('number', O, 5, [['a', 4], ['b', 0], ['c', 4]], 4).kept).toEqual(['a', 'c']);
  });
  it('範圍跟著人數縮小；主辦指定了就照指定的', () => {
    expect([300, 100, 40, 20, 10, 5, 2].map(autoRange)).toEqual([10, 8, 6, 5, 3, 2, 2]);
    expect(choicesOf('number', { ...O, range: 6 }, 300)).toBe(6);
    expect(choicesOf('rps', { ...O, range: 6 }, 300)).toBe(3);
  });
});

describe('抖抖樂', () => {
  it('只有一輪：截止後直接公布名次；進行中的按鈕說的是名次，不是贏家', () => {
    const lobby = newPartyFlow(3, choicesOf('shake', O, 100));
    const closed = toClosed(lobby);
    expect(partyMain(closed, O, 'shake')!.label).toBe('公布名次');
    const final = ok(applyParty(closed, 'next', closed.step, 0, O, 'final'));
    expect([lobby.n, final.phase, final.left]).toEqual([0, 'final', null]);
    expect(toPartyOptions({ limit: 30, avg: true })).toMatchObject({ limit: 30, avg: true });
    expect(toPartyOptions({ avg: 'yes' })).toBeNull();
  });
});

describe('流程', () => {
  it('大廳 → 預備 → 作答 → 截止 → 出拳 → 下一輪；剩下的人夠少就公布贏家', () => {
    const lobby = newPartyFlow(7, 3);
    const closed = toClosed(lobby);
    expect(closed).toMatchObject({ phase: 'closed', round: 8, no: 1, left: null });
    // 截止了還沒有系統的結果：不能往下走
    expect(applyParty(closed, 'next', closed.step, 0, O)).toBe('bad_state');
    const r1 = ok(applyParty(closed, 'next', closed.step, 0, O, { sys: 0, dist: [1, 2, 1], kept: 2, void: false }));
    expect(r1).toMatchObject({ phase: 'reveal', left: 2 });
    const second = toClosed(r1);
    expect(second).toMatchObject({ round: 9, no: 2, left: 2 });
    const r2 = ok(applyParty(second, 'next', second.step, 0, O, { sys: 0, dist: [1, 1, 0], kept: 1, void: false }));
    const final = ok(applyParty(r2, 'next', r2.step, 0, O));
    expect(final.phase).toBe('final');
    expect(ok(applyParty(final, 'next', final.step, 0, O)).phase).toBe('ended');
  });
  it('已經有贏家、只差公布：不能提早結束成沒有贏家', () => {
    const closed = toClosed(newPartyFlow(0, 3));
    const won = ok(applyParty(closed, 'next', closed.step, 0, O, { sys: 0, dist: [0, 1, 0], kept: 1, void: false }));
    expect(applyParty(won, 'end', won.step, 0, O)).toBe('bad_state');
    const more = ok(applyParty(closed, 'next', closed.step, 0, O, { sys: 0, dist: [0, 2, 0], kept: 2, void: false }));
    expect(ok(applyParty(more, 'end', more.step, 0, O)).phase).toBe('ended');
  });
  it('全部淘汰：這一輪不算，人數不變，輪數也不加', () => {
    const c = { ...toClosed(newPartyFlow(0, 3)), left: 4, no: 3 };
    const r = ok(applyParty(c, 'next', c.step, 0, O, { sys: 0, dist: [2, 0, 2], kept: 0, void: true }));
    expect(r).toMatchObject({ phase: 'reveal', left: 4 });
    expect(partyMain({ ...r, void: true }, O, 'rps')).toEqual({ cmd: 'next', label: '同一批人再來一次' });
    expect(toClosed(r)).toMatchObject({ no: 3, left: 4, round: 2 });
  });
  it('連點兩下只算一次；倒數可以取消回到原本那一步；作答中不能結束整場、可以提前截止', () => {
    const lobby = newPartyFlow(0, 3);
    const ready = ok(applyParty(lobby, 'next', 1, 0, O));
    expect(applyParty(ready, 'next', 1, 0, O)).toBe('stale');
    expect(ok(applyParty(ready, 'cancel', 2, 0, O))).toMatchObject({ phase: 'lobby' });
    const open = tickParty(ready, 3000, 'rps', O, 9, 1000)!;
    expect(open).toMatchObject({ at: 4000, end: 14000 });
    expect(applyParty(open, 'end', open.step, 5000, O)).toBe('bad_state');
    expect(ok(applyParty(open, 'close', open.step, 6000, O))).toMatchObject({ phase: 'closing', end: 6000 });
  });
  it('設定只收認得的值', () => {
    expect(toPartyOptions({})).toEqual(O);
    expect(toPartyOptions({ limit: 20, keep: 3, tie: true, range: 5 })).toEqual({ ...O, limit: 20, keep: 3, tie: true, range: 5 });
    for (const bad of [null, [], { limit: 7 }, { keep: 0 }, { tie: 1 }, { range: 4 }]) expect(toPartyOptions(bad)).toBeNull();
  });
});
