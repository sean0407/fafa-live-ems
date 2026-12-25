import 'fake-indexeddb/auto';
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { chainRecord, CHAIN_START, encodeSyncCode, makeSyncFile, mergeStationHere, type StationSnapshot } from '@fafa/core';
import { addWalkIn, openNow, sigHash, stationFile } from '../src/station-offline';
import { appendRecord, applySynced, closeStation, readStation, savePack, type StationLocal, type StationPack } from '../src/station-store';
import { placeSnapshot, readStationSync } from '../src/station-sync';

// T15：報到站的 PIN 鎖、離線時能不能報到的判斷、控台收同步碼與同步檔的規則。

const memory = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), clear: () => m.clear(), dump: () => [...m.entries()] };
};

describe('報到站的 PIN 鎖（AC-OFF-03）', () => {
  let local: ReturnType<typeof memory>;
  let session: ReturnType<typeof memory>;
  /** 重新載入這一頁（重新整理、關掉再開）：記憶體裡的東西沒了，localStorage 與 sessionStorage 還在 */
  const reopen = async () => { vi.resetModules(); return import('../src/station-lock'); };
  beforeEach(() => {
    local = memory();
    session = memory();
    vi.stubGlobal('localStorage', local);
    vi.stubGlobal('sessionStorage', session);
  });

  it('登入時只記驗證值，不記 PIN；重新開啟要輸入 PIN，對了才解開', async () => {
    let lock = await reopen();
    await lock.rememberPin('abc123', '246810');
    expect(lock.hasPin('abc123')).toBe(true);
    expect(lock.isUnlocked('abc123')).toBe(true);
    expect(JSON.stringify(local.dump())).not.toContain('246810');
    lock = await reopen();
    expect(lock.isUnlocked('abc123')).toBe(false);
    expect(await lock.unlock('abc123', '000000')).toEqual({ status: 'bad', left: 4 });
    expect(lock.isUnlocked('abc123')).toBe(false);
    expect(await lock.unlock('abc123', '246810')).toEqual({ status: 'ok' });
    expect(lock.isUnlocked('abc123')).toBe(true);
    // 別場活動的鎖是分開的
    expect(await lock.unlock('zzz999', '246810')).toEqual({ status: 'none' });
  }, 30_000);

  it('審查回歸：解鎖狀態只在記憶體——瀏覽器把分頁的 sessionStorage 還原回來（還原上次的分頁）也要重新輸入 PIN', async () => {
    let lock = await reopen();
    await lock.rememberPin('abc123', '246810');
    expect(session.dump()).toEqual([]);
    session.setItem('fafa.station.open.abc123', '1'); // 舊版留下、或被還原回來的標記
    lock = await reopen();
    expect(lock.isUnlocked('abc123')).toBe(false);
  }, 30_000);

  it('連續輸錯 5 次鎖 10 分鐘，鎖住時連正確的 PIN 也不收；時間到了可以再試，輸對後次數歸零', async () => {
    let lock = await reopen();
    await lock.rememberPin('abc123', '246810');
    lock = await reopen();
    const t0 = 1_800_000_000_000;
    for (const left of [4, 3, 2, 1]) expect(await lock.unlock('abc123', '111111', t0)).toEqual({ status: 'bad', left });
    expect(await lock.unlock('abc123', '111111', t0)).toEqual({ status: 'locked', wait: 600_000 });
    expect(await lock.unlock('abc123', '246810', t0 + 60_000)).toEqual({ status: 'locked', wait: 540_000 });
    expect(lock.lockedFor('abc123', t0 + 60_000)).toBe(540_000);
    expect(lock.isUnlocked('abc123')).toBe(false);
    expect(await lock.unlock('abc123', '111111', t0 + 600_001)).toEqual({ status: 'bad', left: 4 });
    expect(await lock.unlock('abc123', '246810', t0 + 600_002)).toEqual({ status: 'ok' });
    lock = await reopen();
    expect(await lock.unlock('abc123', '111111', t0 + 700_000)).toEqual({ status: 'bad', left: 4 });
  }, 60_000);

  it('審查回歸：同時送出很多次（連點、好幾個分頁一起試）也只算 5 次，第 5 次之後的不會開始算', async () => {
    let lock = await reopen();
    await lock.rememberPin('abc123', '246810');
    lock = await reopen();
    const t0 = 1_800_000_000_000;
    const all = await Promise.all(Array.from({ length: 12 }, (_, i) => lock.unlock('abc123', String(100000 + i), t0)));
    expect(all.filter((r) => r.status === 'bad')).toHaveLength(4);
    expect(all.filter((r) => r.status === 'locked')).toHaveLength(8);
    expect(await lock.unlock('abc123', '246810', t0 + 1000)).toMatchObject({ status: 'locked' });
    expect(lock.isUnlocked('abc123')).toBe(false);
  }, 60_000);

  it('登出或清除：驗證值、輸錯次數、解鎖狀態都拿掉', async () => {
    const lock = await reopen();
    await lock.rememberPin('abc123', '246810');
    await lock.unlock('abc123', '111111');
    lock.forgetPin('abc123');
    expect(local.dump()).toEqual([]);
    expect(lock.isUnlocked('abc123')).toBe(false);
    expect(lock.hasPin('abc123')).toBe(false);
    expect(await lock.unlock('abc123', '246810')).toEqual({ status: 'none' });
  }, 30_000);
});

