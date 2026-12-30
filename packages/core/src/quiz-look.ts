import { contrast, DEFAULT_THEME, normalizeTheme, readableOn, THEMES, type Theme } from './color.js';

// 問答選項的樣子（控台、舞台、手機共用；手機頁只載入這個小檔案，不載入整個 core）。
// 每個選項同時有字母、形狀、顏色、文字，色盲或黑白投影也分得出來（AC-UXD-04）。

export const OPTION_LETTERS = ['A', 'B', 'C', 'D'] as const;
export const OPTION_SHAPES = ['circle', 'square', 'triangle', 'star'] as const;
export type OptionShape = (typeof OPTION_SHAPES)[number];

// 每種主題各一組。四個顏色的亮度拉開，所以黑白投影、紅綠或藍黃色盲時也分得出來
// （測試會在灰階與三種色盲模擬下檢查）。這四個顏色是固定的，不跟主辦的主色走：主色怎麼選，選項都分得出來。
export const OPTION_THEMES = THEMES;
export type OptionTheme = Theme;
export const OPTION_PALETTES: Record<Theme, readonly [string, string, string, string]> = {
  roundtable: ['#1c2f7a', '#c4381f', '#35b98a', '#f4c534'],
  newspaper: ['#1c2f7a', '#c4381f', '#35b98a', '#f4c534'],
  broadcast: ['#213bac', '#e65131', '#19c37d', '#ffe45c'],
  ticket: ['#1c2f7a', '#c4381f', '#35b98a', '#f4c534'],
  blank: ['#213bac', '#e65131', '#19c37d', '#ffe45c'],
};
export const DEFAULT_OPTION_THEME: Theme = DEFAULT_THEME;

/** 第 i 個選項的字母、形狀、底色與字色。 */
export function optionLook(i: number, theme: unknown = DEFAULT_OPTION_THEME): { letter: string; shape: OptionShape; bg: string; fg: string } {
  const bg = OPTION_PALETTES[normalizeTheme(theme)][i % 4]!;
  return { letter: OPTION_LETTERS[i % 4]!, shape: OPTION_SHAPES[i % 4]!, bg, fg: readableOn(bg) };
}

/** 舞台的作答進度條：已作答的人佔這一題現在可以作答的人幾成（0～1，最多 1）。不知道有幾個人（或沒有）時回 null，只顯示人數。 */
export function answeredShare(count: number | undefined, phones: number | undefined): number | null {
  if (count === undefined || !(count >= 0) || phones === undefined || !(phones > 0)) return null;
  return Math.min(1, count / phones);
}

/** 英數與半形符號比中文字窄：算成 0.6 個字寬；大寫字母比較寬（粗體的 W、M 更寬），算 0.75。 */
export const unitsOf = (text: string) => [...text].reduce((n, c) => n + (/[A-Z]/.test(c) ? 0.75 : (c.codePointAt(0) ?? 0) < 0x2e80 ? 0.6 : 1), 0);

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

/**
 * 按了問答的指令，大螢幕要不要換到問答（線上的房間和離線的控台同一套規則）。
 * 救場要操作的人自己收起；轉動中的抽獎不蓋掉；全黑只有「給人看」的指令（開始一場、換排行）才掀開。
 */
export function quizTakesStage(scene: string | null, spinning: boolean, show: boolean, to: 'quiz' | 'party' = 'quiz'): boolean {
  return scene !== to && scene !== 'hold' && !spinning && (show || scene !== 'blackout');
}
