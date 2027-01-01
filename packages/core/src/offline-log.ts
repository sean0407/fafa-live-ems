import { sha256Hex } from './sha256.js';

/**
 * 離線紀錄（design.md 7.5）：裝置在沒有網路時把每個動作寫成一筆，一筆接一筆串起來——
 * 每筆帶著裝置編號、序號、前一筆的雜湊與自己的雜湊。中間少了一筆或被改過，伺服器對得出來。
 * 這不是防偽造（裝置自己算的），是用來發現「紀錄不連續」。
 */
export const CHAIN_START = '0'.repeat(64);

export type StationRecordKind = 'checkin' | 'cancel' | 'walk_in';
export type StationMethod = 'qr' | 'search' | 'walk_in';

export interface StationRecordBody {
  seq: number;
  /** 這個動作的編號：線上重送、離線補傳都用同一個，伺服器只會記一次 */
  id: string;
  kind: StationRecordKind;
  /** 名單上的人：短編號 */
  s?: number;
  /** 這台現場新增、還沒上傳的來賓：新增他的那一筆紀錄的編號 */
  w?: string;
  method: StationMethod;
  /** 發生的時間（裝置的時鐘加上最近一次和伺服器對時的差） */
  at: string;
  /** 距離最近一次和伺服器對時幾秒；沒對過是 -1 */
  since: number;
  walkIn?: { name: string; category: string; table: string | null };
  /** 第幾輪（活動退回並清除過就會換）；0 不寫。伺服器靠它分辨退回之前記的 */
  g?: number;
}

