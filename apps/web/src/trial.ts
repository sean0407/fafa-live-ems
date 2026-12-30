const TAIPEI = { timeZone: 'Asia/Taipei' } as const;
/** 90 天與中獎清冊的刪除時間都是某天 00:00；給人看的寫成前一天（「保存到 X」） */
export const keptUntil = (iso: string) => new Date(Date.parse(iso) - 60_000).toLocaleDateString('zh-TW', { ...TAIPEI, year: 'numeric', month: 'numeric', day: 'numeric' });
/** 台北時間，寫到分鐘 */
export const at = (iso: string) => new Date(iso).toLocaleString('zh-TW', { ...TAIPEI, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** 試用的刪除時間是建立後 30 天的那一刻（不是整天）：寫到分鐘。已經過了的（排程還沒跑到）寫「隨時」。 */
export function trialDeleteText(iso: string): string {
  return Date.parse(iso) <= Date.now()
    ? '試用期已到，沒開通的話隨時會整場刪除'
    : `試用期到 ${at(iso)}（台北時間），沒開通會整場刪除`;
}

/** 試用活動整場刪除之前幾天開始提醒（AC-PLT-06） */
const TRIAL_NOTICE_MS = 7 * 24 * 3600_000;

/** 該不該提醒「試用期快到了」：剩 7 天以內，或已經到期、排程還沒跑到。沒有刪除時間（已開通）不提醒。 */
export const trialDeleteSoon = (deleteAt: string | null | undefined, now: number): boolean =>
  !!deleteAt && Date.parse(deleteAt) - now <= TRIAL_NOTICE_MS;
