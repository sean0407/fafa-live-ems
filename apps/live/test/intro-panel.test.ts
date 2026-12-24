import { describe, expect, it } from 'vitest';
import type { StageIntro } from '@fafa/protocol';
import { latestSeen, nextIntro } from '../src/IntroPanel';

const list = ['a', 'b', 'c'].map((id): StageIntro => ({ id, kind: 'guest', name: id, title: '', line: '', photo: null }));

describe('出場的「下一位」（AC-ENT-03）', () => {
  it('還沒放過是第一位；放過就接著下一位；都放過了是 null', () => {
    expect(nextIntro(list, null)?.id).toBe('a');
    expect(nextIntro(list, { id: 'a', n: 0, at: 0 })?.id).toBe('b');
    expect(nextIntro(list, { id: 'c', n: 2, at: 0 })).toBeNull();
    expect(nextIntro([], null)).toBeNull();
  });
  it('剛放過的那一頁被刪掉：從原本的位置接下去，不重來也不跳過', () => {
    expect(nextIntro(list.slice(1), { id: 'a', n: 0, at: 0 })?.id).toBe('b');
    expect(nextIntro([list[0]!, list[2]!], { id: 'b', n: 1, at: 0 })?.id).toBe('c');
  });
  it('審查回歸：換一台電腦接手，接在房間記得的那一位後面；這台比較新就用這台的（離線時放的）', () => {
    const now = 1_000_000_000_000;
    expect(latestSeen(list, null, { id: 'b', at: now - 1000 }, now)).toEqual({ id: 'b', n: 1, at: now - 1000 });
    expect(latestSeen(list, { id: 'a', n: 0, at: now - 5000 }, { id: 'b', at: now - 1000 }, now)?.id).toBe('b');
    expect(latestSeen(list, { id: 'c', n: 2, at: now - 500 }, { id: 'b', at: now - 1000 }, now)?.id).toBe('c');
    expect(latestSeen(list, { id: 'a', n: 0, at: now - 5000 }, { id: '刪掉了', at: now - 1000 }, now)?.id).toBe('a');
  });
  it('審查回歸：前一天試放過，當天從第一位開始', () => {
    const now = 1_000_000_000_000;
    expect(latestSeen(list, { id: 'c', n: 2, at: now - 13 * 3_600_000 }, { id: 'c', at: now - 13 * 3_600_000 }, now)).toBeNull();
  });
  it('後台換了順序：接在那一位現在的位置後面', () => {
    expect(nextIntro([list[2]!, list[0]!, list[1]!], { id: 'c', n: 2, at: 0 })?.id).toBe('a');
  });
});
