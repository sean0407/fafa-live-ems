import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StageSetup } from '../src/show';

// 不用真的顯示卡：檔案、字型、畫布、畫面更新都是假的。

/** 每一張都花 cost 毫秒的假電腦 */
function fake(cost: number) {
  let now = 0;
  const queue = new Map<number, (t: number) => void>();
  let id = 0;
  const made: string[] = [];
  const g = new Proxy({}, { get: () => () => undefined, set: () => true });
  const el = () => ({ setAttribute: () => undefined, remove: () => undefined, getContext: () => g, className: '', width: 0, height: 0 });
  vi.stubGlobal('document', { hidden: false, fonts: { load: () => Promise.resolve([]) }, createElement: (tag: string) => { made.push(tag); return el(); }, addEventListener: () => undefined, removeEventListener: () => undefined });
  vi.stubGlobal('performance', { now: () => now });
  vi.stubGlobal('requestAnimationFrame', (f: (t: number) => void) => { queue.set((id += 1), f); return id; });
  vi.stubGlobal('cancelAnimationFrame', (n: number) => { queue.delete(n); });
  return { made, play(frames: number) { for (let i = 0; i < frames && queue.size; i += 1) { now += cost; const all = [...queue.values()]; queue.clear(); for (const f of all) f(now); } } };
}
afterEach(() => { vi.unstubAllGlobals(); });

describe('舞台場景的開始與收尾', () => {
  it.each(['hall', 'box', 'wall'])('%s：載入到一半就換掉了，不再建立畫布', async (kind) => {
    const pc = fake(16);
    const { start } = await import(`../src/stage-${kind}.ts`) as { start: (s: StageSetup) => Promise<unknown> };
    const setup = { gone: () => true, fail: () => undefined, still: false, host: {}, paper: {}, frame: {}, show: { view: 'standby', title: '', n: 0, total: 0, recent: [], qr: false, brand: '#c8200f', draw: null } } as unknown as StageSetup;
    await expect(start(setup)).rejects.toThrow('gone');
    expect(pc.made).toEqual([]);
  });
  it('彩紙畫不動：只收掉彩紙，場景照樣動', async () => {
    const pc = fake(120);
    const { Paper } = await import('../src/paper');
    const setup = { still: false };
    const paper = new Paper({ append: () => undefined, clientWidth: 100, clientHeight: 100 } as unknown as HTMLElement, setup);
    paper.pop(1);
    pc.play(60);
    expect(setup.still).toBe(false);
  });
});
