/**
 * 比對員工編號與姓名時用的正規化：全形轉半形、英文轉小寫、去掉所有空白。
 * 只用於比對，不改變存起來的原始文字。
 */
export function normalizeForMatch(input: string): string {
  return input
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/gu, '');
}

/**
 * 有沒有至少一個看得見的字。空白、控制字元、零寬字元、韓文填補字元、空白點字這些看不出來的都不算。
 * 姓名「有沒有填」一律用這個判斷：名單匯入、後台新增、現場新增、離線補傳都一樣。
 */
export function hasVisibleText(input: string): boolean {
  return /[^\p{White_Space}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/u.test(input);
}

/**
 * 歡迎牆遮名：留第一個字和最後一個字，中間換成「○」；兩個字的只留第一個字。
 * 用字元（不是 UTF-16 單位）切，罕見字不會被切成一半。
 */
export function maskName(name: string): string {
  const chars = [...name.trim()];
  // 只有一個字的也遮起來：選了遮名就不會有人的全名出現在大螢幕上
  if (chars.length <= 1) return chars.length ? '○' : '';
  if (chars.length === 2) return `${chars[0]}○`;
  // 中間只有空白或符號（「A B」「王 明」）：遮中間等於沒遮，改成只留第一個字。已經遮過的（王○明）不變
  if (!chars.slice(1, -1).some((ch) => ch === '○' || /[\p{L}\p{N}\p{Co}]/u.test(ch))) return `${chars[0]}○`;
  return `${chars[0]}${'○'.repeat(Math.min(chars.length - 2, 3))}${chars[chars.length - 1]}`;
}
