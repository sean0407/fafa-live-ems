import { contrast, normalizeHex, readableOn, SHADE_DEFAULT, THEME_PRIMARY, normalizeTheme, type Theme } from './color.js';

// 每種主題的顏色（T02）。這裡是唯一一份：畫面的樣式表只用這裡算出來的 CSS 變數，
// 所以測試量到的對比就是畫面上的對比。主辦的主色不管選什麼，文字的對比都在 4.5 以上。

/** 一般文字看得清楚的最低對比（WCAG AA）。 */
export const MIN_TEXT_CONTRAST = 4.5;
/** 色塊跟底色分得開的最低對比；低於這個就加一條邊線。 */
const MIN_BLOCK_CONTRAST = 1.5;

/** tool：控台、報到站（跟活動主題與主辦主色走）；admin：後台自己的外觀（用主題的預設主色）。 */
export type ThemeMode = 'tool' | 'admin';

/** 放在 bg 上的字：依序試候選色，第一個對比夠的就用；都不夠就用黑或白（一定夠）。 */
function inkOn(bg: string, ...candidates: string[]): string {
  const best = [...candidates].sort((a, b) => contrast(bg, b) - contrast(bg, a))[0];
  return best && contrast(bg, best) >= MIN_TEXT_CONTRAST ? best : readableOn(bg);
}
/** 主色能不能直接當字色放在這些底色上；不行就用 fallback。 */
function textOn(color: string, fallback: string, ...backgrounds: string[]): string {
  return backgrounds.every((bg) => contrast(color, bg) >= MIN_TEXT_CONTRAST) ? color : fallback;
}
const edge = (block: string, on: string, line: string) => (contrast(block, on) < MIN_BLOCK_CONTRAST ? line : 'transparent');

/**
 * 一個主題加上主辦主色，算出畫面用的全部顏色（CSS 變數）。
 *
 * 展示用（舞台、參加者頁）：
 *   --ground 整片的底、--on-ground 底上的字、--mute-ground 底上的次要字；--line 底上的線、--card-line 卡片上的線（撕線、格線）；
 *   --card 內容卡（票券、字卡）、--on-card、--mute-card、--num 卡上的數字、--accent 卡上可以當字色的主色；
 *   --brand 主辦主色、--on-brand 主色上的字、--brand-edge 主色色塊跟底分不開時的邊線、--card-edge 卡片跟底分不開時的邊線。
 * 工具用（控台、報到站、後台）：--bg、--surface、--text、--muted、--border、--field（輸入框與按鈕的框）、
 *   --primary 主要按鈕、--primary-text、--primary-edge、--danger（按鈕底）、--danger-text（錯誤訊息的字）、--warn-text、
 *   --side 側欄與頂列、--on-side、--side-now 目前所在的項目、--on-side-now。
 */
