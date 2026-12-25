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

/** 空白到「~」每個字有多寬（百分之幾個全形字）：量自舞台的黑體與宋體，兩個取寬的；算窄了名字會多一行或跑出格子 */
const WIDTHS = [25, 40, 63, 64, 61, 99, 82, 35, 42, 42, 53, 62, 35, 38, 35, 43, 61, 61, 61, 61, 61, 61, 61, 61, 61, 61, 35, 35, 62, 62, 62, 54, 104, 76, 73, 71, 80, 67, 66, 77, 87, 44, 59, 79, 65, 101, 83, 80, 69, 80, 77, 64, 71, 83, 74, 111, 74, 71, 64, 40, 43, 40, 62, 61, 64, 61, 69, 58, 67, 60, 41, 62, 70, 36, 35, 67, 37, 103, 70, 64, 69, 66, 52, 51, 45, 69, 61, 90, 62, 60, 53, 40, 35, 40, 62];
/** 同上，窄體（FaFa Condensed）：名字後段用的字 */
const NARROW = [25, 25, 34, 52, 49, 98, 58, 16, 33, 31, 42, 44, 23, 32, 23, 41, 54, 38, 51, 51, 52, 50, 53, 43, 52, 53, 26, 27, 39, 44, 39, 48, 94, 54, 57, 55, 57, 44, 43, 57, 60, 29, 34, 55, 43, 70, 55, 58, 55, 58, 58, 51, 44, 58, 52, 70, 51, 49, 43, 33, 41, 32, 47, 36, 30, 45, 49, 46, 49, 46, 31, 49, 50, 26, 26, 49, 26, 74, 49, 47, 49, 49, 37, 41, 34, 49, 41, 60, 43, 44, 38, 36, 26, 37, 47];
/** 一段字佔幾個全形字寬 */
function units(s: string, widths: readonly number[] = WIDTHS): number {
  let n = 0;
  for (const ch of s) { const c = ch.codePointAt(0)!; n += c < 0x20 ? 0 : c < 0x7f ? widths[c - 0x20]! / 100 : c < 0x250 ? 0.76 : 1; }
  return n;
}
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
function linesAt(parts: readonly string[], width: number, widths: readonly number[] = WIDTHS): number {
  let lines = 1;
  let used = 0;
  for (const part of parts) {
    const w = units(part.trimEnd(), widths);
    if (used > 0 && used + w > width) { lines += 1; used = 0; }
    // 一整行都放不下的字才拆開
    if (w > width) { const rows = Math.ceil(w / width - 1e-9); lines += rows - 1; used = w - (rows - 1) * width; } else used += units(part, widths);
  }
  return lines;
}
/**
 * 一頁很多位時：名字排成一行、兩行、三行，各要多寬（全形字數）。
 * 舞台用「格子寬 ÷ 這個數字」算出字最大可以多大，長名字才會換行、縮字，不會只剩前幾個字。
 */
export function nameWraps(name: string, widths: readonly number[] = WIDTHS): [number, number, number] {
  const parts = chunks(name);
  const total = Math.max(1, units(name.trimEnd(), widths));
  const word = Math.min(total, Math.max(1, ...parts.map((x) => units(x.trimEnd(), widths))));
  const need = (lines: number) => {
    let w = Math.max(word, total / lines);
    while (w < total && linesAt(parts, w, widths) > lines) w = Math.round((w + 0.1) * 10) / 10;
    return Math.min(total, w);
  };
  const two = need(2);
  return [total, two, Math.min(two, need(3))].map((n) => Math.ceil(n * 100 - 1e-6) / 100) as [number, number, number];
}

/** 名字的字高下限：畫面高度的 4%（AC-DRW-04）。單位是畫面寬度的 1%；畫面 16:9，4% 高＝2.25 */
export const NAME_MIN = 2.26;
/** 名字後段最小的字：再小在現場看不到，寧可用「…」 */
export const REST_MIN = 0.6;
/** 名單一格裡放名字的地方：寬、高、原本的字級（單位都是畫面寬度的 1%） */
export interface NameCell { w: number; h: number; max: number }
export interface NameFit { /** 名字（開頭）的字級，不小於 NAME_MIN */ size: number; lines: 1 | 2; head: string; /** 放不下的後段，接在開頭下面；全部放得下時是空的 */ rest: string; restSize: number; restLines: 1 | 2; /** 後段最寬可以多寬（右邊留給末三碼、「已作廢」） */ restWidth: number }
/** 一行、兩行佔多高（字級的幾倍），和 stage.css 的行高一致 */
const LINE = 1.14, PAD = 0.08, HEAD_LINE = 1, REST_LINE = 1.08;

