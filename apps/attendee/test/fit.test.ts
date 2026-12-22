import { describe, expect, it } from 'vitest';
import { blendsIn, isLongOption, OPTION_LONG_OVER, tableUnits } from '../src/fit';

describe('桌次的字寬（報到卡上桌次放多大）', () => {
  it('一兩個數字：最少 1.2 個字寬，放到最大', () => {
    expect(tableUnits('12')).toBe(1.2);
    expect(tableUnits('7')).toBe(1.2);
  });
  it('中文字算一個字寬，數字、小寫與空白算 0.6', () => {
    expect(tableUnits('第3桌')).toBe(2.6);
    expect(tableUnits('貴賓席')).toBe(3);
    expect(tableUnits('第 12 桌靠舞台左側貴賓區')).toBe(12.4);
  });
  it('審查回歸：大寫字母比較寬，算 0.75（全大寫的桌次不會大到在字中間折行）', () => {
    expect(tableUnits('A1')).toBe(1.4);
    expect(tableUnits('ABCD')).toBe(3);
    expect(tableUnits('ABCD')).toBeGreaterThan(tableUnits('1234'));
  });
  it('字越多數字越大（樣式拿它當除數，字就越小）', () => {
    expect(tableUnits('現場安排')).toBeGreaterThan(tableUnits('A1'));
  });
});

describe('答案鈕上的長選項', () => {
  it('一般長度不縮字', () => {
    expect(isLongOption('日月潭')).toBe(false);
    expect(isLongOption('一二三四五六七八九十一二')).toBe(false);
    expect(isLongOption('True or False')).toBe(false);
  });
  it(`超過 ${OPTION_LONG_OVER} 個字寬就縮字`, () => {
    expect(isLongOption('一二三四五六七八九十一二三')).toBe(true);
    expect(isLongOption('大約十年，從第一間辦公室開始算起的年資')).toBe(true);
    expect(isLongOption('The quick brown fox jumps')).toBe(true);
  });
});

describe('答案鈕跟整頁的底分不分得開', () => {
  it('顏色差很多：不用邊線', () => {
    expect(blendsIn('#35b98a', '#0c5a47')).toBe(false);
    expect(blendsIn('#f4c534', '#0d0f13')).toBe(false);
  });
  it('審查回歸：主辦主色剛好跟選項同色或很接近（摸彩券的底就是主色）：要加邊線', () => {
    expect(blendsIn('#1c2f7a', '#1c2f7a')).toBe(true);
    expect(blendsIn('#c4381f', '#c4301b')).toBe(true);
    expect(blendsIn('#f4c534', '#ffd60a')).toBe(true);
  });
  it('不知道底是什麼（有背景圖）：一律加', () => {
    expect(blendsIn('#35b98a', null)).toBe(true);
    expect(blendsIn('#35b98a', undefined)).toBe(true);
  });
});
