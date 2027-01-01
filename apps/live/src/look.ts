import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { bgOf, BG_VIEWS, buildLook, normalizeTheme, publicLook, type PublicLook } from '@fafa/core/color';
import { photoStyle, popColor, showVars, themeMark } from '@fafa/core/theme';
import { getLocal } from './offline-store';
import { lookRetryMs } from '@fafa/ui/stage-fit';

export interface EventLook {
  name: string; look: PublicLook;
  /** 讀到過這場活動的主視覺了（這次或上次開啟時） */
  loaded: boolean;
  /**
   * 這次開啟已經問過伺服器了（問到了，或確定問不到）。在這之前畫面用的是上次記下來的主視覺，主題可能已經換了：
   * 先不用主題的字型檔，免得為了一個過時的主題多抓 1 MB。
   */
  settled: boolean;
  /** 正式進行中：改了外觀不會自己換上大螢幕 */
  running?: boolean;
  /** 換上大螢幕幾次了：主控按過「更新大螢幕」、而且新的外觀真的讀到了才加一 */
  puts?: number;
  /** 馬上重讀一次（不用等下一分鐘）。put：讀到之後換上大螢幕；這次沒讀到會再試，不會算已經換過 */
  reload?: (put?: boolean) => void;
  /** 換到下一個畫面了：新的外觀還在路上的話，讀到就換上（換畫面本來就該用最新的） */
  moved?: () => void;
}

const storeKey = (eventId: string) => `fafa.look.${eventId}`;
function remembered(eventId: string): { name: string; look: PublicLook } | null {
  try { return readRememberedLook(eventId, localStorage.getItem(storeKey(eventId))); } catch { return null; }
}
/** 上次記下來的主視覺（JSON 文字）重新整理成可以用的樣子；壞掉的回 null。 */
export function readRememberedLook(eventId: string, raw: string | null): { name: string; look: PublicLook } | null {
  try {
    const v = JSON.parse(raw ?? 'null') as { name?: unknown; look?: Record<string, unknown> } | null;
    if (!v || typeof v.name !== 'string' || !v.look) return null;
    // 存下來的東西不直接信任：顏色與圖片網址重新檢查一次
    const hash = (url: unknown) => (typeof url === 'string' ? /-([0-9a-f]{16})$/.exec(url)?.[1] : undefined);
    const look = publicLook(buildLook(eventId, {
      theme: v.look.theme, flat: v.look.scene === null, shade: v.look.shade, primary: v.look.custom === false ? null : v.look.primary, trial: v.look.trial, rehearsal: v.look.rehearsal, winner: v.look.winner, rules: v.look.rules, claim: v.look.claim, texts: v.look.texts, layout: v.look.layout, font: v.look.font, fontFile: { hash: v.look.fontHash },
      assets: { logo: hash(v.look.logo), bg: hash(v.look.bg), bg_small: hash(v.look.bgSmall), seatmap: hash(v.look.seatmap ?? null), ...Object.fromEntries(BG_VIEWS.map((k) => [`bg_${k}`, hash((v.look?.bgs as Record<string, unknown> | undefined)?.[k])])) },
    }));
    return { name: v.name.slice(0, 100), look };
  } catch {
    return null;
  }
}

/**
 * 舞台用活動編號讀名稱與主視覺。每分鐘重讀一次，後台改了主視覺不必重開舞台。
 * 讀到的結果記在這台電腦上：現場網路斷了重開舞台，還是原本的樣子（已開通的活動不會跳回「試用」）。
 */
/** 0～1 的亂數，只用來錯開各台重試的時間（用密碼學亂數，跟其他正式程式一樣）。 */
const jitter = () => crypto.getRandomValues(new Uint32Array(1))[0]! / 2 ** 32;

