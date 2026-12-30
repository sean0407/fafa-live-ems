import { describe, expect, it } from 'vitest';
import { LAYOUT_ITEMS, LAYOUT_START, LAYOUT_VIEWS, movePlace, nudge, overlaps, parseStageLayout, readStageLayout, realign, snapTo } from '../src/stage-layout';

describe('大螢幕自己排位置（AC-CUS-06、07）', () => {
  it('起始位置每一塊都有、都合格', () => {
    for (const v of LAYOUT_VIEWS) { expect(Object.keys(LAYOUT_START[v]).sort()).toEqual(Object.keys(LAYOUT_ITEMS[v]).sort()); expect(parseStageLayout({ [v]: LAYOUT_START[v] })).toEqual({ [v]: LAYOUT_START[v] }); }
  });
  it('收資料：超出範圍、不認得、缺一塊、夾帶別的東西都不收；QR 不能縮小', () => {
    const s = LAYOUT_START.standby, w = LAYOUT_START.welcome, t = s.title!;
    for (const v of ['x', [], { draw: s }, { standby: null }, { standby: { title: t } }, { standby: { ...s, qr: t } }, { standby: { ...s, title: { ...t, x: 101 } } }, { standby: { ...s, title: { ...t, y: Number.NaN } } },
      { standby: { ...s, title: { ...t, s: 201 } } }, { standby: { ...s, title: { ...t, a: 'x' } } }, { standby: { ...s, title: { ...t, css: 'url(x)' } } }, { welcome: { ...w, qr: { ...w.qr, s: 99 } } }]) expect(parseStageLayout(v), JSON.stringify(v)).toBeUndefined();
    expect(parseStageLayout(null)).toEqual({});
    expect(parseStageLayout({ standby: { ...s, title: { ...t, x: 12.3456 } } })!.standby!.title!.x).toBe(12.3);
  });
  it('讀存著的：壞掉的那個畫面照主題排，其他照用', () => {
    expect(readStageLayout({ standby: LAYOUT_START.standby, welcome: { title: 1 }, x: 2 })).toEqual({ standby: LAYOUT_START.standby });
    for (const v of [undefined, null, 'x', []]) expect(readStageLayout(v)).toEqual({});
  });
  it('超出畫面推回來；放不下的置中', () => {
    expect(nudge({ l: -5, r: 20, t: 10, b: 20 })).toEqual({ x: 7, y: 0 });
    expect(nudge({ l: 90, r: 110, t: 95, b: 105 })).toEqual({ x: -12, y: -7 });
    expect(nudge({ l: 0, r: 120, t: 10, b: 20 })).toEqual({ x: -10, y: 0 });
  });
  it('吸到中線與邊界；重疊的判斷；換對齊時留在原地', () => {
    expect(snapTo({ l: 40.5, r: 60.5, t: 4.2, b: 14 })).toMatchObject({ x: -0.5, v: 50, h: 5 });
    expect(snapTo({ l: 20, r: 40, t: 20, b: 30 })).toEqual({ x: 0, y: 0, v: null, h: null });
    expect(overlaps({ l: 0, r: 10, t: 0, b: 10 }, { l: 10, r: 20, t: 0, b: 10 })).toBe(false);
    expect(overlaps({ l: 0, r: 10, t: 0, b: 10 }, { l: 9, r: 20, t: 9, b: 20 })).toBe(true);
    const b = { l: 30, r: 50, t: 0, b: 5 }, p = { x: 40, y: 2, s: 100, a: 'c' as const };
    expect([realign(p, 'l', b).x, realign(p, 'r', b).x]).toEqual([30, 50]);
    expect(movePlace(p, -99, 0.55)).toMatchObject({ x: 0, y: 2.6 });
  });
});
