import { adminPlace, type AdminPlace } from '@fafa/core';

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
