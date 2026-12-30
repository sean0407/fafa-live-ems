import { describe, expect, it } from 'vitest';
import { forceOf, newSense, rankTables, rowOf, senseShake, shakeCap } from '../src/shake';

describe('手機抖抖樂', () => {
  it('搖一下只算一下：放下來才能算下一下，太近的不算；輕輕晃不算', () => {
    const s = newSense();
    const hits = [[0, 2], [20, 12], [40, 15], [60, 1], [80, 12], [200, 12], [220, 1], [400, 5]].map(([t, f]) => senseShake(s, f!, t!));
    expect(hits).toEqual([false, true, false, false, false, true, false, false]);
    expect(senseShake(newSense(), Number.NaN, 0)).toBe(false);
  });
  it('手機只給含重力的數字也算得出力道', () => {
    expect(forceOf({ x: 3, y: 4, z: 0 }, null)).toBe(5);
    expect(forceOf({ x: null, y: null, z: null }, { x: 0, y: 0, z: 9.81 })).toBe(0);
    expect(forceOf(null, null)).toBe(0);
  });
  it('每秒最多算 8 下；時間到就不再增加；還沒開始是 0', () => {
    expect([-5000, 0, 1000, 20_000, 60_000].map((t) => shakeCap(t, 0, 20_000))).toEqual([0, 8, 16, 160, 160]);
  });
  const people = [{ a: 'a', t: '1' }, { a: 'b', t: '第 1 桌' }, { a: 'c', t: '2' }, { a: 'd', t: '10' }, { a: 'e', t: null }, { a: 'f', t: '主桌' }];
  const n = new Map([['a', 30], ['b', 10], ['c', 30], ['e', 999]]);
  it('各桌加總，和每個人的次數加起來一致；沒有桌次的不列入；同分同名次；沒搖的桌也在榜上', () => {
    expect(rankTables(n, people, false)).toEqual([['第 1 桌', 40, 1], ['第 2 桌', 30, 2], ['第 10 桌', 0, 3], ['主桌', 0, 3]]);
  });
  it('平均每人：除以那一桌已報到的人數', () => {
    expect(rankTables(n, people, true).slice(0, 2)).toEqual([['第 2 桌', 30, 1], ['第 1 桌', 20, 2]]);
  });
  it('找得到自己那一桌', () => {
    expect(rowOf(rankTables(n, people, false), '01')).toEqual(['第 1 桌', 40, 1]);
    expect(rowOf([], '1')).toBeNull();
    expect(rowOf([['第 1 桌', 1, 1]], null)).toBeNull();
  });
});
