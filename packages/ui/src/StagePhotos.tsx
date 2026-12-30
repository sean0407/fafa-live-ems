import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { wallPhotoUrl, type PhotoWall } from '@fafa/protocol';
import { cellOrder, cellsFor, leastCells, placePhotos, shapeMask, wallGrid, type ShapeMask } from '@fafa/core/photo-wall';
import { Qr } from './QrCode';
import { showsQr, type WelcomeQr } from './StageWelcome';
import { useReducedMotion } from './motion';
import './stage-photos.css';

/** 文字排成幾行：4 個字以內一行，再多分兩行 */
const linesOf = (words: string): string[] => { const c = [...words]; if (c.length <= 4) return [words]; const cut = words.includes(' ') ? [...words.slice(0, words.indexOf(' '))].length : Math.ceil(c.length / 2); return [c.slice(0, cut).join('').trim(), c.slice(cut).join('').trim()].filter(Boolean); };
function wordMask(words: string, family: string): ShapeMask | null {
  const lines = linesOf(words), px = 120, canvas = document.createElement('canvas');
  const g = canvas.getContext('2d', { willReadFrequently: true });
  if (!g) return null;
  const font = `900 ${px}px ${family}`;
  g.font = font;
  canvas.width = Math.ceil(Math.max(...lines.map((l) => g.measureText(l).width))) + 20;
  canvas.height = Math.ceil(lines.length * px * 1.1) + 20;
  g.font = font; g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round'; g.lineWidth = px * 0.05;
  // 筆畫加粗一點：細的筆畫放不下一張照片
  lines.forEach((l, i) => { const y = 10 + px * 1.1 * (i + 0.5); g.fillText(l, canvas.width / 2, y); g.strokeText(l, canvas.width / 2, y); });
  return maskOf(g.getImageData(0, 0, canvas.width, canvas.height), (d, i) => d[i + 3]! > 110);
}
function maskOf(img: ImageData, inside: (d: Uint8ClampedArray, i: number) => boolean): ShapeMask {
  const on = new Uint8Array(img.width * img.height);
  for (let i = 0; i < on.length; i++) if (inside(img.data, i * 4)) on[i] = 1;
  return { w: img.width, h: img.height, on };
}
/** Logo 的形狀：去背的看透明度；整張不透明的，把和四個角同顏色的當成底 */
function logoMask(img: HTMLImageElement): ShapeMask | null {
  const k = 240 / Math.max(img.naturalWidth, img.naturalHeight, 1), w = Math.max(1, Math.round(img.naturalWidth * k)), h = Math.max(1, Math.round(img.naturalHeight * k));
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const g = canvas.getContext('2d', { willReadFrequently: true });
  if (!g) return null;
  g.drawImage(img, 0, 0, w, h);
  const data = g.getImageData(0, 0, w, h), d = data.data;
  const clear = maskOf(data, (x, i) => x[i + 3]! > 128);
  if (clear.on.some((v) => !v)) return clear;
  const flat = maskOf(data, (x, i) => Math.abs(x[i]! - d[0]!) + Math.abs(x[i + 1]! - d[1]!) + Math.abs(x[i + 2]! - d[2]!) > 60);
  return flat.on.some((v) => v) ? flat : clear;
}
const isShape = (s: PhotoWall['shape']): s is 'heart' | 'square' | 'circle' | 'star' => s !== 'text' && s !== 'logo';

function useMask(wall: PhotoWall, logo: string | null, box: { current: HTMLElement | null }): ShapeMask {
  const plain = useMemo(() => shapeMask(isShape(wall.shape) ? wall.shape : 'square'), [wall.shape]);
  const [drawn, setDrawn] = useState<{ key: string; mask: ShapeMask } | null>(null);
  const key = wall.shape === 'text' ? `t:${wall.words}` : wall.shape === 'logo' ? `l:${logo ?? ''}` : '';
  useEffect(() => {
    if (!key) return;
    let on = true;
    const put = (mask: ShapeMask | null) => { if (on && mask?.on.some((v) => v)) setDrawn({ key, mask }); };
    if (wall.shape === 'text') {
      const family = box.current ? getComputedStyle(box.current).fontFamily : 'sans-serif';
      // 字型還在下載時先用手上有的畫，到了再畫一次
      put(wordMask(wall.words, family));
      void document.fonts?.load(`900 40px ${family}`, wall.words).then(() => put(wordMask(wall.words, family))).catch(() => undefined);
    } else if (logo) {
      const img = new Image();
      img.onload = () => put(logoMask(img));
      img.src = logo;
    }
    return () => { on = false; };
  }, [key]);
  return key && drawn?.key === key ? drawn.mask : plain;
}

