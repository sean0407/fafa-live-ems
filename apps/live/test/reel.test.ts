import { describe, expect, it } from 'vitest';
import { rollingName } from '@fafa/ui/reel';

describe('拉霸轉動時顯示的名字', () => {
  it('名字只有 1 到 12 個時，每一格每一跳都會換（只有一個名字時除外），不會卡在同一個', () => {
    for (let n = 2; n <= 12; n++) {
      const names = Array.from({ length: n }, (_, k) => `名字${k}`);
      for (let i = 0; i < 10; i++) {
        for (let tick = 0; tick < 40; tick++) {
          expect(rollingName(names, tick + 1, i), `n=${n} 第 ${i} 格 第 ${tick} 跳`).not.toBe(rollingName(names, tick, i));
        }
      }
    }
    expect(rollingName(['只有一個'], 5, 3)).toBe('只有一個');
  });

  it('沒有名字可以跑（控台重送開始時不會再給名字）：回 null，不沿用別輪的名字', () => {
    expect(rollingName([], 0, 0)).toBeNull();
    expect(rollingName([], 9, 4)).toBeNull();
  });
});
