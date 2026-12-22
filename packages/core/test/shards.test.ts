import { describe, expect, it } from 'vitest';
import { MAX_SHARDS, shardCount, shardFor } from '../src/shards.js';

describe('分片', () => {
  it('分片數依名單人數無條件進位，至少 1 片、有上限', () => {
    expect(shardCount(0)).toBe(1);
    expect(shardCount(400)).toBe(1);
    expect(shardCount(401)).toBe(2);
    expect(shardCount(3000)).toBe(8);
    expect(shardCount(1e9)).toBe(MAX_SHARDS);
  });

  it('同一個人永遠在同一片，而且落在範圍內', () => {
    const id = '7d0c4c4e-2b7e-4a7a-9d0f-0a1b2c3d4e5f';
    expect(shardFor(id, 8)).toBe(shardFor(id, 8));
    for (let i = 0; i < 100; i++) {
      const s = shardFor(crypto.randomUUID(), 8);
      expect(s).toBeGreaterThanOrEqual(0);
      expect(s).toBeLessThan(8);
    }
  });

  it('3,000 人分 8 片時每片人數差不多（最多偏離 20%）', () => {
    const counts = new Array(8).fill(0);
    for (let i = 0; i < 3000; i++) counts[shardFor(crypto.randomUUID(), 8)] += 1;
    for (const c of counts) expect(Math.abs(c - 375)).toBeLessThan(75);
  });
});
