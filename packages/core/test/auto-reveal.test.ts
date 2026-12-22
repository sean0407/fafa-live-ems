import { describe, expect, it } from 'vitest';
import { AUTO_REVEAL_GRACE_MS, autoRevealOf, autoRevealSeconds, autoRevealStep } from '../src/index.js';

const START = 1_800_000_000_000;
const auto = autoRevealOf(10, START, 4)!;
const at = (now: number, more: Partial<Parameters<typeof autoRevealStep>[1]> = {}) => autoRevealStep(auto, { now, epoch: 4, stopped: false, unsynced: false, ...more });

describe('自動揭曉的秒數', () => {
  it('只收 3 到 30 的整數，其他都當作手動', () => {
    for (const v of [3, 10, 30]) expect(autoRevealSeconds(v)).toBe(v);
    for (const v of [2, 31, 0, -5, 3.5, '10', null, undefined, NaN, Infinity, true, {}]) expect(autoRevealSeconds(v), String(v)).toBeNull();
  });
  it('揭曉的時刻由開始時間算；手動、少了開始時間或世代（舊版的回應）就沒有', () => {
    expect(autoRevealOf(10, START, 4)).toEqual({ at: START + 10_000, epoch: 4 });
    expect(autoRevealOf(10, START, 0)).toEqual({ at: START + 10_000, epoch: 0 });
    for (const bad of [[null, START, 4], [2, START, 4], [10, undefined, 4], [10, null, 4], [10, NaN, 4], [10, START, undefined], [10, START, null]]) expect(autoRevealOf(bad[0], bad[1], bad[2])).toBeNull();
  });
});

describe('自動揭曉的倒數', () => {
  it('沒設自動揭曉、這台不是主控：不倒數', () => {
    expect(autoRevealStep(null, { now: START, epoch: 4, stopped: false, unsynced: false })).toEqual({ do: 'none' });
    expect(autoRevealStep(undefined, { now: START, epoch: 4, stopped: false, unsynced: false })).toEqual({ do: 'none' });
    for (const now of [START, START + 10_000, START + 60_000]) expect(at(now, { epoch: null })).toEqual({ do: 'none' });
  });
  it('照開始時間倒數：重新整理後接著數，不會從頭來；時間沒到絕不揭曉', () => {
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
  it('舞台沒收到這一輪：不自動揭曉；重送成功後時間還沒到就接著數', () => {
    expect(at(START + 10_000, { unsynced: true })).toEqual({ do: 'manual', why: 'stage' });
    expect(at(START + 5_000)).toEqual({ do: 'wait', left: 5 });
  });
  it('時鐘不準的電腦：用伺服器時間校正之後結果一樣；校正之後時間又往回跳就改成手動', () => {
    // 這台慢 90 秒：now 是「這台的時間＋差距」
    const local = START - 90_000 + 4_000;
    expect(at(local + 90_000)).toEqual({ do: 'wait', left: 6 });
    expect(at(START - 60_000)).toEqual({ do: 'manual', why: 'clock' });
    expect(at(NaN)).toEqual({ do: 'manual', why: 'clock' });
  });
});
