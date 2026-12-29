import { describe, expect, it } from 'vitest';
import { buildWatch, cleanReport, deviceOs, GONE_MS, holderState, HOST_QUIET_MS, keepLeft, LEFT_KEEP_MS, mergeDevices, roomDevice, STATION_QUIET_MS, type RoomDevice, type WatchRow } from '../src/watch';

// 顧場畫面的規則：純計算，不需要資料庫。

const NOW = Date.UTC(2027, 0, 20, 11, 0, 0);
const iso = (agoMs: number) => new Date(NOW - agoMs).toISOString();
const MIN = 60_000;
const db = (o: Partial<WatchRow> = {}): WatchRow => ({
  status: 'live', offline: null, holder: 'aaaaaaaa', members: [{ id: 'u1', email: 'host@example.test' }], stations: [], stages: [], errors: [], server: [], ...o,
});
const con = (o: Partial<RoomDevice> = {}): RoomDevice => ({ role: 'console', key: 'console:aaaaaaaa', dev: 'aaaaaaaa', user: 'u1', os: 'Mac', seen: NOW, ...o });
const station = (id: string, seenAgo: number, o: Partial<WatchRow['stations'][number]> = {}) => ({ id, device: null, label: '入口', name: '報到站', createdAt: iso(5 * 60 * MIN), seenAt: iso(seenAgo), ...o });

describe('後台總覽：主控的電腦連著沒有', () => {
  it('還沒開場、連著、關掉或太久沒回應、連著的是別台、問不到房間', () => {
    expect(holderState(null, null, NOW)).toBe('off');
    expect(holderState('aaaaaaaa', null, NOW)).toBe('unknown');
    expect(holderState('aaaaaaaa', [con({ seen: NOW - HOST_QUIET_MS })], NOW)).toBe('on');
    expect(holderState('aaaaaaaa', [con({ seen: NOW - HOST_QUIET_MS - 1 })], NOW)).toBe('away');
    expect(holderState('aaaaaaaa', [con({ left: 'closed' })], NOW)).toBe('away');
    // 開著控台但不是主控的那一台不算
    expect(holderState('aaaaaaaa', [con({ dev: 'bbbbbbbb', key: 'console:bbbbbbbb' })], NOW)).toBe('away');
  });
});

describe('房間那一半：哪一台、多久沒回應', () => {
  it('只算通過驗證的控台與舞台；最後回應取連上與最近一次 ping 較晚的', () => {
    expect(roomDevice({ role: null, openedAt: 1 }, 2)).toBeNull();
    expect(roomDevice({ role: 'attendee', attendeeId: 'x', openedAt: 1 }, 2)).toBeNull();
    expect(roomDevice(null, undefined)).toBeNull();
    expect(roomDevice({ role: 'stage', pairing: 'p1', openedAt: 10, os: 'Windows' }, undefined)).toEqual({ role: 'stage', key: 'stage:p1', pairing: 'p1', os: 'Windows', seen: 10 });
    expect(roomDevice({ role: 'console', userId: 'u1', dev: 'aaaaaaaa', openedAt: 10 }, 99)).toMatchObject({ key: 'console:aaaaaaaa', seen: 99 });
  });

  it('同一台開兩個分頁算一台；連回來的不列在離開的；離開太久、太多的丟掉', () => {
    const live = [con({ seen: NOW - 9 }), con({ seen: NOW - 5 })];
    const left = [con({ left: 'dropped' }), con({ key: 'console:b', seen: NOW - LEFT_KEEP_MS }), con({ key: 'console:c', left: 'closed' })];
    expect(mergeDevices(live, left, NOW).map((d) => [d.key, d.seen])).toEqual([['console:aaaaaaaa', NOW - 5], ['console:c', NOW]]);
    let list: RoomDevice[] = [];
    for (let i = 0; i < 50; i += 1) list = keepLeft(list, con({ key: `k${i % 40}` }), NOW);
    expect(list).toHaveLength(30);
    expect(new Set(list.map((d) => d.key)).size).toBe(30);
  });

  it('換網路後留下的舊連線：不會蓋掉後來的正常關閉，也不會讓收工的那台像是沒回應；還開著的另一個分頁照樣算連著', () => {
    const closed = con({ left: 'closed', seen: NOW - MIN });
    const stale = con({ seen: NOW - 10 * MIN });
    expect(keepLeft([closed], { ...stale, left: 'dropped' }, NOW)).toEqual([closed]);
    expect(mergeDevices([stale], [closed], NOW)).toEqual([closed]);
    const tab = con({ seen: NOW - 70_000 });
    expect(mergeDevices([tab], [closed], NOW)).toEqual([tab]);
  });

  it('瀏覽器的自我介紹只留大類', () => {
    expect(deviceOs('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130')).toBe('Windows');
    expect(deviceOs('Mozilla/5.0 (Linux; Android 15; SM-X210)')).toBe('Android');
    expect(deviceOs('curl/8')).toBeNull();
    expect(deviceOs(null)).toBeNull();
  });
});