export function themeVars(themeInput: unknown, primary: string | null | undefined, mode: ThemeMode = 'tool'): Record<string, string> {
  const theme = normalizeTheme(themeInput);
  const brand = (mode === 'admin' ? null : normalizeHex(primary)) ?? THEME_PRIMARY[theme];
  if (theme === 'newspaper') {
    const paper = '#f2ede1', sheet = '#fbf9f4', ink = '#17140f', mute = '#5b5448';
    const onBrand = inkOn(brand, ink, '#ffffff');
    return {
      '--ground': paper, '--on-ground': ink, '--mute-ground': mute,
      '--card': sheet, '--on-card': ink, '--mute-card': mute, '--num': ink, '--accent': textOn(brand, ink, sheet, paper),
      '--line': ink, '--card-line': ink, '--brand': brand, '--on-brand': onBrand, '--brand-edge': edge(brand, paper, ink), '--card-edge': ink,
      '--bg': paper, '--surface': sheet, '--text': ink, '--muted': mute, '--border': '#17140f33', '--field': '#17140f',
      '--primary': ink, '--primary-text': paper, '--primary-edge': ink,
      '--danger': '#a3241c', '--danger-text': '#a3241c', '--warn-text': '#7a4f00',
      '--side': paper, '--on-side': ink, '--side-now': ink, '--on-side-now': paper,
    };
  }
  if (theme === 'broadcast' || theme === 'blank') {
    // 空白：沒放背景圖時是主色壓暗的底，字一律用淺色（放了自己的圖也一樣，只往圖上加深色）
    const blank = theme === 'blank';
    const ground = blank ? mixHex(brand, '#0a0c12', 0.2) : '#0d0f13', panel = blank ? mixHex(brand, '#1a1d25', 0.14) : '#191c23', text = '#f4f5f7', mute = blank ? '#c3c8d2' : '#a0a7b4';
    const onBrand = inkOn(brand, ground, '#ffffff');
    const show = {
      '--ground': ground, '--on-ground': text, '--mute-ground': mute,
      '--card': panel, '--on-card': text, '--mute-card': mute, '--num': text, '--accent': textOn(brand, text, panel, ground),
      '--line': blank ? '#5b6272' : '#2c313c', '--card-line': '#2c313c', '--brand': brand, '--on-brand': onBrand, '--brand-edge': edge(brand, ground, text), '--card-edge': 'transparent',
    };
    // 後台是亮的（長時間看表格），控台與報到站是暗的（跟舞台同一個場子）
    if (mode === 'admin') {
      return {
        ...show,
        '--bg': '#f4f5f7', '--surface': '#ffffff', '--text': ground, '--muted': '#5a606b', '--border': '#d5d7dc', '--field': '#0d0f13',
        '--primary': ground, '--primary-text': '#ffffff', '--primary-edge': ground,
        '--danger': '#b3261e', '--danger-text': '#b3261e', '--warn-text': '#7a4f00',
        '--side': ground, '--on-side': text, '--side-now': brand, '--on-side-now': onBrand,
      };
    }
    return {
      ...show,
      '--bg': ground, '--surface': panel, '--text': text, '--muted': mute, '--border': '#3a404d', '--field': '#7a8294',
      '--primary': brand, '--primary-text': onBrand, '--primary-edge': contrast(brand, panel) < 3 ? text : brand,
      '--danger': '#b3261e', '--danger-text': '#ff9a8f', '--warn-text': '#ffcf70',
      '--side': panel, '--on-side': text, '--side-now': text, '--on-side-now': ground,
    };
  }
  if (theme === 'roundtable') {
    // 從上往下看的宴會廳：粉紅地板、主色桌布、白盤子。揭曉與問答時整片換成主色（樣式表把 --ground 指到 --brand）
    const floor = '#f9b9c6', pale = '#fdeef1', white = '#ffffff', ink = '#4a0a16', mute = '#7a3341';
    const onBrand = inkOn(brand, ink, white);
    const admin = mode === 'admin';
    return {
      '--ground': floor, '--on-ground': ink, '--mute-ground': mute,
      '--card': white, '--on-card': ink, '--mute-card': mute, '--num': textOn(brand, ink, white), '--accent': textOn(brand, ink, white),
      '--line': ink, '--card-line': floor, '--brand': brand, '--on-brand': onBrand, '--brand-edge': edge(brand, floor, ink), '--card-edge': edge(white, brand, ink),
      '--bg': admin ? white : pale, '--surface': admin ? pale : white, '--text': ink, '--muted': mute, '--border': floor, '--field': '#b5566a',
      '--primary': brand, '--primary-text': onBrand, '--primary-edge': contrast(brand, pale) < 3 ? ink : brand,
      '--danger': '#b3131e', '--danger-text': '#b3131e', '--warn-text': '#7a4f00',
      '--side': floor, '--on-side': ink, '--side-now': brand, '--on-side-now': onBrand,
    };
  }
  const cream = '#f6efdd', ink = '#1b1a17', red = '#b02a12', mute = '#5f584a', bg = '#f3ecd9', surface = '#fbf8f0';
  const onBrand = inkOn(brand, ink, cream);
  return {
    '--ground': brand, '--on-ground': onBrand, '--mute-ground': onBrand,
    '--card': cream, '--on-card': ink, '--mute-card': mute, '--num': red, '--accent': textOn(brand, ink, cream),
    '--line': onBrand, '--card-line': '#a39b88', '--brand': brand, '--on-brand': onBrand, '--brand-edge': edge(brand, cream, ink), '--card-edge': edge(cream, brand, ink),
    '--bg': bg, '--surface': surface, '--text': ink, '--muted': mute, '--border': '#1b1a1733', '--field': ink,
    '--primary': brand, '--primary-text': onBrand, '--primary-edge': contrast(brand, bg) < 3 ? ink : brand,
    '--danger': '#b02a12', '--danger-text': '#a3241c', '--warn-text': '#7a4f00',
    '--side': brand, '--on-side': onBrand, '--side-now': cream, '--on-side-now': ink,
  };
}

