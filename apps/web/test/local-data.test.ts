import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearRosters, heldEvents } from '../src/local-data';

// 登出時清掉這台電腦存的名單：確定沒有、讀不到、清不掉要分得清楚，不能都當成清好了。

const make = (name: string, stores: [string, string | string[]][], rows: Record<string, unknown[]> = {}) => new Promise<void>((resolve, reject) => {
  const req = indexedDB.open(name, 1);
  req.onupgradeneeded = () => { for (const [s, keyPath] of stores) req.result.createObjectStore(s, { keyPath }); };
  req.onerror = () => reject(req.error);
  req.onsuccess = () => {
    const tx = req.result.transaction(stores.map(([s]) => s), 'readwrite');
    for (const [s, list] of Object.entries(rows)) for (const r of list) tx.objectStore(s).put(r);
    tx.oncomplete = () => { req.result.close(); resolve(); };
  };
});
const roster = (rows: unknown[]) => make('fafa-live', [['events', 'eventId']], { events: rows });
const control = (records: unknown[]) => make('fafa-control', [['records', ['eventId', 'seq']], ['meta', 'eventId']], { records });
const left = () => new Promise<unknown[]>((resolve) => {
  const req = indexedDB.open('fafa-live', 1);
  req.onsuccess = () => { const all = req.result.transaction('events').objectStore('events').getAllKeys(); all.onsuccess = () => { req.result.close(); resolve(all.result); }; };
});
const drop = (name: string) => new Promise<void>((resolve) => { const r = indexedDB.deleteDatabase(name); r.onsuccess = r.onerror = () => resolve(); });

beforeEach(async () => { vi.stubGlobal('window', globalThis); await drop('fafa-live'); await drop('fafa-control'); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('登出前看這台電腦存了什麼', () => {
  it('沒有存過：確定沒有', async () => {
    expect(await heldEvents()).toEqual([]);
    expect(await clearRosters()).toBe(true);
  });

  it('有沒上傳的離線紀錄：列出來；一般登出留著它、清掉別場', async () => {
    await roster([{ eventId: 'a', pack: { event: { name: '甲場' } } }, { eventId: 'b', pack: { event: { name: '乙場' } } }]);
    await control([{ eventId: 'a', seq: 1 }]);
    expect(await heldEvents()).toEqual([{ id: 'a', name: '甲場', records: 1, offline: false }]);
    expect(await clearRosters()).toBe(true);
    expect(await left()).toEqual(['a']);
    expect(await clearRosters(true)).toBe(true);
    expect(await left()).toEqual([]);
  });

  it('讀不到：不能當成沒有', async () => {
    await roster([{ eventId: 'a' }]);
    vi.spyOn(indexedDB, 'open').mockImplementation(() => { throw new DOMException('壞了', 'UnknownError'); });
    expect(await heldEvents()).toBeNull();
    expect(await clearRosters()).toBe(false);
    expect(await clearRosters(true)).toBe(false);
  });

  it('清除到一半失敗：說沒清掉，再清一次就好', async () => {
    await roster([{ eventId: 'a' }]);
    const spy = vi.spyOn(IDBCursor.prototype, 'delete').mockImplementation(() => { throw new DOMException('壞了', 'UnknownError'); });
    expect(await heldEvents()).toEqual([]);
    expect(await clearRosters()).toBe(false);
    spy.mockRestore();
    expect(await left()).toEqual(['a']);
    expect(await clearRosters()).toBe(true);
    expect(await left()).toEqual([]);
  });

  it('圖片（含出場的照片）清不掉也算沒清掉', async () => {
    vi.stubGlobal('caches', { open: () => Promise.reject(new Error('壞了')) });
    expect(await clearRosters()).toBe(false);
  });

  it('瀏覽器一直不回應：不會卡住登出', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(indexedDB, 'open').mockImplementation(() => ({}) as IDBOpenDBRequest);
      const [held, cleared] = [heldEvents(), clearRosters()];
      await vi.advanceTimersByTimeAsync(20_000);
      expect([await held, await cleared]).toEqual([null, false]);
    } finally { vi.useRealTimers(); }
  });

  it('這個瀏覽器沒有這種儲存空間：確定沒有存過', async () => {
    vi.stubGlobal('indexedDB', undefined);
    expect(await heldEvents()).toEqual([]);
    expect(await clearRosters()).toBe(true);
  });
});