describe('合成一份：狀態與順序', () => {
  const states = (row: WatchRow, room: RoomDevice[] | null) => buildWatch(row, room, NOW).devices.map((d) => `${d.id} ${d.state}`);

  it('沒回應、斷線、關掉分得出來；斷了很久算收工；要處理的排前面', () => {
    expect(states(db(), [
      con({ key: 'console:ok', seen: NOW - HOST_QUIET_MS }),
      con({ key: 'console:quiet', seen: NOW - HOST_QUIET_MS - 1 }),
      con({ key: 'console:drop', left: 'dropped', seen: NOW - MIN }),
      con({ key: 'console:bye', left: 'closed', seen: NOW - MIN }),
      con({ key: 'console:old', left: 'dropped', seen: NOW - GONE_MS - 1 }),
    ])).toEqual(['console:drop dropped', 'console:quiet quiet', 'console:ok online', 'console:bye closed', 'console:old closed']);
  });

  it('主控看裝置；被移出組織的人、解除配對的舞台不列', () => {
    const w = buildWatch(db({ stages: [{ id: 'p1', pairedAt: iso(MIN), seenAt: null }] }), [
      con(), con({ key: 'console:x', dev: 'bbbbbbbb' }), con({ key: 'console:gone', user: 'u9' }),
      { role: 'stage', key: 'stage:p1', pairing: 'p1', seen: NOW }, { role: 'stage', key: 'stage:p2', pairing: 'p2', seen: NOW },
    ], NOW);
    expect(w.devices.map((d) => [d.id, d.holder, d.paired, d.where])).toEqual([
      ['console:aaaaaaaa', true, false, 'host@example.test'], ['console:x', false, false, 'host@example.test'], ['stage:p1', false, true, null]]);
  });

  it('配對過、沒連著的舞台照列；房間問不到時不亂說舞台的狀態，報到站照樣有', () => {
    const row = db({ stages: [{ id: 'p1', pairedAt: iso(MIN), seenAt: iso(MIN) }], stations: [station('s1', MIN)] });
    expect(states(row, [])).toEqual(['station:s1 online', 'stage:p1 closed']);
    expect(states(row, null)).toEqual(['station:s1 online']);
    expect(buildWatch(row, null, NOW).room).toBe(false);
  });

  it('報到站：同一個瀏覽器重新登入，舊紀錄不列；不同台就算同名、接連登入，壞掉的那台還是看得到', () => {
    const [d1, d2] = ['1'.repeat(16), '2'.repeat(16)];
    const relogin = [station('old', 5 * MIN, { device: d1 }), station('new', 0, { device: d1, createdAt: iso(4.5 * MIN) })];
    expect(states(db({ stations: relogin }), [])).toEqual(['station:new online']);
    // A 登入後馬上斷網，一分鐘後 B 用同一個入口、同一個名稱登入
    expect(states(db({ stations: [station('dead', 5 * MIN, { device: d1 }), station('ok', 0, { device: d2, createdAt: iso(4.5 * MIN) })] }), [])).toEqual(['station:dead quiet', 'station:ok online']);
    // 不知道是哪一台（舊的紀錄）：兩筆都留
    expect(states(db({ stations: [station('dead', 5 * MIN), station('ok', 0, { createdAt: iso(4.5 * MIN) })] }), [])).toEqual(['station:dead quiet', 'station:ok online']);
    expect(states(db({ stations: [station('edge', STATION_QUIET_MS)] }), [])).toEqual(['station:edge online']);
  });

  it('錯誤掛在那一台底下；名單上沒有的另外列；輸出沒有使用者編號', () => {
    const e = (kind: 'console' | 'stage' | 'station', device: string) => ({ kind, device, name: 'TypeError', place: 'a.js:1:2', count: 2, at: iso(0) });
    const w = buildWatch(db({ stations: [station('s1', 0)], errors: [e('console', 'aaaaaaaa'), e('stage', 'aaaaaaaa'), e('station', 's1')] }), [con()], NOW);
    expect(w.devices.map((d) => d.errors.length)).toEqual([1, 1]);
    expect(w.others).toEqual([{ kind: 'stage', name: 'TypeError', place: 'a.js:1:2', count: 2, at: iso(0) }]);
    expect(JSON.stringify(w)).not.toMatch(/"u1"|members/);
  });
});

describe('現場電腦送來的錯誤只留形狀對的', () => {
  it('訊息、姓名、網址都進不來；種類怪的丟掉、位置怪的清空、次數有上限', () => {
    expect(cleanReport({ errors: [
      { name: 'TypeError', place: 'index-AbC_1.js:1:2345', n: 3, message: '王小明' },
      { name: '王小明', place: 'a.js:1:1' }, { name: 'AliceChen', place: 'a.js:1:1' }, { name: 'Error', place: 'https://x/王小明' }, { name: 'Error', place: 'a.js:1:1', n: 1e9 }, null, 5,
    ] })).toEqual([{ name: 'TypeError', place: 'index-AbC_1.js:1:2345', n: 3 }, { name: 'Error', place: '', n: 1 }, { name: 'Error', place: 'a.js:1:1', n: 9999 }]);
    expect(cleanReport({})).toEqual([]);
    expect(cleanReport({ errors: Array.from({ length: 50 }, () => ({ name: 'Error' })) })).toHaveLength(20);
  });
});
