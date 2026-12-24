import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { NETWORK_MESSAGE } from './auth-problem';
import type { LoginReturn } from './after-login';

let client: Promise<SupabaseClient> | null = null;

/** 連不上時丟看得懂的訊息：瀏覽器自己的是英文（Failed to fetch）。 */
async function netFetch(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch {
    throw new ApiError(NETWORK_MESSAGE, 0, 'network');
  }
}

interface Config { supabaseUrl: string; supabasePublishableKey: string }
const config = (): Promise<Config> => netFetch('/api/config')
  .then((r) => { if (!r.ok) throw new ApiError(NETWORK_MESSAGE, 0, 'network'); return r.json(); });

/** 登入服務有沒有開 Google。問不到就當沒有：還有 Email 可以登入。 */
export async function googleReady(): Promise<boolean> {
  try {
    const cfg = await config();
    const res = await fetch(`${cfg.supabaseUrl}/auth/v1/settings`, { headers: { apikey: cfg.supabasePublishableKey } });
    return res.ok && ((await res.json()) as { external?: { google?: boolean } }).external?.google === true;
  } catch { return false; }
}

/** 設定由伺服器提供，不寫死在程式裡。 */
export function supabase(): Promise<SupabaseClient> {
  client ??= config()
    .then((cfg) => createClient(cfg.supabaseUrl, cfg.supabasePublishableKey, { auth: { detectSessionInUrl: false } })); // 網址由 takeReturn 先拿走
  // 這一次沒拿到（沒有網路）：不要把失敗記住，下一次重新拿
  const mine = client;
  mine.catch(() => { if (client === mine) client = null; });
  return mine;
}

// Google 登入用一次性代碼（PKCE）：網址上不會出現憑證，代碼要配這個瀏覽器存的另一半才有用。
// 登入信不能這樣做：常常是在別的瀏覽器打開。所以另外用一個只管轉址的，換到憑證後交給平常那一個。
const GOOGLE_KEY = 'fafa.google';
const googleClient = (cfg: Config) => createClient(cfg.supabaseUrl, cfg.supabasePublishableKey, {
  auth: { flowType: 'pkce', storageKey: GOOGLE_KEY, detectSessionInUrl: false, autoRefreshToken: false },
});

export async function startGoogle(): Promise<{ status?: number | undefined } | null> {
  const { error } = await googleClient(await config()).auth.signInWithOAuth({
    provider: 'google',
    // 回到同一頁（平台後台也是）；每次都讓人選帳號：共用的電腦不會直接用上一個人的帳號登入
    options: { redirectTo: `${location.origin}${location.pathname}`, queryParams: { prompt: 'select_account' } },
  });
  return error;
}

/** 從 Google 或登入信回來：換成登入狀態。沒成功就回傳錯誤，原本登入著的不受影響。 */
export async function finishLogin(back: LoginReturn): Promise<{ status?: number | undefined } | null> {
  let tokens = back.tokens;
  if (back.code) {
    const { data, error } = await googleClient(await config()).auth.exchangeCodeForSession(back.code, back.flowId ? { flowId: back.flowId } : undefined);
    // 只要我們自己的登入憑證；Google 給的那一份用不到，不留在瀏覽器
    for (const k of Object.keys(localStorage)) if (k.startsWith(GOOGLE_KEY)) localStorage.removeItem(k);
    if (error) return error;
    tokens = data.session;
  }
  if (!tokens) return null;
  const { error } = await (await supabase()).auth.setSession({ access_token: tokens.access_token, refresh_token: tokens.refresh_token });
  return error;
}

/** 重新開始：登入套件更新憑證失敗後，一段時間內再問都直接回上次的失敗，按「再試一次」要換一個新的。登入資料存在瀏覽器裡，不受影響。 */
export function resetSupabase(): void {
  const old = client;
  client = null;
  void old?.then((sb) => sb.auth.stopAutoRefresh()).catch(() => undefined);
}

// 目前選的組織：一個人可能被邀請進多個組織。只是「我想看哪一個」，伺服器每次都會重新確認成員資格。
const ORG_KEY = 'fafa.org';
let currentOrg: string | null = (() => {
  try { return localStorage.getItem(ORG_KEY); } catch { return null; }
})();

export function setCurrentOrg(id: string | null): void {
  currentOrg = id;
  try {
    if (id) localStorage.setItem(ORG_KEY, id);
    else localStorage.removeItem(ORG_KEY);
  } catch {
    // 無痕模式等存不了：這次開啟期間仍然有效
  }
}

/** 伺服器說「你不是這個組織的成員」時發出，讓畫面重新讀取自己的身分。 */
export const MEMBERSHIP_EVENT = 'fafa:membership';

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}

async function request(path: string, init: RequestInit): Promise<Response> {
  // 先記下「按下去當時」的組織：下面等登入憑證的時候使用者可能已經切到別的組織
  const org = currentOrg;
  const sb = await supabase();
  const { data } = await sb.auth.getSession();
  const headers = new Headers(init.headers);
  if (data.session) headers.set('authorization', `Bearer ${data.session.access_token}`);
  if (org) headers.set('x-org-id', org);
  // 表單（含檔案）的 content-type 要讓瀏覽器自己帶（裡面有分隔字串）
  if (init.body && !(init.body instanceof FormData) && !headers.has('content-type')) headers.set('content-type', 'application/json');
  const res = await netFetch(`/api${path}`, { ...init, headers });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
    if (body.code === 'not_member') window.dispatchEvent(new Event(MEMBERSHIP_EVENT));
    throw new ApiError(body.error ?? '發生錯誤，請稍後再試。', res.status, body.code);
  }
  return res;
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  return (await (await request(path, init)).json()) as T;
}

/** 上傳一個檔案（內容就是檔案本身）。 */
export async function upload<T>(path: string, blob: Blob): Promise<T> {
  return (await (await request(path, { method: 'PUT', body: blob, headers: { 'content-type': 'application/octet-stream' } })).json()) as T;
}

/** 下載檔案（要帶登入憑證，所以不能直接用連結）。 */
export async function download(path: string, filename: string): Promise<void> {
  const blob = await (await request(path, {})).blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
