import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryOnce } from '../src/db.js';
import { EventRoom } from '../src/room.js';
import type { Env } from '../src/env.js';

// 房間物件切換場景的先後順序（AC-LIV-01）：資料庫的回應由測試決定什麼時候到。不需要資料庫，也不需要 Workers 環境。
vi.mock('cloudflare:workers', () => ({ DurableObject: class { constructor(readonly ctx: unknown, readonly env: unknown) {} } }));
vi.mock('../src/db.js', () => ({ queryOnce: vi.fn() }));
vi.mock('../src/errors.js', () => ({ recordError: vi.fn(async () => undefined) }));
vi.stubGlobal('WebSocketRequestResponsePair', class {});

const EVENT = '11111111-1111-4111-8111-111111111111';
const A = '22222222-2222-4222-8222-222222222222';
const REF = `${A}-0123456789abcdef`;
const KEY = 'k'.repeat(64);

type Sent = { t: string; s?: string; i?: string };
function socket(role: 'console' | 'stage', holderKey?: string) {
  const sent: Sent[] = [];
  const att = { role, eventId: EVENT, openedAt: 0, exp: Math.floor(Date.now() / 1000) + 600, ...(holderKey ? { holderKey } : {}) };
  return { sent, send: (d: string) => { sent.push(JSON.parse(d) as Sent); }, close: () => undefined, deserializeAttachment: () => att, serializeAttachment: () => undefined };
}
/** 還沒回的查詢：live 是「現在的主控」，image 是「這張圖還在不在」。 */
let waiting: { kind: 'live' | 'image'; answer: (v: unknown) => void }[] = [];
const LIVE = { control: { epoch: 1, key: KEY }, offline: null };
const settle = () => new Promise((r) => setTimeout(r, 0));
const answer = async (kind: 'live' | 'image', v: unknown) => {
  const i = waiting.findIndex((w) => w.kind === kind);
  waiting.splice(i, 1)[0]!.answer(v);
  await settle();
};

function makeRoom() {
  const store = new Map<string, unknown>([['state', { eventId: EVENT, seq: 0, scene: 'welcome', control: LIVE.control }]]);
  const holder = socket('console', KEY);
  const viewer = socket('console', 'x'.repeat(64));
  const stage = socket('stage');
  const ctx = {
    storage: { get: async (k: string) => store.get(k), put: async (k: string, v: unknown) => { store.set(k, v); } },
    getWebSockets: () => [holder, viewer, stage], setWebSocketAutoResponse: () => undefined, waitUntil: () => undefined,
  };
  const room = new EventRoom(ctx as never, {} as Env);
  const pick = (ws: ReturnType<typeof socket>, s: string, i?: string) => room.webSocketMessage(ws as never, JSON.stringify({ t: 'scene', s, ...(i ? { i } : {}) }));
  const scenes = (ws: ReturnType<typeof socket>) => ws.sent.filter((m) => m.t === 'scene').map((m) => (m.i ? `${m.s}:${m.i}` : m.s));
  return { room, holder, viewer, stage, pick, scenes, state: () => store.get('state') as { scene: string; image?: string } };
}

beforeEach(() => {
  waiting = [];
  vi.mocked(queryOnce).mockImplementation((async (_env: unknown, sql: string) => new Promise((resolve) => {
    waiting.push({ kind: sql.includes('stage_image_exists') ? 'image' : 'live', answer: (v) => resolve([{ v }]) });
  })) as never);
});

describe('房間：切到自訂圖片', () => {
  it('主控切過去：控台與舞台都收到是哪一張；換到別的場景就不再帶', async () => {
    const r = makeRoom();
    const work = r.pick(r.holder, 'image', REF);
    await settle();
    await answer('live', LIVE);
    expect(r.scenes(r.stage), '還沒確認圖片在不在之前不切').toEqual([]);
    await answer('image', true);
    await work;
    expect(r.scenes(r.stage)).toEqual([`image:${REF}`]);
    const next = r.pick(r.holder, 'standby');
    await settle();
    await answer('live', LIVE);
    await next;
    expect(r.scenes(r.stage)).toEqual([`image:${REF}`, 'standby']);
    expect(r.state()).not.toHaveProperty('image');
  });

  it('不是主控、圖片不在了：不切，把現在的場景送回去；圖片不在時請他重讀清單', async () => {
    const r = makeRoom();
    const other = r.pick(r.viewer, 'image', REF);
    await settle();
    await answer('image', true);
    await answer('live', LIVE);
    await other;
    expect(r.viewer.sent.map((m) => m.t)).toEqual(['control', 'scene']);
    const gone = r.pick(r.holder, 'image', REF);
    await settle();
    await answer('live', LIVE);
    await answer('image', false);
    await gone;
    expect(r.holder.sent).toEqual([{ t: 'images' }, { t: 'scene', seq: 0, s: 'welcome' }]);
    expect(r.scenes(r.stage)).toEqual([]);
  });

  it('資料庫暫時問不到圖片在不在：照切（現場不能因此切不了）', async () => {
    const r = makeRoom();
    vi.mocked(queryOnce).mockImplementation((async (_env: unknown, sql: string) => {
      if (sql.includes('stage_image_exists')) throw new Error('連不上');
      return [{ v: LIVE }];
    }) as never);
    await r.pick(r.holder, 'image', REF);
    expect(r.scenes(r.stage)).toEqual([`image:${REF}`]);
  });

  it('正在顯示的那一張被刪掉：回到待機；刪的是別張就不動', async () => {
    const r = makeRoom();
    const work = r.pick(r.holder, 'image', REF);
    await settle();
    await answer('live', LIVE);
    await answer('image', true);
    await work;
    await r.room.imagesChanged(EVENT, '33333333-3333-4333-8333-333333333333');
    expect(r.scenes(r.stage)).toEqual([`image:${REF}`]);
    await r.room.imagesChanged(EVENT, A);
    expect(r.scenes(r.stage)).toEqual([`image:${REF}`, 'standby']);
    expect(r.stage.sent.filter((m) => m.t === 'images')).toHaveLength(2);
  });

  it('審查回歸：剛確認過圖片還在、主控還沒確認完的時候圖片被刪掉：不切到已經刪掉的圖', async () => {
    const r = makeRoom();
    const work = r.pick(r.holder, 'image', REF);
    await settle();
    await answer('image', true);
    await r.room.imagesChanged(EVENT, A);
    await answer('live', LIVE);
    await work;
    expect(r.scenes(r.stage)).toEqual([]);
    expect(r.state().scene).toBe('welcome');
  });

  it('審查回歸：連按「圖片、待機」，圖片那次的查詢比較慢：最後停在後按的待機', async () => {
    const r = makeRoom();
    const first = r.pick(r.holder, 'image', REF);
    await settle();
    const second = r.pick(r.holder, 'standby');
    await settle();
    await answer('live', LIVE);
    await answer('live', LIVE);
    await second;
    await answer('image', true);
    await first;
    expect(r.scenes(r.stage)).toEqual(['standby']);
    expect(r.state().scene).toBe('standby');
  });
});
