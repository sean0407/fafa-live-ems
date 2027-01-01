import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  SYNC_CODE_MAX_CHARS, containsTwId, encodeSyncCode, hasVisibleText, hereKey, makeSyncFile, normalizeForMatch, parsePersonalCode, personalCodeFromScan,
  sha256Hex, syncKeyBytes, type Category, type StationRecord,
} from '@fafa/core';
import { keepForever, localExpired } from './offline-store';
import { savedLabel } from './offline';
import { Qr } from './Qr';
import { StationError } from './station-api';
import { forgetPin, hasPin } from './station-lock';
import {
  appendRecord, applySynced, clearStation, hereNow, localWalkIns, noteHere, onlyUnsent, readStation, savePack, sweepStations, takeSnapshot, updateStation,
  type LoggedRecord, type StationData, type StationLocal, type StationPack, type StationRow,
} from './station-store';
import type { Attendee, Result, SearchRow } from './station-types';

type Call = (path: string, body?: unknown) => Promise<Record<string, unknown>>;
interface HereState { status: string; opensAt: string | null; rosterVersion: number; codeFloor: number; round?: number; now: string; here: [number, number][] }

/** 多久問一次伺服器誰已報到（有名單而且連著線時） */
const HERE_EVERY_MS = 60_000;
/** 一次補傳幾筆（伺服器上限 200） */
const SYNC_BATCH = 200;
/** 伺服器明說不收、重試也沒用的錯誤：停下來讓工作人員知道 */
const STUCK = new Set(['sync_limit', 'event_closed']);
const CATEGORIES = new Set(['employee', 'family', 'vendor', 'guest']);

/** 同一台裝置的各個分頁之間講「這場活動的名單清掉了」：其他分頁馬上把記憶體裡的名單也放掉。只傳這件事，不傳名單。 */
export const stationChannel = (code: string): BroadcastChannel | null => {
  try { return new BroadcastChannel(`fafa-station:${code}`); } catch { return null; }
};
export type StationMessage = { t: 'cleared' } | { t: 'signed-out' };
/** 這一頁的編號：同一頁自己發的通知不用再處理一次 */
const PAGE = crypto.randomUUID();
export function tellTabs(code: string, message: StationMessage): void {
  const ch = stationChannel(code);
  ch?.postMessage({ ...message, from: PAGE });
  ch?.close();
}
export const fromOtherTab = (e: MessageEvent): boolean => (e.data as { from?: string } | null)?.from !== PAGE;

const iso = (sec: number) => new Date(sec * 1000).toISOString();
/**
 * 個人碼簽章的雜湊：和伺服器給的名單同一個算法（「活動編號:短編號:簽章」的 SHA-256，前 22 個 base64url 字）。
 * 連同活動與短編號一起算：拿到名單的人要猜簽章只能一個人一個人猜，不能一次比對整份名單。
 */
export function sigHash(eventId: string, shortId: number, sig: string): string {
  const bytes = sha256Hex(`${eventId}:${shortId}:${sig}`).match(/../g)!.map((b) => parseInt(b, 16));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').slice(0, 22);
}
const toAttendee = (r: StationRow): Attendee => ({ id: r.i, name: r.n, employeeNo: r.e, department: r.d, table: r.t, seat: r.q ?? null, diet: r.f });
/** 清單上的一列：名單裡的人、這台記的現場新增 */
const rosterRow = (r: StationRow, here: Map<string, number>): SearchRow => ({
  ...toAttendee(r), checkedInAt: here.has(String(r.s)) ? iso(here.get(String(r.s))!) : null, ...(r.a === undefined ? {} : { addedAt: iso(r.a) }),
});
const walkInRow = (w: ReturnType<typeof localWalkIns>[number], here: Map<string, number>): SearchRow => ({
  id: `w:${w.id}`, name: w.name, employeeNo: null, department: null, table: w.table, diet: null, category: w.category as Category, source: 'walk_in',
  checkedInAt: w.here ? iso(here.get(`w:${w.id}`)!) : null, addedAt: w.at,
});
/** 這台的名單上（加上這台剛記的現場新增）同名的人，最多列 20 位。 */
function sameName(name: string, local: StationLocal, records: LoggedRecord[]): { rows: SearchRow[]; more: boolean } {
  const key = normalizeForMatch(name);
  const here = hereNow(local, records);
  const rows = [
    ...local.pack.roster.filter((r) => normalizeForMatch(r.n) === key).map((r) => rosterRow(r, here)),
    ...localWalkIns(records, here).filter((w) => normalizeForMatch(w.name) === key).map((w) => walkInRow(w, here)),
  ];
  return { rows: rows.slice(0, 20), more: rows.length > 20 };
}
const wire = ({ code: _code, sent: _sent, result: _result, short: _short, ...r }: LoggedRecord): StationRecord => r;

