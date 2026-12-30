/**
 * 這個瀏覽器替某一場活動存的現場資料（控台的離線名單、圖片、主視覺、舞台配對）。
 * 後台和現場頁面是同一個網站，所以後台結束彩排時可以直接把分身的這些資料清掉；
 * 名稱與格式要和 apps/live/src/offline-store.ts、control-store.ts、look.ts、pairing.tsx 一致。
 */
import { dropOwnFont, dropOwnFonts } from '@fafa/ui/company-font';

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
    dropOwnFont(eventId),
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

/** 登出時還不能清的一場：records 是還沒上傳的離線紀錄筆數，offline 是正在離線進行。 */
export interface HeldEvent { id: string; name: string; records: number; offline: boolean }
interface LocalRow { eventId: string; offline?: unknown; pack?: { event?: { name?: string } } }
interface ControlMeta { eventId: string; code?: string; backedUp?: number; syncedSeq?: number; syncedHash?: string }

const RECORDS = 'records';
const META = 'meta';
const openDb = (name: string, create: (db: IDBDatabase) => void) => new Promise<IDBDatabase>((resolve, reject) => {
  const req = indexedDB.open(name, 1);
  // 還沒有的時候照現場頁面的格式建，不留一個空殼讓它之後打不開
  req.onupgradeneeded = () => create(req.result);
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});
const openRoster = () => openDb(DB, (db) => { db.createObjectStore(STORE, { keyPath: 'eventId' }); });
const openControl = () => openDb('fafa-control', (db) => { db.createObjectStore(RECORDS, { keyPath: ['eventId', 'seq'] }); db.createObjectStore(META, { keyPath: 'eventId' }); });
/** 開資料庫做完一筆交易就關掉。 */
async function once<T>(open: Promise<IDBDatabase>, stores: string[], mode: IDBTransactionMode, work: (tx: IDBTransaction, done: (v: T) => void) => void): Promise<T> {
  const db = await open;
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      let out: T;
      work(tx, (v) => { out = v; });
      tx.oncomplete = () => resolve(out);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

/** 這台電腦上還不能清的活動：有沒上傳的離線紀錄，或正在離線進行。 */
async function held(): Promise<HeldEvent[]> {
  const rows = await once<LocalRow[]>(openRoster(), [STORE], 'readonly', (tx, done) => {
    const all = tx.objectStore(STORE).getAll() as IDBRequest<LocalRow[]>;
    all.onsuccess = () => done(all.result);
  });
  const { counts, codes } = await once<{ counts: Map<string, number>; codes: Map<string, string> }>(openControl(), [RECORDS, META], 'readonly', (tx, done) => {
    const counts = new Map<string, number>();
    const codes = new Map<string, string>();
    const keys = tx.objectStore(RECORDS).getAllKeys();
    keys.onsuccess = () => { for (const [id] of keys.result as [string, number][]) counts.set(id, (counts.get(id) ?? 0) + 1); };
    const metas = tx.objectStore(META).getAll() as IDBRequest<ControlMeta[]>;
    metas.onsuccess = () => { for (const m of metas.result) if (m.code) codes.set(m.eventId, m.code); };
    done({ counts, codes });
  });
  const names = new Map(rows.map((r) => [r.eventId, r]));
  // 名單已經清掉、只剩紀錄的也要算
  return [...new Set([...names.keys(), ...counts.keys()])].map((id) => ({
    id, records: counts.get(id) ?? 0, offline: !!names.get(id)?.offline,
    name: names.get(id)?.pack?.event?.name ?? (codes.has(id) ? `活動 ${codes.get(id)}` : '一場活動'),
  })).filter((e) => e.records > 0 || e.offline);
}

/** 瀏覽器的儲存空間偶爾會一直不回應：等這麼久就當成讀不到，不能讓人登出不了 */
const WAIT_MS = 5000;
const inTime = <T>(work: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([work, new Promise<T>((_, no) => { timer = setTimeout(() => no(new Error('儲存空間沒有回應')), WAIT_MS); })]).finally(() => clearTimeout(timer));
};
/** 這個瀏覽器根本沒有這種儲存空間：確定沒有存過 */
const noStore = () => typeof indexedDB === 'undefined';

/** 登出時還不能清的活動。空的是確定沒有；null 是讀不到，不知道有沒有，不能當成沒有。 */
export const heldEvents = async (): Promise<HeldEvent[] | null> => (noStore() ? [] : inTime(held()).catch(() => null));

/**
 * 登出前清掉這台電腦存的名單與圖片。還有沒上傳的離線紀錄、或正在離線進行的留著；all 是使用者選了全部清掉。
 * 回傳有沒有清好；false 是沒清掉或不確定，要告訴使用者名單可能還在。
 */
export async function clearRosters(all = false): Promise<boolean> {
  try {
    await inTime(clearAll(all));
    return true;
  } catch { return false; }
}
async function clearAll(all: boolean): Promise<void> {
  const ids = new Set<string>();
  if (!noStore()) {
    if (!all) for (const e of await held()) ids.add(e.id);
    await once<void>(openRoster(), [STORE], 'readwrite', (tx) => {
      const cur = tx.objectStore(STORE).openCursor();
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c) return;
        const row = c.value as LocalRow;
        // 剛剛那一刻才切成離線的也留著
        if (all || (!row.offline && !ids.has(row.eventId))) c.delete(); else ids.add(row.eventId);
        c.continue();
      };
    });
    if (all) {
      await once<void>(openControl(), [RECORDS, META], 'readwrite', (tx) => {
        tx.objectStore(RECORDS).clear();
        const cur = tx.objectStore(META).openCursor();
        cur.onsuccess = () => {
          const c = cur.result;
          if (!c) return;
          const m = c.value as ControlMeta;
          // 上傳過的要記得接到第幾筆，不然之後的編號會和伺服器上的重複；這裡面沒有個人資料
          if (m.syncedSeq) c.update({ ...m, lastSeq: m.syncedSeq, lastHash: m.syncedHash, backedUp: Math.min(m.backedUp ?? 0, m.syncedSeq) }); else c.delete();
          c.continue();
        };
      });
    }
  }
  if ('caches' in window) {
    await dropOwnFonts(ids);
    const cache = await caches.open(MEDIA);
    await Promise.all((await cache.keys()).filter((r) => !ids.has(new URL(r.url).pathname.split('/')[3] ?? '')).map((r) => cache.delete(r)));
  }
}
