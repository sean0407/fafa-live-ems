import { normalizeClaimNote, normalizeDrawRules } from './rules.js';
import { normalizeWinnerDisplay, type WinnerDisplay } from './winner.js';
import { normalizeStageFont, type StageFont, readStageTexts, type StageTexts } from './stage-custom.js';
import { readStageLayout, type StageLayout } from './stage-layout.js';
// 主視覺的顏色：不管主辦選什麼主色，上面的文字自動用黑或白，並保證看得清楚（AC-PLT-09）。

/**
 * 主題：一場活動的舞台、參加者頁、控台、報到站長什麼樣子（T02）。
 * roundtable 圓桌（預設）、newspaper 號外、broadcast 轉播、ticket 摸彩券、blank 空白（主辦放自己的背景圖，沒有圖案與背景動畫；AC-CUS-09）。
 */
export const THEMES = ['roundtable', 'newspaper', 'broadcast', 'ticket', 'blank'] as const;
export type Theme = (typeof THEMES)[number];
export const DEFAULT_THEME: Theme = 'roundtable';
export const THEME_LABELS: Record<Theme, string> = { roundtable: '圓桌', newspaper: '號外', broadcast: '轉播', ticket: '摸彩券', blank: '空白' };
/** 不認得的值（舊資料、被改過的本機資料）一律當預設主題。 */
export function normalizeTheme(input: unknown): Theme {
  return THEMES.find((t) => t === input) ?? DEFAULT_THEME;
}
/** 主辦沒有自己選主色時，每個主題用自己的預設主色。 */
export const THEME_PRIMARY: Record<Theme, string> = { roundtable: '#d9232e', newspaper: '#c4301b', broadcast: '#ffd60a', ticket: '#0c5a47', blank: '#2a5fe8' };
/**
 * 立體場景：官網那三種會動的場景，現場大螢幕也用同一份（packages/scenes）。每種主題最多一個；號外沒有。
 * 主題決定手機、報到站、問答的樣子，也是電腦畫不動時退回去的平面版。
 */
export const SCENES = ['hall', 'box', 'wall'] as const;
export type SceneKind = (typeof SCENES)[number];
export const SCENE_OF: Record<Theme, SceneKind | null> = { roundtable: 'hall', newspaper: null, broadcast: 'wall', ticket: 'box', blank: null };
export const SCENE_LABELS: Record<SceneKind, string> = { hall: '宴會廳', box: '摸彩箱', wall: 'LED 牆' };
/** 用立體場景時的預設主色：和官網一樣 */
export const SCENE_PRIMARY: Record<SceneKind, string> = { hall: '#d9232e', box: '#c8200f', wall: '#ff3b30' };
/** 主辦沒有自己選主色時用哪一個 */
export const defaultPrimary = (theme: Theme, scene: SceneKind | null = null): string => (scene ? SCENE_PRIMARY[scene] : THEME_PRIMARY[theme]);
export const DEFAULT_PRIMARY = THEME_PRIMARY[DEFAULT_THEME];
const HEX = /^#[0-9a-f]{6}$/;

/** 整理成 #rrggbb（小寫）；不是顏色就回 null。接受 #RGB、#RRGGBB，前後空白與大小寫不拘。 */
export function normalizeHex(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const s = input.trim().toLowerCase();
  if (HEX.test(s)) return s;
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(s);
  return short ? `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}` : null;
}

/** 相對亮度（WCAG 2 的定義），0 是全黑、1 是全白。 */
export function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const channel = (v: number) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}

/** 兩個顏色的對比（1 到 21）。一般文字要 4.5 以上才算看得清楚。 */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** 放在這個底色上的文字用黑還是白：選對比高的那個。任何底色都至少有 4.58。 */
export function readableOn(background: string): '#000000' | '#ffffff' {
  return contrast(background, '#000000') >= contrast(background, '#ffffff') ? '#000000' : '#ffffff';
}

export interface LookColors { primary: string; onPrimary: '#000000' | '#ffffff' }

