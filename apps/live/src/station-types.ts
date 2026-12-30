import { normalizeForMatch, type Category } from '@fafa/core';

/** 報到站畫面上的一個人。離線時名單只有必要欄位：沒有備註與身分類別。 */
export interface Attendee { id: string; name: string; employeeNo: string | null; department: string | null; table: string | null; /** 座位號 */ seat?: string | null; diet: string | null; note?: string | null; category?: Category; source?: string }
export type ResultKind = 'ok' | 'duplicate' | 'not_found' | 'not_open' | 'cancelled' | 'error' | 'pending' | 'same_name';
export interface Result {
  kind: ResultKind; attendee?: Attendee; at?: string; station?: string | null; message?: string; link?: string;
  /** 這一筆記在這台裝置上，還沒上傳 */
  offline?: boolean;
  /** same_name：名單上同名的那幾位（還沒新增任何人） */
  rows?: SearchRow[]; more?: boolean;
}
/** addedAt：現場新增的時間（名單上原本就有的人沒有） */
export interface SearchRow extends Attendee { checkedInAt: string | null; addedAt?: string }

const clock = (iso: string, seconds: boolean) =>
  new Date(iso).toLocaleTimeString('zh-TW', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}), hour12: false });
/**
 * 同名的現場新增常常部門、桌次都空白：加上「現場新增 18:32」才分得出是哪一位。同一分鐘新增的寫到秒。
 * 沒有同名的不用寫；always 是同名清單用的（那裡每一位都和要新增的人同名）。回傳 參加者編號 → 要多寫的字。
 */
export function walkInLabels(rows: readonly SearchRow[], always = false): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of rows) {
    if (!r.addedAt) continue;
    const twins = rows.filter((o) => o !== r && normalizeForMatch(o.name) === normalizeForMatch(r.name));
    if (twins.length === 0 && !always) continue;
    const short = clock(r.addedAt, false);
    out.set(r.id, `現場新增 ${twins.some((o) => o.addedAt && clock(o.addedAt, false) === short) ? clock(r.addedAt, true) : short}`);
  }
  return out;
}
