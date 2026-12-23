import { describe, expect, it } from 'vitest';
import { discPath, HALL_TABLES } from '@fafa/ui/stage-hall';

// 圓桌主題的桌子排到畫面右邊會切掉一半：切掉的部分不能真的畫出去，不然手機寬度的縮圖會跑出頁面。
describe('宴會廳的圖不畫出畫面', () => {
  it('整個在畫面裡的圓照畫，整個在外面的不畫，壓到邊的只畫到邊', () => {
    expect(discPath(100, 100, 29)).toContain('M71 100');
    expect(discPath(1700, 100, 56)).toBeNull();
    // 圓心在畫面裡：留下大半邊；圓心在外面：只剩一小片
    expect(discPath(1590, 100, 56)).toMatch(/^M1600 44\.9A56 56 0 1 0 1600 155\.1z$/);
    expect(discPath(1640, 100, 56)).toMatch(/^M1600 60\.8A56 56 0 0 0 1600 139\.2z$/);
  });
  it('每一桌（含往右讓給活動 QR 的位置）都沒有超過右邊的座標', () => {
    for (const [x, y] of HALL_TABLES) for (const shift of [0, 152]) for (const r of [11, 29, 56]) {
      const d = discPath(x + shift, y, r);
      if (d?.startsWith('M1600')) continue;
      if (d) expect(x + shift + r).toBeLessThanOrEqual(1600);
    }
  });
});
