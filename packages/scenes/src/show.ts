import { contrast } from '@fafa/core/color';
import { seeded, type Still } from './kit';

// 現場大螢幕的場景：官網那三種會動的模型，接上活動當下的狀態。
// 名字、獎項、QR 都是網頁上的字（packages/ui 的舞台元件），場景只在後面演；LED 牆的大字例外，直接用燈珠排出來。
// 得獎者一定要等揭曉的訊息到了才有：轉動時這裡只拿得到伺服器給的 sample（和結果無關）。

export type SceneKind = 'hall' | 'box' | 'wall';

export interface ShowDraw {
  /** 同一輪同一個 id */
  id: string;
  phase: 'ready' | 'spinning' | 'revealed';
  prize: string;
  /** 獎項有照片（照片在網頁上，燈牆不排大字） */
  image: boolean;
  /** 只有一位、用大字顯示 */
  single: boolean;
  /** 揭曉而且只有一位時的名字（已經照設定遮好） */
  name: string | null;
  voided: boolean;
  /** 還算數的得獎者有幾位 */
  live: number;
  sample: readonly string[];
}
export interface Show {
  /** standby 待機、welcome 歡迎牆、draw 抽獎、board 規則與得獎名單、intro 出場、rest 場景休息（問答、圖片、全黑） */
  view: 'standby' | 'welcome' | 'draw' | 'board' | 'intro' | 'rest';
  title: string;
  /** 宴會廳場內那面螢幕上的招呼 */
  hello: string;
  /** 主辦自己排了這個畫面：場景只當背景，不再畫名稱和人數的大字 */
  bare: boolean;
  /** 已報到與名單人數；名單還是空的時 total 是 0 */
  n: number;
  total: number;
  /** 剛報到的人（主辦設成不顯示時是空的） */
  recent: readonly string[];
  /** 歡迎牆左邊有活動 QR */
  qr: boolean;
  brand: string;
  /** 主辦選的字體（字體清單）；null 用場景自己的 */
  font: string | null;
  /** 主辦的背景圖與蓋在上面的遮罩：宴會廳畫在場內的大螢幕上（其他場景透明，直接看得到後面的背景） */
  photo: { url: string; veil: string; /** 遮罩上的字色 */ ink: string } | null;
  draw: ShowDraw | null;
  intro: ShowIntro | null;
}
/** 出場頁：每一種進場的燈光與動作不同 */
export interface ShowIntro {
  /** 換一位就換一個 */
  id: string;
  kind: 'host' | 'show' | 'guest';
  /** 燈牆可以排成大字的名稱；有照片或字太多時是 null（用網頁上的字） */
  big: string | null;
}
export interface StageSetup extends Still {
  /** 畫布放在這裡，大小跟著它 */
  host: HTMLElement;
  /** 彩紙撒在這裡：蓋在字的前面 */
  paper: HTMLElement;
  /** 舞台畫框：找得到現在的內容區，也收場景算出來的位置（--led） */
  frame: HTMLElement;
  show: Show;
  /** 載入到一半就換掉或關掉了：不要再建立場景 */
  gone(): boolean;
  /** 顯示卡把場景收走了（回 false 可以再試一次），或這台電腦畫不動（forGood）：退回平面版 */
  fail(forGood?: boolean): void;
}
export interface StageShow { set(show: Show): void; size(): void; stop(): void }

/** 抽獎轉動時跑過的名字；伺服器沒給就不顯示名字 */
export const rolling = (sample: readonly string[], i: number): string | null => (sample.length ? sample[((i % sample.length) + sample.length) % sample.length]! : null);

/**
 * 摸彩券上現在可以印誰的名字：歡迎牆是剛報到的那幾位，轉動時是輪播的名字，其他時候沒有。
 * 主辦關掉姓名、改成遮名、換畫面、斷線收回待機時，先前印上去的名字都要跟著收掉。
 */
export const ticketNames = (show: Show): readonly string[] => (show.view === 'welcome' ? show.recent : show.view === 'draw' && show.draw?.phase === 'spinning' ? show.draw.sample : []);

/** 入座的順序：看起來是隨機的，但多一張椅子時其他人的位子不變 */
export function seatOrder(count: number, max: number): number[] {
  const all = Array.from({ length: max }, (_, i) => i), r = seeded(3);
  for (let i = max - 1; i > 0; i -= 1) { const j = Math.floor(r() * (i + 1)); [all[i], all[j]] = [all[j]!, all[i]!]; }
  return all.filter((i) => i < count);
}

/** 歡迎牆上新報到、還沒掉過券的人；第一次看到的那一批（中途重開舞台）是本來就有的，不演 */
export const newcomers = (recent: readonly string[], seen: readonly string[] | null): string[] => (seen ? [...recent].reverse().filter((n) => !seen.includes(n)) : []);

/** 燈牆這一輪在演什麼：名字也算進去，改成遮名時馬上重畫 */
export const drawKey = (d: ShowDraw): string => JSON.stringify([d.id, d.phase, d.prize, d.image, d.voided, d.name, d.sample]);

/** 名字有幾個全形字寬（英數算半個多一點） */
const units = (s: string) => [...s].reduce((n, ch) => n + (/[\u0000-\u00ff]/.test(ch) ? 0.6 : 1), 0);

