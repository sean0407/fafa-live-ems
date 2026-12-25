import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * 救場影片：存在這台電腦的瀏覽器（IndexedDB），不上傳。沒有網路也播得出來。
 * 每場活動各存一支，不會播到別場的。和離線資料（名單）分開放：清名單不會清掉影片。
 */
export interface RescueVideo { eventId: string; name: string; size: number; seconds: number; blob: Blob }
export type RescueInfo = Pick<RescueVideo, 'name' | 'size' | 'seconds'>;

export const RESCUE_MAX_BYTES = 500 * 1024 * 1024;
/** 這麼久沒打開過那場活動，就把影片清掉，不佔這台電腦的空間 */
export const RESCUE_KEEP_MS = 30 * 24 * 3_600_000;
export const rescueStale = (v: { usedAt: number }, now: number): boolean => now - v.usedAt > RESCUE_KEEP_MS;

const DB = 'fafa-rescue';
const STORE = 'videos';
/** 每場活動最後一次打開的時間，和影片分開記：更新時間不必把整支影片重寫一次 */
const USED = 'used';
function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(STORE, { keyPath: 'eventId' }); req.result.createObjectStore(USED, { keyPath: 'eventId' }); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('這個瀏覽器不能存影片。'));
  });
}
async function run<T>(mode: IDBTransactionMode, work: (videos: IDBObjectStore, used: IDBObjectStore, out: (v: T) => void) => void): Promise<T | undefined> {
  const db = await open();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction([STORE, USED], mode);
      let value: T | undefined;
      work(tx.objectStore(STORE), tx.objectStore(USED), (v) => { value = v; });
      tx.oncomplete = () => resolve(value);
      tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('影片沒有存成功。'));
    });
  } finally { db.close(); }
}

export async function loadRescue(eventId: string): Promise<RescueVideo | null> {
  return (await run<RescueVideo | null>('readonly', (videos, _used, out) => {
    const get = videos.get(eventId) as IDBRequest<RescueVideo | undefined>;
    get.onsuccess = () => out(get.result ?? null);
  })) ?? null;
}
/** 記下這場活動今天用過，順便清掉很久沒用的別場影片。 */
const touchRescue = (eventId: string, now = Date.now()) => run('readwrite', (videos, used) => {
  const has = videos.getKey(eventId);
  has.onsuccess = () => { if (has.result !== undefined) used.put({ eventId, usedAt: now }); };
  const all = used.getAll() as IDBRequest<{ eventId: string; usedAt: number }[]>;
  all.onsuccess = () => { for (const u of all.result) if (u.eventId !== eventId && rescueStale(u, now)) { videos.delete(u.eventId); used.delete(u.eventId); } };
});
const saveRescue = (v: RescueVideo) => run('readwrite', (videos, used) => { videos.put(v); used.put({ eventId: v.eventId, usedAt: Date.now() }); });
const dropRescue = (eventId: string) => run('readwrite', (videos, used) => { videos.delete(eventId); used.delete(eventId); });

/** 選檔當下就擋得掉的（副檔名、大小）；能不能播要真的打開才知道 */
export function rescueRefusal(file: { type: string; size: number }): string | null {
  if (!file.type.startsWith('video/')) return '這不是影片檔。請選 MP4 影片。';
  if (file.size > RESCUE_MAX_BYTES) return `影片太大（${sizeLabel(file.size)}），上限是 500 MB。請剪短，或轉成 1080p 再選。`;
  return null;
}
export const sizeLabel = (bytes: number): string => (bytes >= 1024 * 1024 ? `${Math.round(bytes / 1024 / 1024)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);
export const lengthLabel = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

const UNPLAYABLE = '這台電腦播不出這支影片。請換成 MP4（H.264）再選。';
/** 音樂檔真的在這台電腦上打得開才收。回傳幾秒。 */
export function probeAudio(blob: Blob): Promise<number> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const a = new Audio();
    const done = (seconds: number | null) => {
      clearTimeout(timer);
      a.onloadeddata = a.onerror = null;
      a.removeAttribute('src');
      URL.revokeObjectURL(url);
      if (seconds === null) reject(new Error('這台電腦播不出這首。請換成 MP3 或 M4A 檔。'));
      else resolve(seconds);
    };
    const timer = setTimeout(() => done(null), 10_000);
    a.preload = 'auto';
    a.onloadeddata = () => done(a.duration > 0 ? (Number.isFinite(a.duration) ? a.duration : 0) : null);
    a.onerror = () => done(null);
    a.src = url;
  });
}
/** 確定沒有聲音才是 true；瀏覽器看不出來時當作有 */
function noSound(v: HTMLVideoElement): boolean {
  const x = v as HTMLVideoElement & { mozHasAudio?: boolean; captureStream?: () => MediaStream };
  if (x.mozHasAudio !== undefined) return !x.mozHasAudio;
  try { return x.captureStream ? x.captureStream().getAudioTracks().length === 0 : false; } catch { return false; }
}
/** 真的在這台電腦上解一格畫面：格式不支援、只有聲音、檔案壞掉都會在這裡發現，不會等到現場才知道。 */
export function probeVideo(blob: Blob): Promise<{ seconds: number; quiet: boolean }> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const v = document.createElement('video');
    const done = (seconds: number | null) => {
      clearTimeout(timer);
      const quiet = seconds !== null && noSound(v);
      v.onloadeddata = v.onerror = null;
      v.removeAttribute('src'); v.load();
      URL.revokeObjectURL(url);
      if (seconds === null) reject(new Error(UNPLAYABLE)); else resolve({ seconds, quiet });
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
      let v: RescueVideo | null = null;
      let failed = false;
      try { v = await loadRescue(eventId); } catch { failed = true; }
      if (stop || mine !== turn) return;
      if (failed) setError('讀不到這台電腦存的救場影片。請重新整理一次；還是不行就重選一次。按「救場」照樣會放內建的畫面。');
      if (url) URL.revokeObjectURL(url);
      url = v ? URL.createObjectURL(v.blob) : null;
      setState({ info: v ? { name: v.name, size: v.size, seconds: v.seconds } : null, url });
    };
    void reload.current();
    void touchRescue(eventId).catch(() => undefined);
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
    const { seconds } = await probeVideo(file);
    // 請瀏覽器長期保留；不肯也照存（空間吃緊時才可能被清掉）
    void navigator.storage?.persist?.().catch(() => false);
    await saveRescue({ eventId, name: file.name, size: file.size, seconds, blob: new Blob([file], { type: file.type }) });
  }), [change, eventId]);
  const remove = useCallback(() => change(() => dropRescue(eventId)), [change, eventId]);
  return { ...state, busy, error, pick, remove };
}
