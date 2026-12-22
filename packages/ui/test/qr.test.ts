import jsQR from 'jsqr';
import { describe, expect, it } from 'vitest';
import { QR_QUIET, qrPath } from '../src/qr';

/** 把 qrPath 的路徑畫成點陣圖（每個模組 scale×scale 像素），模擬印出來再被相機拍到。 */
function rasterize(size: number, path: string, scale: number): { data: Uint8ClampedArray; width: number } {
  const width = (size + QR_QUIET * 2) * scale;
  const data = new Uint8ClampedArray(width * width * 4).fill(255);
  for (const m of path.matchAll(/M(\d+) (\d+)h(\d+)v1h-(\d+)z/g)) {
    const [x, y, w] = [Number(m[1]), Number(m[2]), Number(m[3])];
    expect(m[4]).toBe(m[3]);
    for (let py = (y + QR_QUIET) * scale; py < (y + 1 + QR_QUIET) * scale; py++) {
      for (let px = (x + QR_QUIET) * scale; px < (x + w + QR_QUIET) * scale; px++) {
        const i = (py * width + px) * 4;
        data[i] = data[i + 1] = data[i + 2] = 0;
      }
    }
  }
  return { data, width };
}

describe('QR 產生', () => {
  it.each([
    ['個人連結', 'https://fafa.example/a/ab12cd34#t=1z-9f3k2m7q'],
    ['報到站連結', 'https://fafa-live.example.workers.dev/live/station/ab12cd34#k=AbCdEfGhIjKlMnOpQrStUvWxYz012345'],
    ['最短的碼', '1-a'],
  ])('%s：畫出來的圖用掃碼程式讀回來是同一串字', (_, text) => {
    const { size, path } = qrPath(text);
    const img = rasterize(size, path, 4);
    expect(jsQR(img.data, img.width, img.width)?.data).toBe(text);
  });

  it('路徑只有黑色模組，而且都在範圍內', () => {
    const { size, path } = qrPath('https://fafa.example/a/ab12cd34#t=1z-9f3k2m7q');
    expect(size).toBeGreaterThanOrEqual(21);
    for (const m of path.matchAll(/M(\d+) (\d+)h(\d+)/g)) {
      expect(Number(m[1]) + Number(m[3])).toBeLessThanOrEqual(size);
      expect(Number(m[2])).toBeLessThan(size);
    }
    expect(path.replace(/M\d+ \d+h\d+v1h-\d+z/g, '')).toBe('');
  });
});
