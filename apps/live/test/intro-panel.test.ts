import { describe, expect, it } from 'vitest';
import type { StageIntro } from '@fafa/protocol';
import { nextIntro } from '../src/IntroPanel';

const list = ['a', 'b', 'c'].map((id): StageIntro => ({ id, kind: 'guest', name: id, title: '', line: '', photo: null }));

describe('出場的「下一位」（AC-ENT-03）', () => {
  it('還沒放過是第一位；放過就接著下一位；都放過了是 null', () => {
    expect(nextIntro(list, null)?.id).toBe('a');
    expect(nextIntro(list, { id: 'a', n: 0 })?.id).toBe('b');
    expect(nextIntro(list, { id: 'c', n: 2 })).toBeNull();
    expect(nextIntro([], null)).toBeNull();
  });
  it('剛放過的那一頁被刪掉：從原本的位置接下去，不重來也不跳過', () => {
    expect(nextIntro(list.slice(1), { id: 'a', n: 0 })?.id).toBe('b');
    expect(nextIntro([list[0]!, list[2]!], { id: 'b', n: 1 })?.id).toBe('c');
  });
  it('後台換了順序：接在那一位現在的位置後面', () => {
    expect(nextIntro([list[2]!, list[0]!, list[1]!], { id: 'c', n: 2 })?.id).toBe('a');
  });
});
