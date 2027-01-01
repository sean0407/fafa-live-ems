import { CHAIN_START, chainRecord, hereKey, stationHere, type StationRecord, type StationRecordBody } from '@fafa/core';
import type { PublicLook } from '@fafa/core/color';
import type { SeatMap } from '@fafa/core/seats';
import { localExpired } from './offline-store';

/**
 * 報到站存在這台裝置上的資料（AC-OFF-03）：最小的名單、這台在沒有網路時記的報到紀錄。
 * 都在瀏覽器的 IndexedDB 裡，沒有加密（PIN 只擋畫面）。活動日過了、連結被停用、或按「清除」就刪掉；
 * 前兩種如果還有沒上傳的紀錄，只留那幾筆（最多 7 天），名單一樣馬上刪。
 *
 * 三個存放區：
 *   packs：每場活動一份名單與伺服器最後回報的報到狀態。
 *   log：這台記的每一筆動作（報到、取消、現場新增），一筆接一筆，上傳過的標記起來。
 *   meta：這台裝置的編號、紀錄寫到第幾筆、同步碼產生到第幾次。清除名單時這個留著（不含個資）：
 *         之後的紀錄接著原本的序號寫，伺服器才看得出中間少了哪一段。
 */
export interface StationRow {
  /** 參加者編號 */
  i: string;
  /** 短編號 */
  s: number;
  n: string;
  e: string | null;
  d: string | null;
  t: string | null;
  /** 座位號；沒填就沒有 */
  q?: string;
  /** 葷素 */
  f: string | null;
  /** 個人碼簽章的雜湊（掃到 QR 時比對） */
  h: string;
  /** 現場新增的時間（epoch 秒）；名單上原本就有的人沒有 */
  a?: number;
}

export interface StationPack {
  v: number;
  at: string;
  event: { id: string; code: string; name: string; date: string; status: string; opensAt: string | null; rosterVersion: number; codeFloor: number; /** 第幾輪；舊的資料包沒有 */ round?: number };
  station: { id: string; label: string };
  look: PublicLook;
  syncKey: string;
  roster: StationRow[];
  /** 座位圖；主辦還沒開給賓客看、或是舊的資料包就沒有 */
  seats?: SeatMap | null;
  /** [短編號, 報到時間（epoch 秒）] */
  here: [number, number][];
}

export interface StationLocal {
  code: string;
  pack: StationPack;
  /** 名單存好的時間 */
  savedAt: number;
  /** 報到狀態最後更新的時間 */
  hereAt: number;
  /** 伺服器時間減掉這台的時間（毫秒），和對時的時間。沒對過是 null */
  clock: { offset: number; at: number } | null;
  /** 這台上次連線時活動還沒開放報到，工作人員確認「主辦已經開放了」 */
  opened?: boolean;
  /**
   * 「誰已報到」每改一次加一。問伺服器之前先記下這個號碼，寫回來時號碼變了（這段時間有別的更新先寫進去）就不寫：
   * 比較舊的回應不會把比較新的狀態蓋掉（另一個分頁的也算）。
   */
  rev?: number;
  /** 主辦停用這台的連結的時間：名單已經清掉，只留還沒上傳的紀錄 */
  closedAt?: number;
}

/** 這一份只剩還沒上傳的紀錄了（活動日過了，或連結被停用）：不能再報到，只等補傳或匯出。 */
export const onlyUnsent = (local: StationLocal, now = Date.now()) => local.closedAt !== undefined || localExpired(local, now);

export interface StationMeta {
  code: string; device: string; seq: number; head: string; n: number;
  /** 這台清除過幾次名單。下載名單之前先記下來，寫入時不一樣了（下載到一半被清除、登出、停用）就不寫 */
  wipes?: number;
}
/** short：這筆現場新增上傳後，伺服器給這位來賓的短編號。新增那筆先刪掉時，抄在同一位還沒上傳的紀錄上 */
export type LoggedRecord = StationRecord & { code: string; sent: boolean; result?: string; short?: number };
const newMeta = (code: string): StationMeta => ({ code, device: newDevice(), seq: 0, head: CHAIN_START, n: 0, wipes: 0 });