/** 開頭：一行放得下幾個字就放幾個。中文隨處可斷、英文不拆字（第一個字就放不下時才拆）；「・」放不下時歸到後段。 */
function splitName(name: string, width: number): [string, string] {
  let head = '';
  for (const part of chunks(name)) {
    if (units((head + part).trimEnd()) <= width) { head += part; continue; }
    const bare = [...part];
    if (bare.length > 1 && STICKY.test(bare.at(-1)!) && units(head + bare.slice(0, -1).join('')) <= width) head += bare.slice(0, -1).join('');
    break;
  }
  if (!head) for (const ch of name) { if (units(head + ch) > width) break; head += ch; }
  // 後段只剩兩三個字寬會很突兀：把開頭的最後一段（一個中文字、一個英文字）也帶下去，開頭還是有六個字寬以上才帶
  const last = chunks(head).at(-1) ?? '', left = name.slice(head.length);
  if (left && units(left.trim()) < 3 && units(head) - units(last) >= 6) head = head.slice(0, -last.length);
  return [head, name.slice(head.length)];
}

/**
 * 一頁很多位時，一個名字怎麼放進格子：
 * 1. 整個名字排一行或兩行，字高都不小於 4% → 照放得下的最大字級。
 * 2. 放不下：開頭（中文至少六個字、英文第一個字）維持 4% 以上，後段用窄的小字接在下面，看得出是誰。
 * beside：名字右邊要留給末三碼、「已作廢」多少；below：分兩段時它們移到後段那一行，要留多少。
 */
export function fitName(name: string, cell: NameCell, beside = 0, below = 0): NameFit {
  const [one, two] = nameWraps(name);
  const room = Math.max(1, cell.w - beside);
  const single = Math.min(cell.max, room / one);
  const double = Math.min(cell.max, room / two, cell.h / (2 * LINE + PAD));
  const min = Math.min(NAME_MIN, cell.max);
  // 一般的名字（六個字寬以內）排得下就排一行，不為了更大的字拆成兩行
  const oneLine = single >= double || (one <= 6 && single >= min);
  if (Math.max(single, double) >= min) return { size: oneLine ? single : double, lines: oneLine ? 1 : 2, head: name, rest: '', restSize: 0, restLines: 1, restWidth: 0 };
  // 中文開頭多的字不要伸到末三碼、「已作廢」上面；六個字一定留著
  const [head, rest] = splitName(name, (below > 0 && units(name[0] ?? '') === 1 ? Math.min(cell.w, Math.max(6.05 * min, cell.w - below)) : cell.w) / min);
  const wraps = nameWraps(rest.trim(), NARROW), under = Math.max(1, cell.w - below), left = Math.max(0, cell.h - min * HEAD_LINE);
  const fits = ([1, 2] as const).map((n) => Math.min(min * 0.8, under / (wraps[n - 1]! * 1.03), left / (n * REST_LINE)));
  const restLines = fits[1]! > fits[0]! * 1.2 ? 2 : 1;
  const restSize = Math.max(REST_MIN, fits[restLines - 1]!);
  const size = Math.max(min, Math.min(cell.max, cell.w / Math.max(1, units(head.trimEnd())), (cell.h - restLines * restSize * REST_LINE) / HEAD_LINE));
  return { size, lines: 1, head, rest, restSize, restLines, restWidth: under };
}

/** 有「・」的名字排兩行時，能不能只在「・」後面換行（「瓦歷斯・／諾幹・淑芬」，不要從名字中間斷開） */
export const breaksAtDot = (name: string, width: number): boolean => /・./.test(name) && linesAt(name.split(/(?<=・)/), width) <= 2;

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
