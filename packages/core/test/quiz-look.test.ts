import { describe, expect, it } from 'vitest';
import { answeredShare } from '../src/quiz-look.js';

describe('舞台的作答進度', () => {
  it('已作答的人佔連著的手機幾成；最多就是滿格', () => {
    expect(answeredShare(0, 40)).toBe(0);
    expect(answeredShare(10, 40)).toBe(0.25);
    expect(answeredShare(40, 40)).toBe(1);
    expect(answeredShare(43, 40)).toBe(1);
  });
  it('不知道有幾支手機、一支都沒有、還沒有人數：不顯示進度條', () => {
    expect(answeredShare(10, undefined)).toBeNull();
    expect(answeredShare(10, 0)).toBeNull();
    expect(answeredShare(10, NaN)).toBeNull();
    expect(answeredShare(undefined, 40)).toBeNull();
  });
});
