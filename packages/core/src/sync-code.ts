import { STATION_DEVICE, parseStationRecord, recordIntact, type StationRecord } from './offline-log.js';

/**
 * 同步碼與同步檔（design.md 7.6、AC-OFF-04）：完全沒有網路時，報到站把「這一站目前認定誰已報到」交給控台。
 *
 * 同步碼是一個 QR：每個人一個位元（第 n 位＝短編號 n），加上站別、次數、名單版本與簽章。
 * 3,000 人約 375 位元組；用 QR 的英數模式裝（41 個字元、每 2 位元組 3 個字），一個 QR 裝得下。
 * 簽章用這場活動的同步金鑰（只發給登入的報到站與主控的控台）：別場活動的、被改過的、亂做的碼控台都不收。
 * 同步碼不帶報到時間、明細與現場新增的人——那些要用同步檔，或等回線後自動補傳。
 */
const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ$*-.:';
const PREFIX = 'FS1:';
const MAC_BYTES = 8;
/** QR 第 40 版（最大）在最低容錯下英數模式裝 4,296 個字；留一點餘裕。超過就請改用同步檔。 */
export const SYNC_CODE_MAX_CHARS = 4000;

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

export function base41Encode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 2) {
    if (i + 1 < bytes.length) {
      let v = (bytes[i]! << 8) | bytes[i + 1]!;
      const c = v % 41; v = (v - c) / 41;
      const b = v % 41; v = (v - b) / 41;
      out += ALPHABET[v]! + ALPHABET[b]! + ALPHABET[c]!;
    } else {
      const v = bytes[i]!;
      out += ALPHABET[Math.floor(v / 41)]! + ALPHABET[v % 41]!;
    }
  }
  return out;
}

export function base41Decode(text: string): Uint8Array | null {
  if (text.length % 3 === 1) return null;
  const out = new Uint8Array(Math.floor(text.length / 3) * 2 + (text.length % 3 === 2 ? 1 : 0));
  let o = 0;
  for (let i = 0; i < text.length; i += 3) {
    const part = text.slice(i, i + 3);
    let v = 0;
    for (const ch of part) {
      const d = ALPHABET.indexOf(ch);
      if (d < 0) return null;
      v = v * 41 + d;
    }
    if (part.length === 3) {
      if (v > 0xffff) return null;
      out[o++] = v >> 8;
      out[o++] = v & 0xff;
    } else {
      if (v > 0xff) return null;
      out[o++] = v;
    }
  }
  return out;
}

/** 短編號 → 位元（第 n 位＝短編號 n；尾端都是 0 的位元組不留）。 */
export function bitsFromShortIds(ids: Iterable<number>): Uint8Array {
  let max = 0;
  const list: number[] = [];
  for (const s of ids) {
    if (!Number.isInteger(s) || s < 1) continue;
    list.push(s);
    if (s > max) max = s;
  }
  const bits = new Uint8Array(Math.ceil(max / 8));
  for (const s of list) bits[(s - 1) >> 3]! |= 1 << ((s - 1) & 7);
  return bits;
}

export function shortIdsFromBits(bits: Uint8Array): number[] {
  const ids: number[] = [];
  for (let i = 0; i < bits.length; i++) {
    const b = bits[i]!;
    if (!b) continue;
    for (let k = 0; k < 8; k++) if (b & (1 << k)) ids.push(i * 8 + k + 1);
  }
  return ids;
}