const stamp = (local: StationLocal) => ({
  at: new Date(Date.now() + (local.clock?.offset ?? 0)).toISOString(),
  since: local.clock ? Math.max(0, Math.round((Date.now() - local.clock.at) / 1000)) : -1,
});

/** 在這台記一位現場新增的來賓。 */
export async function addWalkIn(code: string, id: string, body: Record<string, unknown>): Promise<Result> {
  const name = String(body.name ?? '').normalize('NFKC').trim();
  if (!hasVisibleText(name) || name.length > 100) return { kind: 'error', message: '請輸入姓名（100 字以內）。' };
  if (containsTwId(name) || containsTwId(String(body.table ?? ''))) return { kind: 'error', message: '姓名與桌次不能填身分證字號。' };
  const table = String(body.table ?? '').trim().slice(0, 20) || null;
  const category = CATEGORIES.has(String(body.category)) ? String(body.category) : 'guest';
  // 有同名的先問（和線上一樣）；看有沒有同名和寫入在同一筆交易裡，另一個分頁剛記的也算。工作人員選了「另外新增」才略過
  let same: ReturnType<typeof sameName> | null = null;
  const { record } = await appendRecord(code, id, (ctx) => {
    same = body.same === 'new' ? null : sameName(name, ctx.local, ctx.records);
    return same && same.rows.length > 0 ? null : { kind: 'walk_in', method: 'walk_in', ...stamp(ctx.local), walkIn: { name, category, table } };
  });
  if (!record && same) return { kind: 'same_name', ...(same as ReturnType<typeof sameName>) };
  if (!record?.walkIn) return { kind: 'error', message: '沒有記下來，請再試一次。' };
  return { kind: 'ok', offline: true, at: record.at, attendee: { id: `w:${record.id}`, name: record.walkIn.name, employeeNo: null, department: null, table: record.walkIn.table, diet: null, category: record.walkIn.category as Category, source: 'walk_in' } };
}

/**
 * 這一站現在的報到狀態（給同步碼、同步檔用）。
 * 只剩還沒上傳的紀錄時（到期、停用），這台已經不知道其他人報到了沒：只帶這幾筆，而且用另一個裝置編號，
 * 控台會把它和先前收下的那一份放在一起算，不會拿這一小份取代掉整份。
 */
async function stationSnapshot(code: string) {
  const d = await takeSnapshot(code);
  if (!d) return null;
  const rest = onlyUnsent(d.local);
  const records = rest ? d.records.filter((r) => !r.sent) : d.records;
  const nowHere = hereNow(rest ? { ...d.local, pack: { ...d.local.pack, here: [] } } : d.local, d.records);
  // 這一站取消過、現在不算已報到的人：控台要靠這個把伺服器先前說已報到的人拿掉
  const shorts = new Map(d.records.filter((r) => r.kind === 'walk_in' && r.short !== undefined).map((r) => [r.id, r.short!]));
  const gone = new Set<number>();
  for (const r of records) {
    if (r.kind !== 'cancel') continue;
    const short = r.s ?? (r.w !== undefined ? shorts.get(r.w) ?? r.short : undefined);
    if (short !== undefined && !nowHere.has(String(short))) gone.add(short);
  }
  return {
    d, nowHere, records,
    base: {
      device: rest ? sha256Hex(`${d.meta.device}:rest`).slice(0, 16) : d.meta.device, name: `${d.local.pack.station.label}${rest ? '（未上傳）' : ''}`, n: d.meta.n, rosterVersion: d.local.pack.event.rosterVersion,
      at: Math.floor((Date.now() + (d.local.clock?.offset ?? 0)) / 1000),
      ids: [...nowHere.keys()].filter((k) => !k.startsWith('w:')).map(Number).sort((a, b) => a - b),
      gone: [...gone].sort((a, b) => a - b),
    },
  };
}

/** 做一份同步檔（檔名與內容）；這台沒有這場的資料時回傳 null。 */
export async function stationFile(code: string): Promise<{ name: string; text: string } | null> {
  const snap = await stationSnapshot(code);
  if (!snap) return null;
  const text = await makeSyncFile(syncKeyBytes(snap.d.local.pack.syncKey), {
    eventCode: code, ...snap.base, walkIns: localWalkIns(snap.records, snap.nowHere), records: snap.records.map(wire),
  });
  return { name: `fafa-sync-${code}-${snap.base.device.slice(0, 4)}-${snap.base.n}.json`, text };
}

