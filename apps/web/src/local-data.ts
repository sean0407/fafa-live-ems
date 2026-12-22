/**
 * 這個瀏覽器替某一場活動存的現場資料（控台的離線名單、圖片、主視覺、舞台配對）。
 * 後台和現場頁面是同一個網站，所以後台結束彩排時可以直接把分身的這些資料清掉；
 * 名稱要和 apps/live/src/offline-store.ts、look.ts、pairing.tsx 一致。
 */
const DB = 'fafa-live';
const STORE = 'events';
const MEDIA = 'fafa-live-media';

/** 清掉這個瀏覽器上這場活動的現場資料。清不到（瀏覽器不給用）不算錯：那種瀏覽器本來也存不了。 */
export async function forgetLocalEvent(eventId: string): Promise<void> {
  try {
    localStorage.removeItem(`fafa.look.${eventId}`);
    localStorage.removeItem(`fafa-stage-pair:${eventId}`);
  } catch { /* 沒有就算了 */ }
  await Promise.all([
    new Promise<void>((resolve) => {
      try {
        const req = indexedDB.open(DB, 1);
        req.onupgradeneeded = () => { req.result.createObjectStore(STORE, { keyPath: 'eventId' }); };
        req.onerror = () => resolve();
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).delete(eventId);
          tx.oncomplete = tx.onerror = tx.onabort = () => { db.close(); resolve(); };
        };
      } catch { resolve(); }
    }),
    (async () => {
      if (!('caches' in window)) return;
      const cache = await caches.open(MEDIA);
      const prefix = `/api/look/${eventId}/`;
      await Promise.all((await cache.keys()).filter((r) => new URL(r.url).pathname.startsWith(prefix)).map((r) => cache.delete(r)));
    })().catch(() => undefined),
  ]);
}
