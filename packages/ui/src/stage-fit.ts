// 舞台上「字要放多大、排幾欄」的判斷。只算數字，不碰畫面，方便單獨測。

/** 一頁超過這個人數，票根收成上面一行、名字改密排（4 欄；超過 20 位 5 欄）。 */
export const WIDE_OVER = 10;

/** 名單排幾欄：5 位以內一欄、10 位以內兩欄、20 位以內四欄，再多五欄（一頁最多 50 位）。 */
export const columns = (n: number): 1 | 2 | 4 | 5 => (n <= 5 ? 1 : n <= 10 ? 2 : n <= 20 ? 4 : 5);

/**
 * 名字有幾個全形字寬（英數算 0.72 個：粗體英文比半個字寬）。
 * 只抽一位時用來決定字可以放多大；最少當三個字，兩個字的姓名不會大到頂到邊。
 */
export function nameUnits(name: string): number {
  let n = 0;
  for (const ch of name) n += /[\u0000-\u00ff]/.test(ch) ? 0.72 : 1;
  return Math.max(3, Math.round(n * 10) / 10);
}

/** 一個字佔幾個全形字寬。寧可算寬一點：算窄了，名字會比算好的多一行 */
const glyph = (ch: string): number => (/[WMmw@%]/.test(ch) ? 1 : /[A-Z0-9&]/.test(ch) ? 0.76 : /[\s.,'’:;!|()·-]/.test(ch) ? 0.42 : ch.charCodeAt(0) < 0x250 ? 0.64 : 1);
const units = (s: string): number => [...s].reduce((n, ch) => n + glyph(ch), 0);
/** 不能排在行首的標點：跟著前一個字 */
const STICKY = /^[・·，、。．：；！？）」』】》〉…]$/;

/** 換行時不會拆開的一段一段：英文一個字一段（連字號後面可以換行）、中文一個字一段。 */
function chunks(name: string): string[] {
  const out: string[] = [];
  for (const part of name.match(/[\u0021-\u024f]+?(?:-(?=.)|(?![\u0021-\u024f]))|\s+|./gsu) ?? []) {
    if (out.length > 0 && (STICKY.test(part) || /^\s+$/.test(part))) out[out.length - 1] += part;
    else out.push(part);
  }
  return out;
}
function linesAt(parts: readonly string[], width: number): number {
  let lines = 1;
  let used = 0;
  for (const part of parts) {
    const w = units(part.trimEnd());
    if (used > 0 && used + w > width) { lines += 1; used = 0; }
    // 一整行都放不下的字才拆開
    if (w > width) { const rows = Math.ceil(w / width - 1e-9); lines += rows - 1; used = w - (rows - 1) * width; } else used += units(part);
  }
  return lines;
}
/**
 * 一頁很多位時：名字排成一行、兩行、三行，各要多寬（全形字數）。
 * 舞台用「格子寬 ÷ 這個數字」算出字最大可以多大，長名字才會換行、縮字，不會只剩前幾個字。
 */
export function nameWraps(name: string): [number, number, number] {
  const parts = chunks(name);
  const total = Math.max(1, units(name.trimEnd()));
  const word = Math.min(total, Math.max(1, ...parts.map((x) => units(x.trimEnd()))));
  const need = (lines: number) => {
    let w = Math.max(word, total / lines);
    while (w < total && linesAt(parts, w) > lines) w = Math.round((w + 0.1) * 10) / 10;
    return Math.min(total, w);
  };
  const two = need(2);
  return [total, two, Math.min(two, need(3))].map((n) => Math.ceil(n * 100 - 1e-6) / 100) as [number, number, number];
}

/** 只有兩行高的格子裡，照字換行排不下的長名字（兩行各超過這麼寬）改成排滿一行就換：英文字會從中間斷開，但整個名字都在。 */
export function tightWrap(name: string, over = 11): number | null {
  const [total, two] = nameWraps(name);
  return two > over ? Math.ceil((total / 2 + 0.5) * 100) / 100 : null;
}

/** 一格最多幾行。五欄排到八列以上時一格只有兩行高。 */
export const nameLines = (cols: number, rows: number): 2 | 3 => (cols === 4 || (cols === 5 && rows <= 7) ? 3 : 2);

/** 四欄時，名字超過這麼寬就會排成兩行以上：部門整個不放，位置讓給名字。 */
export const DEPT_UNDER = 7;

/** 選項文字多長要縮字：超過 7 個字縮一級，超過 22 個字再縮一級（選項最多 40 個字）。 */
export const optionLong = (text: string): '' | '2' | undefined => (text.length > 22 ? '2' : text.length > 7 ? '' : undefined);

/** 只抽一位時，名字超過這麼寬（全形字數）就排成兩行：一行放不下大字，兩行的字比較大。 */
export const HERO_TWO_LINES_OVER = 8;

/** 加碼、指定頒獎的提供者超過這麼多字就縮字（上限 60 個字，縮字後三行放得完）。 */
export const PROVIDER_LONG_OVER = 18;

/** 伺服器忙（429、5xx）時隔多久再問主視覺：照它說的秒數，沒說就 5 秒；每次加倍，最多一分鐘；再加一點隨機，全場不會同時問。 */
export function lookRetryMs(attempt: number, retryAfterSeconds: number, random: number): number {
  const base = Math.min(60_000, Math.max(5_000, retryAfterSeconds * 1000) * 2 ** Math.min(attempt, 6));
  return Math.round(base * (1 + random * 0.3));
}
