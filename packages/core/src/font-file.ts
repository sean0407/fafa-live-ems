/** 公司字型（AC-CUS-04）：一場活動一套，最大 10 MB。只收單一字型檔；字型集（TTC）一個檔有好幾套，不知道要用哪一套。 */
export const FONT_FILE_MAX_BYTES = 10 * 1024 * 1024;
export const FONT_NAME_MAX = 60;
/** 舞台讀字型時一次拿多大一段：整個檔一次讀，伺服器的記憶體會不夠 */
export const FONT_PART_BYTES = 2 * 1024 * 1024;

export type FontFileType = 'font/woff2' | 'font/ttf' | 'font/otf';
export type FontProblem = 'empty' | 'large' | 'collection' | 'kind' | 'broken';
export const FONT_PROBLEMS: Record<FontProblem, string> = {
  empty: '沒有收到字型檔，請重新選擇。',
  large: '字型檔太大了（上限 10 MB），請換成 WOFF2，或向字型廠商要精簡過的版本。',
  collection: '這是字型集（TTC），裡面有好幾套字型。請換成單一字型的 TTF、OTF 或 WOFF2。',
  kind: '這不是字型檔，只能上傳 WOFF2、TTF 或 OTF，請換一個。',
  broken: '這個字型檔壞掉或不完整，請重新下載後再上傳。',
};

/** 看檔頭與目錄判斷是不是完整的字型檔。真的畫不畫得出來，上傳前由瀏覽器自己載一次確認。 */
export function readFontFile(b: Uint8Array): { type: FontFileType } | { problem: FontProblem } {
  if (b.length === 0) return { problem: 'empty' };
  if (b.length > FONT_FILE_MAX_BYTES) return { problem: 'large' };
  if (b.length < 12) return { problem: 'kind' };
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const head = v.getUint32(0);
  if (head === 0x74746366) return { problem: 'collection' }; // ttcf
  if (head === 0x774f4632) { // wOF2：檔頭寫的長度要和實際一樣
    if (b.length < 48 || v.getUint32(8) !== b.length || v.getUint16(12) === 0) return { problem: 'broken' };
    return v.getUint32(4) === 0x74746366 ? { problem: 'collection' } : { type: 'font/woff2' };
  }
  const otf = head === 0x4f54544f; // OTTO
  if (!otf && head !== 0x00010000 && head !== 0x74727565) return { problem: 'kind' };
  const n = v.getUint16(4);
  if (n === 0 || n > 200 || 12 + n * 16 > b.length) return { problem: 'broken' };
  const tables = new Set<string>();
  for (let i = 0; i < n; i++) {
    const at = 12 + i * 16;
    // 每一塊都要在檔案範圍內：下載到一半的檔會在這裡露餡
    if (v.getUint32(at + 8) + v.getUint32(at + 12) > b.length) return { problem: 'broken' };
    tables.add(String.fromCharCode(b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!));
  }
  if (!['cmap', 'head', 'hhea', 'hmtx', 'maxp'].every((t) => tables.has(t)) || !['glyf', 'CFF ', 'CFF2'].some((t) => tables.has(t))) return { problem: 'broken' };
  return { type: otf ? 'font/otf' : 'font/ttf' };
}

/** 給人看的字型名稱：檔名去掉副檔名與不能顯示的字元。 */
export function fontName(file: string): string {
  const clean = file.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, ' ').replace(/\.(woff2|ttf|otf)$/i, '').replace(/\s+/g, ' ').trim();
  return [...clean].slice(0, FONT_NAME_MAX).join('').trim() || '公司字型';
}
