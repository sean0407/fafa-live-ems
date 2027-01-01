import type { PublicLook } from '@fafa/core/color';
import type { SceneKind } from '@fafa/core/color';
import { themeFontUrls } from '@fafa/core/theme-apply';
import type { StageFont } from '@fafa/core/stage-custom';
import { dropOwnFont } from '@fafa/ui/company-font';
import { SOUND_SET, type MusicSettings, type MusicState } from '@fafa/core/music';
import type { TeamGame, BaseDraw, BasePending, StationSnapshot } from '@fafa/core';
import type { DrawView, OfflineSource, Scene, StageImage, StageIntro } from '@fafa/protocol';
import type { FlowItem } from '@fafa/core/flow';
import type { LocalOrders } from './orders';

/**
 * 這台電腦上的離線資料（AC-OFF-01）：主控的控台把現場要用的資料存在瀏覽器的 IndexedDB，圖片存在快取。
 * 名單是個資：只有主控那台存；失去主控、失去權限、活動日過了 24 小時、或按「清除」就刪掉。
 */
export interface OfflinePack {
  v: number;
  /** 伺服器產生這一份的時間 */
  at: string;
  event: { id: string; code: string; name: string; date: string; status: string; epoch: number; rosterVersion: number; walkInLottery: boolean; offline: { since: string; source: OfflineSource } | null };
  look: PublicLook;
  /** 名單：s 短編號、n 姓名、e 員編、d 部門、t 桌次、c 類別、l 可不可以抽獎、h 到職日、g 標籤、w 現場新增 */
  roster: { id: string; s: string; n: string; e: string | null; d: string | null; t: string | null; c: string | null; l: boolean; h: string | null; g: string[]; w: boolean }[];
  here: { a: string; at: string }[];
  prizes: { id: string; name: string; quantity: number; perDraw: number; kind: string; animation: string; rules: unknown; version: number; image: string | null; provider?: string | null; round?: number; autoReveal?: number | null }[];
  /** 已揭曉的有效得獎者（還沒揭曉的那一輪不在裡面） */
  won: { a: string; p: string; d: string }[];
  /** 存的時候有一輪抽獎還沒揭曉 */
  pending: boolean;
  /** 已揭曉、沒被取消的每一輪（含作廢與領取狀態）：離線抽獎算剩餘、缺額與獎池用。舊版的資料包沒有 */
  draws?: BaseDraw[];
  lastSeq?: number;
  /** 這台控台的離線紀錄，伺服器在下載這份資料時已經入帳到第幾筆（那些已經算在上面的資料裡） */
  synced?: number;
  /** 這一輪從哪一個主控世代開始；舊版存的資料包沒有 */
  floor?: number;
  /** 還沒揭曉的那一輪（得獎者不在裡面：揭曉前只有伺服器知道） */
  pendingDraw?: BasePending | null;
  quizzes: { id: string; name: string; version: number; questions: { id: string; image: string | null }[] }[];
  /** 主辦打開了團康遊戲；離線時只能玩不用手機的，清單在 banks。舊版的資料包沒有 */
  party?: boolean;
  banks?: { id: string; name: string; version: number; game: TeamGame; questions: unknown[] }[];
  /** 全螢幕圖片的清單（AC-LIV-01）。舊版的資料包沒有 */
  images?: StageImage[];
  /** 出場頁，照順序 */
  intros?: StageIntro[];
  /** 背景音樂的設定 */
  music?: MusicSettings;
  /** 節目流程；null 是還沒排過，舊版的資料包沒有 */
  flow?: FlowItem[] | null;
  /** 第幾輪（活動退回並清除過就會換） */
  round?: number;
  /** 驗證報到站同步碼、同步檔用的金鑰（這場活動專用；和報到站拿到的是同一把） */
  syncKey?: string;
  /** 控台備份檔的檢查碼金鑰（和報到站的同步金鑰分開：報到站做不出控台的備份檔） */
  controlKey?: string;
}

export interface LocalOffline {
  since: string; source: OfflineSource;
  /** 伺服器知道了沒（沒有網路時先在這台切，連上再補報） */
  reported: boolean;
  /** 在這台切的時候的主控世代編號。連上後世代不一樣了（這段時間換過主控）就不補報，要操作者重新確認。 */
  epoch?: number;
}

/** 線上已經公布的一輪（控台畫面收到的樣子） */
export type ShownDraw = Extract<DrawView, { phase: 'revealed' }>;

