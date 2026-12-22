import { CONTROL_CHAIN_START, parseControlRecord, type ControlRecord } from '@fafa/core';

/**
 * 控台的離線紀錄（AC-OFF-05、10）：離線時的每個動作一筆（開始抽獎、揭曉、取消、作廢、加碼、領獎、舞台問答），
 * 一筆接一筆存在這個瀏覽器的 IndexedDB。瀏覽器當掉重開，紀錄都還在，畫面照紀錄重算。
 *
 * 和離線資料（名單）分開存：名單在失去主控時會清掉，這些還沒補傳的結果不能跟著不見。
 * 回線後補傳、補傳完清除在 T17；在那之前只有過了保存期限（活動日後 30 天）才清。
 */
const DB = 'fafa-control';
const RECORDS = 'records';
const META = 'meta';
/** 活動日過後多久清掉還留在這台的紀錄（含得獎者姓名） */
export const CONTROL_KEEP_MS = 30 * 24 * 3_600_000;

export interface ControlMeta {
  eventId: string;
  /** 這串紀錄用的裝置代號（第一筆寫入時定下來，之後不變；不是裝置編號本身） */
  device: string;
  code: string;
  /** 活動日（YYYY-MM-DD）；沒有設定是 null */
  date: string | null;
  /** 已經匯出備份到第幾筆 */
  backedUp: number;
  backedUpAt: string | null;
  /** 最後一筆的序號與雜湊（和那一筆在同一筆交易裡寫）：紀錄尾端不見了對得出來 */
  lastSeq?: number;
  lastHash?: string;
  /** 伺服器已經收到、這台已經清掉的最後一筆：之後的紀錄從這裡接著編號（不然序號會和伺服器上的重複） */
  syncedSeq?: number;
  syncedHash?: string;
}
/** 這台的紀錄從哪裡接著：補傳過就是伺服器收到的最後一筆，沒有就是開頭。 */
export const controlStart = (meta: ControlMeta | null): { seq: number; hash: string } =>
  meta?.syncedSeq ? { seq: meta.syncedSeq, hash: meta.syncedHash ?? CONTROL_CHAIN_START } : { seq: 0, hash: CONTROL_CHAIN_START };
type Row = ControlRecord & { eventId: string };

/** 別的視窗剛寫了一筆：這台看到的不是最新的，要重讀再決定。 */
export class ControlStaleError extends Error { constructor() { super('紀錄剛剛被另一個視窗更新，請再按一次。'); } }

let shared: Promise<IDBDatabase> | null = null;
function open(): Promise<IDBDatabase> {
  shared ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(RECORDS, { keyPath: ['eventId', 'seq'] });
      req.result.createObjectStore(META, { keyPath: 'eventId' });
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => { shared = null; };
      db.onversionchange = () => { shared = null; db.close(); };
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error('這個瀏覽器不能存離線紀錄。'));
  });
  shared.catch(() => { shared = null; });
  return shared;
}

const range = (eventId: string) => IDBKeyRange.bound([eventId, 0], [eventId, Number.MAX_SAFE_INTEGER]);

async function tx<T>(mode: IDBTransactionMode, work: (t: IDBTransaction, done: (v: T) => void, fail: (e: unknown) => void) => void): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const t = db.transaction([RECORDS, META], mode);
      let out: T | undefined;
      let error: unknown = null;
      work(t, (v) => { out = v; }, (e) => { error = e; try { t.abort(); } catch { /* 已經結束 */ } });
      t.oncomplete = () => resolve(out as T);
      t.onerror = t.onabort = () => reject(error ?? t.error ?? new Error('離線紀錄沒有存成功。'));
    });
  } catch (e) {
    if ((e as { name?: string }).name === 'InvalidStateError') shared = null;
    throw e;
  }
}

export interface ControlLoad {
  records: ControlRecord[];
  meta: ControlMeta | null;
  /** 格式不對、讀不進來的有幾筆 */
  damaged: number;
  /** 尾端少了（最後一筆和記下來的對不上，或已經備份過的那幾筆不見了） */
  cut: boolean;
  /** 資料庫裡原本的每一列（壞掉的也在）：紀錄有問題時整份匯出，交給人處理 */
  raw: unknown[];
}

/** 這場活動在這台的全部紀錄（照序號）。格式不對的不放進 records（畫面會顯示紀錄不連續）。 */
export async function loadControl(eventId: string): Promise<ControlLoad> {
  return tx('readonly', (t, done) => {
    let rows: Row[] = [];
    let meta: ControlMeta | null = null;
    const all = t.objectStore(RECORDS).getAll(range(eventId)) as IDBRequest<Row[]>;
    all.onsuccess = () => { rows = all.result; finish(); };
    const m = t.objectStore(META).get(eventId) as IDBRequest<ControlMeta | undefined>;
    m.onsuccess = () => { meta = m.result ?? null; finish(); };
    let pending = 2;
    const finish = () => {
      pending -= 1;
      if (pending > 0) return;
      const records: ControlRecord[] = [];
      let damaged = 0;
      for (const row of rows) { const r = parseControlRecord(row); if (r) records.push(r); else damaged += 1; }
      const m = meta as ControlMeta | null;
      const start = controlStart(m);
      const last = records.at(-1) ?? (start.seq > 0 ? start : undefined);
      const cut = m !== null && ((m.lastSeq !== undefined && (m.lastSeq !== (last?.seq ?? 0) || (m.lastHash ?? '') !== (last?.hash ?? '')))
        || m.backedUp > (last?.seq ?? 0) || (records.length > 0 && records[0]!.seq !== start.seq + 1));
      done({ records, meta: m, damaged, cut, raw: rows.map(({ eventId: _e, ...r }) => r) });
    };
  });
}

