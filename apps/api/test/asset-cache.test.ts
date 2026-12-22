import { describe, expect, it } from 'vitest';
import { AssetCache, type CachedAsset } from '../src/asset-cache';

// 圖片快取：全場手機同時來要同一張圖時，資料庫只讀一次；換圖後舊的馬上丟掉。

const img = (n: number): CachedAsset => ({ type: 'image/png', bytes: new Uint8Array(n) });

describe('圖片快取', () => {
  it('同一把 key 同時來很多人：只讀一次，大家拿到同一份', async () => {
    const cache = new AssetCache();
    let loads = 0;
    let release!: (v: CachedAsset) => void;
    const load = () => { loads += 1; return new Promise<CachedAsset>((r) => { release = r; }); };
    const all = Array.from({ length: 50 }, () => cache.get('e1/logo-a', load));
    release(img(10));
    const got = await Promise.all(all);
    expect(loads).toBe(1);
    expect(new Set(got).size).toBe(1);
    await cache.get('e1/logo-a', load);
    expect(loads).toBe(1);
  });

  it('放 60 秒就重讀；沒有的圖不記', async () => {
    let now = 1000;
    const cache = new AssetCache(1024, 60_000, () => now);
    let loads = 0;
    const load = async () => { loads += 1; return img(10); };
    await cache.get('k', load);
    now += 59_999;
    await cache.get('k', load);
    expect(loads).toBe(1);
    now += 2;
    await cache.get('k', load);
    expect(loads).toBe(2);

    let misses = 0;
    const none = async () => { misses += 1; return null; };
    expect(await cache.get('none', none)).toBeNull();
    expect(await cache.get('none', none)).toBeNull();
    expect(misses).toBe(2);
    expect(cache.size).toBe(1);
  });

  it('以總位元組數為上限：超過時最久沒用到的先丟；比上限還大的不放', async () => {
    const cache = new AssetCache(100);
    await cache.get('a', async () => img(40));
    await cache.get('b', async () => img(40));
    await cache.get('a', async () => img(40)); // a 剛用過
    await cache.get('c', async () => img(40)); // 放不下：丟最久沒用的 b
    expect(cache.bytes).toBe(80);
    let reloaded: string[] = [];
    for (const k of ['a', 'c', 'b']) await cache.get(k, async () => { reloaded.push(k); return img(40); });
    expect(reloaded).toEqual(['b']);
    reloaded = [];
    await cache.get('huge', async () => img(101));
    expect(cache.bytes).toBeLessThanOrEqual(100);
    await cache.get('huge', async () => { reloaded.push('huge'); return img(101); });
    expect(reloaded).toEqual(['huge']);
  });

  it('換圖後清掉這場活動的那一種圖：其他活動、其他種類不受影響；正在讀的那一筆讀完也不留', async () => {
    const cache = new AssetCache();
    for (const k of ['e1/bg-1', 'e1/bg_small-1', 'e1/logo-1', 'e2/bg-1']) await cache.get(k, async () => img(5));
    cache.purge('e1/bg');
    const reloaded: string[] = [];
    for (const k of ['e1/bg-1', 'e1/bg_small-1', 'e1/logo-1', 'e2/bg-1']) await cache.get(k, async () => { reloaded.push(k); return img(5); });
    expect(reloaded).toEqual(['e1/bg-1', 'e1/bg_small-1']);

    let release!: (v: CachedAsset) => void;
    const slow = cache.get('e3/logo-1', () => new Promise<CachedAsset>((r) => { release = r; }));
    cache.purge('e3/logo-');
    release(img(5));
    await slow;
    let again = 0;
    await cache.get('e3/logo-1', async () => { again += 1; return img(5); });
    expect(again).toBe(1);
  });

  it('讀取失敗：一起等的人都收到錯誤，下一個人會重讀', async () => {
    const cache = new AssetCache();
    const boom = () => Promise.reject(new Error('db down'));
    const results = await Promise.allSettled([cache.get('k', boom), cache.get('k', boom)]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(await cache.get('k', async () => img(3))).not.toBeNull();
  });
});
