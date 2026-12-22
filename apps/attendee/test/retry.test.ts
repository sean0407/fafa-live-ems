import { describe, expect, it } from 'vitest';
import { retryDelayMs } from '../src/retry';

describe('參加者頁換憑證的重試間隔', () => {
  it('伺服器說等 5 秒，就至少等 5 秒（隨機延遲只加不減）', () => {
    for (const random of [0, 0.5, 0.999]) expect(retryDelayMs(0, 5000, random)).toBeGreaterThanOrEqual(5000);
    expect(retryDelayMs(0, 5000, 0)).toBe(5000);
    expect(retryDelayMs(0, 5000, 1)).toBe(7500);
  });
  it('一直被擋時越等越久，最多 15 秒（加隨機延遲後不超過 22.5 秒）', () => {
    const waits = [0, 1, 2, 3, 4, 20].map((n) => retryDelayMs(n, 5000, 0));
    expect(waits).toEqual([5000, 5000, 8000, 15000, 15000, 15000]);
    expect(retryDelayMs(50, 5000, 1)).toBe(22500);
  });
  it('伺服器沒說要等多久：2 秒起跳、每次加倍', () => {
    expect([0, 1, 2, 3].map((n) => retryDelayMs(n, undefined, 0))).toEqual([2000, 4000, 8000, 15000]);
  });
});
