import { TWO_PAGES } from '@fafa/core/admin-place';

/** 這台電腦是不是改用舊的兩頁做法；存不了就用新的 */
export const twoPages = (): boolean => { try { return localStorage.getItem(TWO_PAGES) === '1'; } catch { return false; } };
export function setTwoPages(on: boolean): void { try { if (on) localStorage.setItem(TWO_PAGES, '1'); else localStorage.removeItem(TWO_PAGES); } catch { /* 存不了就維持新的 */ } }
