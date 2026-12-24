import { adminHash, adminPlace, type AdminPlace } from '@fafa/core';

// 沒登入時點了某場活動的連結：登入信會開一個新的分頁、網址只剩 /app/。先記住要去哪裡，登入後接著打開。
const KEY = 'fafa.after-login';
/** 登入信的有效時間是一小時，超過就不管 */
const KEEP_MS = 3600_000;

export function rememberPlace(hash: string, now = Date.now()): void {
  try {
    if (adminPlace(hash)) localStorage.setItem(KEY, JSON.stringify({ hash, at: now }));
    else localStorage.removeItem(KEY);
  } catch { /* 存不了（無痕模式）：登入後在活動列表 */ }
}

export function rememberedPlace(now = Date.now()): AdminPlace | null {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null') as { hash?: unknown; at?: unknown } | null;
    return v && typeof v.hash === 'string' && typeof v.at === 'number' && now - v.at < KEEP_MS && v.at <= now ? adminPlace(v.hash) : null;
  } catch { return null; }
}

export function forgetPlace(): void {
  try { localStorage.removeItem(KEY); } catch { /* 同上 */ }
}

/** 從登入信或 Google 回來、但沒有登入成功：網址後面帶著原因（英文，不直接顯示）。沒有問題是空字串。 */
export function returnProblem(hash: string): string {
  const p = new URLSearchParams(hash.replace(/^#/, ''));
  if (!p.has('error') && !p.has('error_code')) return '';
  if (p.get('error_code') === 'otp_expired') return '登入連結過期或用過了，請重寄一次。';
  if (p.get('error') === 'access_denied') return 'Google 登入取消了。要再試一次，或改用 Email 登入。';
  return 'Google 登入沒有完成，請再試一次，或改用 Email 登入。';
}

/** 看一次就把網址上的原因拿掉，換回登入前要去的那一頁：重新整理不會再出現，再登入一次也還記得。 */
export function takeReturnProblem(): string {
  const problem = returnProblem(location.hash);
  if (problem) {
    const place = rememberedPlace();
    history.replaceState(null, '', `${location.pathname}${place ? adminHash(place) : ''}`);
  }
  return problem;
}