describe('離線時活動算不算開放報到', () => {
  const local = (status: string, opensAt: string | null, extra: Partial<StationLocal> = {}) =>
    ({ pack: { event: { status, opensAt } }, clock: null, ...extra }) as unknown as StationLocal;
  const now = Date.parse('2027-01-22T18:00:00+08:00');

  it('已開放、進行中：可以；已結束：不行', () => {
    expect(openNow(local('checkin_open', null), now)).toBe('open');
    expect(openNow(local('live', null), now)).toBe('open');
    expect(openNow(local('ended', null), now)).toBe('over');
    expect(openNow(local('readonly', null), now)).toBe('over');
  });

  it('這台最後看到的是還沒開放：定時開放的時間到了才算；沒設定時間要工作人員確認', () => {
    expect(openNow(local('draft', null), now)).toBe('not_open');
    expect(openNow(local('draft', '2027-01-22T18:30:00+08:00'), now)).toBe('not_open');
    expect(openNow(local('draft', '2027-01-22T17:30:00+08:00'), now)).toBe('open');
    expect(openNow(local('draft', null, { opened: true }), now)).toBe('open');
    // 這台的時鐘慢了 40 分鐘（和伺服器對過時）：照伺服器的時間算
    expect(openNow(local('draft', '2027-01-22T18:30:00+08:00', { clock: { offset: 40 * 60_000, at: now } }), now)).toBe('open');
  });
});

describe('個人碼簽章的雜湊', () => {
  it('和伺服器給的名單同一個算法：「活動編號:短編號:簽章」的 SHA-256，base64url 前 22 個字', () => {
    const ev = '6f1f6c0e-1f0a-4b7e-9d59-0d2a3b4c5d6e';
    for (const sig of ['abcdefghjkmn', 'Zx9_-Aq1Bw2C', '000000000000']) {
      expect(sigHash(ev, 42, sig)).toBe(createHash('sha256').update(`${ev}:42:${sig}`).digest('base64url').slice(0, 22));
    }
    // 審查回歸：同一個簽章在不同人、不同活動身上雜湊不同（不能拿一個猜測一次比對整份名單）
    expect(sigHash(ev, 42, 'abcdefghjkmn')).not.toBe(sigHash(ev, 43, 'abcdefghjkmn'));
  });
});

