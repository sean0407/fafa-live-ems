import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { wallPhotoUrl, type PhotoWall } from '@fafa/protocol';
import { cellOrder, cellsFor, fillCells, leastCells, placePhotos, shapeMask, wallGrid, type ShapeMask } from '@fafa/core/photo-wall';
import { Qr } from './QrCode';
import { showsQr, type WelcomeQr } from './StageWelcome';
import { useReducedMotion } from './motion';
import './stage-photos.css';

/** 文字排成幾行：3 個字以內（英文數字 4 個）一行；再多分兩行，優先從空格、中英文交界斷開 */
function linesOf(words: string): string[] {
  const c = [...words], wide = (x: string) => x.charCodeAt(0) > 255;
  if (c.length < 4 || (c.length === 4 && !c.every(wide))) return [words];
  const at = c.findIndex((x, i) => i > 0 && (x === ' ' || (c[i - 1] !== ' ' && wide(x) !== wide(c[i - 1]!)))), cut = at > 0 ? at : Math.ceil(c.length / 2);
  return [c.slice(0, cut).join('').trim(), c.slice(cut).join('').trim()].filter(Boolean);
}
/** 中文筆畫多：用電腦內建的黑體、不加粗，切成格子才看得出是什麼字 */
const PLAIN = '"PingFang TC", "Microsoft JhengHei", "Noto Sans TC", "Noto Sans CJK TC", sans-serif';
function wordMask(words: string, family: string): ShapeMask | null {
  const lines = linesOf(words), px = 160, canvas = document.createElement('canvas');
  const g = canvas.getContext('2d', { willReadFrequently: true });
  if (!g) return null;
  const fonts = lines.map((l) => (/[^\u0000-\u00ff]/.test(l) ? `600 ${px}px ${PLAIN}` : `900 ${px}px ${family}`));
  canvas.width = Math.ceil(Math.max(...lines.map((l, i) => { g.font = fonts[i]!; return g.measureText(l).width; }))) + 20;
  canvas.height = Math.ceil(lines.length * px * 1.15) + 20;
  g.textAlign = 'center'; g.textBaseline = 'middle';
  lines.forEach((l, i) => { g.font = fonts[i]!; g.fillText(l, canvas.width / 2, 10 + px * 1.15 * (i + 0.5)); });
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
  const spots = useRef<{ grid: typeof grid; at: Map<string, number>; copies: Map<number, string> }>({ grid, at: new Map(), copies: new Map() });
  const at = placePhotos(spots.current.grid === grid ? spots.current.at : new Map(), wall.list.map(([id]) => id), order);

  // 第一次看到的都算已經在牆上；之後多出來的才放大
  const [seen, setSeen] = useState(() => new Set(wall.list.map(([id]) => id)));
  const still = preview || reduced;
  const fresh = still ? [] : wall.list.filter(([id]) => !seen.has(id));
  // 一次來太多（剛按「全部通過」）：正在放大的演完，再演最後幾張，其他直接進牆
  const over = fresh.length > QUEUE_MAX ? fresh.slice(1, 1 - QUEUE_MAX) : [];
  const line = over.length > 0 ? [fresh[0]!, ...fresh.slice(1 - QUEUE_MAX)] : fresh, hero = line[0];
  const skip = over.map(([id]) => id).join();
  useEffect(() => { if (skip) setSeen((s) => new Set([...s, ...skip.split(',')])); }, [skip]);
  const waiting = new Set(line.map(([id]) => id));
  /** 飛進牆裡時縮到多小；0 是還在放大 */
  const [fly, setFly] = useState(0);
  const shape = useRef<HTMLDivElement>(null);
  const hold = line.length > 3 ? HOLD_MS / 3 : HOLD_MS;
  const heroId = hero?.[0];
  useEffect(() => {
    if (!heroId) return;
    setFly(0);
    const a = setTimeout(() => { const img = shape.current?.querySelector<HTMLElement>('.photo-hero'); setFly(img ? (shape.current!.offsetWidth * grid.size) / Math.max(1, Math.min(img.offsetWidth, img.offsetHeight)) : 0); }, hold);
    const b = setTimeout(() => { setSeen((s) => new Set(s).add(heroId)); setFly(0); }, hold + FLY_MS);
    return () => { clearTimeout(a); clearTimeout(b); };
  }, [heroId]);

  const code = wall.open && showsQr(qr);
  const place = (i: number): CSSProperties => { const c = grid.cells[i]!; return { left: `${c.x * 100}%`, top: `${c.y * grid.ratio * 100}%`, width: `${grid.size * 100}%` }; };
  const taken = new Set([...at].filter(([id]) => !waiting.has(id)).map(([, i]) => i));
  const hashOf = new Map(wall.list.map(([id, hash]) => [id, hash]));
  const copies = fillCells(spots.current.grid === grid ? spots.current.copies : new Map(), order.filter((i) => !taken.has(i)), wall.list.map(([id]) => id).filter((id) => !waiting.has(id)));
  useLayoutEffect(() => { spots.current = { grid, at, copies }; });
  const target = heroId !== undefined ? at.get(heroId) : undefined;
  return (
    <div className="stage-panel photo-wall" data-testid="photo-wall" data-shape={wall.shape} data-count={wall.list.length} data-side={code ? '' : undefined}>
      <div className="photo-wall-area" ref={box}>
        <div className="photo-wall-shape" ref={shape} style={{ '--ratio': grid.ratio } as CSSProperties}>
          {grid.cells.map((_, i) => (taken.has(i) || copies.has(i) ? null : <i key={i} className="photo-cell" style={place(i)} />))}
          {[...copies].map(([i, id]) => <Photo key={`copy-${i}-${id}`} className="photo-copy" style={place(i)} src={wallPhotoUrl(eventId, id, hashOf.get(id)!)} />)}
          {wall.list.map(([id, hash]) => { const i = at.get(id); return i === undefined || waiting.has(id) ? null : <Photo key={id} className="photo-tile" style={place(i)} src={wallPhotoUrl(eventId, id, hash)} />; })}
          {hero && <Photo key={`hero-${heroId}`} className="photo-hero" src={wallPhotoUrl(eventId, hero[0], hero[1])} {...(fly && target !== undefined ? { style: { left: `${(grid.cells[target]!.x + grid.size / 2) * 100}%`, top: `${(grid.cells[target]!.y + grid.size / 2) * grid.ratio * 100}%`, transform: `translate(-50%, -50%) scale(${fly})` } } : {})} />}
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