export interface LocalEvent {
  eventId: string;
  pack: OfflinePack;
  /** 線上公布了、這份資料還沒更新到的幾輪：公布完馬上斷線時，離線抽獎靠它知道誰已經得獎 */
  shown?: ShownDraw[];
  /** 線上剛開始、這份資料還沒更新到的一輪（還沒公布，得獎者只有伺服器知道） */
  spin?: BasePending | null;
  /** 這台電腦存好的時間 */
  savedAt: number;
  /** 存的時候這台是主控，世代編號是這個 */
  epoch: number;
  /** 圖片都存好了 */
  media: boolean;
  /** 背景音樂與音效都存好了：記的是哪一版的清單（SOUND_SET）；換了曲子，舊的紀錄就不算 */
  tunes?: unknown;
  offline: LocalOffline | null;
  /** 舞台的場景（這台是主控時跟著記；沒有網路重開時用它） */
  scene?: Scene;
  /** 場景是自訂圖片時是哪一張 */
  image?: string | null;
  /** 沒有網路的期間在這台換過場景、還沒送給房間：連上後只有這種情況才把這台的場景送過去 */
  sceneDirty?: boolean;
  /** 控台調的背景音樂；musicDirty 是沒有網路時調的，還沒送給房間 */
  music?: MusicState;
  musicDirty?: boolean;
  /** 離線時從各報到站收來的報到狀態（同步碼、同步檔）：每站只留最新的一份，鍵是報到站的裝置編號 */
  stations?: Record<string, StationSnapshot>;
  /** 離線時在這台改的順序（出場、獎項、題目），還沒送給伺服器 */
  orders?: LocalOrders;
}

const DB = 'fafa-live';
const STORE = 'events';
export const MEDIA = 'fafa-live-media';
/** 活動日結束後多久清掉 */
const KEEP_AFTER_MS = 24 * 3_600_000;

// 這一頁共用一條連線：每次寫入不必重新開資料庫（按了場景馬上重新整理，也來得及寫進去）
let shared: Promise<IDBDatabase> | null = null;
function open(): Promise<IDBDatabase> {
  shared ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(STORE, { keyPath: 'eventId' }); };
    req.onsuccess = () => {
      const db = req.result;
      // 連線被瀏覽器關掉、或別的分頁要升級資料庫：放手，下一次重新開
      db.onclose = () => { shared = null; };
      db.onversionchange = () => { shared = null; db.close(); };
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error('這個瀏覽器不能存離線資料。'));
  });
  shared.catch(() => { shared = null; });
  return shared;
}

async function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = work(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('離線資料沒有存成功。'));
    });
  } catch (e) {
    // 連線壞了（例如已經關閉）：下一次重新開
    if ((e as { name?: string }).name === 'InvalidStateError') shared = null;
    throw e;
  }
}

export const getLocal = (eventId: string) => run<LocalEvent | undefined>('readonly', (s) => s.get(eventId) as IDBRequest<LocalEvent | undefined>).then((v) => v ?? null);
export const putLocal = (record: LocalEvent) => run('readwrite', (s) => s.put(record)).then(() => undefined);

/**
 * 讀出來、改、寫回去，在同一筆交易裡做完：定期下載和「切換離線」「換場景」同時發生時，
 * 誰都不會拿著舊的整筆資料把對方剛寫的蓋掉。change 回傳 null 表示不寫。回傳寫進去的那一筆。
 */
export async function updateLocal(eventId: string, change: (prev: LocalEvent | null) => LocalEvent | null): Promise<LocalEvent | null> {
  const db = await open();
  try {
    return await new Promise<LocalEvent | null>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      let out: LocalEvent | null = null;
      const get = store.get(eventId) as IDBRequest<LocalEvent | undefined>;
      get.onsuccess = () => {
        try {
          out = change(get.result ?? null);
          if (out) store.put(out);
        } catch (e) { reject(e); tx.abort(); }
      };
      tx.oncomplete = () => resolve(out);
      tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('離線資料沒有存成功。'));
    });
  } catch (e) {
    // 連線壞了（例如已經關閉）：下一次重新開
    if ((e as { name?: string }).name === 'InvalidStateError') shared = null;
    throw e;
  }
}

