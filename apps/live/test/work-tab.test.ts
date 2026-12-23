import { describe, expect, it } from 'vitest';
import { firstTab } from '../src/Work';

describe('剛打開控台時的操作區', () => {
  it('審查回歸：這台記的是抽獎、別台已經換到問答：連上後以房間說的為準', () => {
    const local = firstTab('draw', false);
    expect(local).toEqual({ tab: 'draw', settled: false });
    expect(firstTab('quiz', true)).toEqual({ tab: 'quiz', settled: true });
  });
  it('待機這類沒有對應面板的場景：不換，但聽到房間後就算定下來', () => {
    expect(firstTab('standby', true)).toEqual({ tab: null, settled: true });
  });
});
