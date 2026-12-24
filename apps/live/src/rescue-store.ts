import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * 救場影片：存在這台電腦的瀏覽器（IndexedDB），不上傳。沒有網路也播得出來。
 * 每場活動各存一支，不會播到別場的。和離線資料（名單）分開放：清名單不會清掉影片。
 */
export interface RescueVideo { eventId: string; name: string; size: number; seconds: number; blob: Blob; /** 最後一次打開這場活動的時間 */ usedAt: number }
export type RescueInfo = Pick<RescueVideo, 'name' | 'size' | 'seconds'>;

export const RESCUE_MAX_BYTES = 500 * 1024 * 1024;
/** 這麼久沒打開過那場活動，就把影片清掉，不佔這台電腦的空間 */
export const RESCUE_KEEP_MS = 30 * 24 * 3_600_000;
export const rescueStale = (v: { usedAt: number }, now: number): boolean => now - v.usedAt > RESCUE_KEEP_MS;

const DB = 'fafa-rescue';
const STORE = 'videos';
function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(STORE, { keyPath: 'eventId' }); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('這個瀏覽器不能存影片。'));
  });
}
async function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore, out: (v: T) => void) => void): Promise<T | undefined> {
  const db = await open();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      let value: T | undefined;
      work(tx.objectStore(STORE), (v) => { value = v; });
      tx.oncomplete = () => resolve(value);
      tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('影片沒有存成功。'));
    });
  } finally { db.close(); }
}

/** 讀這場活動的影片，順便記下「今天用過」、清掉很久沒用的別場影片。 */
export async function loadRescue(eventId: string, now = Date.now()): Promise<RescueVideo | null> {
  return (await run<RescueVideo | null>('readwrite', (store, out) => {
    const get = store.get(eventId) as IDBRequest<RescueVideo | undefined>;
    get.onsuccess = () => { out(get.result ?? null); if (get.result) store.put({ ...get.result, usedAt: now }); };
    const walk = store.openCursor();
    walk.onsuccess = () => {
      const c = walk.result;
      if (!c) return;
      const v = c.value as RescueVideo;
      if (v.eventId !== eventId && rescueStale(v, now)) c.delete();
      c.continue();
    };
  })) ?? null;
}
const saveRescue = (v: RescueVideo) => run('readwrite', (store) => { store.put(v); });
const dropRescue = (eventId: string) => run('readwrite', (store) => { store.delete(eventId); });

/** 選檔當下就擋得掉的（副檔名、大小）；能不能播要真的打開才知道 */
export function rescueRefusal(file: { type: string; size: number }): string | null {
  if (!file.type.startsWith('video/')) return '這不是影片檔。請選 MP4 影片。';
  if (file.size > RESCUE_MAX_BYTES) return `影片太大（${sizeLabel(file.size)}），上限是 500 MB。請剪短，或轉成 1080p 再選。`;
  return null;
}
export const sizeLabel = (bytes: number): string => (bytes >= 1024 * 1024 ? `${Math.round(bytes / 1024 / 1024)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);
export const lengthLabel = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

const UNPLAYABLE = '這台電腦播不出這支影片。請換成 MP4（H.264）再選。';
/** 真的在這台電腦上解一格畫面：格式不支援、只有聲音、檔案壞掉都會在這裡發現，不會等到現場才知道。 */
function probe(blob: Blob): Promise<number> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const v = document.createElement('video');
    const done = (seconds: number | null) => {
      clearTimeout(timer);
      v.onloadeddata = v.onerror = null;
      v.removeAttribute('src'); v.load();
      URL.revokeObjectURL(url);
      if (seconds === null) reject(new Error(UNPLAYABLE)); else resolve(seconds);
    };
    const timer = setTimeout(() => done(null), 15_000);
    v.muted = true; v.preload = 'auto';
    v.onloadeddata = () => done(v.videoWidth > 0 ? (Number.isFinite(v.duration) ? v.duration : 0) : null);
    v.onerror = () => done(null);
    v.src = url;
  });
}

export interface Rescue {
  /** null：這台還沒選影片；undefined：還在讀 */
  info: RescueInfo | null | undefined;
  url: string | null; busy: boolean; error: string;
  pick(file: File): Promise<void>; remove(): Promise<void>;
}

/** 這場活動在這台電腦上的救場影片。控台與舞台是同一台電腦的兩個視窗時，一邊換了另一邊馬上跟著換。 */
export function useRescue(eventId: string): Rescue {
  const [state, setState] = useState<{ info: RescueInfo | null | undefined; url: string | null }>({ info: undefined, url: null });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const reload = useRef(async () => {});
  const channel = useRef<BroadcastChannel | null>(null);
  useEffect(() => {
    let stop = false;
    let url: string | null = null;
    let turn = 0;
    reload.current = async () => {
      const mine = ++turn;
      const v = await loadRescue(eventId).catch(() => null);
      if (stop || mine !== turn) return;
      if (url) URL.revokeObjectURL(url);
      url = v ? URL.createObjectURL(v.blob) : null;
      setState({ info: v ? { name: v.name, size: v.size, seconds: v.seconds } : null, url });
    };
    void reload.current();
    const ch = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(`fafa-rescue:${eventId}`);
    if (ch) ch.onmessage = () => void reload.current();
    channel.current = ch;
    return () => { stop = true; ch?.close(); channel.current = null; if (url) URL.revokeObjectURL(url); };
  }, [eventId]);
  const change = useCallback(async (work: () => Promise<unknown>) => {
    setBusy(true); setError('');
    try {
      await work();
      await reload.current();
      channel.current?.postMessage('changed');
    } catch (e) {
      setError((e as { name?: string }).name === 'QuotaExceededError' ? '這台電腦的空間不夠，影片沒有存進去。請清出空間，或換一支小一點的影片。' : (e as Error).message || '影片沒有存成功，請再選一次。');
    } finally { setBusy(false); }
  }, []);
  const pick = useCallback((file: File) => change(async () => {
    const no = rescueRefusal(file);
    if (no) throw new Error(no);
    const seconds = await probe(file);
    // 請瀏覽器長期保留；不肯也照存（空間吃緊時才可能被清掉）
    void navigator.storage?.persist?.().catch(() => false);
    await saveRescue({ eventId, name: file.name, size: file.size, seconds, blob: new Blob([file], { type: file.type }), usedAt: Date.now() });
  }), [change, eventId]);
  const remove = useCallback(() => change(() => dropRescue(eventId)), [change, eventId]);
  return { ...state, busy, error, pick, remove };
}
