import { useEffect, useRef, useState } from 'react';
import { toMusicSettings, type MusicSettings } from '@fafa/core/music';
import { toSeatMap, type SeatMap } from '@fafa/core/seats';
import { MEDIA } from './offline-store';
import type { Scene, StageImage, StageIntro } from '@fafa/protocol';

// 全螢幕圖片（AC-LIV-01）與出場頁（AC-ENT-01）：控台列成按鈕、舞台切換時顯示。

/** 清單多久保底重讀一次（後台有變時房間會通知，平常不必等這個）。 */
const LIST_REFRESH_MS = 60_000;
const LIST_TIMEOUT_MS = 8_000;
/** 圖片沒載到，多久再試一次。 */
const IMAGE_RETRY_MS = 5_000;
/** 圖片這麼久還沒載入好，就先當作載不到（回到待機）；之後載到了還是會換上。 */
const IMAGE_SLOW_MS = 8_000;
/** 出場頁的照片：等不到就先放沒有照片的版面，人已經要上台了 */
const PHOTO_SLOW_MS = 1_500;

export interface ImageList { images: StageImage[]; intros: StageIntro[]; /** 背景音樂的設定 */ music: MusicSettings; /** 座位圖；主辦還沒開給賓客看就是 null */ seats: SeatMap | null; /** 主辦打開了團康遊戲 */ party?: boolean; /** 這一份是什麼時候開始問的 */ asked: number }

/** 伺服器的回答。換版的那幾分鐘、退版時，舊的伺服器不會給 intros：當作沒有出場頁，舞台不能因此整個壞掉。 */
export const toList = (v: { images: StageImage[]; intros?: StageIntro[]; music?: unknown; seats?: unknown; party?: boolean }, asked: number): ImageList => ({ images: v.images, intros: v.intros ?? [], music: toMusicSettings(v.music), seats: toSeatMap(v.seats), ...(v.party ? { party: true } : {}), asked });

/** 存在這台電腦、但清單上已經沒有的出場照片（刪掉或換過的）：是個資，不能一直留著 */
export const oldPhotos = (eventId: string, kept: string[], intros: StageIntro[]): string[] =>
  kept.filter((p) => p.startsWith(`/api/look/${eventId}/intro-`) && !intros.some((i) => i.photo === p));
async function dropPhotos(eventId: string, intros: StageIntro[]): Promise<void> {
  if (!('caches' in window)) return;
  try {
    const cache = await caches.open(MEDIA);
    const paths = (await cache.keys()).map((r) => new URL(r.url).pathname);
    for (const p of oldPhotos(eventId, paths, intros)) await cache.delete(p);
  } catch { /* 下一次讀清單再清 */ }
}

/**
 * 讀這場活動的全螢幕圖片與出場頁清單。active 是 false（沒連著線）時不讀，留著上一次的。
 * nudge 換了就馬上重讀（房間說清單變了、舞台換了一張圖）。
 */
export function useStageImages(eventId: string, active: boolean, token: () => Promise<string>, nudge: unknown): ImageList | null {
  const [list, setList] = useState<ImageList | null>(null);
  const latest = useRef(token);
  latest.current = token;
  useEffect(() => {
    if (!active) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    let abort: AbortController | null = null;
    const load = async () => {
      const asked = Date.now();
      abort = new AbortController();
      const giveUp = setTimeout(() => abort?.abort(), LIST_TIMEOUT_MS);
      try {
        const res = await fetch(`/api/live/${eventId}/stage/images`, { method: 'POST', headers: { authorization: `Room ${await latest.current()}` }, signal: abort.signal });
        if (res.ok) {
          const v = (await res.json()) as { images: StageImage[]; intros?: StageIntro[]; music?: unknown; seats?: unknown; party?: boolean };
          if (!stop) setList(toList(v, asked));
          if (v.intros) void dropPhotos(eventId, v.intros);
        }
      } catch { /* 下一次再讀 */ } finally {
        clearTimeout(giveUp);
      }
      if (!stop) timer = setTimeout(() => void load(), LIST_REFRESH_MS);
    };
    void load();
    return () => { stop = true; clearTimeout(timer); abort?.abort(); };
  }, [eventId, active, nudge]);
  return list;
}

/**
 * 舞台要顯示的那張圖是不是已經被刪掉了。只信「開始要顯示之後才問到」的清單：
 * 剛上傳就切過去時，手上的舊清單還沒有它，不能當成刪掉了。
 */
export const imageGone = (want: { ref: string; since: number } | null, list: ImageList | null): boolean =>
  want !== null && list !== null && list.asked >= want.since && !list.images.some((i) => i.ref === want.ref);

/**
 * 舞台要顯示的那一頁出場：找到的內容；null 是已經被刪掉；undefined 是還不知道（剛新增，清單還沒讀到）。
 * given 是同一台電腦的控台給的（連不上網路時用）。
 */
