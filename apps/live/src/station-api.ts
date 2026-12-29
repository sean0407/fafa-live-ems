/** 報到站打 API 用的小工具。憑證、連結金鑰、個人碼、姓名都放在請求內容或標頭，不放網址。 */
import { deviceId } from './device';
import { whilePressed } from '@fafa/ui/pending';

export class StationError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, readonly body: Record<string, unknown> = {}) {
    super(message);
  }
}

const NETWORK = '連不上伺服器，請確認網路後再試一次。';

const send = (path: string, init: RequestInit) => whilePressed(request(path, init));

async function request(path: string, init: RequestInit): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(`/api/station${path}`, init);
  } catch {
    throw new StationError(NETWORK, 0, 'network');
  }
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  // 回應讀到一半斷線：不知道伺服器做了沒，當成沒連上（呼叫的人會用同一個編號重送）
  if (!body) {
    if (res.ok) throw new StationError(NETWORK, 0, 'network');
    throw new StationError('發生錯誤，請再試一次。', res.status);
  }
  if (!res.ok) throw new StationError(typeof body.error === 'string' ? body.error : '發生錯誤，請再試一次。', res.status, typeof body.code === 'string' ? body.code : undefined, body);
  return body;
}

/**
 * 送出一個報到站的請求。網路斷了會自動再送一次：報到、取消、現場新增都帶著裝置產生的編號，
 * 重送不會變成兩筆。
 */
export async function stationCall(token: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const init: RequestInit = {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Station ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(signal ? { signal } : {}),
  };
  try {
    return await send(path, init);
  } catch (e) {
    if (!(e instanceof StationError) || e.code !== 'network' || signal?.aborted) throw e;
    await new Promise((r) => setTimeout(r, 700));
    if (signal?.aborted) throw e;
    return send(path, init);
  }
}

export function stationLogin(eventCode: string, key: string, pin: string, name: string): Promise<Record<string, unknown>> {
  return send(`/${eventCode}/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key, pin, name, device: deviceId() }) });
}

/** 登出：讓伺服器上的憑證也失效。不等結果，沒網路就算了（憑證 24 小時後自己過期）。 */
export function stationLogout(token: string): void {
  void fetch('/api/station/logout', { method: 'POST', headers: { authorization: `Station ${token}` }, keepalive: true }).catch(() => undefined);
}

// 這台裝置記住的東西：連結金鑰（過期後重新輸入 PIN 用）、登入後的憑證、裝置名稱。
const store = {
  get(k: string): string | null { try { return localStorage.getItem(k); } catch { return null; } },
  set(k: string, v: string | null): void {
    try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* 存不了：這次開啟期間仍然有效 */ }
  },
};
export const saved = {
  key: (code: string) => store.get(`fafa.station.key.${code}`),
  setKey: (code: string, v: string) => store.set(`fafa.station.key.${code}`, v),
  token: (code: string) => store.get(`fafa.station.token.${code}`),
  setToken: (code: string, v: string | null) => store.set(`fafa.station.token.${code}`, v),
  /** 登出這台裝置：憑證與連結金鑰都清掉，要重新開連結、輸入 PIN 才進得來。 */
  forget: (code: string) => { store.set(`fafa.station.token.${code}`, null); store.set(`fafa.station.key.${code}`, null); },
  name: () => store.get('fafa.station.name') ?? '',
  setName: (v: string) => store.set('fafa.station.name', v),
};

/** 連結裡的金鑰在 # 之後（不會送到伺服器）。讀到就記下來，並把網址列上的金鑰拿掉，不會留在畫面或截圖裡。 */
export function takeKeyFromUrl(code: string): string | null {
  const m = /(?:^#|&)k=([A-Za-z0-9_-]{20,64})(?:&|$)/.exec(location.hash);
  if (m) {
    // 換了一個入口的連結：先前那個入口的憑證不能沿用，要用新連結的 PIN 重新登入
    if (saved.key(code) !== m[1]) saved.setToken(code, null);
    saved.setKey(code, m[1]!);
    history.replaceState(null, '', location.pathname + location.search);
    return m[1]!;
  }
  return saved.key(code);
}
