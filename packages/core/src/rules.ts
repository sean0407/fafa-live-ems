/**
 * 舞台「抽獎規則」畫面的文字（AC-DRW-13）。
 * 沒有自訂時依獎項設定自動產生：要不要在場、能不能重複中獎、怎麼領獎。主辦可以改成自己的文字。
 */

/** 自訂文字的上限：舞台一頁放得下（幾行、每行不太長）。 */
export const DRAW_RULES_MAX_LINES = 8;
export const DRAW_RULES_MAX_CHARS = 300;

/** 產生規則要用到的獎項設定（只看後台設定的一般獎項；加碼、指定頒獎、問答名次不算）。 */
export interface RulePrize { name: string; here: boolean; once: boolean }

/** 主辦自訂的領獎說明最多幾個字（單行）：規則的一條、手機上兌獎 QR 下面都放得下。 */
export const CLAIM_NOTE_MAX = 80;
/** 沒有自訂領獎說明時，規則最後一條用這一句。 */
export const CLAIM_RULE = '中獎的人手機會收到通知。請到領獎處出示手機上的領獎 QR；沒帶手機，報上姓名也可以領。';

/**
 * 主辦自訂的領獎說明整理成一行：連續的空白併成一個、去掉頭尾空白。
 * 不合格（太長、含控制字元或換行、不是文字）回 undefined；空的回 null（表示用固定的那一句）。
 */
export function normalizeClaimNote(raw: unknown): string | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== 'string' || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(raw)) return undefined;
  const text = raw.replace(/\s+/g, ' ').trim();
  if (text === '') return null;
  return [...text].length > CLAIM_NOTE_MAX ? undefined : text;
}

/** 獎項名稱太長只留前面（規則是一句話，不是獎項清單）。 */
const short = (name: string): string => { const c = [...name.trim()]; return c.length > 10 ? `${c.slice(0, 9).join('')}…` : c.join(''); };
/** 「頭獎」「二獎」「三獎」；太多個只列前三個再說共幾個。 */
const names = (list: RulePrize[]): string => {
  const shown = list.slice(0, 3).map((p) => `「${short(p.name)}」`).join('');
  return list.length > 3 ? `${shown}等 ${list.length} 個獎項` : shown;
};

/** claim：主辦自訂的領獎說明；沒有就用固定的那一句。 */
export function autoDrawRules(prizes: readonly RulePrize[], claim: string | null = null): string[] {
  const lines: string[] = [];
  if (prizes.length > 0) {
    const here = prizes.filter((p) => p.here);
    if (here.length === prizes.length) lines.push('要報到、人在現場才抽得到。');
    else if (here.length === 0) lines.push('不在現場也可能中獎。');
    else lines.push(`${names(here)}要報到、人在現場才抽得到；其他獎項不在現場也可能中獎。`);
    const once = prizes.filter((p) => p.once);
    if (once.length === prizes.length) lines.push('每人最多中一個獎。');
    else if (once.length === 0) lines.push('中過獎的人還可以再中其他獎。');
    else lines.push(`抽${names(once)}時，已經中過獎的人不會再被抽到。`);
  }
  lines.push(normalizeClaimNote(claim) ?? CLAIM_RULE);
  return lines;
}

/**
 * 主辦自訂的文字整理成一行一行：去掉頭尾空白與空行。
 * 不合格（太長、太多行、不是文字）回 undefined；空的回 null（表示用自動產生的）。
 */
export function normalizeDrawRules(raw: unknown): string | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== 'string') return undefined;
  // 控制字元（換行以外）一律不收：舞台上看不見，還可能把畫面弄亂
  if (/[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]/.test(raw)) return undefined;
  const lines = raw.split(/\r?\n|\r/).map((l) => l.trim()).filter((l) => l.length > 0);
  if (lines.length === 0) return null;
  if (lines.length > DRAW_RULES_MAX_LINES || [...lines.join('')].length > DRAW_RULES_MAX_CHARS) return undefined;
  return lines.join('\n');
}

/** 舞台要顯示的規則：有自訂就用自訂的，沒有就自動產生（最後一條是領獎說明）。 */
export function drawRulesLines(prizes: readonly RulePrize[], custom: string | null | undefined, claim: string | null = null): string[] {
  const own = normalizeDrawRules(custom ?? null);
  return own ? own.split('\n') : autoDrawRules(prizes, claim);
}
