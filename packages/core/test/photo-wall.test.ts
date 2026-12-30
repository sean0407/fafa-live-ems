import { describe, expect, it } from 'vitest';
import { cleanJpeg, cellOrder, cellsFor, fillCells, leastCells, PHOTO_COPIES, photoProblem, PHOTO_LIMITS, PHOTO_SHAPES, placePhotos, shapeMask, toPhotoSetup, wallGrid } from '../src/photo-wall.js';

const jpeg = (w: number, h: number, extra: number[] = [], pad = 0) => new Uint8Array([0xff, 0xd8, ...extra, 0xff, 0xc0, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0, 0xff, 0xda, 0, 2, 0, 0, ...new Array<number>(pad).fill(0), 0xff, 0xd9]);

describe('照片牆：圖案與格子（AC-GAM-14）', () => {
  it('1、10、100、500 張：每一張都有位置，不重疊、不超出，格子至少填一半以上', () => {
    for (const shape of ['heart', 'square', 'circle', 'star'] as const) for (const n of [1, 10, 100, 500]) {
      const least = leastCells(shape, ''), g = wallGrid(shapeMask(shape), cellsFor(n, least)), at = `${shape} ${n}`;
      expect(g.cells.length, at).toBeGreaterThanOrEqual(Math.max(n, least));
      expect(g.cells.length, at).toBeLessThan(Math.max(n, least) * 2);
      const keys = new Set(g.cells.map((c) => `${Math.round(c.x / g.size)}:${Math.round(c.y / g.size)}`));
      expect(keys.size, at).toBe(g.cells.length);
      for (const c of g.cells) { expect(c.x + g.size, at).toBeLessThanOrEqual(1.0001); expect(c.y + g.size, at).toBeLessThanOrEqual(1 / g.ratio + 0.03); }
      const spots = placePhotos(new Map(), Array.from({ length: n }, (_, i) => `p${i}`), cellOrder(g.cells.length));
      expect(new Set(spots.values()).size, at).toBe(n);
    }
  });
  it('愛心、星星、圓形認得出來：角落是空的，正方形填滿', () => {
    const corner = (s: 'heart' | 'star' | 'circle' | 'square') => { const g = wallGrid(shapeMask(s), 200); return g.cells.some((c) => c.x < g.size / 2 && c.y < g.size / 2); };
    expect([corner('heart'), corner('star'), corner('circle'), corner('square')]).toEqual([false, false, false, true]);
  });
  it('多一張不會整面重排；拿掉一張別人不動，空位給下一張', () => {
    expect(cellsFor(61, 60)).toBe(cellsFor(90, 60));
    expect(cellsFor(500, 60)).toBe(500);
    const order = cellOrder(16), was = placePhotos(new Map(), ['a', 'b', 'c'], order);
    const next = placePhotos(was, ['a', 'c', 'd'], order);
    expect([next.get('a'), next.get('c'), next.get('d')]).toEqual([was.get('a'), was.get('c'), was.get('b')]);
  });
  it('空的圖案（Logo 還沒載到）不會當掉', () => { expect(wallGrid({ w: 4, h: 4, on: new Uint8Array(16) }, 10).cells).toEqual([]); });
});
describe('照片牆：能不能收（AC-GAM-15）', () => {
  it('只收縮過、沒有拍攝資訊的 JPEG；檔案小但展開很大的不收', () => {
    expect(photoProblem(jpeg(640, 480))).toBeNull();
    expect(photoProblem(jpeg(640, 480, [0xff, 0xe0, 0, 4, 1, 1]))).toBeNull();
    expect(photoProblem(jpeg(640, 480, [0xff, 0xe1, 0, 4, 1, 1]))).toBe('type');
    expect(photoProblem(jpeg(20_000, 20_000))).toBe('size');
    expect(photoProblem(jpeg(640, 480, [], PHOTO_LIMITS.bytes))).toBe('size');
    expect(photoProblem(new TextEncoder().encode('<svg onload=alert(1)>'))).toBe('type');
    expect(photoProblem(new Uint8Array([0xff, 0xd8, 0xff]))).toBe('type');
  });
  it('設定：最多 8 個字、1～10 張；文字圖案一定要有字', () => {
    const ok = { shape: 'text', words: ' 春酒 2027 ', per: 5, review: false, open: true };
    expect(toPhotoSetup(ok)).toEqual({ ...ok, words: '春酒 2027' });
    for (const bad of [{ words: '' }, { words: '一二三四五六七八九' }, { per: 0 }, { per: 11 }, { shape: 'cat' }, { review: 1 }, { open: undefined }]) expect(toPhotoSetup({ ...ok, ...bad })).toBeNull();
    for (const shape of PHOTO_SHAPES) expect(toPhotoSetup({ ...ok, shape })).not.toBeNull();
  });
  it('照片不夠時重複補滿：平均分、每張有上限、補好的不動、拿掉的一起換掉', () => {
    const free = cellOrder(60), a = fillCells(new Map(), free, ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
    expect(a.size).toBe(60);
    const times = (m: Map<number, string>) => [...new Set(m.values())].map((id) => [...m.values()].filter((x) => x === id).length);
    expect(Math.max(...times(a)) - Math.min(...times(a))).toBeLessThanOrEqual(1);
    expect(fillCells(new Map(), free, ['a']).size).toBe(PHOTO_COPIES);
    expect(fillCells(new Map(), free, []).size).toBe(0);
    const b = fillCells(a, free.slice(1), ['a', 'c', 'd', 'e', 'f', 'g', 'h']);
    expect(b.size).toBe(59);
    expect([...b.values()]).not.toContain('b');
    for (const [c, id] of a) if (c !== free[0] && id !== 'b') expect(b.get(c)).toBe(id);
  });
  it('先後順序打散：正方形不會排成直條', () => {
    const seen = cellOrder(400).slice(0, 200).map((c) => c % 20), per = Array.from({ length: 20 }, (_, x) => seen.filter((v) => v === x).length);
    expect(Math.max(...per)).toBeLessThan(18);
    expect(Math.min(...per)).toBeGreaterThan(3);
  });
  it('送出前拿掉附加資訊：iPhone 重存時自己補的 Exif 不在了，影像一個位元都不變；看不懂的檔不動', () => {
    const seg = (k: number, ...b: number[]) => [0xff, k, 0, b.length + 2, ...b];
    const jfif = seg(0xe0, 74, 70, 73, 70, 0), size = seg(0xc0, 8, 0, 100, 0, 100, 1, 1, 0x11, 0), scan = [...seg(0xda, 1), 5, 0xff, 0, 0xe1, 7, 0xff, 0xd9];
    const iphone = Uint8Array.from([0xff, 0xd8, ...jfif, ...seg(0xe1, 69, 120, 105, 102), ...seg(0xed, 1, 2), ...seg(0xfe, 9), ...size, ...scan]);
    expect(photoProblem(iphone)).toBe('type');
    const clean = cleanJpeg(iphone);
    expect([...clean]).toEqual([0xff, 0xd8, ...jfif, ...size, ...scan]);
    expect(photoProblem(clean)).toBeNull();
    expect(photoProblem(clean.slice(0, -2))).toBe('type');
    const odd = Uint8Array.from([0xff, 0xd8, 1, 2, 3]);
    expect(cleanJpeg(odd)).toBe(odd);
  });
});