/** 這一份資料用到的圖片網址（主視覺、獎項圖、題目圖、全螢幕圖片）。 */
export function mediaUrls(pack: OfflinePack): string[] {
  const look = pack.look;
  const urls = [look.logo, look.bg, look.bgSmall, ...(look.theme === 'blank' ? Object.values(look.bgs ?? {}) : []), look.seatmap, ...pack.prizes.map((p) => p.image), ...pack.quizzes.flatMap((z) => z.questions.map((q) => q.image)), ...(pack.images ?? []).map((i) => i.image), ...(pack.intros ?? []).map((i) => i.photo)];
  return [...new Set(urls.filter((u): u is string => typeof u === 'string' && u.startsWith('/api/look/')))];
}

/** 把圖片都存到這台電腦。回傳是不是全部存好了。 */
export async function saveMedia(urls: string[]): Promise<boolean> {
  if (!('caches' in window)) return urls.length === 0;
  const cache = await caches.open(MEDIA);
  const results = await Promise.all(urls.map(async (url) => {
    try {
      if (await cache.match(url)) return true;
      const res = await fetch(url);
      if (!res.ok) return false;
      await cache.put(url, res);
      return true;
    } catch {
      return false;
    }
  }));
  return results.every(Boolean);
}

/** 字型另外放一格（和離線外殼 sw.js 用的同一格），換活動、清名單都不刪：字型不是個資，下一場還用得到。 */
const FONTS = 'fafa-live-fonts';
/**
 * 把這場活動主題用到的字型檔存到這台電腦，離線時舞台的字型還在。
 * 存不了（沒有網路、瀏覽器不支援）就算了：畫面會用系統字型，不影響能不能離線進行。
 */
export async function saveFonts(theme: unknown, scene: SceneKind | null = null, font: StageFont | null = null): Promise<void> {
  if (!('caches' in window)) return;
  try {
    const cache = await caches.open(FONTS);
    await Promise.all(themeFontUrls(theme, scene, font).map(async (url) => {
      if (await cache.match(url)) return;
      const res = await fetch(url);
      if (res.ok) await cache.put(url, res);
    }));
  } catch { /* 字型是加分的，不擋離線準備 */ }
}

/** 清除這台電腦上這場活動的離線資料（名單、題庫、圖片）。 */
export async function clearLocal(eventId: string): Promise<void> {
  await dropOwnFont(eventId);
  await run('readwrite', (s) => s.delete(eventId));
  if ('caches' in window) {
    // 這場活動存過的每一版圖片都刪（網址帶指紋：換過的座位圖是另一個網址，只照最新資料包列的刪會留下舊的）
    const cache = await caches.open(MEDIA);
    const prefix = `/api/look/${eventId}/`;
    await Promise.all((await cache.keys()).filter((req) => new URL(req.url).pathname.startsWith(prefix)).map((req) => cache.delete(req)));
  }
}

/** 沒有網路時在這台切的離線，超過這麼久沒補報就作廢（伺服器也只收 24 小時內的） */
export const LOCAL_OFFLINE_MAX_MS = 23 * 3_600_000;

/**
 * 沒有網路時在這台切的離線（還沒報給伺服器），連上後還能不能自動補報。
 * 不能（回傳 true）的情況：這台已經不是主控、主控世代和切的時候不一樣（中間換過主控）、放太久了。
 * 時間在未來：切的時候這台的時鐘快了、後來校正好。世代還一樣就是同一次離線，照樣補報（見 reportSince）。
 * 沒記世代的舊紀錄只看是不是主控與時間。
 */
export function staleLocalOffline(off: Pick<LocalOffline, 'since' | 'epoch'>, control: { holder: string; epoch: number }, now = Date.now()): boolean {
  if (control.holder !== 'me') return true;
  if (off.epoch !== undefined && off.epoch !== control.epoch) return true;
  const since = Date.parse(off.since);
  return Number.isNaN(since) || now - since > LOCAL_OFFLINE_MAX_MS || (off.epoch === undefined && since > now + 60_000);
}
/** 補報離線時送的開始時間：時鐘校正後變成未來的，算現在 */
export const reportSince = (since: string, now = Date.now()): string => (Date.parse(since) > now ? new Date(now).toISOString() : since);

/** 彩排分身的資料最多留多久（彩排結束時分身就刪了，這台沒開著控台的話收不到通知） */
const REHEARSAL_KEEP_MS = 24 * 3_600_000;

