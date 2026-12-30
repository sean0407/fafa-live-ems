import { describe, expect, it } from 'vitest';
import { buildLook, cheerParts, normalizeStageText, parseStageTexts, readStageTexts, STAGE_TEXT_KEYS, STAGE_TEXTS } from '../src';

describe('大螢幕的標題文字（AC-CUS-01、02）', () => {
  it('頭尾與連續空白整理掉；空的是用預設；太長、換行、控制字元不收', () => {
    expect(normalizeStageText('welcome', '  歡迎　 回家 ')).toBe('歡迎 回家');
    expect(normalizeStageText('welcome', '   ')).toBeNull();
    expect(normalizeStageText('welcome', null)).toBeNull();
    for (const v of ['一\n二', 'a\u0007', 12, {}, ['x']]) expect(normalizeStageText('welcome', v)).toBeUndefined();
    // 字數照看到的字算，不照電腦的長度
    for (const k of STAGE_TEXT_KEYS) { expect(normalizeStageText(k, '𠮷'.repeat(STAGE_TEXTS[k].max))).not.toBeUndefined(); expect(normalizeStageText(k, '字'.repeat(STAGE_TEXTS[k].max + 1))).toBeUndefined(); }
  });
  it('收資料時：不認得的項目、有一項不合格就整份不收', () => {
    expect(parseStageTexts({ title: ' 沃克思之夜 ', sub: '' })).toEqual({ title: '沃克思之夜' });
    expect(parseStageTexts(null)).toEqual({});
    for (const v of ['x', [], { qr: '掃這裡' }, { __proto__x: 'a' }, { title: '字'.repeat(41) }, { title: '好', sub: 3 }]) expect(parseStageTexts(v)).toBeUndefined();
  });
  it('讀存著的資料時：壞掉的那一項用預設，其他照用；舊活動沒有這份資料也能讀', () => {
    expect(readStageTexts({ title: '好', sub: 5, other: 'x' })).toEqual({ title: '好' });
    for (const v of [undefined, null, 'x', []]) expect(readStageTexts(v)).toEqual({});
    expect(buildLook('11111111-1111-4111-8111-111111111111', { texts: { rules: '怎麼抽' } }).texts).toEqual({ rules: '怎麼抽' });
  });
  it('恭喜句：{人數} 換成人數，放哪裡都可以；沒寫就不顯示；沒改過和以前一樣', () => {
    const say = (t: string | undefined) => cheerParts(t).map((s) => (s === null ? '3' : s)).join('');
    expect(say(undefined)).toBe('恭喜 3 位得獎者');
    expect(say('{人數} 位幸運兒！')).toBe('3 位幸運兒！');
    expect(say('恭喜發財')).toBe('恭喜發財');
    expect(say('恭喜{人數}')).toBe('恭喜3');
    expect(cheerParts('{人數}')).toEqual([null]);
  });
});
