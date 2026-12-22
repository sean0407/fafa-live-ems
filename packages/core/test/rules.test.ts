import { describe, expect, it } from 'vitest';
import { autoDrawRules, CLAIM_NOTE_MAX, CLAIM_RULE, DRAW_RULES_MAX_CHARS, DRAW_RULES_MAX_LINES, drawRulesLines, normalizeClaimNote, normalizeDrawRules, type RulePrize } from '../src/index.js';

const p = (name: string, here: boolean, once: boolean): RulePrize => ({ name, here, once });

describe('舞台的抽獎規則（AC-DRW-13）', () => {
  it('全部獎項一樣時寫成一句', () => {
    expect(autoDrawRules([p('頭獎', true, true), p('二獎', true, true)])).toEqual(['要報到、人在現場才抽得到。', '每人最多中一個獎。', CLAIM_RULE]);
    expect(autoDrawRules([p('頭獎', false, false)])).toEqual(['不在現場也可能中獎。', '中過獎的人還可以再中其他獎。', CLAIM_RULE]);
  });

  it('混著設定時點名是哪些獎項；超過三個只列前三個再說共幾個', () => {
    const lines = autoDrawRules([p('頭獎', true, false), p('二獎', false, true), p('三獎', false, false)]);
    expect(lines[0]).toBe('「頭獎」要報到、人在現場才抽得到；其他獎項不在現場也可能中獎。');
    expect(lines[1]).toBe('抽「二獎」時，已經中過獎的人不會再被抽到。');
    const many = autoDrawRules([...'ABCDE'].map((n) => p(n, true, n !== 'E')));
    expect(many[1]).toBe('抽「A」「B」「C」等 4 個獎項時，已經中過獎的人不會再被抽到。');
  });

  it('獎項名稱太長只留前面', () => {
    const [line] = autoDrawRules([p('普獎：超商禮券伍佰元（每位同仁限領一份）', true, true), p('二獎', false, true)]);
    expect(line).toBe('「普獎：超商禮券伍佰…」要報到、人在現場才抽得到；其他獎項不在現場也可能中獎。');
  });

  it('還沒有獎項時只說怎麼領獎', () => {
    expect(autoDrawRules([])).toEqual([CLAIM_RULE]);
  });

  it('自訂文字：去掉空白與空行；空的表示用自動產生的', () => {
    expect(normalizeDrawRules('  第一條 \n\n\r\n 第二條  ')).toBe('第一條\n第二條');
    expect(normalizeDrawRules('  \n ')).toBeNull();
    // 審查回歸：C1 控制字元（U+0080～U+009F）也不收
    for (const c of ['\u0080', '\u0085', '\u009f']) expect(normalizeDrawRules(`a${c}b`), c).toBeUndefined();
    expect(normalizeDrawRules(null)).toBeNull();
  });

  it('自訂文字：太多行、太長、控制字元、不是文字都不收', () => {
    expect(normalizeDrawRules(Array.from({ length: DRAW_RULES_MAX_LINES + 1 }, (_, i) => `第${i}條`).join('\n'))).toBeUndefined();
    expect(normalizeDrawRules(Array.from({ length: DRAW_RULES_MAX_LINES }, (_, i) => `第${i}條`).join('\n'))).not.toBeUndefined();
    expect(normalizeDrawRules('字'.repeat(DRAW_RULES_MAX_CHARS + 1))).toBeUndefined();
    expect(normalizeDrawRules('字'.repeat(DRAW_RULES_MAX_CHARS))).toBe('字'.repeat(DRAW_RULES_MAX_CHARS));
    expect(normalizeDrawRules('a\u0007b')).toBeUndefined();
    expect(normalizeDrawRules('a\tb')).toBeUndefined();
    expect(normalizeDrawRules('a\u2028b')).toBeUndefined();
    expect(normalizeDrawRules(42)).toBeUndefined();
    expect(normalizeDrawRules(undefined)).toBeUndefined();
  });

  it('有自訂就用自訂的，沒有就自動產生', () => {
    const prizes = [p('頭獎', true, true)];
    expect(drawRulesLines(prizes, '只看這條\n還有這條')).toEqual(['只看這條', '還有這條']);
    expect(drawRulesLines(prizes, null)).toEqual(autoDrawRules(prizes));
    expect(drawRulesLines(prizes, '   ')).toEqual(autoDrawRules(prizes));
  });
});

describe('自訂的領獎說明（AC-DRW-13）', () => {
  const prizes = [p('頭獎', true, true)];
  it('寫了就換掉自動產生的最後一條；沒寫用固定的那一句；整段自己寫的規則不受影響', () => {
    expect(autoDrawRules(prizes, '請到舞台左側服務台，九點半前領獎')).toEqual(['要報到、人在現場才抽得到。', '每人最多中一個獎。', '請到舞台左側服務台，九點半前領獎']);
    expect(autoDrawRules([], '到服務台領獎')).toEqual(['到服務台領獎']);
    expect(drawRulesLines(prizes, null, '到服務台領獎').at(-1)).toBe('到服務台領獎');
    for (const none of [null, '', '   ']) expect(drawRulesLines(prizes, null, none).at(-1)).toBe(CLAIM_RULE);
    expect(drawRulesLines(prizes, '只看這條', '到服務台領獎')).toEqual(['只看這條']);
  });

  it('整理空白；空的表示沒寫', () => {
    expect(normalizeClaimNote('  請到　服務台  領獎 ')).toBe('請到 服務台 領獎');
    for (const none of [null, '', '  ', '　']) expect(normalizeClaimNote(none)).toBeNull();
    // 尖括號照樣是文字：畫面一律當純文字顯示
    expect(normalizeClaimNote('<b>服務台</b>')).toBe('<b>服務台</b>');
  });

  it('太長、換行、控制字元、不是文字都不收', () => {
    expect(normalizeClaimNote('字'.repeat(CLAIM_NOTE_MAX))).toBe('字'.repeat(CLAIM_NOTE_MAX));
    expect(normalizeClaimNote('𠮷'.repeat(CLAIM_NOTE_MAX))).toBe('𠮷'.repeat(CLAIM_NOTE_MAX));
    expect(normalizeClaimNote('字'.repeat(CLAIM_NOTE_MAX + 1))).toBeUndefined();
    for (const c of ['\n', '\r', '\t', '\u0000', '\u0007', '\u007f', '\u0085', '\u2028', '\u2029']) expect(normalizeClaimNote(`a${c}b`), JSON.stringify(c)).toBeUndefined();
    for (const v of [42, undefined, {}, ['x'], true]) expect(normalizeClaimNote(v)).toBeUndefined();
  });
});