describe('控台收同步碼與同步檔（AC-OFF-04）', () => {
  const keyBytes = new Uint8Array(32).fill(7);
  const key = Buffer.from(keyBytes).toString('base64url');
  const device = '00112233aabbccdd';
  const data = (n: number, ids: number[], gone: number[] = []) => ({ device, name: '一樓／手機 A', n, at: 1_800_000_000 + n, rosterVersion: 5, ids, gone });
  const snap = (n: number, ids: number[], via: 'code' | 'file' = 'code', walkIns: StationSnapshot['walkIns'] = []): StationSnapshot => ({ ...data(n, ids), via, walkIns });

  it('同步碼：掃到的文字（大小寫、前後空白不拘）讀得回來；別場活動、被改過的不收', async () => {
    const text = await encodeSyncCode(keyBytes, 'abc123', data(2, [1, 4, 9]));
    expect(await readStationSync(key, 'abc123', `  ${text.toLowerCase()}\n`)).toEqual(snap(2, [1, 4, 9]));
    expect(await readStationSync(key, 'other99', text)).toEqual({ error: expect.stringContaining('不是這場活動') });
    const last = text.at(-1) === '0' ? '1' : '0';
    expect(await readStationSync(key, 'abc123', text.slice(0, -1) + last)).toHaveProperty('error');
    expect(await readStationSync(key, 'abc123', 'FS1:')).toEqual({ error: expect.stringContaining('不完整') });
    // 審查回歸：這一站取消了誰也帶得過來（同步碼、同步檔都有）
    const withGone = await encodeSyncCode(keyBytes, 'abc123', data(3, [1], [4, 9]));
    expect(await readStationSync(key, 'abc123', withGone)).toMatchObject({ ids: [1], gone: [4, 9] });
    expect(await readStationSync(key, 'abc123', '隨便貼的文字')).toEqual({ error: '這不是同步碼，也不是同步檔。' });
  });

  it('同步檔：帶得過來現場新增的來賓；別場活動的、被改過的不收', async () => {
    const walk = chainRecord(device, CHAIN_START, { seq: 1, id: '11111111-1111-4111-8111-111111111111', kind: 'walk_in', method: 'walk_in', at: '2027-01-22T10:00:00.000Z', since: 30, walkIn: { name: '陳來賓', category: 'guest', table: null } });
    const walkIns = [{ id: walk.id, name: '陳來賓', category: 'guest', table: null, here: true }];
    const text = await makeSyncFile(keyBytes, { ...data(3, [2]), eventCode: 'abc123', walkIns, records: [walk] });
    expect(await readStationSync(key, 'abc123', text)).toEqual(snap(3, [2], 'file', walkIns));
    expect(await readStationSync(key, 'zzz999', text)).toEqual({ error: '這個同步檔是別場活動的。' });
    expect(await readStationSync(key, 'abc123', text.replace('陳來賓', '王來賓'))).toEqual({ error: expect.stringContaining('被改過') });
  });

  it('同一站後一份取代前一份；同一份重掃、比較舊的不換；不同站各留各的', () => {
    const one = placeSnapshot({}, snap(1, [1, 2, 3]))!;
    expect(one[device]!.ids).toEqual([1, 2, 3]);
    // 第 2 份裡 3 號取消了：整份取代，不是加上去
    const two = placeSnapshot(one, snap(2, [1, 2]))!;
    expect(two[device]!.ids).toEqual([1, 2]);
    expect(placeSnapshot(two, snap(2, [1, 2]))).toBeNull();
    expect(placeSnapshot(two, snap(1, [1, 2, 3]))).toBeNull();
    const other = placeSnapshot(two, { ...snap(1, [7]), device: 'ffeeddccbbaa0011', name: '二樓' })!;
    expect(Object.keys(other).sort()).toEqual([device, 'ffeeddccbbaa0011'].sort());
  });

  it('同步碼帶不了現場新增：用同步碼取代同步檔時，先前帶進來的來賓留著；新的同步檔則整份換掉', () => {
    const walkIns = [{ id: 'w1', name: '陳來賓', category: 'guest', table: null, here: true }];
    const withFile = placeSnapshot({}, snap(1, [1], 'file', walkIns))!;
    const afterCode = placeSnapshot(withFile, snap(2, [1, 2]))!;
    expect(afterCode[device]).toMatchObject({ n: 2, via: 'code', ids: [1, 2], walkIns });
    const afterFile = placeSnapshot(afterCode, snap(3, [1, 2], 'file', []))!;
    expect(afterFile[device]!.walkIns).toEqual([]);
  });
});

const syncKey = Buffer.from(new Uint8Array(32).fill(7)).toString('base64url');
let made = 0;
/** 這台存好一場活動的名單：三個人，3 號伺服器說已報到 */
async function saved(): Promise<string> {
  const code = `st${++made}`;
  await savePack(code, {
    v: 1, at: new Date().toISOString(),
    event: { id: 'e1', code, name: '尾牙', date: '2099-01-22', status: 'checkin_open', opensAt: null, rosterVersion: 1, codeFloor: 0 },
    station: { id: 's1', label: '入口／手機 A' }, look: {} as StationPack['look'], syncKey,
    roster: ['甲一', '乙二', '丙三'].map((n, i) => ({ i: `a${i + 1}`, s: i + 1, n, e: null, d: null, t: null, f: null, h: 'h' })),
    here: [[3, 100]],
  }, null, { wipes: 0, rev: null });
  return code;
}
const uuid = () => crypto.randomUUID();
const record = (code: string, s: number, kind: 'checkin' | 'cancel' = 'checkin') => appendRecord(code, uuid(), () => ({ kind, method: 'search', at: new Date().toISOString(), since: 0, s }));

