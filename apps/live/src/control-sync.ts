import { controlChainBreak, type ControlRecord } from '@fafa/core';
import { clearControl, controlStart, loadControl } from './control-store';

/** 一次最多送幾筆（伺服器一次最多收 500 筆） */
export const SYNC_BATCH = 200;
/** 一次最多送多少位元組（伺服器的請求上限之內） */
export const SYNC_BYTES = 1_000_000;

export interface SyncState { seq: number; hash: string | null; open: number }
export interface SyncResult {
  /** none：這台沒有離線紀錄。done：伺服器都收到了，這台的已經清掉。kept：讀得到的都送了，但伺服器拿到的不完整或內容對不上，這台的留著等匯出 */
  state: 'none' | 'done' | 'kept';
  /** 這次送出幾筆 */
  sent: number;
  /** 這台原本有幾筆 */
  records: number;
  /** 這場活動還沒決定的對帳有幾筆 */
  open: number;
}

/** 依筆數與位元組切批次 */
export function syncBatches(records: readonly ControlRecord[], max = SYNC_BATCH, bytes = SYNC_BYTES): ControlRecord[][] {
  const out: ControlRecord[][] = [];
  let part: ControlRecord[] = [];
  let size = 0;
  for (const r of records) {
    const n = JSON.stringify(r).length + 1;
    if (part.length > 0 && (part.length >= max || size + n > bytes)) { out.push(part); part = []; size = 0; }
    part.push(r);
    size += n;
  }
  if (part.length > 0) out.push(part);
  return out;
}

/**
 * 回線後把這台控台的離線紀錄補傳到伺服器（AC-OFF-06）。
 * 先問伺服器連續收到第幾筆；伺服器那一筆和這台同一筆對得上，就從那之後接著送，對不上就整份送（伺服器會列進對帳）。
 * 重送不會重複。伺服器確認連續收到這台的最後一筆、這台的紀錄整條接得上，才先重新下載離線資料、再清掉這台的紀錄
 * （不清的話，下次切離線時這些紀錄會和伺服器已經入帳的重複；離線資料比清掉的紀錄舊時，離線操作會被擋住）。
 */
export async function syncControl(eventId: string, post: <T>(path: string, body: unknown) => Promise<T>,
  onProgress: (sent: number, total: number) => void = () => undefined,
  refreshPack: () => Promise<unknown> = async () => undefined): Promise<SyncResult> {
  const loaded = await loadControl(eventId);
  const records: ControlRecord[] = loaded.records;
  if (records.length === 0 && loaded.damaged === 0 && !loaded.cut) return { state: 'none', sent: 0, records: 0, open: 0 };
  let server = await post<SyncState>('offline/synced', {});
  const mine = records.find((r) => r.seq === server.seq);
  // 伺服器那一筆和這台的不一樣（例如資料被換過）：整份送，讓伺服器逐筆比對
  const differs = server.seq > 0 && mine !== undefined && mine.hash !== server.hash;
  const todo = differs ? records : records.filter((r) => r.seq > server.seq);
  let sent = 0;
  // 沒有要送的也送一次空的：伺服器會補做問答分數重算與手機通知（上一次可能沒做完）
  for (const part of todo.length > 0 ? syncBatches(todo) : [[]]) {
    server = await post<SyncState & { added: number }>('offline/upload', { records: part, now: Date.now() });
    sent += part.length;
    if (todo.length > 0) onProgress(sent, todo.length);
  }
  const last = records.at(-1);
  const whole = !!last && !differs && loaded.damaged === 0 && !loaded.cut && controlChainBreak(records, controlStart(loaded.meta)) === -1
    && server.seq === last.seq && server.hash === last.hash;
  if (!whole || !last) return { state: 'kept', sent, records: records.length, open: server.open };
  // 先更新離線資料（裡面帶著伺服器入帳到第幾筆），再清這台的紀錄
  await refreshPack();
  if (await clearControl(eventId, { seq: last.seq, hash: last.hash })) return { state: 'done', sent, records: records.length, open: server.open };
  // 另一個視窗剛好改了紀錄：重讀。已經被那個視窗清掉的也算完成
  const again = await loadControl(eventId);
  if (again.records.length === 0 && again.damaged === 0 && (again.meta?.syncedSeq ?? 0) >= last.seq) {
    return { state: 'done', sent, records: records.length, open: server.open };
  }
  throw new Error('這台的離線紀錄剛剛被另一個視窗更新，正在重新補傳。');
}
