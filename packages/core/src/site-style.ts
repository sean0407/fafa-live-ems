import { DEMO_ROSTER } from './demo.js';

// 官網的三種風格。內容、價格、常見問題都是同一份，只有外觀和首屏的動畫不同；平台管理員在平台後台切換。

export const SITE_STYLES = [
  { key: 'hall', label: '整場宴會' },
  { key: 'box', label: '摸彩箱' },
  { key: 'wall', label: 'LED 牆' },
] as const;
export type SiteStyle = (typeof SITE_STYLES)[number]['key'];
export const DEFAULT_SITE_STYLE: SiteStyle = 'hall';
export const isSiteStyle = (v: unknown): v is SiteStyle => SITE_STYLES.some((s) => s.key === v);

/** 首屏最大的那一句（各風格自己的），照意思分段：手機上從段落之間換行 */
export const SHOUTS: Record<SiteStyle, readonly string[]> = { hall: ['整場尾牙', '一起玩'], box: ['摸到你'], wall: ['今晚', '誰中獎'] };

/** 動畫裡大螢幕、燈牆上出現的字。畫在畫布上的字也要在標題字型裡，少一個會變細（site.test.ts 檢查） */
export const SCENE_WORDS = {
  seated: '已報到', of: '共', people: '人', seats: '位賓客', prize: '頭獎', trip: '雙人機票', drawing: '抽獎中', ready: '抽頭獎', online: '連線中', cut: '網路斷了', works: '照樣辦完', trial: '先試', welcome: '歡迎',
} as const;
export const sceneText = () => [...Object.values(SHOUTS).flat(), ...Object.values(SCENE_WORDS), ...DEMO_ROSTER.flatMap((p) => [p.name, p.department])].join('');