/** 能不能顯示「離線就緒」（AC-OFF-01）：程式、活動資料、圖片都存好了、瀏覽器答應長期保存、而且還沒過期。少一項都不算。 */
export const tunesReady = (local: { tunes?: unknown } | null | undefined): boolean => local?.tunes === SOUND_SET;
export const offlineReady = (shell: boolean, kept: boolean | null, local: { pack: OfflinePack; savedAt: number; media: boolean; tunes?: unknown } | null, now?: number): boolean =>
  shell && kept === true && local !== null && local.media && tunesReady(local) && !localExpired(local, now);

/**
 * 這一份離線資料該不該刪了：活動日（當地時間）結束後超過 24 小時；彩排分身的資料存了超過 24 小時。
 * 日期讀不出來的也算：寧可重新下載，不留一份不知道什麼時候該刪的名單。
 */
export function localExpired(r: { pack: { event: { date: string }; look: { rehearsal?: boolean } }; savedAt: number }, now = Date.now()): boolean {
  const day = new Date(`${r.pack.event.date}T00:00:00`).getTime();
  if (Number.isNaN(day) || now > day + 24 * 3_600_000 + KEEP_AFTER_MS) return true;
  return r.pack.look.rehearsal === true && now > r.savedAt + REHEARSAL_KEEP_MS;
}

/** 沒有離線資料的電腦（配對的舞台）放過的出場照片最多留多久 */
const PHOTO_KEEP_MS = 7 * 24 * 3_600_000;
/** 這張存起來的照片該不該刪了：出場頁的、這台沒有那場活動的離線資料、存了超過 7 天（date 是伺服器給它的時間；讀不出來也刪，要用時會再下載） */
export function photoExpired(path: string, date: string | null, events: Set<string>, now = Date.now()): boolean {
  const m = /^\/api\/look\/([0-9a-f-]{36})\/intro-/.exec(path);
  if (!m || events.has(m[1]!)) return false;
  const at = Date.parse(date ?? '');
  return Number.isNaN(at) || now - at > PHOTO_KEEP_MS;
}
async function sweepPhotos(events: Set<string>, now: number): Promise<void> {
  if (!('caches' in window)) return;
  const cache = await caches.open(MEDIA);
  for (const req of await cache.keys()) {
    const path = new URL(req.url).pathname;
    if (path.includes('/intro-') && photoExpired(path, (await cache.match(req))?.headers.get('date') ?? null, events, now)) await cache.delete(req);
  }
}

/** 把過期的離線資料清掉（每個現場頁面開啟時、控台開著時定期做）。回傳清掉了哪幾場。 */
export async function sweepLocal(now = Date.now()): Promise<string[]> {
  const all = await run<LocalEvent[]>('readonly', (s) => s.getAll() as IDBRequest<LocalEvent[]>);
  const gone: string[] = [];
  for (const r of all) {
    if (localExpired(r, now)) {
      await clearLocal(r.eventId);
      gone.push(r.eventId);
    }
  }
  await sweepPhotos(new Set(all.map((r) => r.eventId)), now).catch(() => undefined);
  return gone;
}

/**
 * 請瀏覽器長期保存這個網站的資料（不然硬碟空間不夠時瀏覽器可以自己清掉）。
 * 回傳瀏覽器答不答應；不答應就不能算「離線就緒」。
 */
export async function keepForever(): Promise<boolean> {
  try {
    if (!navigator.storage?.persist) return false;
    return (await navigator.storage.persisted()) || (await navigator.storage.persist());
  } catch {
    return false;
  }
}

/** 控台畫面上的抽獎走到哪一步（空字串：還不知道） */
export const drawStep = (view: DrawView | null | undefined): string => (view === undefined ? '' : view === null || view.phase === 'ready' ? 'idle'
  : `${view.phase}:${view.id}:${view.phase === 'revealed' ? view.winners.map((w) => (w.v ? 1 : 0)).join('') : ''}`);

/**
 * 線上抽獎走了一步，這台要記下什麼。剛公布的每一輪都留著，直到資料包裡有了那一輪（下載時才拿掉）：
 * 下載一直沒成功時，少記一輪就會多抽一次。
 */
export function noteDraw(prev: Pick<LocalEvent, 'shown'>, view: DrawView | null): Pick<LocalEvent, 'shown' | 'spin'> {
  if (view?.phase === 'revealed') return { spin: null, shown: [...(prev.shown ?? []).filter((d) => d.id !== view.id), view] };
  if (view?.phase !== 'spinning') return { spin: null };
  return { spin: { id: view.id, p: view.prize.id, seq: view.seq, round: view.round, count: view.count, kind: view.redraw ? 'redraw' : 'draw', name: view.prize.name } };
}
