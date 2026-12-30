import { reconcileTarget } from './offline-control.js';

// 後台現在開到哪裡，記在網址的 # 後面（不送到伺服器）：重新整理、上一頁、把連結傳給同事都回到同一頁。

export const ADMIN_TABS = ['home', 'roster', 'flow', 'prizes', 'quiz', 'intro', 'music', 'party', 'look', 'live', 'rehearsal', 'watch', 'results', 'settings'] as const;
export type AdminTab = (typeof ADMIN_TABS)[number];
export interface AdminPlace { id: string; tab: AdminTab }

const PLACE = /^#event:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?::([a-z]+))?$/;

export const adminHash = (p: AdminPlace): string => `#event:${p.id}${p.tab === 'home' ? '' : `:${p.tab}`}`;

/** 讀網址：沒有開活動（或看不懂）是 null；控台的「開啟對帳」連結開到現場那一頁。 */
export function adminPlace(hash: string): AdminPlace | null {
  const reconcile = reconcileTarget(hash);
  if (reconcile) return { id: reconcile, tab: 'live' };
  const m = PLACE.exec(hash);
  if (!m) return null;
  return { id: m[1]!, tab: (ADMIN_TABS as readonly string[]).includes(m[2] ?? '') ? (m[2] as AdminTab) : 'home' };
}
