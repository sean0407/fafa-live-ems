/** 登入服務回的錯誤是哪一種。只有 other 才是「Email 或驗證碼的問題」，其他三種重新輸入也沒用。 */
export type AuthProblem = 'busy' | 'down' | 'offline' | 'other';

export const NETWORK_MESSAGE = '連不上網路，請確認網路後再試一次。';
const MESSAGES: Record<Exclude<AuthProblem, 'other'>, string> = {
  busy: '試得太頻繁了，請等一分鐘再試。',
  down: '登入服務暫時沒有回應，請稍後再試一次。',
  offline: NETWORK_MESSAGE,
};

/** 沒有狀態碼（或是 0）代表根本沒連上；429 是太頻繁；5xx 是服務那邊的問題。 */
export function authProblem(e: { status?: number | undefined }): AuthProblem {
  if (e.status === 429) return 'busy';
  if (e.status !== undefined && e.status >= 500) return 'down';
  return e.status ? 'other' : 'offline';
}

/** 給使用者看的話；other 用呼叫的人給的那一句（不透露這個 Email 有沒有註冊）。 */
export function authMessage(e: { status?: number | undefined }, other: string): string {
  const kind = authProblem(e);
  return kind === 'other' ? other : MESSAGES[kind];
}
