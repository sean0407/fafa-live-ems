import { describe, expect, it } from 'vitest';
import { daysUntil, readiness, type ReadyFacts } from '../src/readiness.js';

const EMPTY: ReadyFacts = { status: 'draft', roster: 0, checkin: { checkedIn: 0, total: 0 }, prizes: 0, questions: 0, stations: 0, selfCheckin: 'off', rehearsing: false, rehearsed: false, purged: false, reconcile: 0 };
const todo = (f: Partial<ReadyFacts>, custom = false, clone = false) => readiness({ ...EMPTY, ...f }, custom, clone).filter((i) => i.state === 'todo').map((i) => i.key);

describe('活動準備到哪裡', () => {
  it('剛建立的活動：差名單、獎項、報到、彩排；問答與外觀沒有也能開場', () => {
    expect(todo({})).toEqual(['roster', 'prizes', 'checkin', 'rehearsal']);
    expect(readiness(EMPTY, false).map((i) => i.key)).toEqual(['roster', 'prizes', 'quiz', 'look', 'checkin', 'rehearsal']);
  });
  it('只玩問答的活動不催獎項', () => {
    expect(todo({ questions: 5 })).toEqual(['roster', 'checkin', 'rehearsal']);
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
  it('正在彩排也算排過；彩排用的分身自己沒有「彩排」這件事', () => {
    // 開放報到之後就不再催彩排（還是可以排）
    expect(todo({ status: 'checkin_open' })).not.toContain('rehearsal');
    expect(todo({ rehearsing: true })).not.toContain('rehearsal');
    expect(readiness(EMPTY, false, true).some((i) => i.key === 'rehearsal')).toBe(false);
  });
  it('結束之後只留有東西可以看的，不催不能再做的事（審查回歸）', () => {
    const all = { status: 'ended', roster: 288, prizes: 3, stations: 1, rehearsed: true };
    expect(readiness({ ...EMPTY, ...all }, false).map((i) => i.key)).toEqual(['roster', 'prizes', 'checkin']);
    expect(readiness({ ...EMPTY, status: 'readonly', purged: true, prizes: 3, selfCheckin: 'static' }, false).map((i) => i.key)).toEqual(['prizes', 'checkin']);
    expect(readiness({ ...EMPTY, ...all, rehearsing: true }, false).some((i) => i.key === 'rehearsal')).toBe(true);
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