const DB = 'fafa-station';
let shared: Promise<IDBDatabase> | null = null;
function open(): Promise<IDBDatabase> {
  shared ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('packs', { keyPath: 'code' });
      req.result.createObjectStore('meta', { keyPath: 'code' });
      req.result.createObjectStore('log', { keyPath: ['code', 'seq'] });
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => { shared = null; };
      db.onversionchange = () => { shared = null; db.close(); };
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error('這個瀏覽器不能存離線資料。'));
  });
  shared.catch(() => { shared = null; });
  return shared;
}

type Stores = { packs: IDBObjectStore; meta: IDBObjectStore; log: IDBObjectStore };
/** 在同一筆交易裡做完 work；work 裡只能用 IndexedDB 的請求，不能等別的東西（交易會自己結束）。 */
async function tx<T>(mode: IDBTransactionMode, work: (s: Stores, done: (v: T) => void) => void): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const t = db.transaction(['packs', 'meta', 'log'], mode);
      let out: T;
      let set = false;
      try {
        work({ packs: t.objectStore('packs'), meta: t.objectStore('meta'), log: t.objectStore('log') }, (v) => { out = v; set = true; });
      } catch (e) { reject(e); t.abort(); return; }
      t.oncomplete = () => (set ? resolve(out) : reject(new Error('離線資料沒有讀到。')));
      t.onerror = t.onabort = () => reject(t.error ?? new Error('離線資料沒有存成功。'));
    });
  } catch (e) {
    if ((e as { name?: string }).name === 'InvalidStateError') shared = null;
    throw e;
  }
}
const range = (code: string) => IDBKeyRange.bound([code, 0], [code, Number.MAX_SAFE_INTEGER]);

function newDevice(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
}

export interface StationData { local: StationLocal | null; meta: StationMeta | null; records: LoggedRecord[] }

/** 這台存的這場活動：名單、裝置資料、全部紀錄（照序號）。 */
export function readStation(code: string): Promise<StationData> {
  return tx<StationData>('readonly', (s, done) => {
    const out: StationData = { local: null, meta: null, records: [] };
    (s.packs.get(code) as IDBRequest<StationLocal | undefined>).onsuccess = (e) => { out.local = (e.target as IDBRequest<StationLocal | undefined>).result ?? null; };
    (s.meta.get(code) as IDBRequest<StationMeta | undefined>).onsuccess = (e) => { out.meta = (e.target as IDBRequest<StationMeta | undefined>).result ?? null; };
    (s.log.getAll(range(code)) as IDBRequest<LoggedRecord[]>).onsuccess = (e) => { out.records = (e.target as IDBRequest<LoggedRecord[]>).result; done(out); };
  });
}

/** 這台存了這場活動的名單嗎。讀不到（瀏覽器的儲存空間打不開）會丟出錯誤：不能當成「沒有」。 */
export const hasStationPack = (code: string) => tx<boolean>('readonly', (s, done) => {
  (s.packs.getKey(code) as IDBRequest<IDBValidKey | undefined>).onsuccess = (e) => done((e.target as IDBRequest<IDBValidKey | undefined>).result !== undefined);
});

/**
 * 把下載回來的名單存起來。before 是送出下載之前讀到的狀態：
 * - 這段時間這台被清除過（登出、連結停用、按了清除，另一個分頁做的也算）：不存，回傳 null。
 * - 這段時間「誰已報到」被別的更新改過：名單換新的，報到狀態留比較新的那一份。
 */
