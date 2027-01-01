import { describe, expect, it } from 'vitest';
import { LAYOUT_START } from '@fafa/core/stage-layout';
import { buildLook, publicLook } from '@fafa/core/color';
import { heldLook, readRememberedLook, type EventLook } from '../src/look';

// T11c 回歸：舞台斷網重開時用上次記下來的主視覺，得獎者顯示格式與自訂規則不能掉回預設。
describe('舞台記下來的主視覺', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  it('得獎者顯示格式、自訂規則、領獎說明都留著', () => {
    const look = publicLook(buildLook(id, { theme: 'broadcast', primary: '#e5182a', winner: { show: 'name_no', mask: true }, rules: '到服務台領獎', claim: '九點半前領', texts: { title: '沃克思之夜' }, layout: { standby: LAYOUT_START.standby } }));
    const back = readRememberedLook(id, JSON.stringify({ name: '尾牙', look }));
    expect(back?.look).toMatchObject({ theme: 'broadcast', winner: { show: 'name_no', mask: true }, rules: '到服務台領獎', claim: '九點半前領', texts: { title: '沃克思之夜' }, layout: { standby: LAYOUT_START.standby } });
  });
  it('壞掉的不用；不合格的設定退回預設', () => {
    expect(readRememberedLook(id, '{')).toBeNull();
    expect(readRememberedLook(id, null)).toBeNull();
    const back = readRememberedLook(id, JSON.stringify({ name: '尾牙', look: { winner: { show: 'evil', mask: 1 }, rules: 'a\u0007b', claim: 'a\nb' } }));
    expect(back?.look).toMatchObject({ winner: { show: 'name_dept', mask: false }, rules: null, claim: null });
  });
});

// O03（AC-ONE-09）：正式進行中改外觀，大螢幕正在播的那一個畫面不會自己變。
describe('大螢幕留著原本的外觀', () => {
  const v = (theme: 'broadcast' | 'ticket', more: object = {}): EventLook => ({ name: '尾牙', look: publicLook(buildLook('00000000-0000-4000-8000-000000000001', { theme })), running: true, loaded: true, settled: true, ...more }) as EventLook;
  const old = heldLook(null, v('broadcast'), 'standby');
  it('改了外觀：同一個畫面留著舊的；按更新、或換到下一個畫面才換', () => {
    expect(heldLook(old, v('ticket'), 'standby').v.look.theme).toBe('broadcast');
    expect(heldLook(old, v('ticket', { puts: 1 }), 'standby').v.look.theme).toBe('ticket');
    expect(heldLook(old, v('ticket'), 'rules').v.look.theme).toBe('ticket');
  });
  it('還沒正式開始、或還沒跟伺服器確認過主題：馬上換', () => {
    expect(heldLook(old, v('ticket', { running: false }), 'standby').v.look.theme).toBe('ticket');
    expect(heldLook(heldLook(null, v('broadcast', { settled: false, running: undefined }), 'standby'), v('ticket'), 'standby').v.look.theme).toBe('ticket');
  });
  it('第一次沒讀到、先用預設或這台記下來的：之後讀到就馬上換，不會一直留著', () => {
    const guess = heldLook(null, v('broadcast', { running: undefined, settled: true }), 'standby');
    expect(heldLook(guess, v('ticket'), 'standby').v.look.theme).toBe('ticket');
  });
  it('試用、彩排的標示不等人按，馬上換；主題還是舊的', () => {
    const next = v('ticket');
    const got = heldLook(old, { ...next, look: { ...next.look, trial: true } }, 'standby').v.look;
    expect([got.theme, got.trial]).toEqual(['broadcast', true]);
  });
});