export function syncKeyBytes(key: string): Uint8Array {
  const b64 = key.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '==='.slice((b64.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function mac(key: Uint8Array, eventCode: string, payload: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', new Uint8Array(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const head = enc.encode(`${eventCode}\n`);
  const msg = new Uint8Array(head.length + payload.length);
  msg.set(head);
  msg.set(payload, head.length);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, msg));
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
};

/** 站名最多帶這麼多位元組（切在完整的字上）。 */
const NAME_BYTES = 45;
function nameBytes(name: string): Uint8Array {
  let out = '';
  for (const ch of name) {
    if (enc.encode(out + ch).length > NAME_BYTES) break;
    out += ch;
  }
  return enc.encode(out);
}

export interface SyncCodeData {
  /** 這台報到站的編號（16 個 16 進位字） */
  device: string;
  /** 站名（給控台的人看是哪一站） */
  name: string;
  /** 這一站第幾次產生同步碼／同步檔 */
  n: number;
  /** 產生的時間（epoch 秒） */
  at: number;
  rosterVersion: number;
  /** 已報到的人的短編號 */
  ids: number[];
  /**
   * 這一站在沒有網路時取消了報到、現在不算已報到的人（短編號）。
   * 光看 ids 分不出「這一站取消了他」和「這一站不知道他」；控台要靠這個才能把伺服器先前說已報到的人拿掉。
   */
  gone: number[];
}

// 一串數字的寫法：每個數字 7 位元一組、低位在前，最高位元是 1 表示還有下一組。
function pushVarint(out: number[], v: number): void {
  let x = v;
  while (x >= 0x80) { out.push((x % 0x80) | 0x80); x = Math.floor(x / 0x80); }
  out.push(x);
}
function readVarint(bytes: Uint8Array, at: { o: number }): number | null {
  let v = 0;
  let mul = 1;
  for (let i = 0; i < 5; i++) {
    if (at.o >= bytes.length) return null;
    const b = bytes[at.o++]!;
    v += (b & 0x7f) * mul;
    if (b < 0x80) return v <= MAX_SHORT ? v : null;
    mul *= 0x80;
  }
  return null;
}
const MAX_SHORT = 2_147_483_647;
/** 一份同步碼最多帶這麼多人（防壞掉的內容把記憶體吃光） */
const MAX_IDS = 200_000;
const cleanIds = (ids: Iterable<number>) => [...new Set([...ids].filter((v) => Number.isInteger(v) && v >= 1 && v <= MAX_SHORT))].sort((a, b) => a - b);

/** 由小到大的短編號 → 和前一個的差（名單不連續時也短）。 */
function deltas(sorted: number[]): number[] {
  const out: number[] = [];
  let last = 0;
  for (const v of sorted) { pushVarint(out, v - last); last = v; }
  return out;
}
/** 「連續幾個沒到、連續幾個有到」輪流寫：短編號很分散（名單重匯過很多次）時比一人一個位元短得多。 */
function runs(sorted: number[]): number[] {
  const out: number[] = [];
  let next = 1;
  let i = 0;
  while (i < sorted.length) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j]! + 1) j++;
    pushVarint(out, sorted[i]! - next);
    pushVarint(out, j - i + 1);
    next = sorted[j]! + 1;
    i = j + 1;
  }
  return out;
}

/**
 * 一人一個位元，但整段都沒人的地方（至少 4 個位元組）跳過不寫：一段一段寫「跳過幾個位元組、這段幾個位元組、位元」。
 * 名單重新匯入過、舊的短編號整批不用了，那一大段空白就不占位置。
 */
function segments(bits: Uint8Array): number[] {
  const out: number[] = [];
  let i = 0;
  let end = 0;
  while (i < bits.length) {
    if (bits[i] === 0) { i++; continue; }
    let j = i;
    let zeros = 0;
    for (let k = i; k < bits.length; k++) {
      if (bits[k] === 0) { zeros++; if (zeros >= 4) break; } else { zeros = 0; j = k; }
    }
    pushVarint(out, i - end);
    pushVarint(out, j - i + 1);
    for (let k = i; k <= j; k++) out.push(bits[k]!);
    end = j + 1;
    i = end;
  }
  return out;
}

/**
 * 同步碼的內容（版本 2）：裝置、時間、次數、名單版本、站名、取消的人、已報到的人、簽章。
 * 已報到的人有兩種寫法，挑短的：0＝一人一個位元（沒人的大段跳過）；1＝連續區段的長度。
 */
export async function encodeSyncCode(key: Uint8Array, eventCode: string, d: SyncCodeData): Promise<string> {
  if (!STATION_DEVICE.test(d.device)) throw new Error('bad device');
  const name = nameBytes(d.name);
  const ids = cleanIds(d.ids);
  const gone = cleanIds(d.gone);
  if (ids.length > MAX_IDS || gone.length > 0xffff) throw new Error('too many');
  const goneBytes = deltas(gone);
  const plain = segments(bitsFromShortIds(ids));
  const packed = runs(ids);
  const useRuns = packed.length < plain.length;
  const body = Uint8Array.from(useRuns ? packed : plain);
  const payload = new Uint8Array(1 + 8 + 4 + 4 + 4 + 1 + name.length + 2 + goneBytes.length + 1 + body.length);
  const view = new DataView(payload.buffer);
  let o = 0;
  payload[o++] = 2;
  for (let i = 0; i < 8; i++) payload[o++] = parseInt(d.device.slice(i * 2, i * 2 + 2), 16);
  view.setUint32(o, d.at >>> 0); o += 4;
  view.setUint32(o, d.n >>> 0); o += 4;
  view.setUint32(o, d.rosterVersion >>> 0); o += 4;
  payload[o++] = name.length;
  payload.set(name, o); o += name.length;
  view.setUint16(o, gone.length); o += 2;
  payload.set(goneBytes, o); o += goneBytes.length;
  payload[o++] = useRuns ? 1 : 0;
  payload.set(body, o);
  const sig = (await mac(key, eventCode, payload)).slice(0, MAC_BYTES);
  const all = new Uint8Array(payload.length + MAC_BYTES);
  all.set(payload);
  all.set(sig, payload.length);
  return PREFIX + base41Encode(all);
}