describe('離線時現場新增的同名確認', () => {
  it('兩個分頁同時新增同名的人：只會記一位，另一個要先問', async () => {
    const code = await saved();
    const got = await Promise.all([addWalkIn(code, uuid(), { name: '陳來賓', same: 'ask' }), addWalkIn(code, uuid(), { name: '陳來賓', same: 'ask' })]);
    expect(got.map((r) => r.kind).sort()).toEqual(['ok', 'same_name']);
    expect((await readStation(code)).records).toHaveLength(1);
  });
  it('只有明確選「另外新增」才略過；同一個編號重送不再問', async () => {
    const code = await saved();
    expect(await addWalkIn(code, uuid(), { name: '甲一' })).toMatchObject({ kind: 'same_name', rows: [{ id: 'a1' }] });
    const id = uuid();
    expect(await addWalkIn(code, id, { name: '甲一', same: 'new' })).toMatchObject({ kind: 'ok' });
    expect(await addWalkIn(code, id, { name: '甲一', same: 'ask' })).toMatchObject({ kind: 'ok' });
    expect((await readStation(code)).records).toHaveLength(1);
  });
});

describe('只剩沒上傳的紀錄時匯出同步檔', () => {
  it('不含名單，也不取代控台先前收下的那一份：先前算已報到的人都還在', async () => {
    const code = await saved();
    const sent = (await record(code, 1)).record!;
    await applySynced(code, [{ id: sent.id, result: 'ok' }], { here: [[1, 200], [3, 100]], status: 'live', opensAt: null }, null);
    const read = async () => {
      const f = (await stationFile(code))!;
      const snap = await readStationSync(syncKey, code, f.text);
      if ('error' in snap) throw new Error(snap.error);
      return { f, snap };
    };
    const full = await read();
    expect(full.snap.ids).toEqual([1, 3]);
    let stations = placeSnapshot({}, full.snap)!;
    await record(code, 2);
    await record(code, 3, 'cancel');
    await addWalkIn(code, uuid(), { name: '陳來賓', same: 'ask' });
    expect(await closeStation(code)).toBe(3);

    const rest = await read();
    expect(rest.snap).toMatchObject({ ids: [2], gone: [3], walkIns: [{ name: '陳來賓' }] });
    for (const n of ['甲一', '乙二', '丙三']) expect(rest.f.text).not.toContain(n);
    stations = placeSnapshot(stations, rest.snap)!;
    const byShort = new Map([[1, 'a1'], [2, 'a2'], [3, 'a3']]);
    // 伺服器先前說 3 號已報到；1 號只有先前那一份同步檔知道
    expect([...mergeStationHere(['a3'], byShort, Object.values(stations)).here].sort()).toEqual(['a1', 'a2']);
    // 上傳過的取消不算：他後來又報到了沒有，這台已經不知道
    expect(rest.f.text).not.toContain(sent.id);
    // 再匯出一次：取代同一份，不會越疊越多
    expect(Object.keys(placeSnapshot(stations, (await read()).snap)!)).toHaveLength(2);
  });
  it('上傳過的現場新增、之後離線取消，再停用：匯出的同步檔仍寫明這位沒報到', async () => {
    const code = await saved();
    const added = await addWalkIn(code, uuid(), { name: '陳來賓', same: 'ask' });
    if (added.kind !== 'ok') throw new Error(added.kind);
    const walk = (await readStation(code)).records[0]!;
    await applySynced(code, [{ id: walk.id, result: 'ok', s: 9 }], { here: [[3, 100], [9, 50]], status: 'live', opensAt: null }, null);
    await appendRecord(code, uuid(), () => ({ kind: 'cancel', method: 'search', at: new Date().toISOString(), since: 0, w: walk.id }));
    expect(await closeStation(code)).toBe(1);
    const text = (await stationFile(code))!.text;
    expect(JSON.parse(text)).toMatchObject({ ids: [], gone: [9] });
    expect((JSON.parse(text) as { records: object[] }).records[0]).not.toHaveProperty('short');
  });
  it('到期、還沒整理過：上傳過的取消不會被當成現在沒報到', async () => {
    const code = await saved();
    const gone = (await record(code, 3, 'cancel')).record!;
    const back = (await record(code, 3)).record!;
    await applySynced(code, [{ id: gone.id, result: 'ok' }, { id: back.id, result: 'ok' }], { here: [[3, 300]], status: 'live', opensAt: null }, null);
    await record(code, 1);
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2099-01-25T00:00:00') });
    try {
      const f = JSON.parse((await stationFile(code))!.text) as { ids: number[]; gone: number[]; records: unknown[] };
      expect([f.ids, f.gone, f.records.length]).toEqual([[1], [], 1]);
    } finally { vi.useRealTimers(); }
  });
});
