import { createAuth, type AuthConfig, type Supabase } from '@fafa/ui/auth-client';
import { FatalConnectError } from '@fafa/protocol/client';
import { deviceId } from './device';
import { whilePressed } from '@fafa/ui/pending';

const NETWORK_MESSAGE = '連不上網路，請確認網路後再試一次。';
/** 連不上時丟看得懂的訊息：瀏覽器自己的是英文（Failed to fetch）。沒有 status，呼叫的人用它分辨「沒連上」。 */
async function netFetch(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch {
    throw Object.assign(new Error(NETWORK_MESSAGE), { code: 'network' });
  }
}

let sb: Promise<Supabase> | null = null;
export function supabase() {
  sb ??= netFetch('/api/config')
    .then((r) => { if (!r.ok) throw Object.assign(new Error(NETWORK_MESSAGE), { code: 'network' }); return r.json() as Promise<AuthConfig>; })
    .then((c) => createAuth(c));
  // 這一次沒拿到（沒有網路）：不要把失敗記住，下一次重新拿
  sb.catch(() => { sb = null; });
  return sb;
}

/** 伺服器明白說「你不能開這場活動」（不是成員了、活動不見了）：這台電腦上這場活動的離線資料要清掉。 */
export class AccessDeniedError extends FatalConnectError {
  readonly denied = true;
}

/** 用主辦的登入換房間連線憑證（每次連線或重連都重新換，憑證 10 分鐘到期）。 */
export async function fetchRoomToken(eventId: string, role: 'console' | 'stage'): Promise<string> {
  const { data, error } = await (await supabase()).auth.getSession();
  // 沒有網路時登入狀態可能更新不了：那不是「沒登入」，等一下再試
  if (!data.session && (error || !navigator.onLine)) throw new Error('無法連線，請稍後再試。');
  if (!data.session) throw new FatalConnectError('請先在後台登入，再從後台開啟控台。');
  const res = await netFetch(`/api/events/${eventId}/room-token`, {
    method: 'POST',
    headers: { authorization: `Bearer ${data.session.access_token}`, 'content-type': 'application/json' },
    // 帶上這台裝置的編號：控台的主控權綁定裝置；舞台讓顧場畫面分得出是哪一台
    body: JSON.stringify({ role, device: deviceId() }),
  });
  const body = (await res.json()) as { token?: string; error?: string };
  if (res.status === 401) throw new FatalConnectError(body.error ?? '請先在後台登入，再從後台開啟控台。');
  if (res.status === 403 || res.status === 404) throw new AccessDeniedError(body.error ?? '沒有權限開啟這場活動的控台。');
  if (!res.ok || !body.token) throw new Error(body.error ?? '無法連線，請稍後再試。');
  return body.token;
}

/** 用主辦的登入呼叫後台 API（控台的報到看板、出場頁）。FormData 照原樣送（照片）。 */
export async function hostPost<T>(path: string, body: unknown, method: 'GET' | 'POST' | 'PUT' = 'POST'): Promise<T> {
  const { data, error } = await (await supabase()).auth.getSession();
  if (!data.session && (error || !navigator.onLine)) throw Object.assign(new Error(NETWORK_MESSAGE), { code: 'network' });
  if (!data.session) throw new Error('請先在後台登入，再重新整理這一頁。');
  const form = body instanceof FormData;
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), form ? UPLOAD_TIMEOUT_MS : LIVE_TIMEOUT_MS);
  const res = await netFetch(`/api${path}`, {
    method,
    signal: stop.signal,
    headers: { authorization: `Bearer ${data.session.access_token}`, ...(form || method === 'GET' ? {} : { 'content-type': 'application/json' }) },
    ...(method === 'GET' ? {} : { body: form ? body : JSON.stringify(body) }),
  }).catch((e: Error) => {
    if (stop.signal.aborted) throw Object.assign(new Error(form ? '等太久沒有回應，不確定有沒有存到。先看清單上有沒有，沒有再按一次。' : NETWORK_MESSAGE), { code: 'network' });
    throw e;
  }).finally(() => clearTimeout(timer));
  const json = (await res.json().catch(() => null)) as (T & { error?: string; code?: string }) | null;
  if (!res.ok || !json) throw Object.assign(new Error(json?.error ?? (method === 'GET' ? '讀取失敗，請稍後再試。' : '沒有存成，請再試一次。')), { status: res.status, code: json?.code });
  return json;
}

/** 下載檔案（匯出）：存到這台電腦。 */
export async function hostFile(path: string, name: string): Promise<void> {
  const { data } = await (await supabase()).auth.getSession();
  if (!data.session) throw new Error('請先在後台登入，再重新整理這一頁。');
  const res = await netFetch(`/api${path}`, { headers: { authorization: `Bearer ${data.session.access_token}` } });
  if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? '沒有下載成功，請再試一次。');
  const url = URL.createObjectURL(await res.blob());
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** 用控台的連線憑證呼叫抽獎 API。 */
/** 抽獎的請求最多等多久。現場網路卡住時不能讓按鈕一直鎖著（那樣連揭曉都按不了）。 */
export const LIVE_TIMEOUT_MS = 12_000;
/** 帶照片的表單：現場網路慢，多等一點 */
const UPLOAD_TIMEOUT_MS = 30_000;

/** token 可以是還在拿的：拿憑證的時間也算在「處理中」裡，按鈕才標得到（先 await 再呼叫就太晚了）。 */
export function livePost<T>(eventId: string, path: string, body: unknown, token: string | Promise<string>): Promise<T> {
  return whilePressed(sendLive<T>(eventId, path, body, token));
}

async function sendLive<T>(eventId: string, path: string, body: unknown, pending: string | Promise<string>): Promise<T> {
  const token = await pending;
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), LIVE_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(`/api/live/${eventId}/${path}`, {
      method: 'POST',
      headers: { authorization: `Room ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: stop.signal,
    });
  } catch {
    throw Object.assign(new Error(stop.signal.aborted ? '等太久沒有回應。請確認網路後再按一次（重按不會多抽一次）。' : '連不上伺服器。請確認網路後再按一次。'), { code: 'network' });
  } finally {
    clearTimeout(timer);
  }
  const json = (await res.json().catch(() => null)) as (T & { error?: string; code?: string }) | null;
  if (!res.ok || !json) {
    // 伺服器說這台不是主控、世代對不上、現場是離線：控台手上的主控狀態過時了，請它重讀（不管是哪個面板送的請求）
    if (json?.code && CONTROL_CODES.includes(json.code)) window.dispatchEvent(new CustomEvent(CONTROL_STALE, { detail: eventId }));
    throw Object.assign(new Error(json?.error ?? '沒有成功，請再試一次。'), { status: res.status, code: json?.code });
  }
  return json;
}
const CONTROL_CODES = ['not_holder', 'control_lost', 'event_offline', 'no_live'];
/** 控台聽這個事件重讀主控狀態 */
export const CONTROL_STALE = 'fafa-control-stale';