/** 主辦選的主色（沒選就用這個主題的預設）與它上面的文字顏色。 */
export function lookColors(primary: string | null | undefined, theme: Theme = DEFAULT_THEME, scene: SceneKind | null = null): LookColors {
  const p = normalizeHex(primary) ?? defaultPrimary(theme, scene);
  return { primary: p, onPrimary: readableOn(p) };
}

/** API 給畫面的主視覺。圖片網址帶內容的雜湊，換圖就換網址，所以可以永久快取。 */
export interface Look {
  /** 主題（圓桌、號外、轉播、摸彩券） */
  theme: Theme;
  /** 大螢幕用哪一個立體場景；null 是平面版 */
  scene: SceneKind | null;
  /** 主辦改用平面版（不演立體場景） */
  flat: boolean;
  primary: string;
  onPrimary: '#000000' | '#ffffff';
  /** 主辦有沒有自己選主色 */
  custom: boolean;
  trial: boolean;
  /** 這是彩排用的分身活動：舞台、控台要標示「彩排」 */
  rehearsal: boolean;
  logo: string | null;
  bg: string | null;
  bgSmall: string | null;
  /** 空白主題裡單獨換了背景的畫面（AC-CUS-10）；沒有的用共用那一張 */
  bgs: ViewBackgrounds;
  /** 大螢幕背景圖上的遮罩多濃（0 到 100；0 是字剛好看得清楚；空白主題的 0 是完全不蓋；沒調過是 SHADE_DEFAULT） */
  shade: number;
  /** 座位圖（參加者頁在桌次下面顯示） */
  seatmap: string | null;
  /** 舞台「抽獎規則」畫面的自訂文字（一行一則）；null 表示依獎項設定自動產生 */
  rules: string | null;
  /** 主辦自訂的領獎說明（單行純文字）；null 表示用固定的那一句（rules.ts 的 CLAIM_RULE） */
  claim: string | null;
  /** 舞台上得獎者怎麼顯示（AC-DRW-12） */
  winner: WinnerDisplay;
  /** 主辦自己改的大螢幕標題（AC-CUS-01）；沒寫的那幾項用預設 */
  texts: StageTexts;
  /** 主辦選的大字字體（AC-CUS-03）；null 照主題 */
  font: StageFont | null;
  /** 主辦上傳的公司字型（AC-CUS-04）：檔案的指紋與名稱；沒上傳是 null */
  fontHash: string | null;
  fontName: string | null;
  /** 主辦自己排的位置（AC-CUS-06）；沒有的畫面照主題排 */
  layout: StageLayout;
}

/** 空白主題可以單獨換背景的畫面 */
export const BG_VIEWS = ['standby', 'welcome', 'intro', 'draw', 'quiz', 'rules', 'winners'] as const;
export type BgView = (typeof BG_VIEWS)[number];
export const BG_VIEW_LABELS: Record<BgView, string> = { standby: '待機', welcome: '歡迎牆', intro: '出場頁', draw: '抽獎', quiz: '問答', rules: '抽獎規則', winners: '得獎者總覽' };
export type ViewBackgrounds = Partial<Record<BgView, string>>;
/** 現在這個畫面用哪一張背景：空白主題先看這個畫面自己的，沒有才用共用的 */
export const bgOf = (look: { theme: unknown; bg: string | null; bgs?: ViewBackgrounds | undefined }, view: string): string | null =>
  (look.theme === 'blank' ? look.bgs?.[view as BgView] : undefined) ?? look.bg;

export const ASSET_KINDS = ['logo', 'bg', 'bg_small', 'seatmap'] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];
/** 每種圖片的大小上限（位元組）。瀏覽器上傳前會先縮到這個大小以內。 */
export const ASSET_MAX_BYTES: Record<AssetKind, number> = { logo: 100 * 1024, bg: 1536 * 1024, bg_small: 60 * 1024, seatmap: 600 * 1024 };
/** 出場照片：人像用不到 4K，維持小一點，舞台換頁快 */
export const INTRO_PHOTO_MAX_BYTES = 600 * 1024;
export const INTRO_PHOTO_MAX_SIDE = 2560;
/** 每種圖片最長邊的上限（像素）。 */
export const ASSET_MAX_SIDE: Record<AssetKind, number> = { logo: 1024, bg: 3840, bg_small: 1024, seatmap: 2560 };