/** 匯出同步檔並存到這台裝置，回傳要告訴工作人員的話。 */
export async function saveStationFile(code: string): Promise<string> {
  let file: Awaited<ReturnType<typeof stationFile>>;
  try { file = await stationFile(code); } catch { return '同步檔沒有產生成功，請再試一次。'; }
  if (!file) return '這台裝置沒有可以匯出的資料。';
  const url = URL.createObjectURL(new Blob([file.text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return `已匯出「${file.name}」。可以用隔空投送或隨身碟交給離線中的控台匯入。`;
}

/** 活動現在能不能報到（照這台最後知道的狀態）。 */
export function openNow(local: StationLocal, now = Date.now()): 'open' | 'not_open' | 'over' {
  const { status, opensAt } = local.pack.event;
  if (status === 'ended' || status === 'readonly') return 'over';
  if (status !== 'draft' || local.opened) return 'open';
  const t = opensAt ? Date.parse(opensAt) : NaN;
  return !Number.isNaN(t) && now + (local.clock?.offset ?? 0) >= t ? 'open' : 'not_open';
}

/**
 * 離線備援面板裡操作者一定要看到的事（上傳了但伺服器沒照做、錯誤、名單過期、瀏覽器不保證保存）。
 * 回傳空字串表示沒事；內容變了（多了新的問題）面板就自動打開一次，之後操作者可以自己收起來。
 */
export function offlineAttention(off: Pick<StationOffline, 'problems' | 'error' | 'local' | 'usable' | 'kept'>): string {
  const parts: string[] = [];
  if (off.problems.length > 0) parts.push(`problems:${off.problems.length}`);
  if (off.error) parts.push(`error:${off.error}`);
  if (off.local !== null && !off.usable) parts.push('expired');
  if (off.local !== null && off.kept === false) parts.push('not-kept');
  return parts.join('|');
}

export interface StationOffline {
  loaded: boolean;
  local: StationLocal | null;
  records: LoggedRecord[];
  here: Map<string, number>;
  /** 這台有名單、沒過期、連結沒被停用：沒有網路時可以在這台報到 */
  usable: boolean;
  net: 'online' | 'offline';
  /** 還沒上傳的筆數 */
  pending: number;
  /** 上傳了但伺服器沒有照做的（名單上已經沒有這個人、名額滿了…） */
  problems: LoggedRecord[];
  kept: boolean | null;
  busy: boolean;
  error: string;
  /** 這台該用本機紀錄處理動作（離線中，或還有沒上傳完的要先排隊） */
  localFirst: boolean;
  counts: { checkedIn: number; total: number } | null;
  download: () => Promise<void>;
  clear: () => Promise<void>;
  wentOffline: () => void;
  cameOnline: () => void;
  act: (path: string, body: Record<string, unknown>, id: string) => Promise<Result>;
  /** 這台剛在線上幫這個人報到（at 是報到時間）或取消（null）：馬上記進這台的狀態 */
  noteOnline: (attendee: string, at: string | null) => void;
  search: (q: string) => { rows: SearchRow[]; more: boolean };
  confirmOpened: () => Promise<void>;
  syncCode: () => Promise<{ text: string; n: number; people: number } | { error: string }>;
}

/**
 * 報到站的離線名單與離線紀錄。
 * - 下載名單後，連不上伺服器時改在這台記；連上後自動補傳，補完才回到線上處理（順序不會亂）。
 * - 伺服器說連結被停用（onRevoked 由外面處理）之外，這裡自己處理：名單版本換了就重新下載、活動日過了就清掉。
 */
export function useStationOffline(code: string, call: Call): StationOffline {
  const [data, setData] = useState<StationData>({ local: null, meta: null, records: [] });
  const [loaded, setLoaded] = useState(false);
  const [net, setNet] = useState<'online' | 'offline'>('online');
  const [kept, setKept] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  /** 到期或停用後補傳、伺服器沒照做的：這台的紀錄已經刪了，只在這次開著的時候告訴工作人員 */
  const [refused, setRefused] = useState<LoggedRecord[]>([]);
  const dataRef = useRef(data);
  dataRef.current = data;
  const callRef = useRef(call);
  callRef.current = call;
  const alive = useRef(true);
  // 清除之後換一個號碼：在那之前開始的下載、補傳就算回來了也不寫
  const gen = useRef(0);
  const working = useRef(false);

  const reload = useCallback(async () => {
    const d = await readStation(code);
    if (alive.current) setData(d);
    dataRef.current = d;
    return d;
  }, [code]);

  useEffect(() => {
    alive.current = true;
    void (async () => {
      for (const gone of await sweepStations().catch(() => [] as string[])) forgetPin(gone);
      const d = await reload().catch(() => null);
      if (!alive.current) return;
      setLoaded(true);
      if (d?.local) setKept(await navigator.storage?.persisted?.().catch(() => false) ?? false);
    })();
    // 一直開著的時候，到期也要清
    const timer = setInterval(() => { void sweepStations().then((gone) => { for (const g of gone) forgetPin(g); if (gone.includes(code)) { gen.current += 1; void reload(); } }, () => undefined); }, 600_000);
    // 另一個分頁清掉了名單：這個分頁記憶體裡的也放掉，進行中的下載、補傳作廢
    const ch = stationChannel(code);
    if (ch) ch.onmessage = (e) => { if (!fromOtherTab(e)) return; gen.current += 1; void reload().catch(() => undefined); };
    return () => {
      alive.current = false;
      // 這一頁收掉了（登出、連結停用、換頁）：還在路上的下載、補傳回來也不寫
      gen.current += 1;
      clearInterval(timer);
      ch?.close();
    };
  }, [code, reload]);

  const clockOf = (now: string | undefined): StationLocal['clock'] => {
    const t = now ? Date.parse(now) : NaN;
    return Number.isNaN(t) ? null : { offset: t - Date.now(), at: Date.now() };
  };

  const download = useCallback(async () => {
    const mine = gen.current;
    setBusy(true);
    setError('');
    try {
      // 送出之前先記下這台的狀態：回來時被清除過就不存；報到狀態被別的更新改過就留比較新的
      const was = await readStation(code);
      const before = { wipes: was.meta?.wipes ?? 0, rev: was.local ? was.local.rev ?? 0 : null };
      const pack = await callRef.current('/pack') as unknown as StationPack;
      const keep = await keepForever();
      if (gen.current !== mine || !alive.current) return;
      if (localExpired({ pack, savedAt: Date.now() })) {
        setError('活動日已經過了，名單不再存到這台裝置。');
        return;
      }
      const saved = await savePack(code, pack, clockOf(pack.at), before);
      await reload();
      if (saved && alive.current) { setKept(keep); setNet('online'); }
    } catch (e) {
      const err = e as StationError;
      if (err.code === 'pack_expired') {
        // 活動日過了好幾天：這台的也清掉
        gen.current += 1;
        // 還有沒上傳的紀錄：只清名單，紀錄留著補傳或匯出
        if (!(await sweepStations().catch(() => [] as string[])).includes(code) && !(await readStation(code)).records.some((r) => !r.sent)) await clearStation(code).catch(() => undefined);
        if (!(await readStation(code)).local) forgetPin(code);
        tellTabs(code, { t: 'cleared' });
      } else if (err.code === 'event_closed') {
        // 活動結束了：不再報到，但這台還沒上傳的紀錄要留著（繼續補傳，或匯出同步檔）
        await updateStation(code, (prev) => (prev ? { ...prev, pack: { ...prev.pack, event: { ...prev.pack.event, status: 'ended' } }, rev: (prev.rev ?? 0) + 1 } : null)).catch(() => undefined);
      }
      await reload().catch(() => undefined);
      if (alive.current) setError(err.message || '名單沒有下載成功。');
    } finally {
      if (alive.current) setBusy(false);
    }
  }, [code, reload]);

  /** 補傳還沒上傳的紀錄，然後更新「誰已報到」。回傳連不連得上。 */
  const tick = useCallback(async (): Promise<boolean> => {
    if (working.current || !dataRef.current.local) return true;
    working.current = true;
    const mine = gen.current;
    type SyncReply = { results: { id: string; result: string; s?: number }[]; state: HereState };
    try {
      let state: HereState | null = null;
      let batch = SYNC_BATCH;
      for (;;) {
        const d = await readStation(code);
        if (gen.current !== mine || !d.local) return true;
        const chunk = d.meta ? d.records.filter((r) => !r.sent).slice(0, batch) : [];
        // 到期或停用後只等補傳：處理過的紀錄直接刪，不問也不存整場的報到狀態；最後一筆處理完，這台就整份清掉
        const { closedAt } = d.local;
        const spent = onlyUnsent(d.local);
        const settle = async (results: SyncReply['results'], at: HereState | null): Promise<boolean> => {
          const local = await applySynced(code, results, at, at && clockOf(at.now));
          if (!spent) return false;
          const bad = chunk.flatMap((r) => { const got = results.find((x) => x.id === r.id); return got && got.result !== 'ok' && got.result !== 'dup' ? [{ ...r, sent: true, result: got.result }] : []; });
          if (alive.current && bad.length > 0) setRefused((prev) => [...prev, ...bad]);
          if (local) return false;
          // 停用後用新連結登入的，PIN 是剛輸入的那一組，留著
          if (closedAt === undefined) forgetPin(code);
          tellTabs(code, { t: 'cleared' });
          await reload();
          if (alive.current) { setNet('online'); setError(''); }
          return true;
        };
        if (chunk.length === 0) { if (spent && await settle([], null)) return true; break; }
        try {
          const r = await callRef.current('/sync', { device: d.meta!.device, records: chunk.map(wire) }) as unknown as SyncReply;
          if (gen.current !== mine) return true;
          if (await settle(r.results, r.state)) return true;
          state = r.state;
        } catch (e) {
          if ((e as StationError).code !== 'bad_sync') throw e;
          if (gen.current !== mine) return true;
          // 這一批裡有伺服器看不懂的紀錄：改成一筆一筆送，找出是哪一筆；那一筆標記起來，不讓它擋住後面的
          if (chunk.length > 1) batch = 1;
          else if (await settle([{ id: chunk[0]!.id, result: 'rejected' }], null)) return true;
        }
      }
      if (!state) {
        const rev = (await readStation(code)).local?.rev ?? 0;
        state = await callRef.current('/here') as unknown as HereState;
        if (gen.current !== mine) return true;
        // 問的這段時間狀態被別的更新改過（剛補傳完、剛在線上報到了一位）：這個回應比較舊，不寫
        await applySynced(code, [], state, clockOf(state.now), rev);
      }
      const d = await reload();
      if (alive.current) { setNet('online'); setError(''); }
      // 名單或個人碼換過了：這台的名單要重新下載（不然掃到新的人、新的 QR 會查不到）
      if (d.local && !onlyUnsent(d.local) && state.status !== 'ended' && state.status !== 'readonly' && (d.local.pack.event.rosterVersion !== state.rosterVersion || d.local.pack.event.codeFloor !== state.codeFloor)) void download();
      return true;
    } catch (e) {
      const err = e as StationError;
      await reload().catch(() => undefined);
      if (err.code === 'network') { if (alive.current) setNet('offline'); return false; }
      // 伺服器有回應，只是這一批現在不收（活動還沒開放…）：留著，下次再試
      if (alive.current) setError(STUCK.has(err.code ?? '') ? `這台記的報到伺服器不收（${err.message}）請告訴主辦，並匯出同步檔留底。` : `離線紀錄還沒上傳：${err.message}`);
      return true;
    } finally {
      working.current = false;
    }
  }, [code, reload, download]);

  const hasLocal = data.local !== null;
  useEffect(() => {
    if (!loaded || !hasLocal) return;
    void tick();
    const timer = setInterval(() => void tick(), HERE_EVERY_MS);
    const onOnline = () => void tick();
    window.addEventListener('online', onOnline);
    return () => { clearInterval(timer); window.removeEventListener('online', onOnline); };
  }, [loaded, hasLocal, tick]);

  const clear = useCallback(async () => {
    gen.current += 1;
    const cleared = await clearStation(code).then(() => true, () => false);
    // PIN 的驗證值也不留：之後要再下載名單，得重新登入一次
    forgetPin(code);
    tellTabs(code, { t: 'cleared' });
    await reload().catch(() => undefined);
    if (alive.current) { setRefused([]); setError(cleared ? '' : '沒有清掉，這台裝置可能還留著名單。請再清一次。'); setNet('online'); }
  }, [code, reload]);

  const here = useMemo(() => (data.local ? hereNow(data.local, data.records) : new Map<string, number>()), [data]);
  const usable = data.local !== null && !onlyUnsent(data.local);
  const pending = data.records.filter((r) => !r.sent).length;
  const problems = useMemo(() => [...refused, ...data.records.filter((r) => r.sent && r.result !== 'ok' && r.result !== 'dup')], [refused, data.records]);
  const walkIns = useMemo(() => localWalkIns(data.records, here), [data.records, here]);

  const act = useCallback(async (path: string, body: Record<string, unknown>, id: string): Promise<Result> => {
    const local = dataRef.current.local;
    if (!local) return { kind: 'error', message: '這台裝置沒有離線名單。' };
    const open = openNow(local);
    if (open === 'over') return { kind: 'error', message: '活動已經結束，不能再報到。' };
    if (open === 'not_open') return { kind: 'not_open' };
    try {
      if (path === '/walk-in') {
        const done = await addWalkIn(code, id, body);
        await reload();
        return done;
      }

      // 找出是誰：掃到的個人 QR（比對簽章的雜湊），或搜尋結果裡的那個人
      let who: { s?: number; w?: string };
      let attendee: Attendee;
      if (typeof body.code === 'string') {
        const personal = personalCodeFromScan(body.code);
        const parsed = personal ? parsePersonalCode(personal) : null;
        const row = parsed ? local.pack.roster.find((r) => r.s === parsed.shortId) : undefined;
        if (!row || !parsed || sigHash(local.pack.event.id, row.s, parsed.sig) !== row.h) return { kind: 'not_found' };
        who = { s: row.s };
        attendee = toAttendee(row);
      } else if (typeof body.attendee === 'string' && body.attendee.startsWith('w:')) {
        const rec = dataRef.current.records.find((r) => r.kind === 'walk_in' && r.id === (body.attendee as string).slice(2));
        if (!rec?.walkIn) return { kind: 'error', message: '找不到這位來賓，請重新搜尋。' };
        who = { w: rec.id };
        attendee = { id: `w:${rec.id}`, name: rec.walkIn.name, employeeNo: null, department: null, table: rec.walkIn.table, diet: null, category: rec.walkIn.category as Category, source: 'walk_in' };
      } else {
        const row = local.pack.roster.find((r) => r.i === body.attendee);
        if (!row) return { kind: 'error', message: '這台的名單裡找不到這個人，請重新搜尋。' };
        who = { s: row.s };
        attendee = toAttendee(row);
      }
      const key = hereKey(who);

      if (path === '/cancel') {
        const { record, repeat } = await appendRecord(code, id, (ctx) => (ctx.here.has(key) ? { kind: 'cancel', method: 'search', ...who, ...stamp(ctx.local) } : null));
        await reload();
        if (!record && !repeat) return { kind: 'error', message: '這個人目前沒有報到紀錄。' };
        return { kind: 'cancelled', attendee, offline: true };
      }
      let already: number | undefined;
      const { record } = await appendRecord(code, id, (ctx) => {
        already = ctx.here.get(key);
        return already === undefined ? { kind: 'checkin', method: typeof body.code === 'string' ? 'qr' : 'search', ...who, ...stamp(ctx.local) } : null;
      });
      await reload();
      if (!record) return already === undefined ? { kind: 'error', message: '沒有記下來，請再試一次。' } : { kind: 'duplicate', attendee, at: iso(already) };
      return { kind: 'ok', attendee, at: record.at, offline: true };
    } catch (e) {
      return { kind: 'error', message: (e as Error).message || '沒有記下來，請再試一次。' };
    }
  }, [code, reload]);

  const search = useCallback((q: string): { rows: SearchRow[]; more: boolean } => {
    const local = dataRef.current.local;
    const key = normalizeForMatch(q);
    if (!local || !key) return { rows: [], more: false };
    const nowHere = hereNow(local, dataRef.current.records);
    const hits = local.pack.roster
      .filter((r) => normalizeForMatch(r.n).includes(key) || normalizeForMatch(r.e ?? '').includes(key) || normalizeForMatch(r.d ?? '').includes(key))
      .map((r) => ({ r, rank: normalizeForMatch(r.e ?? '') === key ? 0 : normalizeForMatch(r.n) === key ? 1 : 2 }))
      .sort((a, b) => a.rank - b.rank || a.r.s - b.r.s);
    const rows: SearchRow[] = hits.map(({ r }) => rosterRow(r, nowHere));
    for (const w of localWalkIns(dataRef.current.records, nowHere)) {
      if (!normalizeForMatch(w.name).includes(key)) continue;
      rows.push(walkInRow(w, nowHere));
    }
    return { rows: rows.slice(0, 20), more: rows.length > 20 };
  }, []);

  const confirmOpened = useCallback(async () => {
    await updateStation(code, (prev) => (prev ? { ...prev, opened: true } : null)).catch(() => undefined);
    await reload();
  }, [code, reload]);

  const syncCode = useCallback(async () => {
    try {
      const snap = await stationSnapshot(code);
      if (!snap) return { error: '這台裝置沒有離線名單。' };
      const text = await encodeSyncCode(syncKeyBytes(snap.d.local.pack.syncKey), code, snap.base);
      if (text.length > SYNC_CODE_MAX_CHARS) return { error: '名單太大，一個 QR 裝不下。請改用「匯出同步檔」。' };
      return { text, n: snap.base.n, people: snap.base.ids.length };
    } catch {
      return { error: '同步碼沒有產生成功，請再試一次。' };
    }
  }, [code]);

  const wentOffline = useCallback(() => { if (dataRef.current.local) setNet('offline'); }, []);
  const noteOnline = useCallback((attendee: string, at: string | null) => {
    if (!dataRef.current.local) return;
    const sec = at === null ? null : Math.floor(Date.parse(at) / 1000);
    void noteHere(code, attendee, sec !== null && Number.isNaN(sec) ? Math.floor(Date.now() / 1000) : sec).then(() => reload(), () => undefined);
  }, [code, reload]);
  const cameOnline = useCallback(() => { void tick(); }, [tick]);

  return {
    loaded, local: data.local, records: data.records, here, usable, net, pending, problems, kept, busy, error,
    localFirst: usable && (net === 'offline' || pending > 0),
    counts: data.local ? { checkedIn: here.size, total: data.local.pack.roster.length + walkIns.length } : null,
    download, clear, wentOffline, cameOnline, act, noteOnline, search, confirmOpened, syncCode,
  };
}

const PROBLEM_LABELS: Record<string, string> = {
  not_found: '名單上已經沒有這個人', conflict: '編號重複，沒有寫入', roster_limit: '名額滿了，沒有新增', bad_row: '姓名或桌次不合規定，沒有新增',
  rejected: '伺服器看不懂這一筆，沒有寫入',
  late: '主辦退回過活動，這筆沒有算進去，請重新報到',
};

/**
 * 名單已經清掉（到期或連結停用）、只剩還沒上傳的紀錄：說還有幾筆、怎麼上傳，並可以匯出。不用登入也看得到，所以不列是誰。
 * 同步檔只有離線中的控台收，不會寫進伺服器的報到紀錄：不能說交出去就好了。
 */
export function LeftoverCard({ code, pending, closed }: { code: string; pending: number; closed: boolean }) {
  const [note, setNote] = useState('');
  return (
    <section className="warn stack" data-testid="station-leftover" data-pending={pending}>
      <strong role="status">還有 {pending} 筆報到沒上傳</strong>
      <span>{closed
        ? '這台的連結停用了，名單已經清除。請主辦再給一個報到站連結，在這台開啟並登入，就會自動上傳。'
        : '活動日過了，名單不能再用。連上網路、登入報到站，就會自動上傳。'}最多再留 7 天。</span>
      <div className="row"><button type="button" onClick={() => { setNote(''); void saveStationFile(code).then(setNote); }} data-testid="station-export-rest">匯出同步檔</button></div>
      {note && <span role="status" data-testid="station-rest-note" style={{ overflowWrap: 'anywhere' }}>{note}</span>}
      <details className="clip-more">
        <summary>同步檔可以做什麼？</summary>
        <span>控台離線時可以匯入，先把這幾筆算成已報到。要記進正式的報到紀錄，還是要上傳。檔案裡只有這幾筆，沒有整份名單。</span>
      </details>
    </section>
  );
}

/**
 * 報到站的離線區塊：下載名單、連線狀態、等待上傳的筆數、同步碼、同步檔、清除這台裝置的資料。
 */
export function StationOfflineCard({ off, eventCode, online }: { off: StationOffline; eventCode: string; online: boolean }) {
  const [mode, setMode] = useState<'idle' | 'ask' | 'clear'>('idle');
  const [codeView, setCodeView] = useState<{ text: string; n: number; people: number } | null>(null);
  const [note, setNote] = useState('');
  const local = off.local;
  const spent = local !== null && !off.usable;

  async function showCode() {
    setNote('');
    const r = await off.syncCode();
    if ('error' in r) { setNote(r.error); setCodeView(null); } else setCodeView(r);
  }
  async function exportFile() {
    setNote('');
    setNote(await saveStationFile(eventCode));
  }

  return (
    <section className="card stack station-offline">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0, fontSize: 17 }}>離線備援</h2>
        {local && (off.net === 'offline'
          ? <span className="status" data-s="offline" data-testid="station-net">離線中</span>
          : <span className="status" data-s="online" data-testid="station-net">已連線</span>)}
      </div>
      {!local && mode !== 'ask' && (
        <>
          <p className="muted" style={{ margin: 0 }}>把名單存到這台裝置，現場沒有網路時也能掃碼、搜尋報到；網路恢復後自動上傳。</p>
          <div className="row"><button onClick={() => setMode('ask')} disabled={!online || off.busy} data-testid="station-download">下載離線名單…</button></div>
        </>
      )}
      {!local && mode === 'ask' && (
        <div className="warn stack" role="alertdialog" aria-label="確認下載離線名單">
          <span>名單（姓名、員工編號、部門、桌次、葷素）會存在這台裝置的瀏覽器裡，<strong>沒有加密</strong>；重新開啟時要輸入 PIN，但 PIN 只是擋畫面。請用公司的裝置，活動結束後按「清除這台裝置的資料」。</span>
          {!hasPin(eventCode) && <span>這台裝置要先重新登入一次才能下載：請按最下面的「登出這台裝置」，再開啟報到站連結、輸入 PIN。</span>}
          <div className="row">
            <button className="primary" disabled={off.busy || !hasPin(eventCode)} onClick={() => { setMode('idle'); void off.download(); }} data-testid="station-download-confirm">確定下載</button>
            <button onClick={() => setMode('idle')}>先不要</button>
          </div>
        </div>
      )}
      {local && !spent && (
        <p style={{ margin: 0 }} data-testid="station-saved">
          這台存的名單：{local.pack.roster.length} 人，報到狀態更新於 <strong>{savedLabel(local.hereAt)}</strong>。
        </p>
      )}
      {spent && off.pending > 0 && <LeftoverCard code={eventCode} pending={off.pending} closed={local.closedAt !== undefined} />}
      {spent && off.pending === 0 && <p className="warn" role="status" style={{ margin: 0 }}>這份名單不能再用，下次開啟會自動清除。</p>}
      {local && off.kept === false && (
        <p className="warn" role="status" style={{ margin: 0 }} data-testid="station-not-kept">這個瀏覽器不保證長期保存資料（空間不夠時可能自己清掉）。請不要用無痕模式；還沒上傳的紀錄請盡快連上網路，或匯出同步檔。</p>
      )}
      {off.pending > 0 && !spent && (
        <p className="warn" role="status" style={{ margin: 0 }} data-testid="station-pending">
          有 <strong>{off.pending}</strong> 筆記在這台裝置上，還沒上傳。{off.net === 'offline' ? '網路恢復後會自動上傳。' : '正在上傳…'}
        </p>
      )}
      {off.problems.length > 0 && (
        <div className="warn stack" role="status" data-testid="station-problems">
          <span>有 {off.problems.length} 筆上傳了，但伺服器沒有照做，請告訴主辦：</span>
          <ul style={{ margin: 0, paddingInlineStart: 20 }}>
            {off.problems.slice(0, 10).map((r) => (
              <li key={r.seq}>{r.walkIn ? `現場新增「${r.walkIn.name}」` : r.kind === 'cancel' ? '取消報到' : '報到'}：{PROBLEM_LABELS[r.result ?? ''] ?? '沒有寫入'}</li>
            ))}
          </ul>
        </div>
      )}
      {off.error && <p className="error" role="alert" style={{ margin: 0 }}>{off.error}</p>}
      {note && <p className="notice" role="status" style={{ margin: 0 }} data-testid="station-sync-note">{note}</p>}
      {codeView && (
        <div className="stack sync-code" data-testid="sync-code">
          <strong>同步碼（第 {codeView.n} 份，已報到 {codeView.people} 人）</strong>
          <span className="muted">請控台在「報到站同步」掃這個 QR。之後有變動（包含取消報到），再產生一份新的給控台掃，新的會取代舊的。兩站對同一個人一站取消、一站報到時，控台先算沒報到，回線後以伺服器為準。現場新增的來賓與每一筆的時間不在同步碼裡，要用同步檔。</span>
          <Qr className="qr-sync" text={codeView.text} label="同步碼" dense />
          <label>掃不到時，把這串文字交給控台貼上
            <textarea readOnly rows={3} value={codeView.text} data-testid="sync-code-text" onFocus={(e) => e.currentTarget.select()} />
          </label>
          <div className="row"><button onClick={() => setCodeView(null)}>收起來</button></div>
        </div>
      )}
      {mode === 'clear' ? (
        <div className="warn stack" role="alertdialog" aria-label="確認清除這台裝置的資料">
          <span>確定清除這台裝置上的名單與報到紀錄？清除後要再下載名單，得先登出、重新輸入 PIN。{off.pending > 0 && <strong>還有 {off.pending} 筆沒上傳，清除後就找不回來；請先連上網路上傳；連不上就先匯出同步檔留底。</strong>}</span>
          <div className="row">
            <button className="danger" onClick={() => { setMode('idle'); setCodeView(null); void off.clear(); }} data-testid="station-clear-confirm">確定清除</button>
            <button onClick={() => setMode('idle')}>先不要</button>
          </div>
        </div>
      ) : local && (
        <div className="row">
          {off.usable && <button onClick={() => void showCode()} data-testid="station-sync-code">產生同步碼</button>}
          {off.usable && <button onClick={() => void exportFile()} data-testid="station-sync-file">匯出同步檔</button>}
          {online && off.usable && <button disabled={off.busy} onClick={() => void off.download()}>{off.busy ? '更新中…' : '更新名單'}</button>}
          <button onClick={() => setMode('clear')} data-testid="station-clear">清除這台裝置的資料…</button>
        </div>
      )}
    </section>
  );
}
