import { createAuth, type AuthConfig, type Supabase } from '@fafa/ui/auth-client';
import { NETWORK_MESSAGE } from './auth-problem';
import { askedMail, type LoginReturn } from './after-login';

let client: Promise<Supabase> | null = null;

/** 連不上時丟看得懂的訊息：瀏覽器自己的是英文（Failed to fetch）。 */
async function netFetch(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch {
    throw new ApiError(NETWORK_MESSAGE, 0, 'network');
  }
}

let settings: Promise<AuthConfig> | null = null;
/** 同一頁只問一次；沒拿到的不記，下一次重新問 */
const config = (): Promise<AuthConfig> => {
  const mine = settings ??= netFetch('/api/config')
    .then((r) => { if (!r.ok) throw new ApiError(NETWORK_MESSAGE, 0, 'network'); return r.json() as Promise<AuthConfig>; });
  mine.catch(() => { if (settings === mine) settings = null; });
  return mine;
};

/** 登入服務有沒有開 Google。問不到就當沒有：還有 Email 可以登入。 */
export async function googleReady(): Promise<boolean> {
  try {
    const cfg = await config();
    const res = await fetch(`${cfg.supabaseUrl}/auth/v1/settings`, { headers: { apikey: cfg.supabasePublishableKey } });
    return res.ok && ((await res.json()) as { external?: { google?: boolean } }).external?.google === true;
  } catch { return false; }
}

/** 別的頁面（控台）借用這裡的元件時給的登入：同一頁只能有一份，不然兩邊會搶著更新憑證 */
let shared: (() => Promise<Supabase>) | null = null;
/** 控台用：沿用控台的登入；組織由活動決定，不帶後台上次選的那一個（也不改掉它）。 */
export function shareLogin(get: () => Promise<Supabase>): void { shared = get; client = null; currentOrg = null; }

/** 設定由伺服器提供，不寫死在程式裡。 */
export function supabase(): Promise<Supabase> {
  if (shared) return shared();
  client ??= config()
    .then((cfg) => createAuth(cfg, { detectSessionInUrl: false })); // 網址由 takeReturn 先拿走
  // 這一次沒拿到（沒有網路）：不要把失敗記住，下一次重新拿
  const mine = client;
  mine.catch(() => { if (client === mine) client = null; });
  return mine;
}