/** 看起來像不像同步碼（掃到東西時先分辨是不是個人 QR）。 */
export const looksLikeSyncCode = (text: string) => text.trim().toUpperCase().startsWith(PREFIX);

/**
 * 讀同步碼。format：不是同步碼或內容壞了；mac：簽章不對（別場活動的、被改過的，或這台的資料太舊）。
 */
export async function decodeSyncCode(key: Uint8Array, eventCode: string, text: string): Promise<SyncCodeData | { error: 'format' | 'mac' }> {
  const t = text.trim().toUpperCase();
  if (!t.startsWith(PREFIX) || t.length > SYNC_CODE_MAX_CHARS + 200) return { error: 'format' };
  const all = base41Decode(t.slice(PREFIX.length));
  if (!all || all.length < 1 + 8 + 12 + 1 + 2 + 1 + MAC_BYTES || all[0] !== 2) return { error: 'format' };
  const payload = all.slice(0, all.length - MAC_BYTES);
  // 簽章對了才看內容（內容是這場活動的報到站寫的）
  const sig = (await mac(key, eventCode, payload)).slice(0, MAC_BYTES);
  if (!sameBytes(sig, all.slice(all.length - MAC_BYTES))) return { error: 'mac' };
  const view = new DataView(payload.buffer);
  const at = { o: 1 };
  let device = '';
  for (let i = 0; i < 8; i++) device += payload[at.o++]!.toString(16).padStart(2, '0');
  const time = view.getUint32(at.o); at.o += 4;
  const n = view.getUint32(at.o); at.o += 4;
  const rosterVersion = view.getUint32(at.o); at.o += 4;
  const nameLen = payload[at.o++]!;
  if (at.o + nameLen + 3 > payload.length) return { error: 'format' };
  let name: string;
  try { name = dec.decode(payload.slice(at.o, at.o + nameLen)); } catch { return { error: 'format' }; }
  at.o += nameLen;
  const goneCount = view.getUint16(at.o); at.o += 2;
  const gone: number[] = [];
  let last = 0;
  for (let i = 0; i < goneCount; i++) {
    const d = readVarint(payload, at);
    if (d === null || d < 1 || last + d > MAX_SHORT) return { error: 'format' };
    last += d;
    gone.push(last);
  }
  if (at.o >= payload.length) return { error: 'format' };
  const mode = payload[at.o++]!;
  let ids: number[];
  if (mode === 0) {
    ids = [];
    let byte = 0;
    while (at.o < payload.length) {
      const skip = readVarint(payload, at);
      const len = skip === null ? null : readVarint(payload, at);
      if (skip === null || len === null || len < 1 || at.o + len > payload.length || (byte + skip + len) * 8 > MAX_SHORT) return { error: 'format' };
      byte += skip;
      for (const v of shortIdsFromBits(payload.slice(at.o, at.o + len))) ids.push(v + byte * 8);
      if (ids.length > MAX_IDS) return { error: 'format' };
      byte += len;
      at.o += len;
    }
  } else if (mode === 1) {
    ids = [];
    let next = 1;
    while (at.o < payload.length) {
      const gap = readVarint(payload, at);
      const len = gap === null ? null : readVarint(payload, at);
      if (gap === null || len === null || len < 1 || next + gap + len - 1 > MAX_SHORT || ids.length + len > MAX_IDS) return { error: 'format' };
      for (let k = 0; k < len; k++) ids.push(next + gap + k);
      next += gap + len;
    }
  } else {
    return { error: 'format' };
  }
  return { device, name, n, at: time, rosterVersion, ids, gone };
}

// 同步檔 ---------------------------------------------------------------------

