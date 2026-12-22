/**
 * 部署保護的判斷（AC-OPS-03）：有活動正在進行，或 3 小時內要開始時，不能部署。
 * 進行中的房間物件被換成新版時，現場的連線會被切斷。
 */

export interface DeployWindowEvent {
  status: string;
  /** 活動日期（台北時間），YYYY-MM-DD */
  eventDate: string;
  /** 開始時間；沒填時保守地把活動日整天（台北時間）都當成活動時段 */
  startsAt: Date | null;
}

const HOUR = 3600_000;
const TAIPEI_OFFSET = 8 * HOUR;

/** 台北時間某一天 00:00 對應的 UTC 時刻 */
function taipeiMidnight(date: string): number {
  return Date.parse(`${date}T00:00:00Z`) - TAIPEI_OFFSET;
}

export function deployBlockReason(events: DeployWindowEvent[], now: Date): string | null {
  const t = now.getTime();
  for (const e of events) {
    if (e.status === 'live') return '有活動正在進行';
    if (e.status === 'ended' || e.status === 'readonly') continue;
    // 兩個條件都看：開始時間可能填錯日期，活動日當天一律保護。
    if (e.startsAt) {
      const start = e.startsAt.getTime();
      // 開始前 3 小時起，到開始後 8 小時（一般尾牙不會超過）都擋
      if (t >= start - 3 * HOUR && t <= start + 8 * HOUR) return '有活動 3 小時內要開始或正在進行';
    }
    // 活動日（台北時間）前一天 21:00 到隔天 06:00：涵蓋跨午夜的活動
    const dayStart = taipeiMidnight(e.eventDate);
    if (t >= dayStart - 3 * HOUR && t < dayStart + 30 * HOUR) return '活動日當天（到隔天清晨 6 點）不部署';
  }
  return null;
}