export function savePack(code: string, pack: StationPack, clock: StationLocal['clock'], before: { wipes: number; rev: number | null }): Promise<StationLocal | null> {
  return tx<StationLocal | null>('readwrite', (s, done) => {
    const metaReq = s.meta.get(code) as IDBRequest<StationMeta | undefined>;
    metaReq.onsuccess = () => {
      const meta = metaReq.result ?? newMeta(code);
      if ((meta.wipes ?? 0) !== before.wipes) { done(null); return; }
      if (!metaReq.result) s.meta.put(meta);
      const get = s.packs.get(code) as IDBRequest<StationLocal | undefined>;
      get.onsuccess = () => {
        const prev = get.result;
        const now = Date.now();
        const keep = prev !== undefined && (prev.rev ?? 0) !== before.rev;
        const next: StationLocal = {
          code, savedAt: now, hereAt: keep ? prev.hereAt : now, clock: clock ?? prev?.clock ?? null,
          pack: keep ? { ...pack, here: prev.pack.here, event: { ...pack.event, status: prev.pack.event.status, opensAt: prev.pack.event.opensAt } } : pack,
          rev: (prev?.rev ?? 0) + 1,
          ...(prev?.opened && pack.event.status === 'draft' ? { opened: true } : {}),
        };
        s.packs.put(next);
        done(next);
      };
    };
  });
}

/**
 * 這台剛在線上幫某個人報到（at 是報到時間，epoch 秒）或取消報到（at 是 null）：馬上記進這台的「誰已報到」，
 * 不等下一次問伺服器——不然剛報到完就斷線的話，這台會以為他還沒報到。名單上沒有這個人就不動。
 */
export function noteHere(code: string, attendee: string, at: number | null): Promise<StationLocal | null> {
  return updateStation(code, (prev) => {
    const row = prev?.pack.roster.find((r) => r.i === attendee);
    if (!prev || !row) return null;
    const rest = prev.pack.here.filter(([short]) => short !== row.s);
    const had = prev.pack.here.find(([short]) => short === row.s);
    const here: [number, number][] = at === null ? rest : [...rest, [row.s, had ? Math.min(had[1], at) : at]];
    return { ...prev, pack: { ...prev.pack, here }, rev: (prev.rev ?? 0) + 1 };
  });
}

/** 讀、改、寫名單那一筆，在同一筆交易裡。change 回傳 null 表示不寫。 */
export function updateStation(code: string, change: (prev: StationLocal | null) => StationLocal | null): Promise<StationLocal | null> {
  return tx<StationLocal | null>('readwrite', (s, done) => {
    const get = s.packs.get(code) as IDBRequest<StationLocal | undefined>;
    get.onsuccess = () => {
      const next = change(get.result ?? null);
      if (next) s.packs.put(next);
      done(next);
    };
  });
}

/**
 * 記一筆動作：序號、前一筆的雜湊、這一筆的雜湊都在同一筆交易裡決定並寫入（兩個分頁同時記也不會撞號）。
 * build 拿到這台的名單、全部紀錄與「這一刻這一站認定誰已報到」，回傳要記的內容；回傳 null 表示不記（例如這個人其實已經報到了）。
 * 要先看有沒有同名、有沒有報到過的判斷都放在 build 裡：在外面先看的話，另一個分頁可能在中間記了一筆。
 * 同一個動作編號已經記過就回傳先前那一筆，不再多記。
 */
export function appendRecord(code: string, id: string, build: (ctx: { local: StationLocal; records: LoggedRecord[]; here: Map<string, number> }) => Omit<StationRecordBody, 'seq' | 'id'> | null): Promise<{ record: LoggedRecord | null; repeat: boolean }> {
  return tx<{ record: LoggedRecord | null; repeat: boolean }>('readwrite', (s, done) => {
    let local: StationLocal | null = null;
    (s.packs.get(code) as IDBRequest<StationLocal | undefined>).onsuccess = (e) => { local = (e.target as IDBRequest<StationLocal | undefined>).result ?? null; };
    const metaReq = s.meta.get(code) as IDBRequest<StationMeta | undefined>;
    metaReq.onsuccess = () => {
      const meta: StationMeta = metaReq.result ?? newMeta(code);
      const all = s.log.getAll(range(code)) as IDBRequest<LoggedRecord[]>;
      all.onsuccess = () => {
        const seen = all.result.find((r) => r.id === id);
        if (seen) { done({ record: seen, repeat: true }); return; }
        // 名單已經被清掉了（另一個分頁按了清除、連結被停用、或剛好到期）：不記
        const body = local && !onlyUnsent(local) ? build({ local, records: all.result, here: hereNow(local, all.result) }) : null;
        if (!body) { done({ record: null, repeat: false }); return; }
        const seq = meta.seq + 1;
        const record: LoggedRecord = { ...chainRecord(meta.device, meta.head, { ...body, seq, id, ...(roundOf(local!) ? { g: roundOf(local!) } : {}) }), code, sent: false };
        s.log.put(record);
        s.meta.put({ ...meta, seq, head: record.hash });
        done({ record, repeat: false });
      };
    };
  });
}

