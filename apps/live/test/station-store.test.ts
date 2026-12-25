import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  appendRecord, applySynced, clearStation, closeStation, hasStationPack, hereNow, noteHere, readStation, savePack, sweepStations, takeSnapshot,
  type StationPack,
} from '../src/station-store';

// T15 審查回歸：報到站存在這台裝置上的名單與紀錄，在下載、清除、補傳、詢問互相交錯時不能寫回舊的東西。

let n = 0;
const code = () => `ev${++n}`;
const pack = (here: [number, number][] = [], extra: Partial<StationPack['event']> = {}): StationPack => ({
  v: 1, at: new Date().toISOString(),
  event: { id: 'e1', code: 'x', name: '尾牙', date: '2099-01-22', status: 'checkin_open', opensAt: null, rosterVersion: 1, codeFloor: 0, ...extra },
  station: { id: 's1', label: '入口／手機 A' },
  look: {} as StationPack['look'],
  syncKey: 'k',
  roster: [1, 2, 3].map((s) => ({ i: `a${s}`, s, n: `人${s}`, e: null, d: null, t: null, f: null, h: 'h' })),
  here,
});
const before = async (c: string) => { const d = await readStation(c); return { wipes: d.meta?.wipes ?? 0, rev: d.local ? d.local.rev ?? 0 : null }; };
const checkin = (s: number) => () => ({ kind: 'checkin' as const, method: 'search' as const, at: new Date().toISOString(), since: 0, s });

describe('下載名單和清除交錯', () => {
  it('下載送出之後這台被清除（登出、停用、另一個分頁按了清除）：晚回來的名單不存', async () => {
    const c = code();
    await savePack(c, pack(), null, await before(c));
    const asked = await before(c);      // 第二次下載送出
    await clearStation(c);              // 這時被清除
    expect(await savePack(c, pack(), null, asked)).toBeNull();
    expect(await hasStationPack(c)).toBe(false);
    // 清除之後重新開始的下載照常存
    expect(await savePack(c, pack(), null, await before(c))).not.toBeNull();
    expect(await hasStationPack(c)).toBe(true);
  });

  it('清除之後裝置編號與序號接著用（伺服器看得出中間少了哪一段）', async () => {
    const c = code();
    await savePack(c, pack(), null, await before(c));
    const first = (await appendRecord(c, crypto.randomUUID(), checkin(1))).record!;
    await clearStation(c);
    await savePack(c, pack(), null, await before(c));
    const second = (await appendRecord(c, crypto.randomUUID(), checkin(2))).record!;
    expect(second.device).toBe(first.device);
    expect(second.seq).toBe(first.seq + 1);
    expect(second.prev).toBe(first.hash);
  });
});

describe('活動日過後自動清除（AC-OFF-03）', () => {
  it('活動日結束後 24 小時內還在，過了就清掉名單與紀錄；其他場不受影響', async () => {
    const [old, later] = [code(), code()];
    await savePack(old, pack([], { date: '2098-01-22' }), null, await before(old));
    const sent = (await appendRecord(old, crypto.randomUUID(), checkin(1))).record!;
    await applySynced(old, [{ id: sent.id, result: 'ok' }], null, null);
    await savePack(later, pack([], { date: '2098-03-22' }), null, await before(later));
    // 和程式一樣用這台裝置的當地時間
    const dayEnd = new Date('2098-01-23T00:00:00').getTime();
    expect(await sweepStations(dayEnd + 23 * 3600_000)).not.toContain(old);
    expect(await hasStationPack(old)).toBe(true);
    expect(await sweepStations(dayEnd + 25 * 3600_000)).toContain(old);
    expect(await hasStationPack(old)).toBe(false);
    expect((await readStation(old)).records).toEqual([]);
    expect(await hasStationPack(later)).toBe(true);
  });
});

describe('活動日過了還有沒上傳的報到', () => {
  const dayEnd = new Date('2098-01-23T00:00:00').getTime();
  const HOUR = 3600_000;
  it('只清名單和上傳過的紀錄；沒上傳的留著，上傳完才整份清掉', async () => {
    const c = code();
    await savePack(c, pack([[3, 9]], { date: '2098-01-22' }), null, await before(c));
    const sent = (await appendRecord(c, crypto.randomUUID(), checkin(1))).record!;
    await applySynced(c, [{ id: sent.id, result: 'ok' }], null, null);
    const kept = (await appendRecord(c, crypto.randomUUID(), checkin(2))).record!;
    expect(await sweepStations(dayEnd + 25 * HOUR)).not.toContain(c);
    const d = await readStation(c);
    expect([d.local!.pack.roster, d.local!.pack.here]).toEqual([[], []]);
    expect(d.records.map((r) => [r.id, r.sent])).toEqual([[kept.id, false]]);
    // 同步檔還匯得出來
    expect((await takeSnapshot(c))!.records.map((r) => r.id)).toEqual([kept.id]);
    await applySynced(c, [{ id: kept.id, result: 'ok' }], null, null);
    expect(await sweepStations(dayEnd + 26 * HOUR)).toContain(c);
    expect(await hasStationPack(c)).toBe(false);
  });

  it('一直沒上傳：最多多留 7 天', async () => {
    const c = code();
    await savePack(c, pack([], { date: '2098-01-22' }), null, await before(c));
    await appendRecord(c, crypto.randomUUID(), checkin(2));
    expect(await sweepStations(dayEnd + 7 * 24 * HOUR)).not.toContain(c);
    expect(await sweepStations(dayEnd + 8 * 24 * HOUR + HOUR)).toContain(c);
    expect((await readStation(c)).records).toEqual([]);
  });
});