export function introNow(want: { ref: string; since: number } | null, list: ImageList | null, given: StageIntro | null): StageIntro | null | undefined {
  if (!want) return undefined;
  if (given?.id === want.ref) return given;
  return list?.intros.find((i) => i.id === want.ref) ?? (list && list.asked >= want.since ? null : undefined);
}

/** 播出去的那一頁。n：第幾次按播出；sure：內容是按了播出之後才問到的，不會再變 */
export interface Aired { ref: string; n: number; intro: StageIntro; sure: boolean }
/**
 * 正在播的那一頁出場（AC-ONE-09）：播出去是什麼內容就留著，後來改的不會自己換上去；再按一次播出（n 變了）才用新的。
 * 整頁刪掉了（now 是 null）還是要收掉。asked 是手上那份清單什麼時候問的；沒有網路時是 null，一直照手上的。
 */
export function keepAired(kept: Aired | null, want: { ref: string; since: number; n: number } | null, now: StageIntro | null | undefined, asked: number | null): Aired | null {
  if (!want || !now) return null;
  if (kept?.sure && kept.ref === want.ref && kept.n === want.n) return kept;
  return { ref: want.ref, n: want.n, intro: now, sure: asked !== null && asked >= want.since };
}
/** 播出去的和現在的內容一不一樣 */
export const airedOld = (a: Aired | null, now: StageIntro | null | undefined): boolean => !!a?.sure && !!now && JSON.stringify(a.intro) !== JSON.stringify(now);

export type ImageLoad = 'loading' | 'ready' | 'failed';
/** image：自訂圖片是哪一張、出場頁是哪一頁；intro 是出場頁的內容，photo 是載好的照片 */
export interface Shown { scene: Scene; image: string | null; intro?: StageIntro; photo?: string | null }

/**
 * 舞台現在該顯示什麼。切到自訂圖片時，圖還沒載入好就先留著上一個畫面（不閃白）；
 * 載不到、或已經被刪掉，就回到待機，不留一片空白或壞圖。
 * 出場頁：照片載不到就放沒有照片的版面；整頁被刪掉（intro 是 null）才回到待機。
 */
export function sceneToShow(want: Shown, load: ImageLoad, last: Shown, intro?: StageIntro | null): Shown {
  if (want.scene === 'intro') {
    if (want.image === null || intro === null) return { scene: 'standby', image: null };
    if (!intro || (intro.photo && load === 'loading')) return last;
    return { scene: 'intro', image: intro.id, intro, photo: load === 'ready' ? intro.photo : null };
  }
  if (want.scene !== 'image') return { scene: want.scene, image: null };
  if (want.image === null || load === 'failed') return { scene: 'standby', image: null };
  return load === 'ready' ? want : last;
}

/** 把這張圖載入並解開；沒成功時隔一下再試（網路閃一下，好了就換上）。 */
export function useImageLoad(url: string | null, photo = false): ImageLoad {
  const [done, setDone] = useState<{ url: string; ok: boolean } | null>(null);
  useEffect(() => {
    if (!url) { setDone(null); return; }
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    // 請求卡住（既不成功也不失敗）時，舞台不能一直停在上一個畫面
    const slow = setTimeout(() => setDone((d) => (d?.url === url ? d : { url, ok: false })), photo ? PHOTO_SLOW_MS : IMAGE_SLOW_MS);
    const load = () => {
      const img = new Image();
      img.src = url;
      img.decode().then(
        () => { if (!stop) { clearTimeout(slow); setDone({ url, ok: true }); } },
        () => {
          if (stop) return;
          setDone({ url, ok: false });
          timer = setTimeout(load, IMAGE_RETRY_MS);
        },
      );
    };
    load();
    return () => { stop = true; clearTimeout(timer); clearTimeout(slow); };
  }, [url, photo]);
  return !url || done?.url !== url ? 'loading' : done.ok ? 'ready' : 'failed';
}

/** 先把每一張都抓下來放著，切換時馬上就有。 */
export function usePreload(list: ImageList | null, more: string[] = []): void {
  const kept = useRef(new Map<string, HTMLImageElement>());
  useEffect(() => {
    if (!list && more.length === 0) return;
    const urls = new Set([...more, ...(list?.images ?? []).map((i) => i.image), ...(list?.intros ?? []).flatMap((i) => i.photo ?? [])]);
    for (const url of kept.current.keys()) if (!urls.has(url)) kept.current.delete(url);
    for (const url of urls) {
      const have = kept.current.get(url);
      // 還在載入、或載好了的不重抓；上次沒抓到的再試一次
      if (have && (!have.complete || have.naturalWidth > 0)) continue;
      const img = new Image();
      img.src = url;
      kept.current.set(url, img);
    }
  }, [list, more.join(' ')]);
}
