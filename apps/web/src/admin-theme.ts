import { normalizeTheme, THEMES, type Theme } from '@fafa/core/color';
import { applyTheme } from '@fafa/core/theme-apply';

// 後台自己的外觀（T02e）：四選一，存在這台裝置（不影響別人）。不吃主辦主色，用主題自己的預設主色。
const KEY = 'fafa.admin.theme';

type AdminTheme = Exclude<Theme, 'blank'>;
export const ADMIN_THEME_LABELS: Record<AdminTheme, string> = { roundtable: '圓桌', newspaper: '號外', broadcast: '轉播', ticket: '摸彩券' };
/** 空白是給大螢幕放自己背景圖用的，後台沒有這一種 */
export const ADMIN_THEMES = THEMES.filter((t) => t !== 'blank');

export function adminTheme(): AdminTheme {
  const t = (v: unknown): AdminTheme => { const n = normalizeTheme(v); return n === 'blank' ? 'roundtable' : n; };
  try { return t(localStorage.getItem(KEY)); } catch { return t(null); }
}

export function setAdminTheme(theme: Theme): void {
  try { localStorage.setItem(KEY, theme); } catch { /* 存不了就只換這次 */ }
  applyAdminTheme(theme);
}

export function applyAdminTheme(theme: Theme = adminTheme()): void {
  applyTheme(document.documentElement, theme, null, 'admin');
}
