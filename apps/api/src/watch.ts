// 顧場畫面：把資料庫（報到站、配對、錯誤）與房間物件（控台、舞台的連線）合成一份「每一台現在怎麼樣」。純計算，不碰網路。

import { ERROR_NAMES } from '@fafa/protocol';
import type { Attachment } from './room-rules.js';

const MIN = 60_000;
/** 控台、舞台每 20 秒送一次 ping；分頁在背景時瀏覽器會拖到一分鐘一次。超過這麼久沒有就算沒回應。 */
export const HOST_QUIET_MS = 75_000;
/** 報到站至少每分鐘問一次伺服器，資料庫的時間最多再晚一分鐘 */
export const STATION_QUIET_MS = 3 * MIN;
/** 離開的控台與舞台列多久 */
export const LEFT_KEEP_MS = 3 * 60 * MIN;
const LEFT_MAX = 30;
/** 沒回應超過這麼久：多半是收工關掉了（報到結束），不再算「要處理」 */
export const GONE_MS = 30 * MIN;

export interface RoomDevice {
  role: 'console' | 'stage';
  /** 哪一台：裝置代號、配對編號；都沒有就用登入的人 */
  key: string;
  dev?: string; pairing?: string; user?: string; os?: string;
  /** 最後一次有回應（epoch 毫秒） */
  seen: number;
  left?: 'closed' | 'dropped';
}

/** 瀏覽器的自我介紹只留大類，用來認出是哪一台。新的 iPad 自稱 Mac，分不出來。 */
export function deviceOs(ua: string | null): string | null {
  if (!ua) return null;
  return ([[/iPad/, 'iPad'], [/iPhone/, 'iPhone'], [/Android/, 'Android'], [/Windows/, 'Windows'], [/CrOS/, 'Chromebook'], [/Macintosh/, 'Mac'], [/Linux/, 'Linux']] as const)
    .find(([re]) => re.test(ua))?.[1] ?? null;
}

/** 一條連線是哪一台。還沒通過驗證的、不是控台或舞台的不算。 */
export function roomDevice(att: Attachment | null, lastPing: number | undefined): RoomDevice | null {
  if (!att || (att.role !== 'console' && att.role !== 'stage')) return null;
  const id = att.pairing ?? att.dev ?? att.userId;
  if (!id) return null;
  return {
    role: att.role, key: `${att.role}:${id}`, seen: Math.max(att.openedAt, lastPing ?? 0),
    ...(att.dev ? { dev: att.dev } : {}), ...(att.pairing ? { pairing: att.pairing } : {}), ...(att.userId ? { user: att.userId } : {}), ...(att.os ? { os: att.os } : {}),
  };
}

/** 離開的名單加一台：同一台只留最後一次，太久的、太多的丟掉。 */
export function keepLeft(left: RoomDevice[], add: RoomDevice, now: number): RoomDevice[] {
  // 換網路後留下來的舊連線比較晚才被清掉：已經有較新的紀錄（例如正常關閉）就留著
  if (left.some((d) => d.key === add.key && d.seen > add.seen)) return left;
  return [add, ...left.filter((d) => d.key !== add.key && now - d.seen < LEFT_KEEP_MS)].slice(0, LEFT_MAX);
}

/** 連著的加上離開的。同一台開兩個分頁算一台；還連著的就不列在離開的裡面。 */
export function mergeDevices(live: RoomDevice[], left: RoomDevice[], now: number): RoomDevice[] {
  const byKey = new Map<string, RoomDevice>();
  for (const d of live) if (!byKey.has(d.key) || byKey.get(d.key)!.seen < d.seen) byKey.set(d.key, d);
  // 剩下的連線早就沒回應、之後又有離開的紀錄：那條是換網路後留下的舊連線
  for (const d of left) { const l = byKey.get(d.key); if (l && d.seen > l.seen && now - l.seen > HOST_QUIET_MS) byKey.delete(d.key); }
  return [...byKey.values(), ...left.filter((d) => !byKey.has(d.key) && now - d.seen < LEFT_KEEP_MS)];
}

/** 收工關掉的（或斷了很久的）不再標成要處理 */
const settle = (state: WatchDevice['state'], seen: number, now: number): WatchDevice['state'] => (state !== 'online' && now - seen > GONE_MS ? 'closed' : state);

/** 主控的那台現在怎麼樣：off 還沒有人開場、on 連著、away 沒連著、unknown 問不到房間 */
export type HolderState = 'off' | 'on' | 'away' | 'unknown';
export function holderState(holder: string | null, room: RoomDevice[] | null, now: number): HolderState {
  if (!holder) return 'off';
  if (!room) return 'unknown';
  return room.some((d) => d.role === 'console' && d.dev === holder && !d.left && now - d.seen <= HOST_QUIET_MS) ? 'on' : 'away';
}

/** 資料庫給的（app.event_watch） */
export interface WatchRow {
  status: string;
  offline: { since: string; source: string } | null;
  holder: string | null;
  members: { id: string; email: string | null }[];
  stations: { id: string; device: string | null; label: string; name: string; createdAt: string; seenAt: string }[];
  stages: { id: string; pairedAt: string; seenAt: string | null }[];
  errors: { kind: 'console' | 'stage' | 'station'; device: string; name: string; place: string; count: number; at: string }[];
  server: { path: string; name: string; code: string | null; message: string; count: number; at: string }[];
}

