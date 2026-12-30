// 官網指南的試算（報到站數量、當天流程表）。網頁的純文字版和能操作的版本都用這一份，數字才會一樣。

/** 要幾個報到站才能在時間內報到完：people 人在 minutes 分鐘內到，每人在報到站花 seconds 秒。數字不合理時回 null。 */
export function stationsFor(people: number, minutes: number, seconds: number): number | null {
  if (![people, minutes, seconds].every((n) => Number.isInteger(n) && n > 0)) return null;
  return Math.ceil((people * seconds) / (minutes * 60));
}

export interface RunRow { /** 離入席時間幾分鐘，負的是入席前 */ at: number; what: string; screen: string; who: string }
/** 流程表預設的入席時間。 */
export const RUN_START = '18:00';
/** 三小時的範例流程。「大螢幕」一欄是控台「大螢幕放」裡真的有的畫面。 */
export const RUN_SHEET: readonly RunRow[] = [
  { at: -60, what: '控台、大螢幕、報到站就位，掃一張座位卡試試', screen: '待機', who: '控台、報到站' },
  { at: -30, what: '開放報到，賓客進場', screen: '歡迎牆', who: '報到站' },
  { at: 0, what: '開場、致詞', screen: '全螢幕圖片（節目表）', who: '主持人' },
  { at: 15, what: '說明抽獎規則，抽第一輪小獎', screen: '抽獎規則、抽獎', who: '主持人、控台' },
  { at: 35, what: '用餐、表演', screen: '待機', who: '主持人' },
  { at: 60, what: '全場問答，頒獎給前幾名', screen: '問答', who: '主持人、控台' },
  { at: 80, what: '抽第二輪獎項，開始領獎', screen: '抽獎', who: '控台、領獎處' },
  { at: 100, what: '敬酒、表演', screen: '全螢幕圖片（贊助商）', who: '主持人' },
  { at: 130, what: '抽大獎和現場加碼，頭獎放最後', screen: '抽獎', who: '主持人、控台' },
  { at: 155, what: '公布所有得獎者，大合照', screen: '得獎者總覽', who: '主持人、控台' },
  { at: 180, what: '散場，領獎處多留 20 分鐘', screen: '待機', who: '領獎處' },
];

/** 某一列的時刻（HH:MM）。start 是入席時間；不是時間（欄位清空）時回 null。過了午夜從 00:00 接著算。 */
export function runTime(start: string, at: number): string | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(start);
  if (!m) return null;
  const t = (((Number(m[1]) * 60 + Number(m[2]) + at) % 1440) + 1440) % 1440;
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
}
