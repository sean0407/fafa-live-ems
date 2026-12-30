import { imageSize, sniffImage } from './color.js';

/** 照片牆（AC-GAM-14、15）：圖案切成格子、照片放哪一格。純函式，舞台、控台預覽、測試用同一套。 */
export const PHOTO_SHAPES = ['heart', 'square', 'circle', 'star', 'text', 'logo'] as const;
export type PhotoShape = (typeof PHOTO_SHAPES)[number];
export const PHOTO_LIMITS = { words: 8, per: 10, total: 500, side: 640, bytes: 80 * 1024 } as const;
export interface PhotoSetup { shape: PhotoShape; words: string; per: number; review: boolean; open: boolean }

/** 控台送來的設定；不合格是 null。 */
export function toPhotoSetup(v: unknown): PhotoSetup | null {
  const o = v as Record<string, unknown> | null;
  if (typeof o !== 'object' || o === null || !(PHOTO_SHAPES as readonly unknown[]).includes(o.shape) || typeof o.words !== 'string') return null;
  const words = o.words.replace(/\s+/gu, ' ').trim();
  if ([...words].length > PHOTO_LIMITS.words || /\p{C}/u.test(words) || (o.shape === 'text' && !words)) return null;
  if (!Number.isInteger(o.per) || (o.per as number) < 1 || (o.per as number) > PHOTO_LIMITS.per || typeof o.review !== 'boolean' || typeof o.open !== 'boolean') return null;
  return { shape: o.shape as PhotoShape, words, per: o.per as number, review: o.review, open: o.open };
}

/**
 * 這張能不能收：手機送來的一定是縮過、重存過的 JPEG。檔案小但展開很大的圖會拖垮大螢幕，帶著拍攝資訊的代表沒有重存過，都不收。
 */
export function photoProblem(bytes: Uint8Array): 'type' | 'size' | null {
  if (bytes.byteLength > PHOTO_LIMITS.bytes) return 'size';
  if (sniffImage(bytes) !== 'image/jpeg') return 'type';
  const size = imageSize(bytes);
  if (!size || size.width < 1 || size.height < 1) return 'type';
  if (size.width > PHOTO_LIMITS.side || size.height > PHOTO_LIMITS.side) return 'size';
  // 逐段看檔頭：APP1 放的是拍攝時間、地點
  for (let i = 2; i + 4 <= bytes.length && bytes[i] === 0xff;) {
    const kind = bytes[i + 1]!;
    if (kind === 0xe1) return 'type';
    if (kind === 0xda) {
      // 後面是影像本身：FF 後面只會是 00 或重新開始的記號。沒有結尾的是壞掉的檔
      for (let k = i + 2; k + 1 < bytes.length; k++) if (bytes[k] === 0xff && bytes[k + 1] === 0xe1) return 'type';
      return bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9 ? null : 'type';
    }
    i += 2 + ((bytes[i + 2]! << 8) | bytes[i + 3]!);
  }
  return 'type';
}

/**
 * 手機送出前：拿掉 JPEG 檔頭裡的附加資訊（APP1、APP13、註解…），只留顯示用得到的 JFIF、色彩描述、Adobe 色彩。
 * iPhone 的瀏覽器重存照片時會自己補一段拍攝資訊的欄位，不拿掉伺服器不收。看不懂的檔原樣交回。
 */
export function cleanJpeg(bytes: Uint8Array): Uint8Array {
  const keep: [number, number][] = [[0, 2]];
  let i = 2;
  while (i + 4 <= bytes.length && bytes[i] === 0xff) {
    const kind = bytes[i + 1]!;
    if (kind === 0xda) { keep.push([i, bytes.length]); break; }
    const end = i + 2 + ((bytes[i + 2]! << 8) | bytes[i + 3]!);
    const extra = kind === 0xfe || (kind >= 0xe1 && kind <= 0xef && kind !== 0xe2 && kind !== 0xee);
    if (!extra) keep.push([i, end]);
    i = end;
  }
  if (keep.at(-1)![1] !== bytes.length) return bytes;
  const out = new Uint8Array(keep.reduce((n, [a, b]) => n + b - a, 0));
  let at = 0;
  for (const [a, b] of keep) { out.set(bytes.subarray(a, b), at); at += b - a; }
  return out;
}

/** 圖案：w×h 個點，1 是圖案裡面 */
export interface ShapeMask { w: number; h: number; on: Uint8Array }
const N = 240;
const paint = (inside: (x: number, y: number) => boolean): ShapeMask => {
  const on = new Uint8Array(N * N);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) if (inside(((x + 0.5) / N) * 2 - 1, 1 - ((y + 0.5) / N) * 2)) on[y * N + x] = 1;
  return { w: N, h: N, on };
};
const STAR = Array.from({ length: 10 }, (_, i) => { const a = (Math.PI * i) / 5, r = i % 2 ? 0.5 : 1.05; return [Math.sin(a) * r, Math.cos(a) * r - 0.05] as const; });
/** 不用文字或 Logo 的圖案 */
export function shapeMask(shape: Exclude<PhotoShape, 'text' | 'logo'>): ShapeMask {
  switch (shape) {
    case 'square': return paint(() => true);
    case 'circle': return paint((x, y) => x * x + y * y <= 1);
    case 'heart': return paint((x, y) => { const a = x * 1.15, b = y * 1.12 + 0.13, k = a * a + b * b - 1; return k * k * k - a * a * b * b * b <= 0; });
    case 'star': return paint((x, y) => {
      let hit = false;
      for (let i = 0, j = 9; i < 10; j = i++) { const [ax, ay] = STAR[i]!, [bx, by] = STAR[j]!; if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) hit = !hit; }
      return hit;
    });
  }
}

