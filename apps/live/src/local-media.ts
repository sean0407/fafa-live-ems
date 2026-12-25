import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { newOwnId, OWN_LIMIT } from '@fafa/core/music';
import { probeAudio, probeVideo, sizeLabel } from './rescue-store';

/**
 * 主辦自己的檔案：出場影片（AC-ENT-06，代號是那一頁的編號）、自己的音樂（AC-BGM-08）。只存在這台電腦的瀏覽器（IndexedDB），不上傳，沒有網路也能播。
 * 每場活動分開存。和離線資料（名單）、救場影片分開放：清那些不會清掉這裡的。
 */
export type MediaKind = 'clip' | 'song';
export interface MediaInfo { id: string; name: string; size: number; seconds: number; /** 確定沒有聲音的影片：背景音樂不必停 */ quiet: boolean; /** 什麼時候存的；換一個檔就不同 */ at: number }
interface Row extends MediaInfo { key: string; eventId: string; kind: MediaKind; blob: Blob }
export interface LocalMedia extends MediaInfo { url: string }

export const MEDIA_MAX_BYTES: Record<MediaKind, number> = { clip: 500 * 1024 * 1024, song: 30 * 1024 * 1024 };
/** 這麼久沒打開過那場活動，就把檔案清掉，不佔這台電腦的空間 */
export const MEDIA_KEEP_MS = 30 * 24 * 3_600_000;

const DB = 'fafa-media';
const FILES = 'files';
const USED = 'used';
const keyOf = (eventId: string, kind: MediaKind, id: string) => `${eventId}/${kind}/${id}`;
function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(FILES, { keyPath: 'key' }).createIndex('eventId', 'eventId'); req.result.createObjectStore(USED, { keyPath: 'eventId' }); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('這個瀏覽器不能存檔案。'));
  });
}
async function run<T>(mode: IDBTransactionMode, work: (files: IDBObjectStore, used: IDBObjectStore, out: (v: T) => void) => void): Promise<T | undefined> {
  const db = await open();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction([FILES, USED], mode);
      let value: T | undefined;
      work(tx.objectStore(FILES), tx.objectStore(USED), (v) => { value = v; });
      tx.oncomplete = () => resolve(value);
      tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('檔案沒有存成功。'));
    });
  } finally { db.close(); }
}
const list = async (eventId: string, kind: MediaKind): Promise<Row[]> => (await run<Row[]>('readonly', (files, _used, out) => {
  const all = files.index('eventId').getAll(eventId) as IDBRequest<Row[]>;
  all.onsuccess = () => out(all.result.filter((r) => r.kind === kind).sort((a, b) => a.at - b.at));
})) ?? [];
/** 記下這場活動今天用過，順便清掉很久沒用的別場檔案。 */
const touch = (eventId: string, now = Date.now()) => run('readwrite', (files, used) => {
  const has = files.index('eventId').getKey(eventId);
  has.onsuccess = () => { if (has.result !== undefined) used.put({ eventId, usedAt: now }); };
  const all = used.getAll() as IDBRequest<{ eventId: string; usedAt: number }[]>;
  all.onsuccess = () => {
    for (const u of all.result) {
      if (u.eventId === eventId || now - u.usedAt <= MEDIA_KEEP_MS) continue;
      const keys = files.index('eventId').getAllKeys(u.eventId);
      keys.onsuccess = () => { for (const k of keys.result) files.delete(k); };
      used.delete(u.eventId);
    }
  };
});

/** 選檔當下就擋得掉的（種類、大小）；能不能播要真的打開才知道 */
export function mediaRefusal(kind: MediaKind, file: { type: string; size: number }): string | null {
  if (kind === 'song') {
    if (!file.type.startsWith('audio/')) return '這不是音樂檔。請選 MP3 或 M4A 檔。';
    return file.size > MEDIA_MAX_BYTES.song ? `檔案太大（${sizeLabel(file.size)}），上限是 ${sizeLabel(MEDIA_MAX_BYTES.song)}。請轉成 MP3 再選。` : null;
  }
  if (!file.type.startsWith('video/')) return '這不是影片檔。請選 MP4 影片。';
  if (file.size > MEDIA_MAX_BYTES[kind]) return `影片太大（${sizeLabel(file.size)}），上限是 ${sizeLabel(MEDIA_MAX_BYTES[kind])}。請剪短，或轉成 1080p 再選。`;
  return null;
}

