import { describe, expect, it } from 'vitest';
import { daysUntil, eventSteps, phaseOf, readiness, startChecks, startMissed, type ReadyFacts } from '../src/readiness.js';

const EMPTY: ReadyFacts = { status: 'draft', roster: 0, checkin: { checkedIn: 0, total: 0 }, prizes: 0, questions: 0, stations: 0, selfCheckin: 'off', rehearsing: false, rehearsed: false, purged: false, reconcile: 0 };
const todo = (f: Partial<ReadyFacts>, custom = false) => readiness({ ...EMPTY, ...f }, custom).filter((i) => i.state === 'todo').map((i) => i.key);

describe('活動準備到哪裡', () => {
  it('剛建立的活動：差名單、獎項、報到；問答與外觀沒有也能開場', () => {
    expect(todo({})).toEqual(['roster', 'prizes', 'checkin']);
    expect(readiness(EMPTY, false).map((i) => i.key)).toEqual(['roster', 'prizes', 'quiz', 'look', 'checkin']);
  });
  it('只玩問答的活動不催獎項', () => {
    expect(todo({ questions: 5 })).toEqual(['roster', 'checkin']);
  });
  it('報到站或自助報到有一種就好', () => {
    expect(todo({ stations: 1 })).not.toContain('checkin');
    expect(todo({ selfCheckin: 'static' })).not.toContain('checkin');
  });
  it('全部好了：沒有還差的；外觀換過才算好了', () => {
    const all = { roster: 288, prizes: 3, questions: 5, stations: 1, rehearsed: true };
    expect(todo(all)).toEqual([]);
    expect(readiness({ ...EMPTY, ...all }, false).find((i) => i.key === 'look')!.state).toBe('extra');
    expect(readiness({ ...EMPTY, ...all }, true).every((i) => i.state === 'done')).toBe(true);
  });
  it('三步：剛建立、準備好、彩排中、彩排過、已開場、已結束', () => {
    const at = (f: Partial<ReadyFacts>, left = 0) => eventSteps({ ...EMPTY, ...f }, left).map((x) => x.state).join(' ');
    expect(at({}, 3)).toBe('now todo todo');
    expect(at({})).toBe('done now todo');
    expect(at({ rehearsing: true, rehearsed: true })).toBe('done now todo');
    // 還沒全部準備好就先彩排：現在做的是彩排
    expect(at({ rehearsing: true, rehearsed: true }, 1)).toBe('todo now todo');
    expect(at({ rehearsed: true })).toBe('done done now');
    // 彩排過之後又少了東西（例如刪掉獎項）：回到準備
    expect(at({ rehearsed: true }, 1)).toBe('now done todo');
    // 已經開場：不叫人回頭
    for (const status of ['checkin_open', 'live']) expect(at({ status }, 1)).toBe('todo todo now');
    for (const status of ['ended', 'readonly']) expect(at({ status, rehearsed: true })).toBe('done done done');
    expect(at({ status: 'ended' })).toBe('done todo done');
  });
  it('結束之後只留有東西可以看的，不催不能再做的事（審查回歸）', () => {
    const all = { status: 'ended', roster: 288, prizes: 3, stations: 1, rehearsed: true };
    expect(readiness({ ...EMPTY, ...all }, false).map((i) => i.key)).toEqual(['roster', 'prizes', 'checkin']);
    expect(readiness({ ...EMPTY, status: 'readonly', purged: true, prizes: 3, selfCheckin: 'static' }, false).map((i) => i.key)).toEqual(['prizes', 'checkin']);
  });
});

describe('活動的階段與正式開始前的檢查（AC-ONE-02、04）', () => {
  it('彩排先看是不是彩排那一場；還沒開放是設定，結束與只能查看都是結束', () => {
    expect(['draft', 'checkin_open', 'live', 'ended', 'readonly'].map((s) => phaseOf(s, false))).toEqual(['setup', 'live', 'live', 'ended', 'ended']);
    expect(['draft', 'checkin_open', 'ended'].map((s) => phaseOf(s, true))).toEqual(['rehearsal', 'rehearsal', 'rehearsal']);
  });
  const state = (f: Partial<ReadyFacts>, screens: number | null = null) => startChecks({ ...EMPTY, ...f }, screens).map((c) => `${c.key}:${c.state}`);
  it('只有名單是空的會擋，其他列出來照樣能開始', () => {
    expect(state({}, 0)).toEqual(['roster:block', 'seats:ok', 'checkin:todo', 'program:todo', 'screen:todo', 'rehearsal:todo']);
    expect(state({ roster: 1, unseated: 3 }, 0).filter((x) => x.endsWith('block'))).toEqual([]);
    expect(state({ roster: 1, unseated: 3 })).toContain('seats:todo');
    expect(state({ roster: 9, unseated: 0, selfCheckin: 'static', questions: 2, rehearsed: true }, 1).every((x) => x.endsWith('ok'))).toBe(true);
  });
  it('看不到大螢幕連了沒時不列', () => {
    expect(state({ roster: 1 }).some((x) => x.startsWith('screen'))).toBe(false);
  });
  it('時間到了但名單是空的才說；有名單、還沒到、沒設、已經開始都不說', () => {
    const now = Date.parse('2027-01-22T10:00:00Z'), at = '2027-01-22T10:00:00Z';
    expect(startMissed('draft', at, 0, now)).toBe(true);
    expect([startMissed('draft', at, 1, now), startMissed('draft', at, 0, now - 1), startMissed('draft', null, 0, now), startMissed('checkin_open', at, 0, now)]).toEqual([false, false, false, false]);
  });
});

describe('還有幾天（台北時間）', () => {
  it('台北已經換日就少一天，不看電腦的時區', () => {
    expect(daysUntil('2027-01-22', Date.parse('2027-01-20T15:59:00Z'))).toBe(2);
    expect(daysUntil('2027-01-22', Date.parse('2027-01-20T16:00:00Z'))).toBe(1);
  });
  it('當天是 0，過了是負的', () => {
    expect(daysUntil('2027-01-22T00:00:00.000Z', Date.parse('2027-01-22T10:00:00Z'))).toBe(0);
    expect(daysUntil('2027-01-22', Date.parse('2027-01-24T10:00:00Z'))).toBe(-2);
  });
});