/** 全螢幕圖片（贊助商、菜單、節目表）：每場最多幾張、名稱最多幾個字。大小與尺寸的上限和背景圖一樣。 */
export const STAGE_IMAGE_LIMIT = 10;
export const STAGE_IMAGE_NAME_MAX = 40;

/** 出場頁（主持人、表演團體、貴賓出場時大螢幕上的介紹）：每場最多幾頁、各欄最多幾個字。照片的大小上限和背景圖一樣。 */
export const INTRO_LIMIT = 20;
export const INTRO_KINDS = ['host', 'show', 'guest'] as const;
export type IntroKind = (typeof INTRO_KINDS)[number];
export const INTRO_MAX = { name: 40, title: 40, line: 60 } as const;

/** 不必登入就讀得到的主視覺：不含「開關設成什麼」這種只有後台用得到的資訊（要演哪個場景看 scene）。 */
export type PublicLook = Omit<Look, 'flat' | 'fontName'>;
export function publicLook(look: Look): PublicLook {
  const { flat: _flat, fontName: _name, ...rest } = look;
  return rest;
}

/** 遮罩濃度：0 到 100 的整數，其他一律當成 0 */
/** 沒調過時的遮罩濃度：字好讀，背景還看得出來 */
export const SHADE_DEFAULT = 60;
export const normalizeShade = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100 ? v : SHADE_DEFAULT);

export function buildLook(eventId: string, raw: { theme?: unknown; /** 主辦把立體場景關掉了 */ flat?: unknown; primary?: unknown; trial?: unknown; rehearsal?: unknown; assets?: unknown; shade?: unknown; winner?: unknown; rules?: unknown; claim?: unknown; texts?: unknown; layout?: unknown; font?: unknown; fontFile?: unknown } | null | undefined): Look {
  const assets = (raw?.assets && typeof raw.assets === 'object' ? raw.assets : {}) as Record<string, unknown>;
  const url = (kind: AssetKind | `bg_${BgView}`) => (typeof assets[kind] === 'string' && /^[0-9a-f]{16}$/.test(assets[kind] as string) ? `/api/look/${eventId}/${kind}-${assets[kind] as string}` : null);
  const theme = normalizeTheme(raw?.theme);
  const flat = raw?.flat === true;
  const scene = flat ? null : SCENE_OF[theme];
  const colors = lookColors(typeof raw?.primary === 'string' ? raw.primary : null, theme, scene);
  // 空白主題的背景是照大螢幕設計的，手機上裁一塊不好看：手機只用主色
  const small = theme === 'blank' ? null : url('bg_small');
  const bgs: ViewBackgrounds = {};
  const file = (raw?.fontFile && typeof raw.fontFile === 'object' ? raw.fontFile : {}) as { hash?: unknown; name?: unknown };
  const fontHash = typeof file.hash === 'string' && /^[0-9a-f]{16}$/.test(file.hash) ? file.hash : null;
  const picked = normalizeStageFont(raw?.font);
  for (const v of BG_VIEWS) { const u = url(`bg_${v}`); if (u) bgs[v] = u; }
  return { theme, scene, flat, ...colors, custom: normalizeHex(raw?.primary) !== null, trial: raw?.trial !== false, rehearsal: raw?.rehearsal === true, logo: url('logo'), bg: url('bg'), bgSmall: small, bgs, shade: normalizeShade(raw?.shade), seatmap: url('seatmap'), winner: normalizeWinnerDisplay(raw?.winner), rules: normalizeDrawRules(raw?.rules) ?? null, claim: normalizeClaimNote(raw?.claim) ?? null, texts: readStageTexts(raw?.texts), layout: readStageLayout(raw?.layout), font: picked === 'own' && !fontHash ? null : picked, fontHash, fontName: fontHash && typeof file.name === 'string' ? file.name : null };
}