export interface MediaShelf {
  /** 還在讀時是 null */
  items: LocalMedia[] | null;
  /** 正在存哪一個 */
  busy: string | null;
  error: { id: string | null; text: string } | null;
  put(id: string, file: File): Promise<void>;
  /** 一次加好幾首音樂：放得進去的先放，沒放進去的說是哪一首、為什麼 */
  add(files: File[]): Promise<void>;
  remove(id: string): Promise<void>;
}

/** 這場活動在這台電腦上的檔案。控台與舞台是同一台電腦的兩個視窗時，一邊換了另一邊馬上跟著換。 */
export function useLocalMedia(eventId: string, kind: MediaKind): MediaShelf {
  const [items, setItems] = useState<LocalMedia[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<MediaShelf['error']>(null);
  const reload = useRef(async () => {});
  const channel = useRef<BroadcastChannel | null>(null);
  useEffect(() => {
    let stop = false;
    let turn = 0;
    let now: LocalMedia[] = [];
    reload.current = async () => {
      const mine = ++turn;
      let rows: Row[];
      try { rows = await list(eventId, kind); } catch {
        if (!stop && mine === turn) { setItems((v) => v ?? []); setError({ id: null, text: '讀不到這台電腦存的檔案。請重新整理一次；還是不行就重選一次。' }); }
        return;
      }
      if (stop || mine !== turn) return;
      // 沒換過的用原本的網址：正在播的不會因為別的檔換了就中斷
      const next = rows.map(({ id, name, size, seconds, quiet, at, blob }) => now.find((o) => o.id === id && o.at === at) ?? { id, name, size, seconds, quiet, at, url: URL.createObjectURL(blob) });
      for (const o of now) if (!next.includes(o)) URL.revokeObjectURL(o.url);
      now = next;
      setItems(next);
    };
    void reload.current();
    void touch(eventId).catch(() => undefined);
    const ch = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(`fafa-media:${eventId}`);
    if (ch) ch.onmessage = () => void reload.current();
    channel.current = ch;
    return () => { stop = true; ch?.close(); channel.current = null; for (const o of now) URL.revokeObjectURL(o.url); };
  }, [eventId, kind]);
  const change = useCallback(async (id: string, work: () => Promise<unknown>) => {
    setBusy(id); setError(null);
    try {
      try { await work(); } finally {
        await reload.current();
        channel.current?.postMessage('changed');
      }
    } catch (e) {
      setError({ id, text: (e as { name?: string }).name === 'QuotaExceededError' ? '這台電腦的空間不夠，沒有存進去。請清出空間，或換一個小一點的檔。' : (e as Error).message || '檔案沒有存成功，請再選一次。' });
    } finally { setBusy(null); }
  }, []);
  const save = useCallback(async (id: string, file: File) => {
    const no = mediaRefusal(kind, file);
    if (no) throw new Error(no);
    const { seconds, quiet } = kind === 'song' ? { seconds: await probeAudio(file), quiet: false } : await probeVideo(file);
    // 請瀏覽器長期保留；不肯也照存（空間吃緊時才可能被清掉）
    void navigator.storage?.persist?.().catch(() => false);
    const row: Row = { key: keyOf(eventId, kind, id), eventId, kind, id, name: file.name, size: file.size, seconds, quiet, at: Date.now(), blob: new Blob([file], { type: file.type }) };
    await run('readwrite', (files, used) => { files.put(row); used.put({ eventId, usedAt: Date.now() }); });
  }, [eventId, kind]);
  const put = useCallback((id: string, file: File) => change(id, () => save(id, file)), [change, save]);
  const add = useCallback((files: File[]) => change('', async () => {
    let room = OWN_LIMIT - (await list(eventId, 'song')).length;
    const no: string[] = [];
    for (const f of files) {
      if (room <= 0) { no.push(`最多 ${OWN_LIMIT} 首，「${f.name}」沒有加進來。先移除不用的。`); break; }
      try { await save(newOwnId(), f); room -= 1; } catch (e) {
        if ((e as { name?: string }).name === 'QuotaExceededError') throw e;
        no.push(`${f.name}：${(e as Error).message}`);
      }
    }
    if (no.length > 0) throw new Error(no.join('\n'));
  }), [change, save, eventId]);
  const remove = useCallback((id: string) => change(id, () => run('readwrite', (files) => { files.delete(keyOf(eventId, kind, id)); })), [change, eventId, kind]);
  return useMemo(() => ({ items, busy, error, put, add, remove }), [items, busy, error, put, add, remove]);
}