export interface ServerHere { here: [number, number][]; status: string; opensAt: string | null; round?: number }

/**
 * 把伺服器的回應寫進這台：
 * - results：補傳的每一筆伺服器怎麼處理的（標成已上傳；現場新增的連同伺服器給的短編號）。
 * - state：伺服器回報的最新報到狀態。補傳的回應一定寫（它包含剛補傳的那幾筆）；
 *   單純詢問的回應要帶 ifRev（送出之前讀到的號碼），這段時間狀態被改過就不寫。
 * 伺服器說活動還沒開放：工作人員先前按的「主辦已經開放」作廢。
 * 只剩還沒上傳的紀錄時（到期、停用）：整場的報到狀態不寫回來，處理過的紀錄直接刪，最後一筆處理完就整份清掉（回傳 null）。
 */
export function applySynced(code: string, results: { id: string; result: string; s?: number }[], state: ServerHere | null, clock: StationLocal['clock'], ifRev?: number): Promise<StationLocal | null> {
  const byId = new Map(results.map((r) => [r.id, r]));
  return tx<StationLocal | null>('readwrite', (s, done) => {
    const get = s.packs.get(code) as IDBRequest<StationLocal | undefined>;
    get.onsuccess = () => {
      const prev = get.result;
      const spent = prev !== undefined && onlyUnsent(prev);
      let next: StationLocal | null = prev ?? null;
      if (prev && !spent && state && (ifRev === undefined || (prev.rev ?? 0) === ifRev)) {
        const { opened: _opened, ...rest } = prev;
        next = {
          ...(state.status === 'draft' ? rest : prev), hereAt: Date.now(), clock: clock ?? prev.clock, rev: (prev.rev ?? 0) + 1,
          pack: { ...prev.pack, here: state.here, event: {
            ...prev.pack.event, status: state.status, opensAt: state.opensAt,
            // 主辦退回並清除過：換成新的一輪，名單與同步金鑰也要重新下載（名單版本對不上就會去拿）
            ...(state.round !== undefined && state.round !== roundOf(prev) ? { round: state.round, rosterVersion: -1 } : {}),
          } },
        };
        s.packs.put(next);
      }
      const all = s.log.getAll(range(code)) as IDBRequest<LoggedRecord[]>;
      all.onsuccess = () => {
        if (spent) {
          if (all.result.every((r) => r.sent || byId.has(r.id))) { wipe(s, code, () => done(null)); return; }
          dropDone(s, code, all.result.map((r) => { const got = byId.get(r.id); return got ? { ...r, sent: true, ...(typeof got.s === 'number' ? { short: got.s } : {}) } : r; }));
          done(next);
          return;
        }
        for (const r of all.result) {
          const got = byId.get(r.id);
          if (got !== undefined && !r.sent) s.log.put({ ...r, sent: true, result: got.result, ...(typeof got.s === 'number' ? { short: got.s } : {}) });
        }
        done(next);
      };
    };
  });
}

/**
 * 產生同步碼／同步檔要用的一份：這一刻的名單、紀錄，和下一個次數，在同一筆交易裡拿
 * （兩個分頁同時產生時，內容比較新的那一份次數一定比較大）。
 */