describe('主辦停用這台的連結', () => {
  const HOUR = 3600_000;
  it('沒有還沒上傳的：整份清掉；沒存過名單的也不會出錯', async () => {
    const c = code();
    await savePack(c, pack([[3, 9]]), null, await before(c));
    const sent = (await appendRecord(c, crypto.randomUUID(), checkin(1))).record!;
    await applySynced(c, [{ id: sent.id, result: 'ok' }], null, null);
    expect(await closeStation(c)).toBe(0);
    expect(await readStation(c)).toMatchObject({ local: null, records: [] });
    expect(await closeStation(code())).toBe(0);
  });

  it('有還沒上傳的：名單、誰已報到、上傳過的馬上清，沒上傳的留著；不能再記新的，路上的下載不存', async () => {
    const c = code();
    await savePack(c, pack([[3, 9]]), null, await before(c));
    const sent = (await appendRecord(c, crypto.randomUUID(), checkin(1))).record!;
    await applySynced(c, [{ id: sent.id, result: 'ok' }], null, null);
    const kept = (await appendRecord(c, crypto.randomUUID(), checkin(2))).record!;
    const asked = await before(c);
    expect(await closeStation(c)).toBe(1);
    const d = await readStation(c);
    expect([d.local!.pack.roster, d.local!.pack.here]).toEqual([[], []]);
    expect(d.records).toEqual([kept]);
    expect(JSON.stringify(d)).not.toContain('人1');
    expect((await appendRecord(c, crypto.randomUUID(), checkin(3))).record).toBeNull();
    expect(await savePack(c, pack(), null, asked)).toBeNull();
    // 另一個分頁也收到停用：一樣留著
    expect(await closeStation(c)).toBe(1);
  });

  it('從停用那一刻起最多留 7 天；再次收到停用不會重新算', async () => {
    const c = code();
    const t = Date.now();
    await savePack(c, pack(), null, await before(c));
    await appendRecord(c, crypto.randomUUID(), checkin(2));
    await closeStation(c, t);
    await closeStation(c, t + 5 * 24 * HOUR);
    expect(await sweepStations(t + 7 * 24 * HOUR - HOUR)).not.toContain(c);
    expect((await readStation(c)).records).toHaveLength(1);
    expect(await sweepStations(t + 7 * 24 * HOUR + HOUR)).toContain(c);
    expect(await readStation(c)).toMatchObject({ local: null, records: [] });
  });

  it('換新連結登入後重新下載名單：恢復成一般的狀態，沒上傳的還在', async () => {
    const c = code();
    await savePack(c, pack(), null, await before(c));
    await appendRecord(c, crypto.randomUUID(), checkin(2));
    await closeStation(c);
    await savePack(c, pack(), null, await before(c));
    expect((await appendRecord(c, crypto.randomUUID(), checkin(3))).record).not.toBeNull();
    expect((await readStation(c)).records).toHaveLength(2);
  });
});

describe('只剩沒上傳的紀錄時補傳（到期或停用）', () => {
  const state = { here: [[1, 5], [2, 6], [3, 7]] as [number, number][], status: 'live', opensAt: null };
  afterEach(() => { vi.useRealTimers(); });
  const expired = async () => {
    const c = code();
    await savePack(c, pack([[3, 9]], { date: '2098-01-22' }), null, await before(c));
    return c;
  };
  const twoPending = async (c: string) => [(await appendRecord(c, crypto.randomUUID(), checkin(1))).record!, (await appendRecord(c, crypto.randomUUID(), checkin(2))).record!] as const;
  it.each(['到期', '停用'])('%s：整場的報到狀態不寫回來；傳完一筆刪一筆，最後一筆傳完整份清掉', async (why) => {
    const c = await expired();
    const [a, b] = await twoPending(c);
    if (why === '停用') await closeStation(c); else {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2098-01-25T00:00:00') });
      await sweepStations();
    }
    await applySynced(c, [{ id: a.id, result: 'ok' }], state, null);
    const d = await readStation(c);
    expect(d.local!.pack.here).toEqual([]);
    expect(d.records.map((r) => r.id)).toEqual([b.id]);
    expect(await applySynced(c, [{ id: b.id, result: 'not_found' }], state, null)).toBeNull();
    expect(await readStation(c)).toMatchObject({ local: null, records: [] });
  });
});

