import { DEFAULT_THEME, normalizeTheme, readableOn, THEMES, type Theme } from './color.js';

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