export function takeSnapshot(code: string): Promise<{ local: StationLocal; records: LoggedRecord[]; meta: StationMeta } | null> {
  return tx<{ local: StationLocal; records: LoggedRecord[]; meta: StationMeta } | null>('readwrite', (s, done) => {
    const get = s.packs.get(code) as IDBRequest<StationLocal | undefined>;
    get.onsuccess = () => {
      const local = get.result;
      if (!local) { done(null); return; }
      const metaReq = s.meta.get(code) as IDBRequest<StationMeta | undefined>;
      metaReq.onsuccess = () => {
        const prev = metaReq.result ?? newMeta(code);
        const meta = { ...prev, n: prev.n + 1 };
        s.meta.put(meta);
        (s.log.getAll(range(code)) as IDBRequest<LoggedRecord[]>).onsuccess = (e) => done({ local, records: (e.target as IDBRequest<LoggedRecord[]>).result, meta });
      };
    };
  });
}

/** 清除這台裝置上這場活動的名單與報到紀錄（裝置編號與序號留著，不含個資）。 */
export function clearStation(code: string): Promise<void> {
  return tx<void>('readwrite', (s, done) => wipe(s, code, () => done(undefined)));
}
function wipe(s: Stores, code: string, done: () => void): void {
  s.packs.delete(code);
  s.log.delete(range(code));
  countWipe(s, code, done);
}
/** 記下「清過一次」：清除之前送出的下載就算晚一點回來也不會再寫進去 */
function countWipe(s: Stores, code: string, done: () => void): void {
  const metaReq = s.meta.get(code) as IDBRequest<StationMeta | undefined>;
  metaReq.onsuccess = () => {
    const meta = metaReq.result ?? newMeta(code);
    s.meta.put({ ...meta, wipes: (meta.wipes ?? 0) + 1 });
    done();
  };
}

/** 名單到期或連結停用了、這台還有沒上傳的紀錄：最多再留這麼久，等它上傳或匯出 */
const UNSENT_KEEP_MS = 7 * 24 * 3_600_000;
/** 刪掉上傳過的紀錄。現場新增的那筆刪掉後就查不到短編號，先抄給同一位還沒上傳的紀錄（例如之後的取消） */
function dropDone(s: Stores, code: string, records: LoggedRecord[]): void {
  const shorts = new Map(records.filter((r) => r.kind === 'walk_in' && r.sent && r.short !== undefined).map((r) => [r.id, r.short!]));
  for (const r of records) {
    if (r.sent) { s.log.delete([code, r.seq]); continue; }
    const short = r.w !== undefined ? shorts.get(r.w) : undefined;
    if (short !== undefined) s.log.put({ ...r, short });
  }
}
/** 只留還沒上傳的紀錄：名單、誰已報到、上傳過的紀錄都刪掉。 */
function keepUnsent(s: Stores, local: StationLocal, records: LoggedRecord[]): void {
  dropDone(s, local.code, records);
  s.packs.put({ ...local, pack: { ...local.pack, roster: [], here: [] }, rev: (local.rev ?? 0) + 1 });
}
/** 這一份多留的時間也到了嗎 */
const keptEnough = (local: StationLocal, now: number) => localExpired(local, now - UNSENT_KEEP_MS) || (local.closedAt !== undefined && now > local.closedAt + UNSENT_KEEP_MS);

/**
 * 主辦停用了這台的連結：名單、誰已報到、上傳過的紀錄馬上清掉，還沒上傳的留著（從停用起最多 7 天），一筆都沒有就整份清掉。
 * 看有沒有上傳和清除在同一筆交易裡做；停用之前送出的下載晚回來也不會再寫進去。回傳留下幾筆。
 */
export function closeStation(code: string, now = Date.now()): Promise<number> {
  return tx<number>('readwrite', (s, done) => {
    (s.packs.get(code) as IDBRequest<StationLocal | undefined>).onsuccess = (p) => {
      const local = (p.target as IDBRequest<StationLocal | undefined>).result;
      (s.log.getAll(range(code)) as IDBRequest<LoggedRecord[]>).onsuccess = (e) => {
        const records = (e.target as IDBRequest<LoggedRecord[]>).result;
        const left = records.filter((r) => !r.sent).length;
        if (!local || left === 0 || keptEnough(local, now)) { wipe(s, code, () => done(0)); return; }
        keepUnsent(s, { ...local, closedAt: local.closedAt ?? now }, records);
        countWipe(s, code, () => done(left));
      };
    };
  });
}

