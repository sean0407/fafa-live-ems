import { normalizeTheme, type SceneKind, type Theme } from './color.js';
import type { BuiltInFont, StageFont } from './stage-custom.js';
import { themeMark, themeVars, type ThemeMode } from './theme.js';

// 把主題套到整個頁面，以及字型檔的規則（U129 選 a）。
// 只給舞台、控台、報到站、後台用：參加者手機頁不載入這個檔（它只用 theme.ts 算顏色、一律系統字型）。

/**
 * 這個主題用到的字型檔（只有舞台、控台、報到站、後台會載入；參加者頁不用）。大的是中文字型。
 * stageOnly：中文字型只給舞台畫框用（U143）。圓桌（預設）與摸彩券的後台、報到站（常用手機開）不為了標題多抓 0.9 MB；
 * 舞台用系統的粗黑體時，Mac 會拿到日文字型，「辦、桌、你」這些字會變細，所以要帶自己的。
 */
export const THEME_FONTS: Record<Theme, { cjk: string; stageOnly?: true; small: string[] }> = {
  roundtable: { cjk: '/fonts/fafa-sans-900.woff2', stageOnly: true, small: [] },
  newspaper: { cjk: '/fonts/fafa-serif-900.woff2', small: [] },
  broadcast: { cjk: '/fonts/fafa-sans-900.woff2', small: ['/fonts/fafa-condensed-600.woff2'] },
  ticket: { cjk: '/fonts/fafa-sans-900.woff2', stageOnly: true, small: ['/fonts/fafa-slab-800.woff2'] },
  blank: { cjk: '/fonts/fafa-sans-900.woff2', stageOnly: true, small: ['/fonts/fafa-condensed-600.woff2'] },
};
/** 主辦選的字體用哪個檔。選了就用它代替主題自己的中文字型 */
export const STAGE_FONT_URLS: Record<BuiltInFont, string> = {
  sans: '/fonts/fafa-sans-900.woff2', serif: '/fonts/fafa-serif-900.woff2', round: '/fonts/fafa-round-400.woff2',
  kai: '/fonts/fafa-kai-700.woff2', hand: '/fonts/fafa-hand-400.woff2', poster: '/fonts/fafa-poster-400.woff2',
};
/**
 * 這個主題會用到的字型檔（給離線資料先存起來；存著不等於會下載到畫面上）。
 * scene：大螢幕用的立體場景。摸彩箱的大字和官網一樣是宋體；電腦演不動、退回平面版時用的是黑體，所以兩個都存。
 */
export function themeFontUrls(theme: unknown, scene: SceneKind | null = null, font: StageFont | null = null): string[] {
  const f = THEME_FONTS[normalizeTheme(theme)];
  if (font === 'own') return [...f.small]; // 公司字型不在公開網址，由舞台自己讀（@fafa/ui/company-font）
  if (font) return [STAGE_FONT_URLS[font], ...f.small];
  return [...(scene === 'box' ? [THEME_FONTS.newspaper.cjk] : []), f.cjk, ...f.small];
}

let claimedCjk: string | null = null;
/**
 * 兩個中文字型檔各約 1 MB：一個頁面同時只用其中一個。
 * 整頁的主題（applyTheme）優先；頁面裡另外畫的區塊（後台的主視覺預覽）第一個用到中文字型的先佔，
 * 之後別的主題要用另一個時回 false，那一塊就改用系統字型。圓桌、轉播、摸彩券是同一個檔，可以一起用。
 */
export function claimWebFont(themeInput: unknown, scene: SceneKind | null = null): boolean {
  const cjk = themeFontUrls(themeInput, scene)[0]!;
  claimedCjk ??= cjk;
  return claimedCjk === cjk;
}
/** 只給測試用：忘掉這個頁面已經佔用的中文字型。 */
export function resetWebFontClaim(): void { claimedCjk = null; }

/** 可以套主題的東西（瀏覽器裡的 <html> 或任何元素；core 不依賴瀏覽器，所以只寫用得到的部分）。 */
export interface ThemeRoot { dataset: Record<string, string | undefined>; style: { setProperty(name: string, value: string): void } }

/**
 * 把主題套到整個頁面（控台、報到站、後台）：主題名稱放在 data-theme，顏色放成 CSS 變數。
 * 整頁的主題一定用自己的字型（頁面裡其他主題的預覽區塊讓給它，改用系統字型）；整頁是圓桌或摸彩券時頁面本身沒用到中文字型，不佔。
 */
export function applyTheme(root: ThemeRoot, themeInput: unknown, primary: string | null | undefined, mode: ThemeMode = 'tool'): void {
  const theme = normalizeTheme(themeInput);
  if (!THEME_FONTS[theme].stageOnly) claimedCjk = THEME_FONTS[theme].cjk;
  root.dataset.theme = themeMark(theme)['data-theme'];
  if (theme === 'blank') root.dataset.blank = ''; else delete root.dataset.blank;
  root.dataset.mode = mode;
  root.dataset.fonts = 'web';
  for (const [name, value] of Object.entries(themeVars(theme, primary, mode))) root.style.setProperty(name, value);
}
