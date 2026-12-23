// 官網的產品畫面（由 scripts/site-shots.mjs 產生，不要手動改）。每張圖由小到大列出各種寬度；檔案在 apps/api/public/site/。
export const SHOTS = {
  'stage-draw': [{ file: 'stage-draw-750-cdd3f5a1.webp', width: 750, height: 422 }, { file: 'stage-draw-1400-435c6c71.webp', width: 1400, height: 788 }],
  'stage-draw-ticket': [{ file: 'stage-draw-ticket-750-c5abdd16.webp', width: 750, height: 422 }],
  'stage-draw-newspaper': [{ file: 'stage-draw-newspaper-750-d87ae9a5.webp', width: 750, height: 422 }],
  'stage-draw-broadcast': [{ file: 'stage-draw-broadcast-750-9a3775ea.webp', width: 750, height: 422 }],
  'phone-checkin': [{ file: 'phone-checkin-560-de2c353f.webp', width: 560, height: 914 }],
  'phone-prize': [{ file: 'phone-prize-560-189b784a.webp', width: 560, height: 914 }],
  'phone-answer': [{ file: 'phone-answer-560-602dc1b4.webp', width: 560, height: 914 }],
} as const;
/** 分享到聊天軟體與社群時的預覽圖 */
export const SHARE = { file: 'share-1200-38668ac4.jpg', width: 1200, height: 630, alt: '發發互動：尾牙報到、抽獎、問答，一次辦好' } as const;
