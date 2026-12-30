import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryOnce } from '../src/db.js';
import { EventRoom } from '../src/room.js';
import { RoomShard } from '../src/shard.js';

// 照片牆的廣播（AC-GAM-15）：拿掉的照片一定要從大螢幕消失、手機一定知道現在收不收。不需要資料庫，也不需要 Workers 環境。
vi.mock('cloudflare:workers', () => ({ DurableObject: class { constructor(readonly ctx: unknown, readonly env: unknown) {} } }));
vi.mock('../src/db.js', () => ({ queryOnce: vi.fn() }));
vi.mock('../src/errors.js', () => ({ recordError: vi.fn(async () => undefined) }));
vi.stubGlobal('WebSocketRequestResponsePair', class {});

const EVENT = '11111111-1111-4111-8111-111111111111';
type Sent = { t: string; n?: number; v?: unknown; photo?: number };
const socket = (role: string) => {
  const sent: Sent[] = [], att = { role, eventId: EVENT, openedAt: 0, exp: Math.floor(Date.now() / 1000) + 600, ...(role === 'attendee' ? { attendeeId: 'a1', codeVersion: 1 } : {}) };
  return { sent, readyState: 1, send: (d: string) => { sent.push(JSON.parse(d) as Sent); }, close: () => undefined, deserializeAttachment: () => att, serializeAttachment: () => undefined };
};
const WALL = { shape: 'heart', words: '', per: 3, review: false, open: true, wait: 0, list: [['p1', 'h1']] };
let reply: () => unknown = () => null;
beforeEach(() => { vi.mocked(queryOnce).mockImplementation((async () => [{ v: await reply() }]) as never); });

function makeRoom() {
  const store = new Map<string, unknown>([['state', { eventId: EVENT, seq: 5, scene: 'standby', shards: [0] }]]);
  const consoleWs = socket('console'), stage = socket('stage'), told: { m: Sent; snap: { seq: number; photo?: number } }[] = [], alarms: number[] = [];
  const ctx = {
    storage: { get: async (k: string) => store.get(k), put: async (k: string, v: unknown) => { store.set(k, v); }, getAlarm: async () => null, setAlarm: async (t: number) => { alarms.push(t); } },
    waitUntil: () => undefined, getWebSockets: () => [consoleWs, stage], setWebSocketAutoResponse: () => undefined, getWebSocketAutoResponseTimestamp: () => null,
  };
  const ROOM_SHARD = { idFromName: (n: string) => n, get: () => ({ deliver: async (_e: string, _i: number, m: Sent, snap: { seq: number; photo?: number }) => { told.push({ m, snap }); return 0; } }) };
  return { room: new EventRoom(ctx as never, { ROOM_SHARD } as never), consoleWs, stage, told, alarms, state: () => store.get('state') as { photo?: number; photoStale?: true } };
}

describe('照片牆：房間', () => {
  it('有變就給控台與舞台整面牆；手機只在收不收、每人幾張變了才通知；報告現在的狀態給晚進來的手機', async () => {
    const r = makeRoom();
    reply = () => WALL;
    await r.room.photosChanged(EVENT);
    expect([r.consoleWs, r.stage].map((w) => w.sent.at(-1))).toEqual([{ t: 'photos', v: WALL }, { t: 'photos', v: WALL }]);
    expect(r.told).toEqual([{ m: { t: 'photo', seq: 6, n: 3 }, snap: expect.objectContaining({ seq: 6, photo: 3 }) }]);
    reply = () => ({ ...WALL, list: [] });
    await r.room.photosChanged(EVENT);
    expect(r.stage.sent.at(-1)).toMatchObject({ v: { list: [] } });
    expect(r.told).toHaveLength(1);
    reply = () => ({ ...WALL, per: 5 });
    await r.room.photosChanged(EVENT);
    reply = () => ({ ...WALL, open: false });
    await r.room.photosChanged(EVENT);
    expect(r.told.map((x) => x.m.n)).toEqual([3, 5, 0]);
  });
  it('資料庫一直沒回應：記下來，之後鬧鐘再試，試到讀到為止', async () => {
    vi.useFakeTimers();
    try {
      const r = makeRoom();
      reply = () => { throw new Error('斷線'); };
      const work = r.room.photosChanged(EVENT);
      await vi.advanceTimersByTimeAsync(20_000);
      await work;
      expect(r.state().photoStale).toBe(true);
      expect(r.alarms.length).toBeGreaterThan(0);
      reply = () => ({ ...WALL, list: [] });
      const ring = r.room.alarm();
      await vi.advanceTimersByTimeAsync(5_000);
      await ring;
      expect(r.stage.sent.at(-1)).toMatchObject({ t: 'photos', v: { list: [] } });
      expect(r.state().photoStale).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });
});

describe('照片牆：分片', () => {
  it('切場景的廣播先到、開關的廣播晚到被略過：手機照樣知道現在收不收', async () => {
    const phone = socket('attendee');
    const rows: unknown[] = [];
    const ctx = {
      storage: { get: async () => undefined, put: async () => undefined, getAlarm: async () => null, setAlarm: async () => undefined, sql: { exec: () => ({ toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() }) } },
      getWebSocketAutoResponseTimestamp: () => null, getWebSockets: () => [phone], setWebSocketAutoResponse: () => undefined, blockConcurrencyWhile: async (f: () => Promise<unknown>) => f(),
    };
    const shard = new RoomShard(ctx as never, {} as never);
    await shard.deliver(EVENT, 0, { t: 'scene', seq: 9, s: 'standby' } as never, { seq: 9, scene: 'standby' });
    await shard.deliver(EVENT, 0, { t: 'scene', seq: 11, s: 'photos' } as never, { seq: 11, scene: 'photos', photo: 3 });
    await shard.deliver(EVENT, 0, { t: 'photo', seq: 10, n: 3 }, { seq: 10, scene: 'standby', photo: 3 });
    expect(phone.sent.map((m) => [m.t, m.n])).toEqual([['scene', undefined], ['scene', undefined], ['photo', 3]]);
  });
});
