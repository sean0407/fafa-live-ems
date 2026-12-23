import { normalizeTheme, THEMES, type Theme } from '@fafa/core/color';
import { applyTheme } from '@fafa/core/theme-apply';

// 後台自己的外觀（T02e）：四選一，存在這台裝置（不影響別人）。不吃主辦主色，用主題自己的預設主色。
const KEY = 'fafa.admin.theme';

export const ADMIN_THEME_LABELS: Record<Theme, string> = { roundtable: '圓桌', newspaper: '號外', broadcast: '轉播', ticket: '摸彩券' };
export const ADMIN_THEMES = THEMES;

export function adminTheme(): Theme {
  try { return normalizeTheme(localStorage.getItem(KEY)); } catch { return normalizeTheme(null); }
}

export function setAdminTheme(theme: Theme): void {
  try { localStorage.setItem(KEY, theme); } catch { /* 存不了就只換這次 */ }
  applyAdminTheme(theme);
}

export function applyAdminTheme(theme: Theme = adminTheme()): void {
  applyTheme(document.documentElement, theme, null, 'admin');
}
