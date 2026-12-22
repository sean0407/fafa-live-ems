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