/** 這台電腦演不動（或關掉）立體場景時的平面版：主辦沒自己選主色的，換回平面版原本的預設主色，字才夠清楚。 */
export function flatLook(look: PublicLook): PublicLook {
  if (!look.scene || look.custom) return look;
  return { ...look, ...lookColors(null, look.theme) };
}

/** 看檔案開頭判斷是哪一種圖片；不是 PNG、JPEG、WebP 就回 null（SVG 可以夾帶程式，不收）。 */
export function sniffImage(bytes: Uint8Array): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  const at = (i: number) => bytes[i] ?? -1;
  if ([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => at(i) === v)) return 'image/png';
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg';
  if ([0x52, 0x49, 0x46, 0x46].every((v, i) => at(i) === v) && [0x57, 0x45, 0x42, 0x50].every((v, i) => at(8 + i) === v)) return 'image/webp';
  return null;
}

/**
 * 從檔頭讀圖片的寬高，不必把整張圖解開。讀不出來回 null（檔案壞掉，或不是真的圖片）。
 * 用途：瀏覽器在解圖之前先擋掉尺寸大到會把記憶體用光的圖；伺服器確認收到的真的是圖、尺寸合理。
 */
export function imageSize(bytes: Uint8Array): { width: number; height: number } | null {
  const type = sniffImage(bytes);
  const u8 = (i: number) => bytes[i] ?? 0;
  const be16 = (i: number) => (u8(i) << 8) | u8(i + 1);
  const be32 = (i: number) => u8(i) * 0x1000000 + ((u8(i + 1) << 16) | (u8(i + 2) << 8) | u8(i + 3));
  const le24 = (i: number) => u8(i) | (u8(i + 1) << 8) | (u8(i + 2) << 16);
  const ok = (width: number, height: number) => (width > 0 && height > 0 && bytes.length > 0 ? { width, height } : null);
  const tag = (i: number) => String.fromCharCode(u8(i), u8(i + 1), u8(i + 2), u8(i + 3));
  if (type === 'image/png') {
    if (bytes.length < 24 || tag(12) !== 'IHDR') return null;
    return ok(be32(16), be32(20));
  }
  if (type === 'image/jpeg') {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (u8(i) !== 0xff) return null;
      const marker = u8(i + 1);
      if (marker === 0xff) { i += 1; continue; } // 填充
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { i += 2; continue; }
      if (marker === 0xd9 || marker === 0xda) return null; // 到影像資料了還沒看到尺寸
      const length = be16(i + 2);
      if (length < 2) return null;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return ok(be16(i + 7), be16(i + 5));
      i += 2 + length;
    }
    return null;
  }
  if (type === 'image/webp') {
    if (bytes.length < 30) return null;
    const chunk = tag(12);
    if (chunk === 'VP8 ') return ok(be16LE(bytes, 26) & 0x3fff, be16LE(bytes, 28) & 0x3fff);
    if (chunk === 'VP8L') {
      if (u8(20) !== 0x2f) return null;
      return ok(1 + (u8(21) | ((u8(22) & 0x3f) << 8)), 1 + ((u8(22) >> 6) | (u8(23) << 2) | ((u8(24) & 0x0f) << 10)));
    }
    if (chunk === 'VP8X') return ok(1 + le24(24), 1 + le24(27));
    return null;
  }
  return null;
}
function be16LE(bytes: Uint8Array, i: number): number {
  return (bytes[i] ?? 0) | ((bytes[i + 1] ?? 0) << 8);
}

/** 舞台上的活動名稱依字數選字級，100 個字也放得進畫面（樣式在 packages/ui 的 .stage-title）。 */
export function titleSize(name: string): 's' | 'm' | 'l' | 'xl' {
  const n = [...name].length;
  return n <= 12 ? 's' : n <= 24 ? 'm' : n <= 50 ? 'l' : 'xl';
}
