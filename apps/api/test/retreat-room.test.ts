import { describe, expect, it, vi } from 'vitest';
import { EventRoom } from '../src/room.js';
import { RoomShard } from '../src/shard.js';

// 退回並清除之後房間清空（AC-ONE-11）：場景、抽獎畫面上的姓名、問答都不留；大家斷開重連；移除過的人照樣連不上。不需要資料庫。
vi.mock('cloudflare:workers', () => ({ DurableObject: class { constructor(readonly ctx: unknown, readonly env: unknown) {} } }));
vi.mock('../src/db.js', () => ({ queryOnce: vi.fn() }));
vi.mock('../src/errors.js', () => ({ recordError: vi.fn(async () => undefined) }));
vi.stubGlobal('WebSocketRequestResponsePair', class {});

const EVENT = '11111111-1111-4111-8111-111111111111';
function disk(first: [string, unknown][]) {
  const store = new Map<string, unknown>(first);
  const put = async (k: string | Record<string, unknown>, v?: unknown) => { if (typeof k === 'string') store.set(k, v); else for (const [a, b] of Object.entries(k)) store.set(a, b); };
  return { store, storage: { get: async (k: string) => store.get(k), put, deleteAll: async () => store.clear(), deleteAlarm: async () => undefined, getAlarm: async () => null, setAlarm: async () => undefined } };
}
const socket = () => {
  const closed: string[] = [], att = { role: 'stage', eventId: EVENT, openedAt: 0, exp: Math.floor(Date.now() / 1000) + 600 };
  return { closed, readyState: 1, send: () => undefined, close: (_c: number, why: string) => { closed.push(why); }, deserializeAttachment: () => att, serializeAttachment: () => undefined };
};
function makeRoom() {
  const d = disk([['state', { eventId: EVENT, seq: 9, scene: 'draw', draw: { phase: 'revealed', winners: [{ n: '王小明' }] } }], ['revoked', { 'u:x': 5 }], ['left', [{}]]]);
  const ws = socket();
  const shards = { bad: new Set<string>(), reset: [] as string[] };
  const ROOM_SHARD = { idFromName: (n: string) => n, get: (n: string) => ({ reset: async () => { if (shards.bad.has(n)) throw new Error('沒有回應'); shards.reset.push(n.split(':')[1]!); } }) };
  const room = new EventRoom({ storage: d.storage, getWebSockets: () => [ws], setWebSocketAutoResponse: () => undefined, waitUntil: () => undefined } as never, { ROOM_SHARD } as never);
  return { ...d, room, ws, shards };
}

describe('退回並清除：房間', () => {
  it('清空房間與每個分片、切斷連線；移除過的人還記得；同一輪再通知一次不會再清', async () => {
    const r = makeRoom();
    expect(await r.room.reset(EVENT, 3, 1)).toBe(true);
    expect([...r.store.keys()].sort()).toEqual(['revoked', 'round']);
    expect(r.store.get('revoked')).toEqual({ 'u:x': 5 });
    expect(r.ws.closed).toEqual(['expired']);
    expect(r.shards.reset).toEqual(['0', '1', '2']);
    // 已經重新開始、現場有新的畫面：晚到的通知不能把它清掉
    r.store.set('state', { eventId: EVENT, seq: 1, scene: 'welcome' });
    expect(await r.room.reset(EVENT, 3, 1)).toBe(true);
    expect(r.store.has('state')).toBe(true);
    expect(r.ws.closed).toHaveLength(1);
    // 復原是換回原本那一輪：也要清
    expect(await r.room.reset(EVENT, 3, 0)).toBe(true);
    expect(r.store.has('state')).toBe(false);
  });
  it('有分片沒清到：說沒清完；下一次只補那一片，不動已經開始的現場', async () => {
    const r = makeRoom();
    r.shards.bad.add(`${EVENT}:1`);
    expect(await r.room.reset(EVENT, 3, 1)).toBe(false);
    r.store.set('state', { eventId: EVENT, seq: 1, scene: 'welcome' });
    r.shards.bad.clear(); r.shards.reset.length = 0;
    expect(await r.room.reset(EVENT, 3, 1)).toBe(true);
    expect(r.shards.reset).toEqual(['1']);
    expect(r.store.has('state')).toBe(true);
  });
  it('整場已經刪掉的房間不會被清成可以用的；分片清空後舊的個人 QR 照樣不能用', async () => {
    const r = makeRoom();
    r.store.set('wiped', { eventId: EVENT, left: [], tries: 1 });
    expect(await r.room.reset(EVENT, 3, 1)).toBe(true);
    expect(r.store.has('wiped')).toBe(true);
    const d = disk([['codeFloor', 4], ['state', {}]]);
    const shard = new RoomShard({ storage: d.storage, getWebSockets: () => [], setWebSocketAutoResponse: () => undefined } as never, {} as never);
    await shard.reset();
    expect([...d.store]).toEqual([['codeFloor', 4]]);
    d.store.set('wiped', true);
    await shard.reset();
    expect(d.store.get('wiped')).toBe(true);
  });
});
