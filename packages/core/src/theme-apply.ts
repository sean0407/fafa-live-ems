import { normalizeTheme, type Theme } from './color.js';
import { themeVars, type ThemeMode } from './theme.js';

// 把主題套到整個頁面，以及字型檔的規則（U129 選 a）。
// 只給舞台、控台、報到站、後台用：參加者手機頁不載入這個檔（它只用 theme.ts 算顏色、一律系統字型）。

/** 這個主題用到的字型檔（只有舞台、控台、報到站、後台會載入；參加者頁不用）。大的是中文字型。 */
export const THEME_FONTS: Record<Theme, { cjk: string | null; small: string[] }> = {
  newspaper: { cjk: '/fonts/fafa-serif-900.woff2', small: [] },
  broadcast: { cjk: '/fonts/fafa-sans-900.woff2', small: ['/fonts/fafa-condensed-600.woff2'] },
  ticket: { cjk: null, small: ['/fonts/fafa-slab-800.woff2'] },
};
export function themeFontUrls(theme: unknown): string[] {
  const f = THEME_FONTS[normalizeTheme(theme)];
  return [...(f.cjk ? [f.cjk] : []), ...f.small];
}

let claimedCjk: Theme | null = null;
/**
 * 兩個中文字型檔各約 1 MB：一個頁面同時只用其中一個。
 * 整頁的主題（applyTheme）優先；頁面裡另外畫的區塊（後台的主視覺預覽）第一個用到中文字型的先佔，
 * 之後別的主題要用另一個時回 false，那一塊就改用系統字型。
 */
export function claimWebFont(themeInput: unknown): boolean {
  const theme = normalizeTheme(themeInput);
  if (!THEME_FONTS[theme].cjk) return true;
  claimedCjk ??= theme;
  return claimedCjk === theme;
}
/** 只給測試用：忘掉這個頁面已經佔用的中文字型。 */
export function resetWebFontClaim(): void { claimedCjk = null; }

/** 可以套主題的東西（瀏覽器裡的 <html> 或任何元素；core 不依賴瀏覽器，所以只寫用得到的部分）。 */
export interface ThemeRoot { dataset: Record<string, string | undefined>; style: { setProperty(name: string, value: string): void } }

/**
 * 把主題套到整個頁面（控台、報到站、後台）：主題名稱放在 data-theme，顏色放成 CSS 變數。
 * 整頁的主題一定用自己的字型（頁面裡其他主題的預覽區塊讓給它，改用系統字型）。
 */
export function applyTheme(root: ThemeRoot, themeInput: unknown, primary: string | null | undefined, mode: ThemeMode = 'tool'): void {
  const theme = normalizeTheme(themeInput);
  if (THEME_FONTS[theme].cjk) claimedCjk = theme;
  root.dataset.theme = theme;
  root.dataset.mode = mode;
  root.dataset.fonts = 'web';
  for (const [name, value] of Object.entries(themeVars(theme, primary, mode))) root.style.setProperty(name, value);
}