export interface WatchError { name: string; place: string; count: number; at: string }
export interface WatchDevice {
  id: string;
  kind: 'console' | 'stage' | 'station';
  /** 報到站的名稱；控台與舞台沒有名稱 */
  name: string | null;
  /** 登入的帳號，或報到站的入口名稱 */
  where: string | null;
  os: string | null;
  holder: boolean;
  paired: boolean;
  /** online 連著；quiet 還開著但沒回應；dropped 斷線；closed 關掉了 */
  state: 'online' | 'quiet' | 'dropped' | 'closed';
  seenAt: string | null;
  errors: WatchError[];
}
export interface Watch {
  /** 伺服器現在的時間：畫面算「幾分鐘前」用，看的人電腦時鐘不準也沒關係 */
  now: string;
  status: string;
  /** false：問不到房間物件，控台與舞台的狀態不知道 */
  room: boolean;
  offline: boolean;
  devices: WatchDevice[];
  /** 名單上沒有的裝置（已經離開很久、換過憑證）留下的錯誤 */
  others: (WatchError & { kind: WatchDevice['kind'] })[];
  server: WatchRow['server'];
}

const TROUBLE: Record<WatchDevice['state'], number> = { dropped: 0, quiet: 1, online: 2, closed: 3 };
const KIND: Record<WatchDevice['kind'], number> = { console: 0, stage: 1, station: 2 };

export function buildWatch(db: WatchRow, room: RoomDevice[] | null, now: number): Watch {
  const emails = new Map(db.members.map((m) => [m.id, m.email]));
  const pairs = new Map(db.stages.map((s) => [s.id, s]));
  const used = new Set<string>();
  const errorsOf = (kind: WatchDevice['kind'], ids: (string | undefined)[]): WatchError[] => db.errors
    .filter((e) => e.kind === kind && ids.includes(e.device))
    .map(({ kind: k, device, ...e }) => { used.add(`${k}:${device}`); return e; });
  const devices: WatchDevice[] = [];

  for (const d of room ?? []) {
    // 被移出組織的人、已經解除配對的舞台：不是「斷線」，不列
    if (d.pairing ? !pairs.has(d.pairing) : !d.user || !emails.has(d.user)) continue;
    devices.push({
      id: d.key, kind: d.role, name: null, where: d.pairing ? null : emails.get(d.user!) ?? null, os: d.os ?? null,
      holder: d.role === 'console' && !!d.dev && d.dev === db.holder, paired: !!d.pairing,
      state: settle(d.left ?? (now - d.seen > HOST_QUIET_MS ? 'quiet' : 'online'), d.seen, now), seenAt: new Date(d.seen).toISOString(),
      errors: errorsOf(d.role, [d.pairing, d.dev]),
    });
    if (d.pairing) pairs.delete(d.pairing);
  }
  // 配對過、現在沒連著的舞台。房間問不到時不列：資料庫的時間最多晚十分鐘，拿來說「沒回應」會嚇到人
  for (const s of room ? pairs.values() : []) {
    const seen = Date.parse(s.seenAt ?? s.pairedAt);
    if (now - seen > 24 * 60 * MIN) continue;
    devices.push({
      id: `stage:${s.id}`, kind: 'stage', name: null, where: null, os: null, holder: false, paired: true,
      state: 'closed', seenAt: new Date(seen).toISOString(), errors: errorsOf('stage', [s.id]),
    });
  }
  for (const s of db.stations) {
    const seen = Date.parse(s.seenAt);
    const quiet = now - seen > STATION_QUIET_MS;
    // 同一個瀏覽器重新登入過：舊的那筆不是另一台。名稱相同不能當成同一台——兩台都沒改名時，壞掉的那台會被藏起來
    if (s.device && db.stations.some((x) => x !== s && x.device === s.device && Date.parse(x.createdAt) > Date.parse(s.createdAt))) continue;
    devices.push({
      id: `station:${s.id}`, kind: 'station', name: s.name, where: s.label, os: null, holder: false, paired: false,
      state: settle(quiet ? 'quiet' : 'online', seen, now), seenAt: s.seenAt, errors: errorsOf('station', [s.id]),
    });
  }
  devices.sort((a, b) => TROUBLE[a.state] - TROUBLE[b.state] || KIND[a.kind] - KIND[b.kind] || Number(b.holder) - Number(a.holder));
  return {
    now: new Date(now).toISOString(), status: db.status, room: room !== null, offline: db.offline !== null, devices,
    others: db.errors.filter((e) => !used.has(`${e.kind}:${e.device}`)).map(({ device: _d, ...e }) => e),
    server: db.server,
  };
}

/** 現場電腦送來的錯誤：只留形狀對的欄位（種類、自己程式的檔名與行欄、次數），其他一律丟掉。 */
export function cleanReport(body: Record<string, unknown>): { name: string; place: string; n: number }[] {
  if (!Array.isArray(body.errors)) return [];
  return body.errors.slice(0, 20).flatMap((x: unknown) => {
    const e = (typeof x === 'object' && x !== null ? x : {}) as Record<string, unknown>;
    if (typeof e.name !== 'string' || !ERROR_NAMES.has(e.name)) return [];
    const place = typeof e.place === 'string' && /^[A-Za-z0-9_.-]{1,60}\.js:\d{1,7}:\d{1,7}$/.test(e.place) ? e.place : '';
    const n = typeof e.n === 'number' && Number.isInteger(e.n) && e.n >= 1 ? Math.min(e.n, 9999) : 1;
    return [{ name: e.name, place, n }];
  });
}