/** 每個主題裡「字放在哪個底上」的組合：測試會把每一組都量過，對比要在 4.5 以上。 */
export function themeTextPairs(themeInput: unknown): [text: string, background: string][] {
  const theme = normalizeTheme(themeInput);
  return [
    ['--on-ground', '--ground'], ['--mute-ground', '--ground'],
    ['--on-card', '--card'], ['--mute-card', '--card'], ['--num', '--card'], ['--accent', '--card'],
    // 號外與轉播的內容有些直接排在底上（沒有卡片），主色當字色時兩種底都要夠；圓桌與摸彩券的主色字只放在卡片（盤子）上
    ...(theme === 'ticket' || theme === 'roundtable' ? [] : [['--accent', '--ground'] as [string, string]]),
    ['--on-brand', '--brand'],
    ['--text', '--bg'], ['--text', '--surface'], ['--muted', '--bg'], ['--muted', '--surface'],
    ['--primary-text', '--primary'], ['--danger-text', '--bg'], ['--danger-text', '--surface'], ['--warn-text', '--surface'], ['--warn-text', '--bg'],
    ['--on-side', '--side'], ['--on-side-now', '--side-now'],
  ];
}

/** 展示用的那幾個變數（舞台畫框、參加者頁）。 */
const SHOW_VARS = ['--ground', '--on-ground', '--mute-ground', '--card', '--on-card', '--mute-card', '--num', '--accent', '--line', '--card-line', '--brand', '--on-brand', '--brand-edge', '--card-edge'] as const;

/** 立體場景裡放在底色上的大標：要跳得出來又看得清楚（大字的對比 3 以上） */
export function popColor(theme: unknown, primary: string | null | undefined): string {
  const v = themeVars(theme, primary, 'tool'), ground = v['--ground']!, name = normalizeTheme(theme);
  const want = name === 'roundtable' ? v['--brand']! : '#ffc928';
  return contrast(want, ground) >= 3 ? want : v['--on-ground']!;
}

/** 兩個 #rrggbb 照比例混起來：t 是前面那個佔多少 */
export const mixHex = (a: string, b: string, t: number): string => `#${[1, 3, 5].map((i) => Math.round(parseInt(a.slice(i, i + 2), 16) * t + parseInt(b.slice(i, i + 2), 16) * (1 - t)).toString(16).padStart(2, '0')).join('')}`;
/** 遮罩拉到最濃時還透出一點 */
const SHADE_MAX = 0.94;
/** LED 牆的字是燈珠（主色、琥珀色）：後面的背景要再暗一點，字才亮得出來 */
const WALL_VEIL = 0.8;
/** 在任何背景圖上（全黑、全白都算）蓋這一層之後，這個字的對比最差是多少 */
export const worstOver = (veil: string, alpha: number, ink: string): number => Math.min(...['#000000', '#ffffff'].map((p) => contrast(mixHex(veil, p, alpha), ink)));
/** 背景圖上的遮罩：顏色跟著底色（字是淺色就往深、字是深色就往淺），濃度至少要讓字在任何圖上都有 4.5 的對比 */
function veilFor(ground: string, ink: string, shade: number, floor = 0): { color: string; alpha: number } {
  const color = mixHex(ground, contrast(ink, '#000000') > contrast(ink, '#ffffff') ? '#000000' : '#ffffff', 0.3);
  const most = SHADE_MAX * 100;
  let least = floor * 100;
  while (least < most && worstOver(color, least / 100, ink) < MIN_TEXT_CONTRAST) least += 1;
  return { color, alpha: Math.ceil(least + (most - least) * (Math.min(100, Math.max(0, shade)) / 100)) / 100 };
}
/** 空白主題的遮罩：就是滑桿的濃度，拉到 0 完全不蓋（主辦自己設計的圖不能被強制蓋掉）；看不清楚時由後台提醒（AC-CUS-11） */
const BLANK_VEIL = '#05060a';
export const blankAlpha = (shade: number): number => Math.round(Math.min(100, Math.max(0, shade)) * SHADE_MAX) / 100;
/** 圖上的一點蓋了遮罩之後，和空白主題的字對比多少 */
export const blankContrast = (pixel: string, shade: number): number => contrast(mixHex(BLANK_VEIL, pixel, blankAlpha(shade)), '#f4f5f7');
/** 要讓這個亮度的底也看得清楚，滑桿最少拉到多少（每格 5） */
export function blankShadeFor(pixel: string): number {
  for (let s = 0; s < 100; s += 5) if (blankContrast(pixel, s) >= MIN_TEXT_CONTRAST) return s;
  return 100;
}
const rgba = (v: { color: string; alpha: number }) => `rgba(${[1, 3, 5].map((i) => parseInt(v.color.slice(i, i + 2), 16)).join(', ')}, ${v.alpha})`;

