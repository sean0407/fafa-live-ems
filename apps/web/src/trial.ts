/** 試用活動整場刪除之前幾天開始提醒（AC-PLT-06） */
const TRIAL_NOTICE_MS = 7 * 24 * 3600_000;

/** 該不該提醒「試用期快到了」：剩 7 天以內，或已經到期、排程還沒跑到。沒有刪除時間（已開通）不提醒。 */
export const trialDeleteSoon = (deleteAt: string | null | undefined, now: number): boolean =>
  !!deleteAt && Date.parse(deleteAt) - now <= TRIAL_NOTICE_MS;