/** 一格：左上角與邊長，單位是整個圖案外框的寬（0～1） */
export interface WallCell { x: number; y: number }
export interface WallGrid { /** 外框的寬高比 */ ratio: number; size: number; cells: WallCell[] }

/** 至少要幾格才認得出是什麼 */
export const leastCells = (shape: PhotoShape, words: string): number =>
  shape === 'square' ? 16 : shape === 'circle' ? 44 : shape === 'text' ? Math.min(Math.max(60, [...words].reduce((n, c) => n + (c === ' ' ? 0 : c.charCodeAt(0) < 256 ? 50 : 210), 0)), 1000) : shape === 'logo' ? 160 : 60;
/** 照片變多時一段一段加格子：不會每多一張就整面重排 */
export function cellsFor(photos: number, least: number): number {
  let n = least;
  while (n < photos) n = Math.ceil(n * 1.5);
  return n < PHOTO_LIMITS.total ? n : Math.max(least, PHOTO_LIMITS.total);
}
/** 把圖案切成一樣大的方格，格子越大越好，但至少要有 need 格。 */
export function wallGrid(mask: ShapeMask, need: number): WallGrid {
  const { w, h, on } = mask;
  let x0 = w, x1 = 0, y0 = h, y1 = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (on[y * w + x]) { x0 = Math.min(x0, x); x1 = Math.max(x1, x + 1); y0 = Math.min(y0, y); y1 = Math.max(y1, y + 1); }
  if (x1 <= x0) return { ratio: 1, size: 1, cells: [] };
  const bw = x1 - x0, bh = y1 - y0;
  // 累加表：任何一塊裡面有幾點在圖案內，一次就算得出來
  const sum = new Uint32Array((bw + 1) * (bh + 1));
  for (let y = 0; y < bh; y++) for (let x = 0, row = 0; x < bw; x++) { row += on[(y + y0) * w + x + x0]!; sum[(y + 1) * (bw + 1) + x + 1] = sum[y * (bw + 1) + x + 1]! + row; }
  const area = (ax: number, ay: number, bx: number, by: number) => sum[by * (bw + 1) + bx]! - sum[ay * (bw + 1) + bx]! - sum[by * (bw + 1) + ax]! + sum[ay * (bw + 1) + ax]!;
  let best: WallGrid = { ratio: bw / bh, size: 1, cells: [] };
  for (let cols = 1; cols <= bw; cols++) {
    const s = bw / cols, rows = Math.max(1, Math.floor(bh / s + 0.02)), top = (bh - rows * s) / 2;
    if (s > bh * 1.02) continue;
    const cells: WallCell[] = [];
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const ax = Math.round(c * s), bx = Math.min(bw, Math.round((c + 1) * s)), ay = Math.max(0, Math.round(top + r * s)), by = Math.min(bh, Math.round(top + (r + 1) * s));
      if (bx > ax && by > ay && area(ax, ay, bx, by) * 2 >= (bx - ax) * (by - ay)) cells.push({ x: (c * s) / bw, y: Math.max(0, top + r * s) / bw });
    }
    best = { ratio: bw / bh, size: 1 / cols, cells };
    if (cells.length >= need) return best;
  }
  return best;
}
/** 打散用：同一個號碼每次都一樣 */
const mix = (n: number): number => { let x = Math.imul(n + 1, 0x9e3779b1); x = Math.imul(x ^ (x >>> 15), 0x85ebca6b); x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35); return (x ^ (x >>> 16)) >>> 0; };
/** 先放哪幾格：打散，照片少的時候也看得出整個圖案，也不會排成一條一條 */
export function cellOrder(count: number): number[] {
  return Array.from({ length: count }, (_, i) => i).sort((a, b) => mix(a) - mix(b) || a - b);
}
/** 一張照片最多重複幾次 */
export const PHOTO_COPIES = 12;
/**
 * 照片不夠時，剩下的空格用牆上的照片重複補滿，圖案才完整。已經補好的不動；照片拿掉了，它補的格子也一起換掉。
 * free：還空著的格子（照先後順序）。
 */
export function fillCells(was: ReadonlyMap<number, string>, free: readonly number[], ids: readonly string[]): Map<number, string> {
  const next = new Map<number, string>(), used = new Map(ids.map((id) => [id, 0]));
  for (const c of free) { const id = was.get(c), n = id === undefined ? undefined : used.get(id); if (n !== undefined && n < PHOTO_COPIES) { next.set(c, id!); used.set(id!, n + 1); } }
  // 重複得最少的先補；一樣少的照打散後的順序
  const line = [...used].sort((a, b) => a[1] - b[1]);
  let k = 0;
  for (const c of free) {
    if (next.has(c) || line.length === 0) continue;
    if (k >= line.length) { k = 0; line.sort((a, b) => a[1] - b[1]); }
    if (line[k]![1] > line[0]![1]) k = 0;
    const p = line[k++]!;
    if (p[1] >= PHOTO_COPIES) break;
    p[1] += 1; next.set(c, p[0]);
  }
  return next;
}
/** 每張照片放哪一格：已經有位置的不動，新的放進空格；格子換了（was 是空的）就全部重排。 */
export function placePhotos(was: ReadonlyMap<string, number>, ids: readonly string[], order: readonly number[]): Map<string, number> {
  const next = new Map<string, number>(), taken = new Set<number>();
  for (const id of ids) { const at = was.get(id); if (at !== undefined && at < order.length) { next.set(id, at); taken.add(at); } }
  let k = 0;
  for (const id of ids) {
    if (next.has(id)) continue;
    while (k < order.length && taken.has(order[k]!)) k++;
    if (k >= order.length) break;
    next.set(id, order[k]!); taken.add(order[k]!);
  }
  return next;
}