// Google 登入用一次性代碼（PKCE）：網址上不會出現憑證，代碼要配這個瀏覽器存的另一半才有用。
// 登入信不能這樣做：常常是在別的瀏覽器打開。所以另外用一個只管轉址的，換到憑證後交給平常那一個。
const GOOGLE_KEY = 'fafa.google';
/** 轉址前後要對得上的那一半存在這個分頁（兩個分頁同時登入互不影響）；換到的憑證只放記憶體，Google 給的那一份從頭到尾不落地。 */
function googleStorage() {
  const memory = new Map<string, string>();
  const kept = (k: string) => k.includes('code-verifier');
  return {
    getItem: (k: string) => (kept(k) ? sessionStorage.getItem(k) : memory.get(k) ?? null),
    setItem: (k: string, v: string) => { if (kept(k)) sessionStorage.setItem(k, v); else memory.set(k, v); },
    removeItem: (k: string) => { if (kept(k)) sessionStorage.removeItem(k); else memory.delete(k); },
  };
}
const googleClient = (cfg: AuthConfig) => createAuth(cfg, {
  flowType: 'pkce', storageKey: GOOGLE_KEY, storage: googleStorage(), detectSessionInUrl: false, autoRefreshToken: false,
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
  if (!back.code && !back.tokens) return null;
  const cfg = await config();
  // 先在另一個不存東西的 client 確認能用：直接交給平常那一個，憑證失效時它會連原本的登入一起清掉
  const { data, error } = back.code
    ? await googleClient(cfg).auth.exchangeCodeForSession(back.code, back.flowId ? { flowId: back.flowId } : undefined)
    : await createAuth(cfg, { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: 'fafa.check' })
      .auth.setSession(back.tokens!);
  // 用過的那一半不留（只清這個分頁的）
  if (back.code) for (const k of Object.keys(sessionStorage)) if (k.startsWith(GOOGLE_KEY)) sessionStorage.removeItem(k);
  if (error) return error;
  const { session, user } = data;
  if (!session || !user) return { status: 400 };
  const sb = await supabase();
  // Google 的代碼要配這個分頁存的另一半，別人塞不進來；登入信的連結誰都能轉傳，不是自己要的就先問
  if (back.tokens && !askedMail(user.email ?? '')) {
    const now = (await sb.auth.getSession()).data.session?.user;
    if (now?.id !== user.id && !confirm(now ? `現在登入的是 ${now.email}。要換成 ${user.email} 嗎？` : `要用 ${user.email} 登入嗎？\n不是你的 Email 就按「取消」。`)) return null;
  }
  return (await sb.auth.setSession({ access_token: session.access_token, refresh_token: session.refresh_token })).error;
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

/** 任何一種設定存成時發出 */
export const SAVED_EVENT = 'fafa:saved';

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}

// 先要起來放著的：打開後台時，「我是誰」和「這一頁的內容」同時去要，不必等前一個回來才問下一個。
// 記號帶登入憑證與組織：換了人或換了組織就不會用到；放 5 秒，用一次就丟。
const early = new Map<string, { at: number; res: Promise<Response> }>();
const EARLY_MS = 5_000;

/** 先去要這一頁等一下一定會讀的內容。沒拿到也沒關係，真的要讀時會再問一次。 */
export async function warm(path: string): Promise<void> {
  const org = currentOrg;
  const token = await supabase().then((sb) => sb.auth.getSession()).then((r) => r.data.session?.access_token, () => undefined);
  if (!org || !token) return;
  const res = fetch(`/api${path}`, { headers: { authorization: `Bearer ${token}`, 'x-org-id': org } });
  res.catch(() => undefined);
  early.clear();
  const mine = { at: Date.now(), res };
  early.set(`${token} ${org} ${path}`, mine);
  // 沒有人來拿就丟掉：裡面有登入憑證與活動資料，不留在記憶體
  setTimeout(() => { for (const [k, v] of early) if (v === mine) early.delete(k); }, EARLY_MS);
}

/** 有先要好的就用；沒有、太久、失敗的都回 null（照平常的方式再問，錯誤訊息也由那一次說） */
async function warmed(key: string): Promise<Response | null> {
  const hit = early.get(key);
  early.delete(key);
  if (!hit || Date.now() - hit.at > EARLY_MS) return null;
  // 等它回來也算在時間裡：網路慢到超過 5 秒，內容可能已經被改過，重新問
  const late = new Promise<null>((ok) => { setTimeout(() => ok(null), hit.at + EARLY_MS - Date.now()); });
  const res = await Promise.race([hit.res.catch(() => null), late]);
  return res?.ok ? res : null;
}

async function request(path: string, init: RequestInit): Promise<Response> {
  // 先記下「按下去當時」的組織：下面等登入憑證的時候使用者可能已經切到別的組織
  const org = currentOrg;
  const sb = await supabase();
  const { data } = await sb.auth.getSession();
  if (!init.method && !init.body) {
    const ready = await warmed(`${data.session?.access_token} ${org} ${path}`);
    if (ready) return ready;
  }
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
  // 存成了：控台要重讀清單。只是算人數、搜尋的不算（算了的話，重讀又搜尋一次，會一直轉下去）
  if (init.method && init.method !== 'GET' && !/\/(eligible|search)$/.test(path)) window.dispatchEvent(new Event(SAVED_EVENT));
  return res;
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  return (await (await request(path, init)).json()) as T;
}

/** 要帶登入憑證讀的檔案 */
export const fetchFile = (path: string): Promise<Response> => request(path, {});

/** 上傳一個檔案（內容就是檔案本身）。 */
export async function upload<T>(path: string, blob: Blob, extra: Record<string, string> = {}): Promise<T> {
  return (await (await request(path, { method: 'PUT', body: blob, headers: { ...extra, 'content-type': 'application/octet-stream' } })).json()) as T;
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