/**
 * 到期了：名單、誰已報到、上傳過的紀錄都清掉；還沒上傳的紀錄留著（連上網路會自動補傳，也可以匯出同步檔）。
 * 沒有還沒上傳的，或已經多留了 7 天，就整份清掉。看有沒有上傳和清除在同一筆交易裡做。回傳是不是整份清掉了。
 */
function expireStation(code: string, now: number): Promise<boolean> {
  return tx<boolean>('readwrite', (s, done) => {
    (s.packs.get(code) as IDBRequest<StationLocal | undefined>).onsuccess = (p) => {
      const local = (p.target as IDBRequest<StationLocal | undefined>).result;
      if (!local) { done(true); return; }
      // 掃的時候讀到的可能是舊的：這段時間換了新連結、重新下載過名單，就不動它
      if (!onlyUnsent(local, now)) { done(false); return; }
      (s.log.getAll(range(code)) as IDBRequest<LoggedRecord[]>).onsuccess = (e) => {
        const records = (e.target as IDBRequest<LoggedRecord[]>).result;
        if (!records.some((r) => !r.sent) || keptEnough(local, now)) { wipe(s, code, () => done(true)); return; }
        if (local.pack.roster.length > 0 || local.pack.here.length > 0 || records.some((r) => r.sent)) keepUnsent(s, local, records);
        done(false);
      };
    };
  });
}

/** 把過期的名單清掉（活動日過了；彩排的放了一天；連結停用後多留的也到了）。還有沒上傳的紀錄時只清名單。回傳整份清掉了哪幾場。 */
export async function sweepStations(now = Date.now()): Promise<string[]> {
  const all = await tx<StationLocal[]>('readonly', (s, done) => {
    (s.packs.getAll() as IDBRequest<StationLocal[]>).onsuccess = (e) => done((e.target as IDBRequest<StationLocal[]>).result);
  });
  const gone: string[] = [];
  for (const r of all) if (onlyUnsent(r, now) && await expireStation(r.code, now)) gone.push(r.code);
  return gone;
}

/** 這台手上的名單是第幾輪的（活動退回並清除過就會換一輪）。 */
const roundOf = (local: StationLocal): number => local.pack.event.round ?? 0;

/** 這一站目前認定誰已報到：伺服器最後回報的，加上這台還沒上傳的紀錄。鍵是短編號，或 w:現場新增紀錄的編號。 */
export function hereNow(local: StationLocal, records: LoggedRecord[]): Map<string, number> {
  // 現場新增的來賓上傳之後，伺服器的狀態裡用的是短編號：這台還沒上傳、指著那筆新增紀錄的動作（例如取消）要換成短編號才對得上
  const shorts = new Map(records.filter((r) => r.kind === 'walk_in' && r.sent && r.short !== undefined).map((r) => [r.id, r.short!]));
  // 退回之前記的還沒上傳：上傳之後只列給擁有者看，不算這一輪有報到
  const pending = records.filter((r) => !r.sent && (r.g ?? 0) === roundOf(local)).map((r) => {
    const short = r.w !== undefined ? shorts.get(r.w) ?? r.short : undefined;
    if (short === undefined) return r;
    const { w: _w, ...rest } = r;
    return { ...rest, s: short };
  });
  return stationHere(local.pack.here, pending);
}

/** 這台現場新增、還沒上傳的來賓。 */
export function localWalkIns(records: LoggedRecord[], here: Map<string, number>): { id: string; name: string; category: string; table: string | null; at: string; here: boolean }[] {
  return records.filter((r) => !r.sent && r.kind === 'walk_in' && r.walkIn).map((r) => ({ id: r.id, ...r.walkIn!, at: r.at, here: here.has(hereKey({ w: r.id })) }));
}
