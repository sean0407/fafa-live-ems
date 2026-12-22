import type { Category } from '@fafa/core';

/** 報到站畫面上的一個人。離線時名單只有必要欄位：沒有備註與身分類別。 */
export interface Attendee { id: string; name: string; employeeNo: string | null; department: string | null; table: string | null; diet: string | null; note?: string | null; category?: Category; source?: string }
export type ResultKind = 'ok' | 'duplicate' | 'not_found' | 'not_open' | 'cancelled' | 'error' | 'pending';
export interface Result {
  kind: ResultKind; attendee?: Attendee; at?: string; station?: string | null; message?: string; link?: string;
  /** 這一筆記在這台裝置上，還沒上傳 */
  offline?: boolean;
}
export interface SearchRow extends Attendee { checkedInAt: string | null }
