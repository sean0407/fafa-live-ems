/**
 * 報到站的 PIN 鎖（AC-OFF-03）：這台裝置存了名單之後，重新開啟瀏覽器要再輸入 PIN 才看得到畫面。
 *
 * 這只是擋畫面，不是加密：名單在瀏覽器的儲存空間裡沒有加密（6 位數的 PIN 做不出有意義的加密）。
 * 沒有網路時也要能解鎖，所以登入成功時把 PIN 的驗證值（加鹽、反覆雜湊 60 萬次）記在這台裝置上；PIN 本身不存。
 * 驗證值拿得到裝置的人還是試得出 PIN（只有一百萬種），所以借來的裝置用完要登出，掉了要請主辦停用連結。
 */
const ITERATIONS = 600_000;
const MAX_FAILS = 5;
const LOCK_MS = 10 * 60_000;

interface Verifier { salt: string; hash: string; iter: number }
interface Fails { n: number; until: number }

const lockKey = (code: string) => `fafa.station.lock.${code}`;
const failKey = (code: string) => `fafa.station.lockfail.${code}`;
/** 這次開啟解鎖過的活動。只放在記憶體：重新整理、關掉再開、瀏覽器「還原上次的分頁」都要重新輸入 PIN。 */
const open = new Set<string>();

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (b) => parseInt(b, 16));

async function derive(pin: string, salt: Uint8Array, iter: number): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
  return hex(new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new Uint8Array(salt), iterations: iter }, key, 256)));
}

function read<T>(storage: Storage, key: string): T | null {
  try { return JSON.parse(storage.getItem(key) ?? 'null') as T | null; } catch { return null; }
}
function write(storage: Storage, key: string, value: unknown): void {
  try { if (value === null) storage.removeItem(key); else storage.setItem(key, JSON.stringify(value)); } catch { /* 存不了：這次開著的期間照常用 */ }
}

/** 登入成功（伺服器確認過 PIN）時記下驗證值，並把這次開啟標成已解鎖。 */
export async function rememberPin(code: string, pin: string): Promise<void> {
  try {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    write(localStorage, lockKey(code), { salt: hex(salt), hash: await derive(pin, salt, ITERATIONS), iter: ITERATIONS } satisfies Verifier);
    write(localStorage, failKey(code), null);
  } catch { /* 這個瀏覽器算不了：沒有驗證值，之後就不能下載離線名單 */ }
  markUnlocked(code);
}

export const hasPin = (code: string) => read<Verifier>(localStorage, lockKey(code)) !== null;

/** 這次開啟（這一頁載入之後）解鎖過了沒。重新整理或關掉再開就要重新輸入。 */
export const isUnlocked = (code: string) => open.has(code);
export const markUnlocked = (code: string) => { open.add(code); };

/** 還要等多久才能再試（毫秒）；可以試是 0。 */
export function lockedFor(code: string, now = Date.now()): number {
  const f = read<Fails>(localStorage, failKey(code));
  return f && f.until > now ? f.until - now : 0;
}

/**
 * 用 PIN 解鎖。ok：解開了；bad：PIN 不對（left 是還可以試幾次）；locked：輸錯太多次，要等；none：這台沒有驗證值（要重新登入）。
 */
export async function unlock(code: string, pin: string, now = Date.now()): Promise<{ status: 'ok' } | { status: 'bad'; left: number } | { status: 'locked'; wait: number } | { status: 'none' }> {
  const v = read<Verifier>(localStorage, lockKey(code));
  if (!v || typeof v.salt !== 'string' || typeof v.hash !== 'string' || !Number.isInteger(v.iter)) return { status: 'none' };
  const wait = lockedFor(code, now);
  if (wait > 0) return { status: 'locked', wait };
  // 先把這一次記成「試過了」再開始算（算一次要零點幾秒）：同時送出好幾次、開好幾個分頁一起試，都算在次數裡，
  // 第五次之後的不會開始算。PIN 對了才把次數歸零。
  const prev = read<Fails>(localStorage, failKey(code));
  const n = (prev && prev.until <= now ? prev.n : 0) + 1;
  write(localStorage, failKey(code), (n >= MAX_FAILS ? { n: 0, until: now + LOCK_MS } : { n, until: 0 }) satisfies Fails);
  const got = await derive(pin, unhex(v.salt), v.iter);
  let diff = got.length ^ v.hash.length;
  for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ (v.hash.charCodeAt(i) || 0);
  if (diff === 0) {
    write(localStorage, failKey(code), null);
    markUnlocked(code);
    return { status: 'ok' };
  }
  if (n >= MAX_FAILS) return { status: 'locked', wait: LOCK_MS };
  return { status: 'bad', left: MAX_FAILS - n };
}

/** 登出或清除這台裝置時：驗證值、輸錯次數、解鎖狀態都拿掉。 */
export function forgetPin(code: string): void {
  write(localStorage, lockKey(code), null);
  write(localStorage, failKey(code), null);
  open.delete(code);
}
