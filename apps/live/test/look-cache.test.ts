import { describe, expect, it } from 'vitest';
import { LAYOUT_START } from '@fafa/core/stage-layout';
import { buildLook, publicLook } from '@fafa/core/color';
import { readRememberedLook } from '../src/look';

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