/**
 * 接一筆在最後面。expect 是呼叫的人看到的最後一筆序號：別的視窗已經多寫了就不寫（ControlStaleError），
 * 所以兩個視窗同時操作也不會各自接出兩條。make 拿到新的序號與前一筆的雜湊，回傳要存的那一筆。
 */
export async function appendControl(eventId: string, expect: number, info: Pick<ControlMeta, 'device' | 'code' | 'date'>,
  make: (seq: number, prev: string, device: string) => ControlRecord): Promise<ControlRecord> {
  return tx('readwrite', (t, done, fail) => {
    const records = t.objectStore(RECORDS);
    const metas = t.objectStore(META);
    const m = metas.get(eventId) as IDBRequest<ControlMeta | undefined>;
    m.onsuccess = () => {
      const meta = m.result ?? { eventId, device: info.device, code: info.code, date: info.date, backedUp: 0, backedUpAt: null };
      const last = records.openCursor(range(eventId), 'prev') as IDBRequest<IDBCursorWithValue | null>;
      last.onsuccess = () => {
        const row = last.result?.value as Row | undefined;
        const start = controlStart(meta);
        if ((row?.seq ?? start.seq) !== expect) { fail(new ControlStaleError()); return; }
        try {
          const made = make(expect + 1, row?.hash ?? start.hash, meta.device);
          records.add({ ...made, eventId });
          metas.put({ ...meta, code: info.code, date: info.date, lastSeq: made.seq, lastHash: made.hash });
          done(made);
        } catch (e) { fail(e); }
      };
    };
  });
}

/** 記下已經匯出備份到第幾筆（只往前，不往回）。 */
export async function markBackedUp(eventId: string, seq: number, at: string): Promise<void> {
  await tx<void>('readwrite', (t, done) => {
    const metas = t.objectStore(META);
    const m = metas.get(eventId) as IDBRequest<ControlMeta | undefined>;
    m.onsuccess = () => {
      const meta = m.result;
      if (meta && seq > meta.backedUp) metas.put({ ...meta, backedUp: seq, backedUpAt: at });
      done();
    };
  });
}

/**
 * 伺服器都收到之後清掉這台的紀錄。只有「這台最後一筆」和伺服器收到的最後一筆一樣才清：
 * 中間又寫了新的（另一個視窗）就不清，回傳 false。
 */
export async function clearControl(eventId: string, last: { seq: number; hash: string }): Promise<boolean> {
  return tx<boolean>('readwrite', (t, done) => {
    const metas = t.objectStore(META);
    const records = t.objectStore(RECORDS);
    const tail = records.openCursor(range(eventId), 'prev') as IDBRequest<IDBCursorWithValue | null>;
    tail.onsuccess = () => {
      const row = tail.result?.value as { seq?: number; hash?: string } | undefined;
      if (!row || row.seq !== last.seq || row.hash !== last.hash) { done(false); return; }
      const m = metas.get(eventId) as IDBRequest<ControlMeta | undefined>;
      m.onsuccess = () => {
        // 沒有這台的基本資料（記不住「伺服器收到第幾筆」）：清掉的話之後的編號會接錯，不清
        if (!m.result) { done(false); return; }
        records.delete(range(eventId));
        // 留下「伺服器收到第幾筆」：之後離線的紀錄接著編號
        metas.put({ ...m.result, syncedSeq: last.seq, syncedHash: last.hash, lastSeq: last.seq, lastHash: last.hash, backedUp: Math.max(m.result.backedUp, last.seq) });
        done(true);
      };
    };
  });
}

/** 過了保存期限的紀錄清掉（沒有活動日的不清）。回傳清掉了哪幾場。 */
export async function sweepControl(now = Date.now()): Promise<string[]> {
  return tx('readwrite', (t, done) => {
    const metas = t.objectStore(META);
    const all = metas.getAll() as IDBRequest<ControlMeta[]>;
    all.onsuccess = () => {
      const gone: string[] = [];
      for (const meta of all.result) {
        const day = meta.date ? Date.parse(`${meta.date}T23:59:59`) : Number.NaN;
        if (Number.isNaN(day) || now <= day + CONTROL_KEEP_MS) continue;
        t.objectStore(RECORDS).delete(range(meta.eventId));
        metas.delete(meta.eventId);
        gone.push(meta.eventId);
      }
      done(gone);
    };
  });
}
