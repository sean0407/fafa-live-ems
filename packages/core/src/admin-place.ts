import { reconcileTarget } from './offline-control.js';

// 後台現在開到哪裡，記在網址的 # 後面（不送到伺服器）：重新整理、上一頁、把連結傳給同事都回到同一頁。

export const ADMIN_TABS = ['home', 'roster', 'flow', 'prizes', 'quiz', 'intro', 'music', 'party', 'look', 'live', 'rehearsal', 'watch', 'results', 'settings'] as const;
export type AdminTab = (typeof ADMIN_TABS)[number];
export interface AdminPlace { id: string; tab: AdminTab }

const PLACE = /^#event:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?::([a-z]+))?$/;

export const adminHash = (p: AdminPlace): string => `#event:${p.id}${p.tab === 'home' ? '' : `:${p.tab}`}`;

/** 讀網址：沒有開活動（或看不懂）是 null；控台的「開啟對帳」連結開到結果那一頁。 */
export function adminPlace(hash: string): AdminPlace | null {
  const reconcile = reconcileTarget(hash);
  if (reconcile) return { id: reconcile, tab: 'results' };
  const m = PLACE.exec(hash);
  if (!m) return null;
  return { id: m[1]!, tab: (ADMIN_TABS as readonly string[]).includes(m[2] ?? '') ? (m[2] as AdminTab) : 'home' };
}

/** 一頁式控台裡能直接打開的那一塊，記在控台網址的 #go= 後面 */
export const DESK_PARTS = ['roster', 'checkin', 'look', 'flow', 'draw', 'quiz', 'intro', 'music', 'party'] as const;
export type DeskPart = (typeof DESK_PARTS)[number];
/** 搬進控台的後台分頁 → 控台的哪一塊（'' 是打開控台就好）。沒列的（活動資料、顧場、結果）留在後台 */
const MOVED: Partial<Record<AdminTab, DeskPart | ''>> = { home: '', rehearsal: '', roster: 'roster', flow: 'flow', prizes: 'draw', quiz: 'quiz', intro: 'intro', music: 'music', party: 'party', look: 'look', live: 'checkin' };

/** 這個後台分頁現在在控台的網址；還留在後台的是 null（AC-ONE-19） */
export function deskUrl(p: AdminPlace): string | null {
  const part = MOVED[p.tab];
  return part === undefined ? null : `/live/console/${p.id}${part && `#go=${part}`}`;
}
/** 打開控台時要直接看哪一塊 */
export function deskPart(hash: string): DeskPart | null {
  const v = /^#go=([a-z]+)$/.exec(hash)?.[1];
  return (DESK_PARTS as readonly string[]).includes(v ?? '') ? (v as DeskPart) : null;
}
/** 這台電腦改用舊的兩頁做法（設定一頁、控台一頁）時記著的名稱。第一場辦完、確定不用退回之後再拿掉 */
export const TWO_PAGES = 'fafa:two-pages';
