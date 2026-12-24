import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { NETWORK_MESSAGE } from './auth-problem';

let client: Promise<SupabaseClient> | null = null;

/** 連不上時丟看得懂的訊息：瀏覽器自己的是英文（Failed to fetch）。 */
async function netFetch(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch {
    throw new ApiError(NETWORK_MESSAGE, 0, 'network');
  }
}

const config = (): Promise<{ supabaseUrl: string; supabasePublishableKey: string }> => netFetch('/api/config')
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
    .then((cfg) => createClient(cfg.supabaseUrl, cfg.supabasePublishableKey));
  // 這一次沒拿到（沒有網路）：不要把失敗記住，下一次重新拿
  const mine = client;
  mine.catch(() => { if (client === mine) client = null; });
  return mine;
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
