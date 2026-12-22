import { describe, expect, it } from 'vitest';
import { visibleRegion } from '../src/Scanner';

describe('相機只辨識畫面上看得到的範圍', () => {
  it('橫的影片放進直的框：左右被裁掉的部分不辨識', () => {
    // 1280×720 的影片用 cover 放進 300×400 的框：高度塞滿，寬度只看得到中間 540
    expect(visibleRegion(1280, 720, 300, 400)).toEqual({ x: 370, y: 0, w: 540, h: 720 });
  });
  it('直的影片放進橫的框：上下被裁掉的部分不辨識', () => {
    expect(visibleRegion(720, 1280, 400, 300)).toEqual({ x: 0, y: 370, w: 720, h: 540 });
  });
  it('比例一樣：整個畫面', () => {
    expect(visibleRegion(1280, 960, 320, 240)).toEqual({ x: 0, y: 0, w: 1280, h: 960 });
  });
  it('還不知道大小時不會算出奇怪的數字', () => {
    expect(visibleRegion(0, 0, 300, 400)).toEqual({ x: 0, y: 0, w: 0, h: 0 });
    expect(visibleRegion(1280, 720, 0, 0)).toEqual({ x: 0, y: 0, w: 1280, h: 720 });
  });
});
