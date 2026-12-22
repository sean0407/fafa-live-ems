/**
 * 個人碼與連線憑證。只用 Web Crypto，伺服器（Workers）與瀏覽器都能用。
 *
 * 個人碼：「短編號（36 進位）-簽章」。簽章是活動金鑰對「短編號.版本」做 HMAC-SHA256 後
 * 取前 12 個 base64url 字元（72 位元）。整場重新產生時版本加一，舊 QR 全部失效。
 */

const enc = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmac(key: Uint8Array, message: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', new Uint8Array(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(message)));
}

/** 長度相同時逐字比較，不因為第一個不同的字就提早結束。 */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const SIG_LENGTH = 12;

export async function signPersonalCode(secret: Uint8Array, shortId: number, version: number): Promise<string> {
  if (!Number.isInteger(shortId) || shortId < 1) throw new Error('shortId 必須是正整數');
  const sig = toBase64Url(await hmac(secret, `${shortId}.${version}`)).slice(0, SIG_LENGTH);
  return `${shortId.toString(36)}-${sig}`;
}

/** 只解析格式，不驗證簽章；格式不對回傳 null。 */
export function parsePersonalCode(code: string): { shortId: number; sig: string } | null {
  const m = /^([0-9a-z]{1,7})-([A-Za-z0-9_-]{12})$/.exec(code);
  if (!m) return null;
  const shortId = parseInt(m[1]!, 36);
  // 短編號在資料庫是 32 位元整數；超過的一定不是我們發的碼
  if (!Number.isSafeInteger(shortId) || shortId < 1 || shortId > 2147483647) return null;
  return { shortId, sig: m[2]! };
}

/**
 * 從掃到的內容取出個人碼：QR 裡是整個個人連結（個人碼在 # 之後的 t=），也接受只有個人碼的內容。
 * 看不懂就回傳 null。
 */
export function personalCodeFromScan(text: string): string | null {
  const s = text.trim();
  if (s.length === 0 || s.length > 500) return null;
  const hash = s.indexOf('#');
  const code = hash >= 0 ? /(?:^|&)t=([^&]*)/.exec(s.slice(hash + 1))?.[1] ?? '' : s;
  return parsePersonalCode(code) ? code : null;
}

export async function verifyPersonalCode(
  secret: Uint8Array,
  code: string,
  version: number,
): Promise<number | null> {
  const parsed = parsePersonalCode(code);
  if (!parsed) return null;
  const expected = await signPersonalCode(secret, parsed.shortId, version);
  return constantTimeEqual(expected, code) ? parsed.shortId : null;
}

export type RoomRole = 'console' | 'stage' | 'station' | 'attendee';

export interface RoomTokenPayload {
  /** 活動編號 */
  e: string;
  /** 角色 */
  r: RoomRole;
  /** 參加者編號（只有參加者有） */
  a?: string;
  /** 主辦的使用者編號（控台、舞台有；成員被移除時用來切斷他的連線） */
  u?: string;
  /** 簽發時間，epoch 秒（控台、舞台有）：在確認成員資格之前取的 */
  i?: number;
  /** 控台這台裝置的編號（瀏覽器自己產生的亂數）：主控權綁定裝置，只有主控的那台能抽獎、控制問答與切換場景 */
  d?: string;
  /** 舞台的配對編號（用配對碼接上的舞台有，沒有使用者編號）：解除配對時用來切斷它的連線 */
  p?: string;
  /** 簽發當下的個人碼版本（只有參加者有）：個人碼重新產生後，舊憑證讀不到得獎紀錄與兌獎碼 */
  v?: number;
  /** 參加者要連的分片編號（只有參加者有） */
  s?: number;
  /** 到期時間（epoch 秒） */
  x: number;
}

/** 連線憑證：base64url(JSON) + "." + base64url(HMAC)。由 Worker 簽發，房間物件驗證。 */
export async function signRoomToken(secret: Uint8Array, payload: RoomTokenPayload): Promise<string> {
  const body = toBase64Url(enc.encode(JSON.stringify(payload)));
  const sig = toBase64Url(await hmac(secret, body));
  return `${body}.${sig}`;
}

export async function verifyRoomToken(
  secret: Uint8Array,
  token: string,
  nowSeconds: number,
): Promise<RoomTokenPayload | null> {
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = toBase64Url(await hmac(secret, body));
  if (!constantTimeEqual(expected, sig)) return null;
  let payload: RoomTokenPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(fromBase64Url(body))) as RoomTokenPayload;
  } catch {
    return null;
  }
  if (typeof payload.x !== 'number' || payload.x <= nowSeconds) return null;
  if (!['console', 'stage', 'station', 'attendee'].includes(payload.r)) return null;
  return payload;
}

export function secretFromString(s: string): Uint8Array {
  return enc.encode(s);
}

// 自助報到的動態 QR（AC-CHK-04）--------------------------------------------------
// 大螢幕上的活動 QR 帶一段每 30 秒更換的短碼；伺服器只接受目前與前一段，所以超過 1 分鐘的截圖不能用。
// 手機掃到之後馬上用短碼換一張 10 分鐘的通行證（綁這支手機），不必趕在 30 秒內填完資料。

export const SELF_QR_STEP_SECONDS = 30;
export const SELF_PASS_SECONDS = 10 * 60;

export function selfQrStep(nowSeconds: number): number {
  return Math.floor(nowSeconds / SELF_QR_STEP_SECONDS);
}

export async function selfQrCode(secret: Uint8Array, eventCode: string, step: number): Promise<string> {
  return toBase64Url(await hmac(secret, `selfqr:${eventCode}:${step}`)).slice(0, 10);
}

export async function selfQrValid(secret: Uint8Array, eventCode: string, code: string, nowSeconds: number): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{10}$/.test(code)) return false;
  const step = selfQrStep(nowSeconds);
  let ok = false;
  for (const s of [step, step - 1]) ok = constantTimeEqual(await selfQrCode(secret, eventCode, s), code) || ok;
  return ok;
}

export async function signSelfPass(secret: Uint8Array, eventCode: string, device: string, expiresAt: number): Promise<string> {
  return `${expiresAt}.${toBase64Url(await hmac(secret, `selfpass:${eventCode}:${device}:${expiresAt}`)).slice(0, 22)}`;
}

export async function verifySelfPass(secret: Uint8Array, eventCode: string, device: string, pass: string, nowSeconds: number): Promise<boolean> {
  const m = /^(\d{9,11})\.([A-Za-z0-9_-]{22})$/.exec(pass);
  if (!m) return false;
  const exp = Number(m[1]);
  if (exp <= nowSeconds || exp > nowSeconds + SELF_PASS_SECONDS + 60) return false;
  return constantTimeEqual(await signSelfPass(secret, eventCode, device, exp), pass);
}
