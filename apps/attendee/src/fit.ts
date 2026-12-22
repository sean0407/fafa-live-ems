import { contrast } from '@fafa/core/color';

// 手機頁上「字要多大」「要不要加邊線」的判斷（樣式照這裡算出來的結果排）。

/** 英數與半形符號比中文字窄：算成 0.6 個字寬；大寫字母比較寬（粗體的 W、M 更寬），算 0.75。 */
const unitsOf = (text: string) => [...text].reduce((n, c) => n + (/[A-Z]/.test(c) ? 0.75 : (c.codePointAt(0) ?? 0) < 0x2e80 ? 0.6 : 1), 0);

/**
 * 桌次有幾個字寬：報到卡上桌次是最大的字，字數少（12、A1）放到最大，字多就照寬度縮小。
 * 最少算 1.2 個字寬，一個字的桌次也不會大到撐破卡片。
 */
export function tableUnits(table: string): number {
  return Math.max(1.2, Math.round(unitsOf(table) * 10) / 10);
}

/** 答案鈕上的選項超過這個字寬就縮字（按鈕寬度在 320 寬的手機上約 6 個字）。 */
export const OPTION_LONG_OVER = 12;
export function isLongOption(option: string): boolean {
  return unitsOf(option) > OPTION_LONG_OVER;
}

/** 色塊跟底色分得開的最低對比（跟主題顏色那邊同一個數字）。 */
const MIN_BLOCK_CONTRAST = 1.5;
/**
 * 答案鈕直接排在整頁的底上。底色跟某一顆的顏色太接近時（摸彩券的底就是主辦主色，主色剛好選了深藍或紅），
 * 那一顆要加一圈邊線才看得出是按鈕。不知道底是什麼（有背景圖）時一律加。
 */
export function blendsIn(block: string, ground: string | null | undefined): boolean {
  return !ground || contrast(block, ground) < MIN_BLOCK_CONTRAST;
}
