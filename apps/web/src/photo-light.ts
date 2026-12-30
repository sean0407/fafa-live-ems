import { useEffect, useState } from 'react';

/** 圖上偏亮的地方（最亮的 5% 不算，免得一盞燈就判定整張太亮）；字是淺色的，要看它蓋在這裡清不清楚。 */
export function brightSpot(data: Uint8ClampedArray): string {
  const px: [number, string][] = [];
  for (let i = 0; i + 3 < data.length; i += 4) {
    const [r, g, b] = [data[i]!, data[i + 1]!, data[i + 2]!];
    px.push([0.2126 * r + 0.7152 * g + 0.0722 * b, `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`]);
  }
  px.sort((a, b) => a[0] - b[0]);
  return px[Math.max(0, Math.ceil(px.length * 0.95) - 1)]?.[1] ?? '#000000';
}

async function measure(url: string): Promise<string | null> {
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = 64; canvas.height = 36;
    const g = canvas.getContext('2d', { willReadFrequently: true })!;
    g.imageSmoothingQuality = 'high';
    g.drawImage(img, 0, 0, 64, 36);
    return brightSpot(g.getImageData(0, 0, 64, 36).data);
  } catch { return null; } // 圖還沒好、讀不到：不提醒
}

/** 每一張背景圖偏亮的地方是什麼顏色；還沒量好的沒有 */
export function useBrightSpots(urls: string[]): Record<string, string> {
  const [spots, setSpots] = useState<Record<string, string>>({});
  const key = [...new Set(urls)].join(' ');
  useEffect(() => {
    let stop = false;
    for (const url of key ? key.split(' ') : []) void measure(url).then((c) => { if (!stop && c) setSpots((s) => (s[url] === c ? s : { ...s, [url]: c })); });
    return () => { stop = true; };
  }, [key]);
  return spots;
}
