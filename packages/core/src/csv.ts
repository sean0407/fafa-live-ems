/**
 * 匯出 CSV：Excel 直接打開不亂碼（開頭加 BOM）、欄位內容不會被當成公式執行。
 */

/**
 * 以 = + - @ 或 Tab、換行開頭的內容，Excel 會當成公式；前面加單引號讓它變成純文字。
 * 程式算出來的數字（例如負的加減分）不是使用者打的字，照原樣輸出，Excel 才會當成數字。
 */
export function csvCell(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r\n]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(header: string[], rows: unknown[][]): string {
  const lines = [header, ...rows].map((r) => r.map(csvCell).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