export function useEventLook(eventId: string): EventLook {
  const [value, setValue] = useState<EventLook>(() => {
    const saved = remembered(eventId);
    return saved ? { ...saved, loaded: true, settled: false } : { name: '', look: publicLook(buildLook(eventId, null)), loaded: false, settled: false };
  });
  const again = useRef<(put?: boolean) => void>(() => {});
  const next = useRef<() => void>(() => {});
  const reload = useRef((put?: boolean) => again.current(put));
  const moved = useRef(() => next.current());
  useEffect(() => {
    let stop = false;
    let latest = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    // 伺服器忙的時候越等越久（照它說的秒數，沒說就 5 秒起跳、每次加倍、最多一分鐘），不會全場的舞台每幾秒一起問
    let busy = 0;
    /** 讀到就要換上大螢幕；reading：有一次還沒讀到 */
    let put = false, reading = false;
    const load = () => {
      const mine = ++latest;
      reading = true;
      clearTimeout(retry);
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), 20_000);
      return fetch(`/api/look/${eventId}`, { signal: abort.signal })
        .then((r): Promise<{ name: string; look: PublicLook; running?: boolean } | { status: number; wait: number }> => {
          if (r.ok) return r.json();
          // 不用的內容也要讀掉，不然這條連線會一直掛著
          void r.text().catch(() => {});
          return Promise.resolve({ status: r.status, wait: Number(r.headers.get('retry-after')) || 0 });
        })
        .then((got) => {
          // 比較晚發出的請求已經回來的話，這個舊的結果就不用了
          if (stop || mine !== latest) return;
          if ('status' in got) {
            // 找不到這場活動（404）是確定的答案。伺服器忙（429、5xx）不是：主題還沒確認，
            // 先不抓字型（記下來的主題可能已經換了），過幾秒再問一次
            if (got.status === 404) { reading = put = false; setValue((now) => (now.settled ? now : { ...now, settled: true })); return; }
            retry = setTimeout(() => void load(), lookRetryMs(busy++, got.wait, jitter()));
            return;
          }
          busy = 0;
          const v = got, turn = put ? 1 : 0;
          reading = put = false;
          setValue((now) => ({ name: v.name, look: v.look, running: v.running === true, loaded: true, settled: true, puts: (now.puts ?? 0) + turn }));
          try { localStorage.setItem(storeKey(eventId), JSON.stringify({ name: v.name, look: v.look })); } catch { /* 存不了就算了 */ }
        })
        .catch(() => {
          if (stop) return;
          // 有人在等這一份（按了更新、或換了畫面）：不等下一分鐘，過幾秒再讀
          if (mine === latest && put) retry = setTimeout(() => void load(), lookRetryMs(busy++, 0, jitter()));
          setValue((now) => (now.settled ? now : { ...now, settled: true }));
        })
        .finally(() => clearTimeout(timer));
    };
    // 這台沒有記過主視覺（另外存的那一份被清掉、或從沒連上過）：先用控台存的離線資料包，
    // 沒有網路時舞台才不會只剩預設的樣子、少了「彩排」「試用」的標示。連上後伺服器的會蓋過去
    void getLocal(eventId).then((have) => {
      if (!have || stop) return;
      setValue((now) => (now.loaded ? now : { ...now, name: have.pack.event.name, look: { ...have.pack.look, theme: normalizeTheme(have.pack.look.theme) }, loaded: true }));
    }, () => undefined);
    again.current = (now) => { if (now) put = true; void load(); };
    next.current = () => { if (reading) put = true; };
    void load();
    // 每台舞台錯開幾秒，不會整點一起問
    const timer = setInterval(() => void load(), 60_000 + Math.floor(jitter() * 5_000));
    return () => { stop = true; clearInterval(timer); clearTimeout(retry); };
  }, [eventId]);
  return { ...value, reload: reload.current, moved: moved.current };
}

/** 看得出來的部分：試用、彩排的標示不算，那兩個要馬上換 */
const seenLook = (v: EventLook) => JSON.stringify({ n: v.name, l: { ...v.look, trial: false, rehearsal: false } });
/**
 * 大螢幕現在用的外觀（AC-ONE-09）。正式進行中改了外觀，正在播的畫面不會自己變：
 * 主控按「更新大螢幕」（puts 加一）、或換到下一個畫面（key 變了）才換。重新打開舞台是用最新的：
 * 留著的那一份要是伺服器在正式進行中給的才留，這台記下來的、讀不到時的預設都馬上換掉。
 */
export function heldLook(was: { v: EventLook; key: string } | null, latest: EventLook, key: string): { v: EventLook; key: string } {
  if (!was || !latest.running || !was.v.running || was.key !== key || was.v.puts !== latest.puts || seenLook(was.v) === seenLook(latest)) return { v: latest, key };
  return { ...was, v: { ...was.v, look: { ...was.v.look, trial: latest.look.trial, rehearsal: latest.look.rehearsal } } };
}
export function useHeldLook(latest: EventLook, /** null 是救場中：收起來要回到同一個畫面，不算換過 */ key: string | null): { look: EventLook; old: boolean } {
  const held = useRef<ReturnType<typeof heldLook> | null>(null);
  const was = held.current?.key;
  held.current = heldLook(held.current, latest, key ?? was ?? '');
  const at = held.current.key;
  const first = useRef(true);
  useEffect(() => { if (first.current) first.current = false; else latest.moved?.(); }, [at]);
  return { look: held.current.v, old: seenLook(held.current.v) !== seenLook(latest) };
}

/** 舞台畫框的顏色：主題加主辦主色算出來的整組變數（對比都檢查過），以及背景圖。 */
export function lookStyle(look: PublicLook, withBackground: boolean, view = ''): CSSProperties {
  return {
    ...showVars(look.theme, look.primary),
    ...(look.scene ? { '--pop': popColor(look.theme, look.primary) } : {}),
    '--primary': look.primary,
    '--primary-text': look.onPrimary,
    ...(withBackground ? photoStyle({ ...look, bg: bgOf(look, view) }, look.scene !== null) : {}),
  } as CSSProperties;
}

/**
 * 畫框上標示用哪個主題、字型用主題自己的還是系統的。
 * 舞台一次只有一個主題，瀏覽器只會抓用到的那個字型檔；還沒向伺服器確認主題之前先用系統字型。
 */
export function themeAttrs(look: PublicLook, settled: boolean): { 'data-theme': string; 'data-blank'?: ''; 'data-font'?: string; 'data-fonts': 'web' | 'system' } {
  return { ...themeMark(look.theme), ...(look.font ? { 'data-font': look.font } : {}), 'data-fonts': settled ? 'web' : 'system' };
}
