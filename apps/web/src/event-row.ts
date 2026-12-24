// 活動列表與平台後台也要用的：放在活動頁外面，打開列表時不必先下載整個活動頁
export interface EventRow {
  id: string; code: string; name: string; event_date: string; starts_at: string | null; status: string; trial: boolean; shard_count: number | null;
  /** 這場活動是彩排用的分身時，正式活動的編號 */
  rehearsal_of?: string | null;
  /** 試用活動沒開通會整場刪除的時間 */
  trial_delete_at?: string | null;
  /** 系統放的示範活動（尾牙test） */
  demo?: boolean;
  /** 名單等個資已經刪除 */
  purged?: boolean;
  /** 已開通，還可以免費改期一次 */
  can_reschedule?: boolean;
  /** 付款時的活動日：改到比它晚才算改期 */
  paid_date?: string | null;
}

export const STATUS_LABELS: Record<string, string> = { draft: '準備中', checkin_open: '已開放報到', live: '進行中', ended: '已結束', readonly: '已結束（只能查看）' };
