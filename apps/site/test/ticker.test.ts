import { afterEach, describe, expect, it, vi } from 'vitest';
import { ticker } from '@fafa/scenes/kit';
import type { Setup } from '../src/scenes/scene';

// 官網場景：電腦畫不動時要自己停下來，捲動和按鈕才不會跟著卡。

/** 假的畫面更新：每一張都花 cost 毫秒 */
function screen(cost: number) {
  let now = 0;
  let queued: ((t: number) => void) | null = null;
  vi.stubGlobal('document', { hidden: false, addEventListener: () => undefined, removeEventListener: () => undefined });
  vi.stubGlobal('performance', { now: () => now });
  vi.stubGlobal('requestAnimationFrame', (f: (t: number) => void) => { queued = f; return 1; });
  /** 跑到不再要求下一張，或到 most 張為止；回傳跑了幾張 */
  return (most: number) => { let n = 0; while (queued && n < most) { const f = queued; queued = null; now += cost; n += 1; f(now); } return n; };
}
const setup = (still: boolean): Setup => ({ still, phone: false, spots: [], ready: () => undefined });
afterEach(() => { vi.unstubAllGlobals(); });

describe('場景的速度保護', () => {
  it.each([200, 1500])('一張要 %i 毫秒：很快就停，不會一直畫下去', (cost) => {
    const play = screen(cost);
    const s = setup(false);
    const levels: number[] = [];
    const tick = ticker(() => undefined, s, (level) => { levels.push(level); return level < 2; });
    tick.run(true);
    expect(play(100)).toBeLessThanOrEqual(12);
    expect([s.still, levels]).toEqual([true, [1, 2]]);
  });
  it('開了減少動態的慢電腦：之後每次有變化只畫兩三張', () => {
    const play = screen(200);
    const tick = ticker(() => undefined, setup(true), () => false);
    tick.run(true);
    tick.wake(5000);
    play(100);
    tick.wake(5000);
    expect(play(100)).toBeLessThanOrEqual(3);
  });
  it('減少動態：在背景時收到變化，隔很久才回到前景，也會補畫', () => {
    let now = 0, frames = 0;
    let back = () => {};
    const doc = { hidden: true, addEventListener: (_: string, f: () => void) => { back = f; }, removeEventListener: () => undefined };
    vi.stubGlobal('document', doc);
    vi.stubGlobal('performance', { now: () => now });
    vi.stubGlobal('requestAnimationFrame', () => { frames += 1; return 1; });
    const tick = ticker(() => undefined, setup(true), () => false);
    tick.run(true);
    tick.wake(3000);
    now = 60_000;
    doc.hidden = false;
    back();
    expect(frames).toBe(1);
  });
  it('跑得動的電腦：一直畫；偶爾頓一下不會被停掉', () => {
    const play = screen(16);
    const s = setup(false);
    const tick = ticker(() => undefined, s, () => false);
    tick.run(true);
    expect(play(500)).toBe(500);
    expect(s.still).toBe(false);
  });
});