/** 一張照片。載不到（剛好斷線）時過幾秒再要一次 */
function Photo({ src, className, style }: { src: string; className: string; style?: CSSProperties }) {
  const [n, setN] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return <img key={n} className={className} style={style} src={src} alt="" decoding="async" data-testid={className}
    onError={() => { if (n < 20) timer.current = setTimeout(() => setN(n + 1), 4000); }} />;
}

const HOLD_MS = 2000, FLY_MS = 700, QUEUE_MAX = 10;
/**
 * 照片牆（AC-GAM-14）：照片拼成字或圖案，張數多就自動變小。剛傳來的先放大兩秒再飛進牆裡，同時很多張時排隊、每張縮短。
 * preview：控台的預覽，不演放大。
 */
export function StagePhotos({ wall, eventId, logo, qr, preview = false }: { wall: PhotoWall; eventId: string; logo: string | null; qr: WelcomeQr | null; preview?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  const mask = useMask(wall, logo, box);
  const need = cellsFor(wall.list.length, leastCells(wall.shape, wall.words));
  const grid = useMemo(() => wallGrid(mask, need), [mask, need]);
  const order = useMemo(() => cellOrder(grid.cells.length), [grid]);
  const spots = useRef<{ grid: typeof grid; at: Map<string, number> }>({ grid, at: new Map() });
  const at = placePhotos(spots.current.grid === grid ? spots.current.at : new Map(), wall.list.map(([id]) => id), order);
  useLayoutEffect(() => { spots.current = { grid, at }; });

  // 第一次看到的都算已經在牆上；之後多出來的才放大
  const [seen, setSeen] = useState(() => new Set(wall.list.map(([id]) => id)));
  const still = preview || reduced;
  const fresh = still ? [] : wall.list.filter(([id]) => !seen.has(id));
  // 一次來太多（剛按「全部通過」）：只演最後幾張，其他直接進牆
  const line = fresh.slice(-QUEUE_MAX), hero = line[0];
  const waiting = new Set(line.map(([id]) => id));
  const [fly, setFly] = useState(false);
  const hold = line.length > 3 ? HOLD_MS / 3 : HOLD_MS;
  const heroId = hero?.[0];
  useEffect(() => {
    if (!heroId) return;
    setFly(false);
    const a = setTimeout(() => setFly(true), hold);
    const b = setTimeout(() => { setSeen((s) => new Set(s).add(heroId)); setFly(false); }, hold + FLY_MS);
    return () => { clearTimeout(a); clearTimeout(b); };
  }, [heroId]);

  const code = wall.open && showsQr(qr);
  const place = (i: number): CSSProperties => { const c = grid.cells[i]!; return { left: `${c.x * 100}%`, top: `${c.y * grid.ratio * 100}%`, width: `${grid.size * 100}%` }; };
  const taken = new Set([...at].filter(([id]) => !waiting.has(id)).map(([, i]) => i));
  const target = heroId !== undefined ? at.get(heroId) : undefined;
  return (
    <div className="stage-panel photo-wall" data-testid="photo-wall" data-shape={wall.shape} data-count={wall.list.length} data-side={code ? '' : undefined}>
      <div className="photo-wall-area" ref={box}>
        <div className="photo-wall-shape" style={{ '--ratio': grid.ratio } as CSSProperties}>
          {grid.cells.map((_, i) => (taken.has(i) ? null : <i key={i} className="photo-cell" style={place(i)} />))}
          {wall.list.map(([id, hash]) => { const i = at.get(id); return i === undefined || waiting.has(id) ? null : <Photo key={id} className="photo-tile" style={place(i)} src={wallPhotoUrl(eventId, id, hash)} />; })}
          {hero && <Photo key={`hero-${heroId}`} className="photo-hero" src={wallPhotoUrl(eventId, hero[0], hero[1])} {...(fly && target !== undefined ? { style: { ...place(target), transform: 'none', height: `${grid.size * grid.ratio * 100}%`, maxHeight: 'none', borderWidth: 0 } } : {})} />}
        </div>
      </div>
      {code && (
        <div className="photo-wall-side" data-backdrop="--card">
          <div data-testid="photo-qr" data-url={qr!.url!}><Qr text={qr!.url!} label="傳照片用的活動 QR" className="photo-wall-code" /></div>
          <p className="photo-wall-how">手機掃這裡<br />傳照片上牆</p>
          <p className="photo-wall-count" aria-live="off"><strong>{wall.list.length}</strong> 張</p>
        </div>
      )}
    </div>
  );
}