export interface StationRecord extends StationRecordBody {
  device: string;
  prev: string;
  hash: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;
export const STATION_DEVICE = /^[0-9a-f]{16}$/;
const INT = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

export function recordHash(device: string, prev: string, b: StationRecordBody): string {
  return sha256Hex(JSON.stringify([
    device, prev, b.seq, b.id, b.kind, b.s ?? null, b.w ?? null, b.method, b.at, b.since,
    b.walkIn ? [b.walkIn.name, b.walkIn.category, b.walkIn.table] : null,
    // 沒有退回過的不寫：和舊版算出來的一樣
    ...(b.g ? [b.g] : []),
  ]));
}

/** 把一個動作接在紀錄的最後面。 */
export function chainRecord(device: string, prev: string, body: StationRecordBody): StationRecord {
  return { ...body, device, prev, hash: recordHash(device, prev, body) };
}

/** 這一筆的內容和它自己的雜湊對不對得上。 */
export const recordIntact = (r: StationRecord) => recordHash(r.device, r.prev, r) === r.hash;

/**
 * 照序號排好的一串紀錄連不連續：每一筆都完整，而且接在前一筆後面。
 * 回傳第一筆有問題的位置；都沒問題回傳 -1。第一筆不必是序號 1（前面的可能已經清掉），只看這一串裡面。
 */
export function chainBreak(records: StationRecord[]): number {
  for (let i = 0; i < records.length; i++) {
    const r = records[i]!;
    if (!recordIntact(r)) return i;
    if (i > 0 && (r.seq !== records[i - 1]!.seq + 1 || r.prev !== records[i - 1]!.hash || r.device !== records[i - 1]!.device)) return i;
  }
  return -1;
}

/**
 * 檢查一筆從外面來的紀錄（補傳的請求、同步檔）形狀對不對，並整理成固定的欄位。不對回傳 null。
 * 只看形狀與長度；雜湊對不對另外用 recordIntact 看。
 */
export function parseStationRecord(x: unknown): StationRecord | null {
  if (!x || typeof x !== 'object') return null;
  const r = x as Record<string, unknown>;
  if (!INT(r.seq, 1, 1_000_000_000) || typeof r.id !== 'string' || !UUID.test(r.id)) return null;
  if (typeof r.device !== 'string' || !STATION_DEVICE.test(r.device)) return null;
  if (typeof r.prev !== 'string' || !HASH.test(r.prev) || typeof r.hash !== 'string' || !HASH.test(r.hash)) return null;
  if (typeof r.at !== 'string' || r.at.length > 40 || Number.isNaN(Date.parse(r.at))) return null;
  if (!INT(r.since, -1, 1_000_000_000)) return null;
  if (r.g !== undefined && !INT(r.g, 1, 1_000_000_000)) return null;
  const base = { seq: r.seq, id: r.id, at: r.at, since: r.since, device: r.device, prev: r.prev, hash: r.hash, ...(r.g !== undefined ? { g: r.g as number } : {}) };
  if (r.kind === 'walk_in') {
    const w = r.walkIn as Record<string, unknown> | undefined;
    if (r.method !== 'walk_in' || r.s !== undefined || r.w !== undefined || !w || typeof w !== 'object') return null;
    if (typeof w.name !== 'string' || w.name.length < 1 || w.name.length > 100 || typeof w.category !== 'string' || w.category.length > 20) return null;
    if (w.table !== null && (typeof w.table !== 'string' || w.table.length > 20)) return null;
    return { ...base, kind: 'walk_in', method: 'walk_in', walkIn: { name: w.name, category: w.category, table: w.table } };
  }
  if (r.kind !== 'checkin' && r.kind !== 'cancel') return null;
  if (r.walkIn !== undefined) return null;
  if (r.kind === 'checkin' ? r.method !== 'qr' && r.method !== 'search' : r.method !== 'search') return null;
  const hasS = r.s !== undefined;
  const hasW = r.w !== undefined;
  if (hasS === hasW) return null;
  if (hasS && !INT(r.s, 1, 2_147_483_647)) return null;
  if (hasW && (typeof r.w !== 'string' || !UUID.test(r.w))) return null;
  return { ...base, kind: r.kind, method: r.method as StationMethod, ...(hasS ? { s: r.s as number } : { w: r.w as string }) };
}

/** 這一站認定「已報到」的人用的鍵：名單上的人是短編號，還沒上傳的現場新增來賓是 w:紀錄編號。 */
export const hereKey = (r: { s?: number; w?: string }) => (r.s !== undefined ? String(r.s) : `w:${r.w}`);

/**
 * 這一站目前認定誰已報到：伺服器上次給的狀態（短編號 → 報到時間），照順序套上這台還沒上傳的紀錄。
 * 同一個人報到兩次留比較早的時間（最早一筆為準）；取消就拿掉。回傳 鍵 → 報到時間（epoch 秒）。
 */
export function stationHere(server: Iterable<readonly [number, number]>, pending: StationRecordBody[]): Map<string, number> {
  const here = new Map<string, number>();
  for (const [s, at] of server) here.set(String(s), at);
  for (const r of [...pending].sort((a, b) => a.seq - b.seq)) {
    const at = Math.floor(Date.parse(r.at) / 1000);
    if (r.kind === 'walk_in') here.set(`w:${r.id}`, at);
    else if (r.kind === 'cancel') here.delete(hereKey(r));
    else here.set(hereKey(r), Math.min(at, here.get(hereKey(r)) ?? at));
  }
  return here;
}

/** 控台手上某一站最新的一份報到狀態（從同步碼或同步檔來的）。 */
export interface StationSnapshot {
  device: string;
  name: string;
  /** 這一站第幾次產生：比較大的才會取代先前的 */
  n: number;
  /** 產生的時間（epoch 秒） */
  at: number;
  rosterVersion: number;
  /** 已報到的人的短編號 */
  ids: number[];
  /** 這一站在沒有網路時取消了報到、現在不算已報到的人（短編號） */
  gone: number[];
  via: 'code' | 'file';
  /** 這一站現場新增、還沒上傳的來賓（只有同步檔帶得過來） */
  walkIns: { id: string; name: string; category: string; table: string | null; here: boolean }[];
}

/**
 * 控台在離線時用的「已報到」（design.md 7.6）：
 *   伺服器最後的狀態，先拿掉各站回報「在這一站取消了」的人，再加上各站最新一份同步碼／同步檔裡已報到的人。
 * 取消比別站的舊資料優先：甲站取消了某人，而乙站的名單只是照伺服器先前的狀態說他已報到，結果是沒報到。
 * （他真的又在乙站重新報到的話，要等回線後伺服器照時間算；離線時寧可少算一個，不把取消的人放進獎池。）
 * byShort：這台控台的名單裡 短編號 → 參加者編號。控台名單裡沒有的短編號（名單版本不同）算進 unknown，不加進去。
 */
export function mergeStationHere(serverHere: Iterable<string>, byShort: ReadonlyMap<number, string>, snapshots: Iterable<StationSnapshot>): { here: Set<string>; added: number; removed: number; unknown: number; walkIns: number } {
  const all = [...snapshots];
  const server = new Set(serverHere);
  const here = new Set(server);
  const missing = new Set<number>();
  const cancelled = new Set<string>();
  let walkIns = 0;
  for (const snap of all) {
    for (const s of snap.ids) {
      const id = byShort.get(s);
      if (id) here.add(id); else missing.add(s);
    }
    for (const s of snap.gone ?? []) {
      const id = byShort.get(s);
      if (id) cancelled.add(id);
    }
    walkIns += snap.walkIns.filter((w) => w.here).length;
  }
  for (const id of cancelled) here.delete(id);
  let added = 0;
  for (const id of here) if (!server.has(id)) added += 1;
  let removed = 0;
  for (const id of server) if (!here.has(id)) removed += 1;
  return { here, added, removed, unknown: missing.size, walkIns };
}

/** 同一站的新一份要不要取代舊的：次數比較大才換（同一份重掃、或拿到比較舊的都不換）。 */
export const snapshotNewer = (next: Pick<StationSnapshot, 'n'>, prev: Pick<StationSnapshot, 'n'> | undefined) => !prev || next.n > prev.n;
