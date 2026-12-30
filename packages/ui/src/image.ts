import { ASSET_MAX_BYTES, ASSET_MAX_SIDE, imageSize, INTRO_PHOTO_MAX_BYTES, PRIZE_IMAGE_MAX_BYTES } from '@fafa/core';
import { cleanJpeg, PHOTO_LIMITS } from '@fafa/core/photo-wall';

// 上傳前在瀏覽器把圖片縮小、重新存檔：檔案變小，也順便去掉照片裡夾帶的拍攝地點等資訊。

const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
/** 4,000 萬像素（大約是高階手機的原始照片）。 */
const MAX_PIXELS = 40_000_000;
const ACCEPTED = ['image/png', 'image/jpeg', 'image/webp'];
export const IMAGE_ACCEPT = ACCEPTED.join(',');

export class ImageError extends Error {}

/** 來賓的手機照片：放寬到 4,800 萬像素的手機也能傳 */
const PHONE_PIXELS = 51_000_000;

async function load(file: File, pixels = MAX_PIXELS): Promise<ImageBitmap> {
  if (!ACCEPTED.includes(file.type)) throw new ImageError('請選 PNG、JPEG 或 WebP 圖片。');
  if (file.size > MAX_SOURCE_BYTES) throw new ImageError('這張圖太大了（上限 20 MB）。');
  // 解圖之前先從檔頭看尺寸：檔案不大但像素非常多的圖，一解開就會把瀏覽器的記憶體用光
  const size = imageSize(new Uint8Array(await file.arrayBuffer()));
  if (!size) throw new ImageError('這張圖打不開，請換一張。');
  if (size.width * size.height > pixels || Math.max(size.width, size.height) > 16_000) throw new ImageError('這張圖的尺寸太大了，請先縮小再上傳。');
  try {
    return await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    throw new ImageError('這張圖打不開，請換一張。');
  }
}

function draw(source: ImageBitmap, maxSide: number, fill: string | null): HTMLCanvasElement {
  const scale = Math.min(1, maxSide / Math.max(source.width, source.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(source.width * scale));
  canvas.height = Math.max(1, Math.round(source.height * scale));
  const ctx = canvas.getContext('2d')!;
  // JPEG 沒有透明：透明的地方先鋪白色，不然會變黑
  if (fill) { ctx.fillStyle = fill; ctx.fillRect(0, 0, canvas.width, canvas.height); }
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

const encode = (canvas: HTMLCanvasElement, type: string, quality?: number) =>
  new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new ImageError('這張圖處理失敗，請換一張。'))), type, quality));

/** 存成 JPEG，壓到 limit 以內：先降品質，再不夠就縮小尺寸。 */
async function jpegUnder(source: ImageBitmap, startSide: number, limit: number): Promise<Blob> {
  for (let side = startSide; side >= 160; side = Math.floor(side * 0.75)) {
    const canvas = draw(source, side, '#ffffff');
    for (const quality of [0.82, 0.7, 0.55, 0.4, 0.3]) {
      const blob = await encode(canvas, 'image/jpeg', quality);
      if (blob.size <= limit) return blob;
    }
  }
  throw new ImageError('這張圖沒辦法縮到夠小，請換一張。');
}

/** 背景圖：大螢幕用的（最長邊 3840，原圖比較小就不放大）與手機用的小圖（最長邊 720、60 KB 以內）。 */
export async function makeBackground(file: File): Promise<{ bg: Blob; small: Blob }> {
  const source = await load(file);
  try {
    // 留一點餘裕，不要剛好卡在上限
    return {
      bg: await jpegUnder(source, ASSET_MAX_SIDE.bg, ASSET_MAX_BYTES.bg - 20 * 1024),
      small: await jpegUnder(source, 720, ASSET_MAX_BYTES.bg_small - 2 * 1024),
    };
  } finally {
    source.close();
  }
}

/** 來賓傳到照片牆的照片：最長邊 640、80 KB 以內。 */
export async function makeWallPhoto(file: File): Promise<Blob> {
  const source = await load(file, PHONE_PIXELS);
  try {
    const blob = await jpegUnder(source, PHOTO_LIMITS.side, PHOTO_LIMITS.bytes - 2 * 1024);
    return new Blob([cleanJpeg(new Uint8Array(await blob.arrayBuffer())) as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' });
  } finally { source.close(); }
}

/** 全螢幕圖片、空白主題各畫面的背景：和背景圖的大圖一樣（最長邊 3840、存成 JPEG，壓到上限以內；透明的地方是白底）。 */
export async function makeStageImage(file: File): Promise<Blob> {
  const source = await load(file);
  try {
    return await jpegUnder(source, ASSET_MAX_SIDE.bg, ASSET_MAX_BYTES.bg - 20 * 1024);
  } finally {
    source.close();
  }
}

/** 出場照片：最長邊 1920、存成 JPEG。 */
export async function makePhoto(file: File): Promise<Blob> {
  const source = await load(file);
  try {
    return await jpegUnder(source, 1920, INTRO_PHOTO_MAX_BYTES - 20 * 1024);
  } finally {
    source.close();
  }
}

/** logo：存成 PNG（保留透明），最長邊 1024，太大就再縮。 */
export async function makeLogo(file: File): Promise<Blob> {
  const source = await load(file);
  try {
    for (let side = ASSET_MAX_SIDE.logo; side >= 64; side = Math.floor(side * 0.7)) {
      const blob = await encode(draw(source, side, null), 'image/png');
      if (blob.size <= ASSET_MAX_BYTES.logo - 4 * 1024) return blob;
    }
    throw new ImageError('這張圖沒辦法縮到夠小，請換一張。');
  } finally {
    source.close();
  }
}

/** 座位圖：字要看得清楚，最長邊 2000、存成 JPEG，壓到上限以內。 */
export async function makeSeatmap(file: File): Promise<Blob> {
  const source = await load(file);
  try {
    return await jpegUnder(source, 2000, ASSET_MAX_BYTES.seatmap - 20 * 1024);
  } finally {
    source.close();
  }
}

/** 獎項圖片：最長邊 800、存成 JPEG，壓到上限以內。 */
export async function makePrizeImage(file: File): Promise<Blob> {
  const source = await load(file);
  try {
    return await jpegUnder(source, 800, PRIZE_IMAGE_MAX_BYTES - 10 * 1024);
  } finally {
    source.close();
  }
}
