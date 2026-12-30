/**
 * 大螢幕外觀自訂（AC-CUS）：主辦自己改的標題文字。
 * 掃碼說明、倒數、按鈕上的字不開放：改錯會影響報到和作答。
 */
export const STAGE_TEXTS = {
  title: { label: '待機的大標題', max: 40, was: '活動名稱' },
  sub: { label: '待機的小標', max: 16, was: '活動即將開始' },
  welcome: { label: '歡迎牆標題', max: 16, was: '歡迎光臨' },
  rules: { label: '抽獎規則標題', max: 16, was: '抽獎規則' },
  winners: { label: '得獎者總覽標題', max: 16, was: '得獎者總覽' },
  cheer: { label: '中獎恭喜句', max: 18, was: '恭喜 {人數} 位得獎者' },
} as const;
export type StageTextKey = keyof typeof STAGE_TEXTS;
export const STAGE_TEXT_KEYS = Object.keys(STAGE_TEXTS) as StageTextKey[];
/** 沒寫的那幾項用預設 */
export type StageTexts = Partial<Record<StageTextKey, string>>;
/** 恭喜句裡代表人數的記號 */
export const CHEER_COUNT = '{人數}';

/** 一處文字：null 是用預設；undefined 是不合格（太長、有控制字元、不是文字） */
export function normalizeStageText(key: StageTextKey, raw: unknown): string | null | undefined {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string' || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(raw)) return undefined;
  const text = raw.replace(/\s+/g, ' ').trim();
  if (text === '') return null;
  return [...text].length > STAGE_TEXTS[key].max ? undefined : text;
}
/** 整份：有一項不合格、或有不認得的項目就回 undefined（給伺服器收資料用） */
export function parseStageTexts(raw: unknown): StageTexts | undefined {
  if (raw === null) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: StageTexts = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = STAGE_TEXT_KEYS.find((x) => x === k);
    const text = key && normalizeStageText(key, v);
    if (!key || text === undefined) return undefined;
    if (text !== null) out[key] = text;
  }
  return out;
}
/** 從存著的資料讀：壞掉的那一項用預設，其他照用 */
export function readStageTexts(raw: unknown): StageTexts {
  const from = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const out: StageTexts = {};
  for (const key of STAGE_TEXT_KEYS) { const text = Object.hasOwn(from, key) ? normalizeStageText(key, from[key]) : null; if (text) out[key] = text; }
  return out;
}
/** 恭喜句拆成幾段：null 的位置放人數。沒寫 {人數} 就只有一段文字 */
export const cheerParts = (text: string | undefined): (string | null)[] =>
  (text ?? STAGE_TEXTS.cheer.was).split(CHEER_COUNT).flatMap((s, i) => (i ? [null, s] : [s])).filter((s) => s !== '');

/** 大螢幕大字可以選的字體（AC-CUS-03）；沒選就照主題。檔案在 theme-apply.ts 的 STAGE_FONT_URLS */
export const STAGE_FONTS = {
  sans: { label: '黑體', family: 'FaFa Sans' },
  serif: { label: '明體', family: 'FaFa Serif' },
  round: { label: '圓體', family: 'FaFa Round' },
  kai: { label: '楷體', family: 'FaFa Kai' },
  hand: { label: '手寫', family: 'FaFa Hand' },
  poster: { label: '粗標題', family: 'FaFa Poster' },
} as const;
/** 內建的六種 */
export type BuiltInFont = keyof typeof STAGE_FONTS;
/** own 是主辦上傳的公司字型（AC-CUS-04） */
export type StageFont = BuiltInFont | 'own';
export const OWN_FONT_FAMILY = 'FaFa Own';
export const STAGE_FONT_KEYS = Object.keys(STAGE_FONTS) as BuiltInFont[];
/** 認不得的當成沒選 */
export const normalizeStageFont = (v: unknown): StageFont | null => (v === 'own' ? v : STAGE_FONT_KEYS.find((k) => k === v) ?? null);
/** 給畫布用的字體清單：字型沒有的字由系統的黑體補 */
export const stageFontStack = (font: StageFont | null, /** 公司字型載好了沒：還沒就先用系統黑體 */ ready = true): string | null => {
  if (!font) return null;
  const own = font === 'own' ? (ready ? OWN_FONT_FAMILY : null) : STAGE_FONTS[font].family;
  return `${own ? `"${own}", ` : ''}"PingFang TC", "Noto Sans TC", "Microsoft JhengHei", sans-serif`;
};
