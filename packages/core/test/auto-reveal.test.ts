import { describe, expect, it } from 'vitest';
import { anchoredNow, AUTO_REVEAL_GRACE_MS, autoRevealOf, autoRevealSeconds, autoRevealStep, CLOCK_DRIFT_MS, stampAutoReveal } from '../src/index.js';

const START = 1_800_000_000_000;
const auto = autoRevealOf(10, 4, START)!;
const at = (now: number | null, more: Partial<Parameters<typeof autoRevealStep>[1]> = {}) => autoRevealStep(auto, { now, epoch: 4, stopped: false, unsynced: false, ...more });

describe('自動揭曉的秒數與時刻', () => {
  it('只收 3 到 30 的整數，其他都當作手動', () => {
    for (const v of [3, 10, 30]) expect(autoRevealSeconds(v)).toBe(v);
    for (const v of [2, 31, 0, -5, 3.5, '10', null, undefined, NaN, Infinity, true, {}]) expect(autoRevealSeconds(v), String(v)).toBeNull();
  });
  it('手動、少了世代（舊版的回應）、開始時間壞掉就沒有；線上開始時還沒有時刻', () => {
    expect(autoRevealOf(10, 4)).toEqual({ s: 10, epoch: 4 });
    expect(autoRevealOf(10, 0, START)).toEqual({ s: 10, epoch: 0, at: START + 10_000 });
    for (const [s, epoch, from] of [[null, 4, START], [2, 4, START], [10, undefined, START], [10, null, START], [10, 4, NaN]] as const) expect(autoRevealOf(s, epoch, from)).toBeNull();
  });
  it('時刻從轉動畫面送出的那一刻算；已經有的不動（重送還是同一個時刻）', () => {
    const first = stampAutoReveal({ s: 3, epoch: 1 }, START);
    expect(first).toEqual({ s: 3, epoch: 1, at: START + 3000 });
    expect(stampAutoReveal(first, START + 60_000)).toBe(first);
  });
});

describe('倒數用的時鐘', () => {
  const anchor = { server: START, mono: 500, wall: 7_000 };
  it('從收到伺服器時間的那一刻起用單調時鐘往前算：這台的時間快慢多少都沒關係', () => {
    expect(anchoredNow(anchor, 500, 7_000)).toBe(START);
    expect(anchoredNow(anchor, 4_500, 11_000)).toBe(START + 4_000);
    expect(anchoredNow(anchor, 4_500, 11_000 + CLOCK_DRIFT_MS)).toBe(START + 4_000);
  });
  it('這台的時間被改過、或睡眠時單調時鐘停住：不知道現在幾點，不猜', () => {
    expect(anchoredNow(anchor, 4_500, 11_000 + 28_000)).toBeNull();
    expect(anchoredNow(anchor, 4_500, 11_000 - 28_000)).toBeNull();
    expect(anchoredNow(anchor, 1_500, 7_000 + 3_600_000)).toBeNull();
  });
});

describe('自動揭曉的倒數', () => {
  it('沒設自動揭曉、這台不是主控：不倒數', () => {
    expect(autoRevealStep(null, { now: START, epoch: 4, stopped: false, unsynced: false })).toEqual({ do: 'none' });
    expect(autoRevealStep(undefined, { now: START, epoch: 4, stopped: false, unsynced: false })).toEqual({ do: 'none' });
    for (const now of [START, START + 10_000, START + 60_000]) expect(at(now, { epoch: null })).toEqual({ do: 'none' });
  });
  it('照揭曉的時刻倒數：重新整理後接著數，不會從頭來；時間沒到絕不揭曉', () => {
    expect(at(START)).toEqual({ do: 'wait', left: 10 });
    expect(at(START + 6_500)).toEqual({ do: 'wait', left: 4 });
    expect(at(START + 9_999)).toEqual({ do: 'wait', left: 1 });
    expect(at(START + 10_000)).toEqual({ do: 'reveal' });
  });
  it('過了時間才回來（重新整理、斷線太久）：改成手動，不自己揭曉', () => {
    expect(at(START + 10_000 + AUTO_REVEAL_GRACE_MS)).toEqual({ do: 'reveal' });
    expect(at(START + 10_001 + AUTO_REVEAL_GRACE_MS)).toEqual({ do: 'manual', why: 'late' });
    expect(at(START + 3_600_000)).toEqual({ do: 'manual', why: 'late' });
  });
  it('主控換過手：不管現在的主控是誰都改成手動（換回原本那台也是）', () => {
    for (const now of [START, START + 10_000, START + 60_000]) for (const epoch of [3, 5]) expect(at(now, { epoch })).toEqual({ do: 'manual', why: 'control' });
  });
  it('按過「先不要自動揭曉」：之後不管幾點都是手動', () => {
    for (const now of [START, START + 10_000, START + 60_000]) expect(at(now, { stopped: true })).toEqual({ do: 'manual', why: 'stopped' });
  });
  it('舞台沒收到這一輪：不自動揭曉；還沒有揭曉的時刻：不倒數', () => {
    expect(at(START + 10_000, { unsynced: true })).toEqual({ do: 'manual', why: 'stage' });
    const pending = { s: 10, epoch: 4 };
    expect(autoRevealStep(pending, { now: START + 60_000, epoch: 4, stopped: false, unsynced: false })).toEqual({ do: 'none' });
    expect(autoRevealStep(pending, { now: START, epoch: 4, stopped: false, unsynced: true })).toEqual({ do: 'manual', why: 'stage' });
  });
  it('不知道現在幾點、時間往回跳：改成手動', () => {
    expect(at(null)).toEqual({ do: 'manual', why: 'clock' });
    expect(at(NaN)).toEqual({ do: 'manual', why: 'clock' });
    expect(at(START - 5_000)).toEqual({ do: 'manual', why: 'clock' });
  });
});