describe('比較舊的回應不蓋掉比較新的狀態', () => {
  it('線上報到成功馬上記進這台；在那之前送出的詢問晚回來，不會把他蓋掉', async () => {
    const c = code();
    await savePack(c, pack(), null, await before(c));
    const rev = (await readStation(c)).local!.rev!;                 // 詢問送出
    await noteHere(c, 'a2', 1_800_000_000);                         // 這時線上報到了 2 號
    await applySynced(c, [], { here: [], status: 'checkin_open', opensAt: null }, null, rev); // 舊的回應回來
    const d = await readStation(c);
    expect(d.local!.pack.here).toEqual([[2, 1_800_000_000]]);
    // 沒有被別的更新插隊的詢問照常寫
    await applySynced(c, [], { here: [[1, 5], [2, 6]], status: 'checkin_open', opensAt: null }, null, d.local!.rev);
    expect((await readStation(c)).local!.pack.here).toEqual([[1, 5], [2, 6]]);
  });

  it('線上取消馬上從這台的狀態拿掉；同一個人報到兩次留比較早的時間；名單上沒有的人不動', async () => {
    const c = code();
    await savePack(c, pack([[1, 100]]), null, await before(c));
    await noteHere(c, 'a1', 500);
    expect((await readStation(c)).local!.pack.here).toEqual([[1, 100]]);
    await noteHere(c, 'a1', null);
    expect((await readStation(c)).local!.pack.here).toEqual([]);
    expect(await noteHere(c, 'nobody', 5)).toBeNull();
  });

  it('下載名單的這段時間報到狀態被更新過：名單換新的，報到狀態留比較新的那一份', async () => {
    const c = code();
    await savePack(c, pack(), null, await before(c));
    const asked = await before(c);
    await noteHere(c, 'a3', 77);
    const saved = await savePack(c, pack([], { rosterVersion: 2 }), null, asked);
    expect(saved!.pack.event.rosterVersion).toBe(2);
    expect(saved!.pack.here).toEqual([[3, 77]]);
  });

  it('補傳的回應一定寫，並把紀錄標成已上傳；伺服器說還沒開放時，「主辦已經開放」的確認作廢', async () => {
    const c = code();
    await savePack(c, pack([], { status: 'draft' }), null, await before(c));
    const { updateStation } = await import('../src/station-store');
    await updateStation(c, (prev) => (prev ? { ...prev, opened: true } : null));
    const r = (await appendRecord(c, crypto.randomUUID(), checkin(1))).record!;
    await noteHere(c, 'a2', 9); // rev 變了也照寫
    const next = await applySynced(c, [{ id: r.id, result: 'ok' }], { here: [[1, 3]], status: 'draft', opensAt: null }, null);
    expect(next!.pack.here).toEqual([[1, 3]]);
    expect(next!.opened).toBeUndefined();
    expect((await readStation(c)).records.map((x) => [x.sent, x.result])).toEqual([[true, 'ok']]);
  });
});

describe('現場新增的來賓上傳之後', () => {
  it('還沒上傳的取消對得到他：伺服器的狀態用短編號，這台的取消指的是那筆新增紀錄', async () => {
    const c = code();
    await savePack(c, pack(), null, await before(c));
    const walk = (await appendRecord(c, crypto.randomUUID(), () => ({ kind: 'walk_in', method: 'walk_in', at: new Date().toISOString(), since: 0, walkIn: { name: '陳來賓', category: 'guest', table: null } }))).record!;
    // 新增那一筆上傳了：伺服器給他短編號 9，並回報他已報到
    await applySynced(c, [{ id: walk.id, result: 'ok', s: 9 }], { here: [[9, 50]], status: 'checkin_open', opensAt: null }, null);
    expect([...hereNow((await readStation(c)).local!, (await readStation(c)).records).keys()]).toEqual(['9']);
    // 這時在沒有網路的情況下取消他
    await appendRecord(c, crypto.randomUUID(), () => ({ kind: 'cancel', method: 'search', at: new Date().toISOString(), since: 0, w: walk.id }));
    const d = await readStation(c);
    expect([...hereNow(d.local!, d.records).keys()]).toEqual([]);
  });
});

describe('同步碼的次數', () => {
  it('內容和次數在同一筆交易裡拿：同時產生兩份，次數不同，各自帶著當下的紀錄', async () => {
    const c = code();
    await savePack(c, pack(), null, await before(c));
    await appendRecord(c, crypto.randomUUID(), checkin(1));
    const [a, b] = await Promise.all([takeSnapshot(c), takeSnapshot(c)]);
    expect([a!.meta.n, b!.meta.n].sort()).toEqual([1, 2]);
    expect(a!.records).toHaveLength(1);
    expect((await takeSnapshot(c))!.meta.n).toBe(3);
    expect(await takeSnapshot('nothing-here')).toBeNull();
  });
});