export interface SyncFile extends SyncCodeData {
  eventCode: string;
  /** 這台現場新增、還沒上傳的來賓 */
  walkIns: { id: string; name: string; category: string; table: string | null; here: boolean }[];
  /** 這台存著的完整紀錄（已上傳與還沒上傳的） */
  records: StationRecord[];
}

/** 同步檔最大這麼多字（3,000 人各報到、取消幾次也夠）。 */
export const SYNC_FILE_MAX_CHARS = 8_000_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const U32 = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffffffff;

/** 簽章算的是這個固定順序的內容：欄位順序不同的同一份資料，簽章一樣。 */
function fileBody(f: SyncFile): string {
  return JSON.stringify([
    'fafa-sync', 2, 'station', f.eventCode, f.device, f.name, f.n, f.at, f.rosterVersion, f.ids, f.gone,
    f.walkIns.map((w) => [w.id, w.name, w.category, w.table, w.here]),
    f.records.map((r) => [r.device, r.seq, r.hash]),
  ]);
}

export async function makeSyncFile(key: Uint8Array, f: SyncFile): Promise<string> {
  const sig = await mac(key, f.eventCode, enc.encode(fileBody(f)));
  return JSON.stringify({ fafaSync: 1, kind: 'station', ...f, mac: base41Encode(sig) });
}

/**
 * 讀同步檔。format：不是同步檔或內容壞了；event：別場活動的；mac：簽章不對（被改過，或這台的資料太舊）。
 * 每一筆紀錄的形狀都檢查過才回傳。
 */
export async function readSyncFile(key: Uint8Array, eventCode: string, text: string): Promise<SyncFile | { error: 'format' | 'event' | 'mac' }> {
  if (text.length > SYNC_FILE_MAX_CHARS) return { error: 'format' };
  let x: Record<string, unknown>;
  try { x = JSON.parse(text) as Record<string, unknown>; } catch { return { error: 'format' }; }
  if (!x || typeof x !== 'object' || x.fafaSync !== 1 || x.kind !== 'station') return { error: 'format' };
  if (typeof x.eventCode !== 'string' || typeof x.mac !== 'string') return { error: 'format' };
  if (x.eventCode !== eventCode) return { error: 'event' };
  if (typeof x.device !== 'string' || !STATION_DEVICE.test(x.device) || typeof x.name !== 'string' || x.name.length > 200) return { error: 'format' };
  if (!U32(x.n) || !U32(x.at) || !U32(x.rosterVersion)) return { error: 'format' };
  if (!Array.isArray(x.ids) || !Array.isArray(x.gone) || !Array.isArray(x.walkIns) || !Array.isArray(x.records)) return { error: 'format' };
  if (x.ids.length > 200_000 || x.gone.length > 65_535 || x.walkIns.length > 5000 || x.records.length > 50_000) return { error: 'format' };
  const ids: number[] = [];
  for (const s of x.ids) {
    if (typeof s !== 'number' || !Number.isInteger(s) || s < 1 || s > 2_147_483_647) return { error: 'format' };
    ids.push(s);
  }
  const gone: number[] = [];
  for (const s of x.gone) {
    if (typeof s !== 'number' || !Number.isInteger(s) || s < 1 || s > 2_147_483_647) return { error: 'format' };
    gone.push(s);
  }
  const walkIns: SyncFile['walkIns'] = [];
  for (const raw of x.walkIns as Record<string, unknown>[]) {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !UUID.test(raw.id)) return { error: 'format' };
    if (typeof raw.name !== 'string' || raw.name.length < 1 || raw.name.length > 100 || typeof raw.category !== 'string' || raw.category.length > 20) return { error: 'format' };
    if ((raw.table !== null && (typeof raw.table !== 'string' || raw.table.length > 20)) || typeof raw.here !== 'boolean') return { error: 'format' };
    walkIns.push({ id: raw.id, name: raw.name, category: raw.category, table: raw.table as string | null, here: raw.here });
  }
  const records: StationRecord[] = [];
  for (const raw of x.records) {
    const r = parseStationRecord(raw);
    // 內容和它自己的雜湊對不上的（被改過或壞了）整份不收
    if (!r || !recordIntact(r)) return { error: 'format' };
    records.push(r);
  }
  const file: SyncFile = { eventCode, device: x.device, name: x.name, n: x.n, at: x.at, rosterVersion: x.rosterVersion, ids, gone, walkIns, records };
  const sig = base41Decode(x.mac);
  if (!sig || !sameBytes(sig, await mac(key, eventCode, enc.encode(fileBody(file))))) return { error: 'mac' };
  return file;
}
