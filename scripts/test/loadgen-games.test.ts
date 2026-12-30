import { describe, expect, it } from 'vitest';
import { bingoCard, bingoLines, bingoMarks } from '../../packages/core/src/bingo.js';
import { rpsResult } from '../../packages/core/src/party.js';
import { photoProblem } from '../../packages/core/src/photo-wall.js';
// @ts-expect-error 純 JS 模組
import { fakeJpeg, linesOf, stays } from '../../tools/loadgen/games.mjs';

// 壓測工具自己算的那一份要和產品的規則一致，不然對帳會誤報或漏報。
describe('遊戲壓測的對帳規則', () => {
  it('猜拳、猜號碼、賓果連線數', () => {
    for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) expect(stays('rps', a, b)).toBe(rpsResult(a, b) === 1);
    expect([stays('number', 3, 3), stays('number', 2, 3), stays('rps', undefined, 0)]).toEqual([true, false, false]);
    for (let i = 0; i < 50; i++) {
      const card = bingoCard('g', `p${i}`), called = Array.from({ length: 75 }, (_, n) => n + 1).filter((n) => (n * 7 + i) % 3 !== 0);
      expect(linesOf(card, called)).toBe(bingoLines(bingoMarks(card, new Set(called))));
    }
  });
  it('假照片過得了伺服器的檢查，而且每張不同', () => {
    const [a, b] = [fakeJpeg(), fakeJpeg()];
    expect(photoProblem(new Uint8Array(a))).toBeNull();
    expect(a.equals(b)).toBe(false);
  });
});
