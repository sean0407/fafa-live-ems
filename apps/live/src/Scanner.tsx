import { useEffect, useRef, useState, type ReactNode } from 'react';
import { CAMERA_FINAL, CAMERA_TEXT, cameraProblem, type CameraProblem } from './camera-problem';

interface Detector { detect(source: CanvasImageSource): Promise<{ rawValue: string }[]> }
interface DetectorCtor { new (opts: { formats: string[] }): Detector; getSupportedFormats?: () => Promise<string[]> }

/** 每隔多久看一次畫面（毫秒）。太密手機會發燙，太疏掃起來頓。 */
const SCAN_EVERY_MS = 140;
/** 同一個 QR 要連續這麼多格沒看到（約 1.5 秒），才算「拿開了」，可以再掃一次。 */
const GONE_FRAMES = 10;

/** 影片用 object-fit: cover 顯示時，畫面上實際看得到的那一塊（影片座標）。只辨識這一塊，畫面外的 QR 不算。 */
export function visibleRegion(videoW: number, videoH: number, boxW: number, boxH: number): { x: number; y: number; w: number; h: number } {
  if (!videoW || !videoH || !boxW || !boxH) return { x: 0, y: 0, w: videoW, h: videoH };
  const scale = Math.max(boxW / videoW, boxH / videoH);
  const w = Math.min(videoW, boxW / scale);
  const h = Math.min(videoH, boxH / scale);
  return { x: (videoW - w) / 2, y: (videoH - h) / 2, w, h };
}

/**
 * 相機掃 QR。瀏覽器有內建辨識（BarcodeDetector）就用內建的，沒有（例如 iPhone 的 Safari）才載入 jsQR。
 * 只辨識畫面上看得到的範圍；同時看到兩個以上就不送，請工作人員一次對準一張。
 * onScan 回傳 true 代表收下了：同一個 QR 要先拿開鏡頭才會再送一次。回傳 false（例如正在處理上一位）之後會再問。
 * instead：相機打不開時，接在原因後面的其他做法（按鈕）。
 */
export function Scanner({ onScan, instead }: { onScan: (text: string) => boolean; instead?: ReactNode }) {
  const video = useRef<HTMLVideoElement>(null);
  const [state, setState] = useState<'starting' | 'on' | 'blocked'>('starting');
  const [problem, setProblem] = useState<CameraProblem>('other');
  const [many, setMany] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const handler = useRef(onScan);
  handler.current = onScan;

  useEffect(() => {
    let stopped = false;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopStream = () => {
      stream?.getTracks().forEach((t) => { t.onended = null; t.stop(); });
      stream = null;
      if (video.current) video.current.srcObject = null;
    };
    const restart = () => { if (!stopped) setAttempt((n) => n + 1); };
    setState('starting');
    setMany(false);

    async function start() {
      if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error('no camera api'), { name: 'CameraUnsupported' });
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } }, audio: false });
      if (stopped) { stopStream(); return; }
      // 鎖屏或切到別的 App 之後相機可能被系統收走：回來時重開
      for (const t of stream.getTracks()) t.onended = () => { if (document.visibilityState === 'visible') restart(); };
      const el = video.current!;
      el.srcObject = stream;
      await el.play();

      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      const Native = (window as unknown as { BarcodeDetector?: DetectorCtor }).BarcodeDetector;
      const nativeOk = Native ? await (Native.getSupportedFormats?.() ?? Promise.resolve(['qr_code'])).then((f) => f.includes('qr_code'), () => false) : false;
      let decode: () => Promise<string[]>;
      if (Native && nativeOk) {
        const detector = new Native({ formats: ['qr_code'] });
        decode = async () => Array.from(new Set((await detector.detect(canvas)).map((r) => r.rawValue).filter(Boolean)));
      } else {
        const { default: jsQR } = await import('jsqr').catch((e: unknown) => { throw Object.assign(new Error(String(e)), { name: 'ReaderFailed' }); });
        decode = async () => {
          const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const hit = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' })?.data;
          return hit ? [hit] : [];
        };
      }
      if (stopped) return;
      setState('on');

      let held: string | null = null;
      let gone = 0;
      const tick = async () => {
        if (stopped) return;
        try {
          if (el.readyState >= 2 && el.videoWidth && document.visibilityState === 'visible') {
            const box = el.getBoundingClientRect();
            const r = visibleRegion(el.videoWidth, el.videoHeight, box.width, box.height);
            const scale = Math.min(1, 720 / r.w);
            canvas.width = Math.max(1, Math.round(r.w * scale));
            canvas.height = Math.max(1, Math.round(r.h * scale));
            ctx.drawImage(el, r.x, r.y, r.w, r.h, 0, 0, canvas.width, canvas.height);
            const found = await decode();
            if (stopped) return;
            setMany(found.length > 1);
            if (found.length === 0) {
              gone += 1;
              if (gone >= GONE_FRAMES) held = null;
            } else if (found.length === 1) {
              const text = found[0]!;
              if (text === held) gone = 0;
              else if (handler.current(text)) { held = text; gone = 0; }
            }
          }
        } catch { /* 這一格讀不到就等下一格 */ }
        timer = setTimeout(() => void tick(), SCAN_EVERY_MS);
      };
      void tick();
    }
    start().catch((e: unknown) => {
      // 相機開了但後面失敗（例如辨識程式載不下來）：把相機關掉，不要讓它一直亮著
      stopStream();
      if (!stopped) { setProblem(cameraProblem(e, navigator.userAgent)); setState('blocked'); }
    });

    const onVisible = () => {
      if (document.visibilityState === 'visible' && stream && stream.getTracks().some((t) => t.readyState === 'ended')) restart();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
      stopStream();
    };
  }, [attempt]);

  return (
    <div className="scanner" data-state={state} data-testid="scanner">
      <video ref={video} playsInline muted aria-label="相機畫面：把個人 QR 對準這裡" />
      {state === 'starting' && <p className="scanner-note" role="status">正在開啟相機…</p>}
      {state === 'on' && many && <p className="scanner-hint" role="status">畫面裡有兩個以上的 QR，請一次只對準一張。</p>}
      {state === 'blocked' && (
        <div className="scanner-note stack" data-testid="scanner-blocked" data-problem={problem}>
          <span role="alert">{CAMERA_TEXT[problem]}</span>
          <div className="row scanner-ways">
            {!CAMERA_FINAL.includes(problem) && <button type="button" onClick={() => setAttempt((n) => n + 1)}>再試一次</button>}
            {instead}
          </div>
        </div>
      )}
    </div>
  );
}