/**
 * 有背景圖時多出來的顏色（AC-CON-10）：整個畫面透出背景，上面蓋一層半透明的遮罩，字直接放在上面。
 * shade：後台滑桿，0 是剛好看得清楚、100 是幾乎蓋滿。底上的次要字與主色字不夠清楚時改用主要的字色。
 * --veil 是平常的、--veil-brand 是圓桌換成主色桌布時的、--veil-dark 是宴會廳燈暗下來的、--veil-wall 是 LED 牆後面的。
 */
export function photoVars(theme: unknown, primary: string | null | undefined, shade: number, scene = false): Record<string, string> {
  const v = themeVars(theme, primary, 'tool'), ink = v['--on-ground']!;
  const veil = normalizeTheme(theme) === 'blank' ? { color: BLANK_VEIL, alpha: blankAlpha(shade) } : veilFor(v['--ground']!, ink, shade);
  const pop = popColor(theme, primary);
  return {
    '--veil': rgba(veil), '--veil-brand': rgba(veilFor(v['--brand']!, v['--on-brand']!, shade)), '--veil-dark': rgba(veilFor('#14040a', '#fff4ea', shade)), '--veil-wall': rgba(veilFor('#0a0206', '#fff4ea', shade, WALL_VEIL)),
    '--mute-ground': ink, '--line': ink,
    // 空白主題沒有色塊，次要的字也直接放在圖上：和主要的字同色，太亮提醒算的就是這個顏色
    ...(normalizeTheme(theme) === 'blank' ? { '--mute': ink } : {}),
    '--accent': worstOver(veil.color, veil.alpha, v['--accent']!) >= MIN_TEXT_CONTRAST ? v['--accent']! : v['--on-card']!,
    ...(scene ? { '--pop': worstOver(veil.color, veil.alpha, pop) >= 3 ? pop : ink } : {}),
  };
}

/** 宴會廳場內那面大螢幕上的背景圖、遮罩，以及遮罩上看得清楚的字色；沒有背景圖是 null */
export const scenePhoto = (look: { theme: unknown; primary: string; bg: string | null; shade?: number | undefined }): { url: string; veil: string; ink: string } | null => (look.bg ? { url: look.bg, veil: photoVars(look.theme, look.primary, look.shade ?? SHADE_DEFAULT)['--veil-brand']!, ink: themeVars(look.theme, look.primary, 'tool')['--on-brand']! } : null);

/**
 * 畫框與整頁上標示主題的屬性。空白借用轉播的排版（data-theme），再用 data-blank 拿掉圖案、換成字直接放在背景上，
 * 各處的樣式就不用為它再寫一份。
 */
export const themeMark = (theme: unknown): { 'data-theme': string; 'data-blank'?: '' } => (normalizeTheme(theme) === 'blank' ? { 'data-theme': 'broadcast', 'data-blank': '' } : { 'data-theme': normalizeTheme(theme) });
/** 這個畫框是不是「字直接放在背景上」的版面：有背景圖，或空白主題（沒放圖時是主色壓暗的底） */
export const onPhoto = (look: { theme: unknown; bg: string | null }): boolean => look.bg !== null || normalizeTheme(look.theme) === 'blank';

/** 大螢幕畫框上的背景圖與遮罩（直接放進 style）；沒有背景圖就什麼都不加 */
export function photoStyle(look: { theme: unknown; primary: string; bg: string | null; shade?: number | undefined }, scene = false): Record<string, string> {
  if (!look.bg && normalizeTheme(look.theme) === 'blank') return { '--photo': 'none', '--veil': 'transparent' };
  return look.bg ? { ...photoVars(look.theme, look.primary, look.shade ?? SHADE_DEFAULT, scene), '--photo': `url("${look.bg}")`, backgroundImage: `url("${look.bg}")` } : {};
}

/** 只要展示用的顏色（舞台畫框、參加者頁的主視覺）：不動頁面上按鈕、表單那些工具用的顏色。 */
export function showVars(theme: unknown, primary: string | null | undefined): Record<string, string> {
  const all = themeVars(theme, primary, 'tool');
  return Object.fromEntries(SHOW_VARS.map((k) => [k, all[k]!]));
}
