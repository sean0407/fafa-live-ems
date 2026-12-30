import { useEffect, useState } from 'react';
import { OWN_FONT_FAMILY } from '@fafa/core/stage-custom';

// 公司字型（AC-CUS-04、05）：不在公開網址，要帶登入或配對的憑證讀。讀到的存在這個瀏覽器，斷網重新整理還在。
// 載不到、壞掉、還沒好的時候，大字用系統黑體（樣式清單裡的下一個），畫面照常。

const CACHE = 'fafa-own-font';
const KEEP_MS = 30 * 24 * 3_600_000;
const RETRY_MS = 30_000;
const prefix = (eventId: string) => `/__own-font/${eventId}/`;

const digest = async (b: ArrayBuffer) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', b)), (x) => x.toString(16).padStart(2, '0')).join('').slice(0, 16);

/** 從這台電腦拿；順便清掉這場的舊版與放超過 30 天的 */
async function kept(eventId: string, hash: string): Promise<ArrayBuffer | null> {
  try {
    const cache = await caches.open(CACHE);
    let hit: ArrayBuffer | null = null;
    for (const req of await cache.keys()) {
      const path = new URL(req.url).pathname;
      const res = await cache.match(req);
      if (path === prefix(eventId) + hash) { hit = (await res?.arrayBuffer()) ?? null; continue; }
      if (path.startsWith(prefix(eventId)) || Date.now() - Number(res?.headers.get('x-saved') ?? 0) > KEEP_MS) await cache.delete(req);
    }
    return hit;
  } catch { return null; }
}
async function keep(eventId: string, hash: string, bytes: ArrayBuffer): Promise<void> {
  try { await (await caches.open(CACHE)).put(prefix(eventId) + hash, new Response(bytes, { headers: { 'x-saved': String(Date.now()) } })); } catch { /* 存不了：下次再下載 */ }
}
/** 先存到這台電腦（離線資料包用）。存過就不再下載；存不了不擋離線準備 */
export async function saveOwnFont(eventId: string, hash: string, read: (hash: string) => Promise<Response>): Promise<void> {
  try {
    if (await kept(eventId, hash)) return;
    const res = await read(hash);
    const bytes = res.ok ? await res.arrayBuffer() : null;
    if (bytes && (await digest(bytes)) === hash) await keep(eventId, hash, bytes);
  } catch { /* 沒存到：斷網重開時大字用黑體 */ }
}
/** 登出時清掉：留著的只有 held 裡的活動 */
export async function dropOwnFonts(held: ReadonlySet<string>): Promise<void> {
  try {
    const cache = await caches.open(CACHE);
    for (const req of await cache.keys()) if (!held.has(new URL(req.url).pathname.split('/')[2] ?? '')) await cache.delete(req);
  } catch { /* 沒有存過 */ }
}
/** 清除這台電腦上這場活動的字型 */
export async function dropOwnFont(eventId: string): Promise<void> {
  try {
    const cache = await caches.open(CACHE);
    for (const req of await cache.keys()) if (new URL(req.url).pathname.startsWith(prefix(eventId))) await cache.delete(req);
  } catch { /* 沒有存過 */ }
}

/** 做成網頁能用的字型。高度一律照中文字的方框算：每套字型寫的上下留白差很多，不統一的話大字會偏上偏下。 */
export const ownFace = (bytes: ArrayBuffer): FontFace =>
  new FontFace(OWN_FONT_FAMILY, bytes, { weight: '400 900', ascentOverride: '88%', descentOverride: '12%', lineGapOverride: '0%' } as FontFaceDescriptors);

let shown: { hash: string; face: FontFace } | null = null;
let loading: { hash: string; done: Promise<void> } | null = null;

async function load(eventId: string, hash: string, read: (hash: string) => Promise<Response>): Promise<void> {
  const check = async (b: ArrayBuffer | null) => (b && (await digest(b)) === hash ? b : null);
  let bytes = await check(await kept(eventId, hash));
  if (!bytes) {
    const res = await read(hash);
    if (!res.ok) throw new Error('font');
    bytes = await check(await res.arrayBuffer());
    if (!bytes) throw new Error('font');
    void keep(eventId, hash, bytes);
  }
  const face = await ownFace(bytes).load();
  const old = shown;
  document.fonts.add(face);
  shown = { hash, face };
  if (old) document.fonts.delete(old.face);
}

/** 載入這場活動的公司字型。回傳現在這一套能不能用了；沒載到會每 30 秒再試一次。 */
export function useOwnFont(eventId: string, hash: string | null, read: (hash: string) => Promise<Response>): boolean {
  const [ready, setReady] = useState<string | null>(() => shown?.hash ?? null);
  useEffect(() => {
    if (!hash) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const go = async () => {
      if (shown?.hash !== hash) {
        // 同一頁好幾個地方要用：只下載一次
        if (loading?.hash !== hash) {
          const mine = { hash, done: load(eventId, hash, read) };
          loading = mine;
          mine.done.catch(() => undefined).finally(() => { if (loading === mine) loading = null; });
        }
        try { await loading!.done; } catch { if (!stop) timer = setTimeout(() => void go(), RETRY_MS); return; }
      }
      if (!stop) setReady(hash);
    };
    void go();
    return () => { stop = true; clearTimeout(timer); };
  }, [eventId, hash]);
  return hash !== null && ready === hash;
}
