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

export const LOGIN_FAILED = '登入沒有完成，請再試一次。';
/** 從 Google 或登入信回到後台時，網址上帶著的東西：一次性代碼（Google）、登入憑證（登入信），或沒成功的原因 */
export interface LoginReturn { problem: string; code?: string; flowId?: string; tokens?: { access_token: string; refresh_token: string } }

export function readReturn(search: string, hash: string): LoginReturn {
  const p = new URLSearchParams(search);
  // 有的原因放在 ? 後面，有的放在 # 後面
  for (const [k, v] of new URLSearchParams(hash.replace(/^#/, ''))) if (!p.has(k)) p.set(k, v);
  const why = p.get('error_code');
  if (why || p.has('error')) {
    if (why === 'otp_expired') return { problem: '登入連結過期或用過了，請重寄一次。' };
    if (why === 'user_banned') return { problem: '這個帳號被停用了，請和我們聯絡。' };
    // 自己按取消和其他原因分不出來，不猜是哪一種、也不猜是哪一種登入方式
    return { problem: LOGIN_FAILED };
  }
  const code = p.get('code');
  const flowId = p.get('sb_flow_id');
  if (code) return { problem: '', code, ...(flowId ? { flowId } : {}) };
  const access_token = p.get('access_token');
  const refresh_token = p.get('refresh_token');
  return access_token && refresh_token ? { problem: '', tokens: { access_token, refresh_token } } : { problem: '' };
}

/** 拿一次就把網址清乾淨（憑證與原因都不留在網址列和瀏覽紀錄），換回登入前要去的那一頁。 */
export function takeReturn(): LoginReturn {
  const back = readReturn(location.search, location.hash);
  if (back.problem || back.code || back.tokens) {
    const place = rememberedPlace();
    history.replaceState(null, '', `${location.pathname}${place ? adminHash(place) : ''}`);
  }
  return back;
}
