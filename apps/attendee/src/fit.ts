import { unitsOf } from '@fafa/core/quiz-look';

// 手機頁上「字要多大」「要不要加邊線」的判斷（樣式照這裡算出來的結果排）。

/**
 * 桌次有幾個字寬：報到卡上桌次是最大的字，字數少（12、A1）放到最大，字多就照寬度縮小。
 * 最少算 1.2 個字寬，一個字的桌次也不會大到撐破卡片。
 */
export function tableUnits(table: string): number {
  return Math.max(1.2, Math.round(unitsOf(table) * 10) / 10);
}

// 答案鈕的判斷和後台的手機預覽共用一份
export { blendsIn, isLongOption, OPTION_LONG_OVER } from '@fafa/core/quiz-look';