/** 把 parts 依序排成 n 行，讓最長的那一行最短 */
function pack(parts: string[], n: number, glue: string): string[] | null {
  if (parts.length < n) return null;
  const at = (i: number, j: number) => parts.slice(i, j).join(glue);
  // best[k][j]：前 j 個排成 k 行時，最長那一行有多寬、最後一行從哪裡開始
  let best: { wide: number; cuts: number[] }[] = parts.map((_, j) => ({ wide: units(at(0, j + 1)), cuts: [] }));
  for (let k = 1; k < n; k += 1) {
    best = parts.map((_, j) => {
      let top = { wide: Infinity, cuts: [] as number[] };
      for (let i = k; i <= j; i += 1) {
        const wide = Math.max(best[i - 1]!.wide, units(at(i, j + 1)));
        if (wide < top.wide) top = { wide, cuts: [...best[i - 1]!.cuts, i] };
      }
      return top;
    });
  }
  const cuts = [0, ...best[parts.length - 1]!.cuts, parts.length];
  return cuts.slice(1).map((end, i) => at(cuts[i]!, end));
}

/**
 * 一段字放進 w×h 的地方，排成幾行才最大（最多 most 行）。先照空格折，中文可以從字中間折，英文字不切斷。
 * 最大也不到 min 高時回 null：那麼長的字改用一般的字顯示。
 */
export function bigLines(text: string, w: number, h: number, most: number, min: number): string[] | null {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  const chars = words.length === 1 ? words[0]!.match(/[\u0000-\u024f]+|./gu) ?? [] : [];
  let top: string[] | null = null;
  let size = min;
  for (let n = 1; n <= most; n += 1) {
    for (const lines of [pack(words, n, ' '), n > 1 ? pack(chars, n, '') : null]) {
      if (!lines) continue;
      const s = Math.min((w * 0.95) / Math.max(...lines.map(units)), (h * 0.94) / n);
      if (s > size || (!top && s >= min)) { size = s; top = lines; }
    }
  }
  return top;
}

/** 主色在黑色燈牆上看不清楚時（深藍、墨綠）往白色調亮，直到對比 4.5 以上；色相不變 */
export function lit(hex: string, black = '#0a0206'): string {
  const at = (k: number) => `#${[1, 3, 5].map((i) => { const v = parseInt(hex.slice(i, i + 2), 16); return Math.round(v + (255 - v) * k).toString(16).padStart(2, '0'); }).join('')}`;
  for (let k = 0; k < 1; k += 0.05) if (contrast(at(k), black) >= 4.5) return at(k);
  return '#ffffff';
}

/** 把一張 w×h 的長方形貼到四個角上（左上、右上、右下、左下）的 matrix3d */
export function pinTo(w: number, h: number, [a, b, c, d]: readonly [number, number][]): string {
  const [x0, y0] = a!, [x1, y1] = b!, [x2, y2] = c!, [x3, y3] = d!;
  const dx1 = x1 - x2, dx2 = x3 - x2, sx = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2, dy2 = y3 - y2, sy = y0 - y1 + y2 - y3;
  const det = dx1 * dy2 - dx2 * dy1;
  const g = (sx * dy2 - dx2 * sy) / det, k = (dx1 * sy - sx * dy1) / det;
  const m = [(x1 - x0 + g * x1) / w, (y1 - y0 + g * y1) / w, 0, g / w, (x3 - x0 + k * x3) / h, (y3 - y0 + k * y3) / h, 0, k / h, 0, 0, 1, 0, x0, y0, 0, 1];
  return `matrix3d(${m.map((v) => +v.toFixed(8)).join(',')})`;
}

/** 宴會廳配合出場的燈與掌聲（秒）。減少動態時都沒有，直接是最後的樣子。 */
export const introMood = (kind: ShowIntro['kind'], still: boolean): { sweep: boolean; cheer: number } =>
  still ? { sweep: false, cheer: 0 } : { sweep: kind === 'show', cheer: kind === 'host' ? 2.5 : 4.5 };
/** 是不是換了一位上台：同一位改了字、照片晚到，換內容就好，不再進場一次；中間換過別的畫面（空字串）就再進場。before 是上一次的回傳值，中間換過畫面就給空字串。 */
export const introWho = (s: Pick<Show, 'view' | 'intro'>): string => (s.view === 'intro' && s.intro ? `${s.intro.id}:${s.intro.kind}` : '');

/** 宴會廳鏡頭在正前方：字由網頁放在場內那面螢幕上 */
export const hallFront = (show: Pick<Show, 'view'>): boolean => show.view === 'draw' || show.view === 'board' || show.view === 'intro';
/** 宴會廳場內那面螢幕寫什麼（大字、下面一行）；主辦自己排的畫面不寫，免得和排好的字重複 */
export const hallWords = (show: Pick<Show, 'view' | 'bare' | 'n' | 'total' | 'hello'>): [string, string] =>
  hallFront(show) || show.bare ? ['', ''] : show.view === 'welcome' && show.total > 0 ? [String(show.n), `已報到，共 ${show.total} 位`] : [show.hello, ''];
