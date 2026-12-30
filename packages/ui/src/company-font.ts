import { useEffect, useState } from 'react';
import { OWN_FONT_FAMILY } from '@fafa/core/stage-custom';

// 公司字型（AC-CUS-04、05）：不在公開網址，要帶登入或配對的憑證讀。讀到的存在這個瀏覽器，斷網重新整理還在。
// 載不到、壞掉、還沒好的時候，大字用系統黑體（樣式清單裡的下一個），畫面照常。

const CACHE = 'fafa-own-font';
const KEEP_MS = 30 * 24 * 3_600_000;
const RETRY_MS = 30_000;
const prefix = (eventId: string) => `/__own-font/${eventId}/`;

const digest = async (b: ArrayBuffer) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', b)), (x) => x.toString(16).padStart(2, '0')).join('').slice(0, 16);

/** 清除過幾次：清除之前就開始的下載，之後才回來也不能再寫回去 */
let wiped = 0;

/** 從這台電腦拿；順便清掉放超過 30 天的。這場的其他版本先留著：要的這一版不一定拿得到 */
async function kept(eventId: string, hash: string): Promise<ArrayBuffer | null> {
  try {
    const cache = await caches.open(CACHE);
    let hit: ArrayBuffer | null = null;
    for (const req of await cache.keys()) {
      const path = new URL(req.url).pathname;
      const res = await cache.match(req);
      if (Date.now() - Number(res?.headers.get('x-saved') ?? 0) > KEEP_MS) await cache.delete(req);
      else if (path === prefix(eventId) + hash) hit = (await res?.arrayBuffer()) ?? null;
    }
    return hit;
  } catch { return null; }
}
/** 存起來；存好了才清掉這場的舊版。since 是開始下載時的 wiped */
async function keep(eventId: string, hash: string, bytes: ArrayBuffer, since: number): Promise<void> {
  try {
    const cache = await caches.open(CACHE);
    if (since !== wiped) return;
    await cache.put(prefix(eventId) + hash, new Response(bytes, { headers: { 'x-saved': String(Date.now()) } }));
    for (const req of await cache.keys()) {
      const path = new URL(req.url).pathname;
      if (path.startsWith(prefix(eventId)) && (since !== wiped || path !== prefix(eventId) + hash)) await cache.delete(req);
    }
  } catch { /* 存不了：下次再下載 */ }
}
/** 先存到這台電腦（離線資料包用）。存過就不再下載；存不了不擋離線準備 */
export async function saveOwnFont(eventId: string, hash: string, read: (hash: string) => Promise<Response>): Promise<void> {
  const since = wiped;
  try {
    if (await kept(eventId, hash)) return;
    const res = await read(hash);
    const bytes = res.ok ? await res.arrayBuffer() : null;
    if (bytes && (await digest(bytes)) === hash) await keep(eventId, hash, bytes, since);
  } catch { /* 沒存到：斷網重開時大字用黑體 */ }
}
/** 登出時清掉：留著的只有 held 裡的活動 */
export async function dropOwnFonts(held: ReadonlySet<string>): Promise<void> {
  wiped += 1;
  if (shown && !held.has(shown.eventId)) unshow();
  try {
    const cache = await caches.open(CACHE);
    for (const req of await cache.keys()) if (!held.has(new URL(req.url).pathname.split('/')[2] ?? '')) await cache.delete(req);
  } catch { /* 沒有存過 */ }
}
/** 清除這台電腦上這場活動的字型（清除資料、解除配對） */
export async function dropOwnFont(eventId: string): Promise<void> {
  wiped += 1;
  if (shown?.eventId === eventId) unshow();
  try {
    const cache = await caches.open(CACHE);
    for (const req of await cache.keys()) if (new URL(req.url).pathname.startsWith(prefix(eventId))) await cache.delete(req);
  } catch { /* 沒有存過 */ }
}

/** 做成網頁能用的字型。高度一律照中文字的方框算：每套字型寫的上下留白差很多，不統一的話大字會偏上偏下。 */
export const ownFace = (bytes: ArrayBuffer): FontFace =>
  new FontFace(OWN_FONT_FAMILY, bytes, { weight: '400 900', ascentOverride: '88%', descentOverride: '12%', lineGapOverride: '0%' } as FontFaceDescriptors);

/** 網頁上現在這一套；整頁只有一套，換活動、換檔就先拿掉，不會用到上一場的 */
let shown: { eventId: string; hash: string; face: FontFace } | null = null;
let loading: { key: string; done: Promise<void> } | null = null;
/** 最後要的是哪一套：舊的晚回來也不會蓋掉新的 */
let wanted = '';
const keyOf = (eventId: string, hash: string) => `${eventId}/${hash}`;
function unshow(): void {
  if (shown) document.fonts.delete(shown.face);
  shown = null;
}

async function load(eventId: string, hash: string, read: (hash: string) => Promise<Response>): Promise<void> {
  const since = wiped;
  const check = async (b: ArrayBuffer | null) => (b && (await digest(b)) === hash ? b : null);
  let bytes = await check(await kept(eventId, hash));
  if (!bytes) {
    const res = await read(hash);
    if (!res.ok) throw new Error('font');
    bytes = await check(await res.arrayBuffer());
    if (!bytes) throw new Error('font');
    void keep(eventId, hash, bytes, since);
  }
  const face = await ownFace(bytes).load();
  if (wanted !== keyOf(eventId, hash) || since !== wiped) throw new Error('stale');
  unshow();
  document.fonts.add(face);
  shown = { eventId, hash, face };
}

/** 載入這場活動的公司字型。回傳現在這一套能不能用了；沒載到會每 30 秒再試一次。 */
export function useOwnFont(eventId: string, hash: string | null, read: (hash: string) => Promise<Response>): boolean {
  const [ready, setReady] = useState<string | null>(() => (shown ? keyOf(shown.eventId, shown.hash) : null));
  const key = hash && keyOf(eventId, hash);
  useEffect(() => {
    if (shown && (shown.eventId !== eventId || (hash && shown.hash !== hash))) unshow();
    if (!hash || !key) return;
    wanted = key;
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const go = async () => {
      if (!shown || keyOf(shown.eventId, shown.hash) !== key) {
        // 同一頁好幾個地方要用：只下載一次
        if (loading?.key !== key) {
          const mine = { key, done: load(eventId, hash, read) };
          loading = mine;
          mine.done.catch(() => undefined).finally(() => { if (loading === mine) loading = null; });
        }
        try { await loading!.done; } catch { if (!stop) timer = setTimeout(() => void go(), RETRY_MS); return; }
      }
      if (!stop) setReady(key);
    };
    void go();
    return () => { stop = true; clearTimeout(timer); };
  }, [eventId, hash]);
  return key !== null && ready === key;
}
