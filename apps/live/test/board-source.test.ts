import { describe, expect, it } from 'vitest';
import { boardFromConsole } from '../src/board-source';

describe('舞台總覽從哪裡來（審查回歸）', () => {
  it('只有離線進行又跟著控台視窗時用控台算的；房間閃斷、控台說在線上時照樣向伺服器讀', () => {
    expect(boardFromConsole(true, true)).toBe(true);
    // 修正前：跟著控台視窗就不讀伺服器，控台又在線上（沒有離線的總覽）→ 整頁空白
    expect(boardFromConsole(true, false)).toBe(false);
    expect(boardFromConsole(false, true)).toBe(false);
    expect(boardFromConsole(false, false)).toBe(false);
  });
});
