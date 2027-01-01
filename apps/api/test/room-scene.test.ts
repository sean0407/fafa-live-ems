import { beforeEach, describe, expect, it, vi } from 'vitest';
import { secretFromString, signRoomToken } from '@fafa/core';
import { queryOnce } from '../src/db.js';
import { EventRoom } from '../src/room.js';
import { drawFor } from '../src/room-rules.js';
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
const USER = '44444444-4444-4444-8444-444444444444';
const SECRET = 'test-room-secret-test-room-secret';

type Sent = { t: string; s?: string; i?: string; d?: unknown; draw?: unknown };
function socket(role: 'console' | 'stage' | 'station' | null, holderKey?: string) {
  const sent: Sent[] = [];
  let att: object = { role, eventId: EVENT, openedAt: role ? 0 : Date.now(), exp: Math.floor(Date.now() / 1000) + 600, ...(holderKey ? { holderKey } : {}) };
  return { sent, readyState: 1, send: (d: string) => { sent.push(JSON.parse(d) as Sent); }, close: () => undefined, deserializeAttachment: () => att, serializeAttachment: (v: object) => { att = v; } };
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

/** 資料庫給的一頁出場 */
const PAGE = (name: string, hash: string | null = null) => ({ id: A, kind: 'host', name, title: '', line: '', hash, music: null });

function makeRoom(first: object = { scene: 'welcome' }) {
  const store = new Map<string, unknown>([['state', { eventId: EVENT, seq: 0, control: LIVE.control, ...first }]]);
  const holder = socket('console', KEY);
  const viewer = socket('console', 'x'.repeat(64));
  const stage = socket('stage');
  const station = socket('station');
  const extra: ReturnType<typeof socket>[] = [];
  const ctx = {
    storage: { get: async (k: string) => store.get(k), put: async (k: string, v: unknown) => { store.set(k, v); }, getAlarm: async () => null, setAlarm: async () => undefined },
    getWebSockets: () => [holder, viewer, stage, station, ...extra], setWebSocketAutoResponse: () => undefined, getWebSocketAutoResponseTimestamp: (ws: { pinged?: number }) => (ws.pinged ? new Date(ws.pinged) : null), waitUntil: () => undefined,
  };
  const room = new EventRoom(ctx as never, { ROOM_SECRET: SECRET } as Env);
  const pick = (ws: ReturnType<typeof socket>, s: string, i?: string) => room.webSocketMessage(ws as never, JSON.stringify({ t: 'scene', s, ...(i ? { i } : {}) }));
  /** 新的一條連線送 hello（憑證是真的簽出來的）。 */
  const join = async (role: 'console' | 'stage' | 'station') => {
    const ws = socket(null);
    extra.push(ws);
    const x = Math.floor(Date.now() / 1000) + 600;
    const tk = await signRoomToken(secretFromString(SECRET), { e: EVENT, r: role, u: USER, i: x - 600, x } as never);
    await room.webSocketMessage(ws as never, JSON.stringify({ t: 'hello', v: 1, tk }));
    return ws;
  };
  const scenes = (ws: ReturnType<typeof socket>) => ws.sent.filter((m) => m.t === 'scene').map((m) => (m.i ? `${m.s}:${m.i}` : m.s));
  return { room, holder, viewer, stage, station, pick, join, scenes, state: () => store.get('state') as { scene: string; image?: string } };
}

beforeEach(() => {
  waiting = [];
  vi.mocked(queryOnce).mockImplementation((async (_env: unknown, sql: string) => new Promise((resolve, reject) => {
    waiting.push({ kind: /stage_image_exists|intro_exists|intro_page/.test(sql) ? 'image' : 'live', answer: (v) => (v instanceof Error ? reject(v) : resolve([{ v }])) });
  })) as never);
});

describe('房間：切到出場頁（AC-ENT-01、03）', () => {
  it('控台與舞台收到是哪一頁；報到站與手機只知道換了場景；刪掉正在顯示的那一頁就回待機，刪別頁不動', async () => {
    const r = makeRoom();
    const work = r.pick(r.holder, 'intro', A);
    await settle();
    await answer('live', LIVE);
    expect(vi.mocked(queryOnce).mock.calls.at(-1)![1]).toContain('intro_page');
    await answer('image', PAGE('王小明'));
    await work;
    expect(r.scenes(r.stage)).toEqual([`intro:${A}`]);
    expect(r.scenes(r.viewer)).toEqual([`intro:${A}`]);
    expect(r.scenes(r.station)).toEqual(['intro']);
    await r.room.imagesChanged(EVENT, '33333333-3333-4333-8333-333333333333');
    expect(r.state()).toMatchObject({ scene: 'intro', image: A });
    await r.room.imagesChanged(EVENT, A);
    expect(r.scenes(r.stage)).toEqual([`intro:${A}`, 'standby']);
    // 審查回歸：換一台電腦開控台，也知道上一位放的是誰；舞台與報到站拿不到
    vi.mocked(queryOnce).mockImplementation((async (_env: unknown, sql: string) => (sql.includes('event_members') ? [{ id: USER }] : [{ v: sql.includes('welcome_feed') ? null : LIVE }])) as never);
    const welcome = async (role: 'console' | 'stage' | 'station') => (await r.join(role)).sent.find((m) => m.t === 'welcome') as { intro?: { id: string; at: number } };
    expect((await welcome('console')).intro).toEqual({ id: A, at: expect.any(Number) });
    expect(await welcome('stage')).not.toHaveProperty('intro');
    expect(await welcome('station')).not.toHaveProperty('intro');
  });

  it('不是主控、那一頁不在了、代號格式不對：都不切', async () => {
    const r = makeRoom();
    const other = r.pick(r.viewer, 'intro', A);
    await settle();
    if (waiting.length) await answer('live', LIVE);
    await other;
    const gone = r.pick(r.holder, 'intro', A);
    await settle();
    await answer('live', LIVE);
    await answer('image', false);
    await gone;
    for (const i of [undefined, 'nope', REF, `${A}x`]) await r.pick(r.holder, 'intro', i);
    expect(r.scenes(r.stage)).toEqual([]);
    expect(r.state().scene).toBe('welcome');
  });
});

describe('房間：播出去的那一頁記的是當時的內容（AC-ONE-09）', () => {
  const put = async (r: ReturnType<typeof makeRoom>, s: string, i?: string, page?: unknown) => {
    const work = r.pick(r.holder, s, i);
    await settle();
    await answer('live', LIVE);
    if (i) await answer('image', page);
    await work;
  };
  const last = (ws: ReturnType<typeof socket>) => ws.sent.filter((m) => m.t === 'scene').at(-1) as { s: string; a?: { name: string; photo: string | null } };
  it('控台與舞台收到當時的內容，報到站收不到；同一頁再播一次才換成新的；換到別的畫面就丟掉', async () => {
    const r = makeRoom();
    await put(r, 'intro', A, PAGE('舊名字', 'abc'));
    for (const ws of [r.holder, r.viewer, r.stage]) expect(last(ws).a).toEqual({ id: A, kind: 'host', name: '舊名字', title: '', line: '', photo: `/api/look/${EVENT}/intro-${A}-abc` });
    expect(last(r.station)).not.toHaveProperty('a');
    await put(r, 'intro', A, PAGE('新名字'));
    expect(last(r.stage).a).toMatchObject({ name: '新名字', photo: null });
    await put(r, 'standby');
    expect(last(r.stage)).not.toHaveProperty('a');
    expect(r.state()).not.toHaveProperty('aired');
  });
  it('收起救場回到同一版；救場中那一頁被刪掉就不留它的內容；資料庫問不到時照樣切', async () => {
    const r = makeRoom();
    await put(r, 'intro', A, PAGE('舊名字'));
    await put(r, 'hold');
    await put(r, 'intro', A, PAGE('新名字'));
    expect(last(r.stage).a).toMatchObject({ name: '舊名字' });
    await put(r, 'hold');
    await r.room.imagesChanged(EVENT, A);
    expect(r.state()).toMatchObject({ scene: 'hold' });
    expect(r.state()).not.toHaveProperty('aired');
    await put(r, 'intro', A, (new Error('連不上')));
    expect(r.scenes(r.stage).at(-1)).toBe(`intro:${A}`);
    expect(last(r.stage)).not.toHaveProperty('a');
  });
  it('重新整理控台、新開舞台：連上就拿到播出當時的那一版', async () => {
    const r = makeRoom({ scene: 'intro', image: A, aired: { id: A, kind: 'host', name: '舊名字', title: '', line: '', photo: null } });
    vi.mocked(queryOnce).mockImplementation((async (_env: unknown, sql: string) => (sql.includes('event_members') ? [{ id: USER }] : [{ v: sql.includes('intro_exists') ? true : sql.includes('welcome_feed') ? null : LIVE }])) as never);
    const hello = async (role: 'console' | 'stage' | 'station') => (await r.join(role)).sent.find((m) => m.t === 'welcome');
    expect(await hello('console')).toMatchObject({ a: { name: '舊名字' } });
    expect(await hello('stage')).toMatchObject({ a: { name: '舊名字' } });
    expect(await hello('station')).not.toHaveProperty('a');
  });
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
    await answer('live', LIVE);
    await other;
    expect(waiting, '不是主控：連圖片都不必查').toEqual([]);
    expect(r.viewer.sent.map((m) => m.t)).toEqual(['control', 'scene']);
    const gone = r.pick(r.holder, 'image', REF);
    await settle();
    await answer('live', LIVE);
    await answer('image', false);
    await gone;
    expect(r.holder.sent).toEqual([{ t: 'images' }, { t: 'scene', seq: 0, s: 'welcome', no: true }]);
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

  it('審查回歸：查圖片的時候圖片被刪掉（查到的還是舊的「還在」）：不切到已經刪掉的圖；用完就不再記著編號', async () => {
    const r = makeRoom();
    const work = r.pick(r.holder, 'image', REF);
    await settle();
    await answer('live', LIVE);
    await r.room.imagesChanged(EVENT, A);
    await answer('image', true);
    await work;
    expect((r.room as unknown as { checking: Set<unknown> }).checking.size).toBe(0);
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
    if (waiting.length > 0) await answer('image', true);
    await first;
    expect(r.scenes(r.stage)).toEqual(['standby']);
    expect(r.state().scene).toBe('standby');
  });

  it('審查回歸：查圖片的時候換人主控：舊主控那次作廢，不蓋掉新主控的畫面；換回同一台也算（世代不同）', async () => {
    for (const back of [false, true]) {
      const r = makeRoom();
      const work = r.pick(r.holder, 'image', REF);
      await settle();
      await answer('live', LIVE);
      await r.room.controlSet(EVENT, 2, 'x'.repeat(64));
      if (back) await r.room.controlSet(EVENT, 3, KEY);
      const next = r.pick(r.viewer, 'standby');
      await settle();
      await answer('live', { control: { epoch: 2, key: 'x'.repeat(64) }, offline: null });
      await next;
      await answer('image', true);
      await work;
      expect(r.state().scene, `換回來 ${back}`).not.toBe('image');
      expect(r.scenes(r.stage).some((x) => x!.startsWith('image'))).toBe(false);
      // 告訴它沒切成，控台的畫面才會改回來
      expect(r.holder.sent.at(-1)).toMatchObject({ t: 'scene', no: true });
    }
  });

  it('審查回歸：是哪一張圖只給控台與舞台；報到站的連線只知道換了場景', async () => {
    const r = makeRoom();
    const work = r.pick(r.holder, 'image', REF);
    await settle();
    await answer('live', LIVE);
    await answer('image', true);
    await work;
    expect(r.scenes(r.viewer)).toEqual([`image:${REF}`]);
    expect(r.scenes(r.station)).toEqual(['image']);
    expect(JSON.stringify(r.station.sent)).not.toContain(REF);
  });
});

describe('房間：有人連上時，現在顯示的圖片已經被刪掉了（刪除的通知沒送到）', () => {
  const auto = (there: () => boolean) => {
    const asked: string[] = [];
    vi.mocked(queryOnce).mockImplementation((async (_env: unknown, sql: string) => {
      if (sql.includes('event_members')) return [{ id: USER }];
      if (sql.includes('welcome_feed')) return [{ v: null }];
      if (sql.includes('stage_image_exists')) { asked.push(sql); return [{ v: there() }]; }
      return [{ v: LIVE }];
    }) as never);
    return asked;
  };

  it('確認已經刪掉：寫回待機並廣播；welcome 照樣先送', async () => {
    const r = makeRoom({ scene: 'image', image: REF });
    auto(() => false);
    const ws = await r.join('stage');
    expect(ws.sent.filter((m) => m.t !== 'checkin.count' && m.t !== 'photos').map((m) => m.t)).toEqual(['welcome', 'images', 'scene']);
    expect(ws.sent[0]).toMatchObject({ scene: 'image', i: REF });
    expect(r.scenes(ws)).toEqual(['standby']);
    expect(r.scenes(r.holder)).toEqual(['standby']);
    expect(r.state()).toMatchObject({ scene: 'standby' });
    expect(r.state()).not.toHaveProperty('image');
  });

  it('圖片還在、或資料庫暫時問不到：不動；短時間內很多人連上只問一次；別的場景不問', async () => {
    const r = makeRoom({ scene: 'image', image: REF });
    const asked = auto(() => true);
    for (let i = 0; i < 5; i++) await r.join('stage');
    expect(asked).toHaveLength(1);
    expect(r.state().scene).toBe('image');

    const down = makeRoom({ scene: 'image', image: REF });
    auto(() => { throw new Error('連不上'); });
    await down.join('stage');
    expect(down.state().scene).toBe('image');

    const other = makeRoom({ scene: 'rules', image: REF });
    const none = auto(() => false);
    const ws = await other.join('stage');
    expect(none).toEqual([]);
    expect(ws.sent[0]).toMatchObject({ t: 'welcome', scene: 'rules' });
    expect(ws.sent[0]).not.toHaveProperty('i');
  });

  it('報到站的 welcome 不帶是哪一張', async () => {
    const r = makeRoom({ scene: 'image', image: REF });
    auto(() => true);
    const ws = await r.join('station');
    expect(ws.sent[0]).toMatchObject({ t: 'welcome', scene: 'image' });
    expect(JSON.stringify(ws.sent)).not.toContain(REF);
  });
});

describe('抽完之後才改遮名（AC-DRW-12，補審回歸）', () => {
  const draw = { phase: 'revealed', prize: { id: 'p', name: '頭獎' }, count: 1, id: 'd', seq: 1, round: 1, winners: [{ id: 'w', n: '王小明', d: '' }], mask: false };
  const text = (v: unknown) => JSON.stringify(v ?? null);

  it('正在顯示得獎者時打開遮名：舞台馬上收到遮好的；控台不受影響；關掉再重送全名', async () => {
    const r = makeRoom({ scene: 'draw', draw });
    await r.room.maskChanged(EVENT, true);
    const sent = r.stage.sent.filter((m) => m.t === 'draw');
    expect(sent).toHaveLength(1);
    expect(text(sent[0])).toContain('王○明');
    expect(text(sent[0])).not.toContain('王小明');
    expect(r.holder.sent.filter((m) => m.t === 'draw')).toEqual([]);
    await r.room.maskChanged(EVENT, true); // 沒變就不重送
    expect(r.stage.sent.filter((m) => m.t === 'draw')).toHaveLength(1);
    const stored = (mask: boolean | null) => vi.mocked(queryOnce).mockImplementation((async () => { if (mask === null) throw new Error('連不上'); return [{ v: mask }]; }) as never);
    // 審查回歸：晚到的「不遮」通知，資料庫現在是要遮、或問不到：都不露出全名
    for (const now of [true, null]) {
      stored(now);
      await r.room.maskChanged(EVENT, false);
      expect(r.stage.sent.filter((m) => m.t === 'draw')).toHaveLength(1);
    }
    stored(false);
    await r.room.maskChanged(EVENT, false);
    expect(text(r.stage.sent.at(-1))).toContain('王小明');
  });

  it('房間裡的抽獎沒有遮名設定（舊資料）：舞台拿到遮好的，控台拿全名', () => {
    const { mask: _mask, ...old } = draw;
    expect(text(drawFor('stage', old as never))).toContain('王○明');
    expect(text(drawFor('stage', old as never))).not.toContain('王小明');
    expect(text(drawFor('console', old as never))).toContain('王小明');
  });

  it('通知沒送到：舞台重新連上時重新問設定，拿到遮好的；問不到也遮；控台照樣看全名', async () => {
    const reply = (mask: () => boolean) => vi.mocked(queryOnce).mockImplementation((async (_env: unknown, sql: string) => {
      if (sql.includes('event_members')) return [{ id: USER }];
      if (sql.includes("'mask'")) return [{ v: mask() }];
      return [{ v: sql.includes('welcome_feed') ? null : LIVE }];
    }) as never);
    const welcomeOf = async (role: 'console' | 'stage') => text((await makeRoom({ scene: 'draw', draw }).join(role)).sent.find((m) => m.t === 'welcome'));
    for (const mask of [() => true, () => { throw new Error('連不上'); }]) {
      reply(mask);
      expect(await welcomeOf('stage')).toContain('王○明');
      expect(await welcomeOf('stage')).not.toContain('王小明');
      expect(await welcomeOf('console')).toContain('王小明');
    }
    reply(() => false);
    expect(await welcomeOf('stage')).toContain('王小明');
  });

  it('連上時正在問設定，主辦剛好打開遮名：不採用問到的舊答案，新連上的舞台拿到遮好的', async () => {
    let reply = (_v: boolean): void => undefined;
    vi.mocked(queryOnce).mockImplementation((async (_env: unknown, sql: string) => {
      if (sql.includes('event_members')) return [{ id: USER }];
      if (sql.includes("'mask'")) return [{ v: await new Promise<boolean>((r) => { reply = r; }) }];
      return [{ v: sql.includes('welcome_feed') ? null : LIVE }];
    }) as never);
    const r = makeRoom({ scene: 'draw', draw });
    const joining = r.join('stage');
    for (let i = 0; i < 20; i++) await settle();
    await r.room.maskChanged(EVENT, true);
    reply(false);
    const ws = await joining;
    expect(text(ws.sent)).toContain('王○明');
    expect(text(ws.sent)).not.toContain('王小明');
    expect(text(r.stage.sent)).not.toContain('王小明');
  });

  it('通知沒送到、別的舞台連上時才發現設定改了：早就連著的舞台也一起換成遮好的；只是問不到時不動別人', async () => {
    const reply = (mask: () => boolean) => vi.mocked(queryOnce).mockImplementation((async (_env: unknown, sql: string) => {
      if (sql.includes('event_members')) return [{ id: USER }];
      if (sql.includes("'mask'")) return [{ v: mask() }];
      return [{ v: sql.includes('welcome_feed') ? null : LIVE }];
    }) as never);
    const r = makeRoom({ scene: 'draw', draw });
    reply(() => { throw new Error('連不上'); });
    await r.join('stage');
    expect(r.stage.sent.filter((m) => m.t === 'draw')).toEqual([]);
    reply(() => true);
    await r.join('stage');
    const sent = r.stage.sent.filter((m) => m.t === 'draw');
    expect(sent).toHaveLength(1);
    expect(text(sent)).toContain('王○明');
    expect(text(sent)).not.toContain('王小明');
  });
});

describe('開放報到的通知（AC-CHK-04）', () => {
  /** 分片換成假的：記下收到的廣播與快照 */
  const withShards = () => {
    const r = makeRoom({ scene: 'welcome', shards: [0, 1] });
    const got: { shard: string; m: { t: string }; snap: { open?: true; seq: number } }[] = [];
    (r.room as unknown as { env: object }).env = { ROOM_SHARD: { idFromName: (n: string) => n, get: (n: string) => ({ deliver: async (_e: string, _i: number, m: { t: string }, snap: { seq: number }) => { got.push({ shard: n.split(':')[1]!, m, snap }); return 0; } }) } };
    return { r, got };
  };

  it('每一片手機都收到一次，快照也記著（之後才連上的手機一樣知道）；控台與舞台不收；重複通知略過', async () => {
    const { r, got } = withShards();
    await r.room.checkinOpened(EVENT);
    expect(got.map((g) => [g.shard, g.m.t, g.snap.open])).toEqual([['0', 'checkin.open', true], ['1', 'checkin.open', true]]);
    // 控台要知道階段換了（重新讀取）；舞台與報到站不用
    for (const ws of [r.holder, r.viewer]) expect(ws.sent.filter((m) => m.t === 'control')).toHaveLength(1);
    for (const ws of [r.stage, r.station]) expect(ws.sent.filter((m) => m.t === 'control')).toEqual([]);
    // 分片只收比手上新的廣播：序號一定要往上
    expect(got[0]!.snap.seq).toBe(1);
    expect([...r.holder.sent, ...r.stage.sent].filter((m) => m.t === 'checkin.open')).toEqual([]);
    await r.room.checkinOpened(EVENT);
    expect(got).toHaveLength(2);
    await r.room.checkinOpened('99999999-9999-4999-8999-999999999999');
    expect(got).toHaveLength(2);
  });

  it('有分片沒送到：下一次通知時重送（序號再往上），都送到之後才略過（審查回歸）', async () => {
    const { r, got } = withShards();
    let broken = true;
    const env = (r.room as unknown as { env: { ROOM_SHARD: { get: (n: string) => { deliver: (...a: unknown[]) => Promise<number> } } } }).env;
    const real = env.ROOM_SHARD.get;
    env.ROOM_SHARD.get = (n) => (broken && n.endsWith(':1') ? { deliver: async () => { throw new Error('分片沒回應'); } } : real(n));
    await r.room.checkinOpened(EVENT);
    expect(got.map((g) => g.shard)).toEqual(['0']);
    broken = false;
    await r.room.checkinOpened(EVENT);
    expect(got.map((g) => [g.shard, g.snap.seq])).toEqual([['0', 1], ['0', 2], ['1', 2]]);
    await r.room.checkinOpened(EVENT);
    expect(got).toHaveLength(3);
  });

  it('還沒有人連過這場活動就開放：之後才連上的手機一樣知道；整場刪除的不會又建起來（審查回歸）', async () => {
    const empty = (first: [string, unknown][]) => {
      const store = new Map<string, unknown>(first);
      const ctx = {
        storage: { get: async (k: string) => store.get(k), put: async (k: string, v: unknown) => { store.set(k, v); }, getAlarm: async () => null, setAlarm: async () => undefined },
        getWebSockets: () => [], setWebSocketAutoResponse: () => undefined, getWebSocketAutoResponseTimestamp: (ws: { pinged?: number }) => (ws.pinged ? new Date(ws.pinged) : null), waitUntil: () => undefined,
      };
      return { store, room: new EventRoom(ctx as never, { ROOM_SECRET: SECRET } as Env) };
    };
    const fresh = empty([]);
    await fresh.room.checkinOpened(EVENT);
    expect(await fresh.room.joinShard(EVENT, 0)).toMatchObject({ open: true });
    const gone = empty([['wiped', { eventId: EVENT, left: [], tries: 0 }]]);
    await gone.room.checkinOpened(EVENT);
    expect(gone.store.has('state')).toBe(false);
  });
});

describe('房間：舞台回報現在真的在放什麼（控台縮圖用）', () => {
  beforeEach(() => {
    vi.mocked(queryOnce).mockImplementation((async (_env: unknown, sql: string) => (sql.includes('event_members') ? [{ id: USER }] : [{ v: sql.includes('welcome_feed') ? null : LIVE }])) as never);
  });
  const told = (ws: { sent: Sent[] }) => ws.sent.filter((m) => m.t === 'stages').map((m) => (m as unknown as { v: unknown }).v);
  const say = (r: ReturnType<typeof makeRoom>, ws: object, on: object) => r.room.webSocketMessage(ws as never, JSON.stringify({ t: 'shown', on }));
  const greeted = (ws: { sent: Sent[] }) => ws.sent.filter((m) => m.t === 'welcome').at(-1);

  it('舞台連上、換畫面、關掉：只告訴控台；同樣的話不重複說', async () => {
    const r = makeRoom();
    const stage = await r.join('stage');
    expect(greeted(stage)).toMatchObject({ report: true });
    await say(r, stage, { s: 'hold', video: 11, junk: 'x' });
    await say(r, stage, { s: 'hold', video: 11 });
    expect(told(r.holder)).toEqual([[null], [{ s: 'hold', video: 11 }]]);
    expect(told(r.stage)).toEqual([]);
    expect(told(r.station)).toEqual([]);
    expect(greeted(await r.join('console'))).toMatchObject({ stages: [{ s: 'hold', video: 11 }] });
    await r.room.webSocketClose(stage as never, 1001, '', true);
    expect(told(r.holder).at(-1)).toEqual([]);
  });

  it('換憑證再打一次招呼：回報過的還在；太久沒回應的舞台不算連著', async () => {
    const r = makeRoom();
    const stage = await r.join('stage');
    await say(r, stage, { s: 'image', i: REF, flat: true });
    const x = Math.floor(Date.now() / 1000) + 600;
    const tk = await signRoomToken(secretFromString(SECRET), { e: EVENT, r: 'stage', u: USER, i: x - 600, x } as never);
    await r.room.webSocketMessage(stage as never, JSON.stringify({ t: 'hello', v: 1, tk }));
    expect(greeted(await r.join('console'))).toMatchObject({ stages: [{ s: 'image', i: REF, flat: true }] });
    stage.serializeAttachment({ ...stage.deserializeAttachment(), openedAt: Date.now() - 120_000, saidAt: Date.now() - 120_000 });
    expect(greeted(await r.join('console'))).toMatchObject({ stages: [] });
    // 審查回歸：剛醒來、心跳還沒到就先回報：它說話了就算連著，控台馬上知道
    const before = told(r.holder).length;
    await say(r, stage, { s: 'hold', held: 'd1' });
    expect(told(r.holder).slice(before)).toEqual([[{ s: 'hold', held: 'd1' }]]);
    await say(r, stage, { s: 'image', i: REF });
    stage.serializeAttachment({ ...stage.deserializeAttachment(), saidAt: Date.now() - 120_000 });
    Object.assign(stage, { pinged: Date.now() });
    expect(greeted(await r.join('console'))).toMatchObject({ stages: [{ s: 'image' }] });
  });

  it('控台、報到站不能冒充舞台回報；亂填的不收', async () => {
    const r = makeRoom();
    await say(r, r.holder, { s: 'hold' });
    expect(r.holder.sent.at(-1)).toMatchObject({ t: 'error', code: 'forbidden' });
    const stage = await r.join('stage');
    await say(r, stage, { s: 'nope' });
    expect(stage.sent.at(-1)).toMatchObject({ t: 'error', code: 'bad_message' });
  });
});

describe('房間：背景音樂與氣氛音效（AC-BGM-04、06）', () => {
  const V = { on: true, vol: 40, picks: { draw: 'quickfire' } };
  const say = (r: ReturnType<typeof makeRoom>, ws: ReturnType<typeof socket>, m: unknown) => r.room.webSocketMessage(ws as never, JSON.stringify(m));
  const got = (ws: ReturnType<typeof socket>, t: string) => ws.sent.filter((m) => m.t === t);

  it('主控調的：控台與舞台都收到、房間記著，報到站收不到；重新連線的舞台與控台拿得到現在的狀態', async () => {
    const r = makeRoom();
    const work = say(r, r.holder, { t: 'music', v: V });
    await settle();
    await answer('live', LIVE);
    await work;
    for (const ws of [r.holder, r.viewer, r.stage]) expect(got(ws, 'music')).toEqual([{ t: 'music', v: V }]);
    expect(got(r.station, 'music')).toEqual([]);
    vi.mocked(queryOnce).mockImplementation((async (_env: unknown, sql: string) => (sql.includes('event_members') ? [{ id: USER }] : [{ v: sql.includes('welcome_feed') ? null : LIVE }])) as never);
    for (const role of ['console', 'stage'] as const) expect((await r.join(role)).sent.find((m) => m.t === 'welcome')).toMatchObject({ music: V });
    expect((await r.join('station')).sent.find((m) => m.t === 'welcome')).not.toHaveProperty('music');
  });

  it('音效只送給舞台，不記下來', async () => {
    const r = makeRoom();
    const work = say(r, r.holder, { t: 'sfx', k: 'applause' });
    await settle();
    await answer('live', LIVE);
    await work;
    expect(got(r.stage, 'sfx')).toEqual([{ t: 'sfx', k: 'applause' }]);
    for (const ws of [r.holder, r.viewer, r.station]) expect(got(ws, 'sfx')).toEqual([]);
    expect(r.state()).not.toHaveProperty('sfx');
  });

  it('外觀改過了：控台都能叫大家重讀，換上大螢幕只有主控可以；舞台與報到站不能送（AC-ONE-09）', async () => {
    const r = makeRoom();
    await say(r, r.viewer, { t: 'look', put: false });
    for (const ws of [r.holder, r.viewer, r.stage]) expect(got(ws, 'look')).toEqual([{ t: 'look', put: false, n: 0 }]);
    expect(got(r.station, 'look')).toEqual([]);
    const tryPut = async (ws: Parameters<typeof say>[1]) => { const work = say(r, ws, { t: 'look', put: true }); await settle(); await answer('live', LIVE); await work; };
    await tryPut(r.viewer);
    expect(got(r.stage, 'look')).toHaveLength(1);
    await tryPut(r.holder);
    expect(got(r.stage, 'look').at(-1)).toEqual({ t: 'look', put: true, n: 1 });
    for (const ws of [r.stage, r.station]) await say(r, ws, { t: 'look', put: true });
    for (const bad of [{}, { put: 'yes' }, { put: 1 }]) await say(r, r.holder, { t: 'look', ...bad });
    expect(got(r.stage, 'look')).toHaveLength(2);
    // 斷線時按的，連回來要補得上；報到站不用知道
    vi.mocked(queryOnce).mockImplementation((async (_env: unknown, sql: string) => (sql.includes('event_members') ? [{ id: USER }] : [{ v: sql.includes('welcome_feed') ? null : LIVE }])) as never);
    for (const [role, n] of [['stage', 1], ['console', 1], ['station', undefined]] as const) expect(((await r.join(role)).sent.find((m) => m.t === 'welcome') as { look?: number }).look).toBe(n);
  });

  it('遙控舞台：只有主控可以，只送給舞台、不記下來；等資料庫時又調一次，以後到的為準（AC-CON-08）', async () => {
    const r = makeRoom();
    const one = say(r, r.holder, { t: 'gear', v: { on: true, vol: 40 } });
    const solid = say(r, r.holder, { t: 'gear', v: { solid: false } });
    const two = say(r, r.holder, { t: 'gear', v: { on: false, vol: 40 } });
    for (let i = 0; i < 3; i += 1) { await settle(); if (waiting.length) await answer('live', LIVE); }
    await Promise.all([one, solid, two]);
    expect(got(r.stage, 'gear')).toEqual([{ t: 'gear', v: { solid: false } }, { t: 'gear', v: { on: false, vol: 40 } }]);
    for (const ws of [r.holder, r.viewer, r.station]) expect(got(ws, 'gear')).toEqual([]);
    const other = say(r, r.viewer, { t: 'gear', v: { on: true, vol: 90 } });
    await settle();
    await answer('live', LIVE);
    await other;
    await say(r, r.stage, { t: 'gear', v: { on: true, vol: 90 } });
    for (const v of [{ on: true, vol: 101 }, { on: true }, { vol: 50 }, null, { solid: 'x' }]) await say(r, r.holder, { t: 'gear', v });
    expect(got(r.stage, 'gear')).toHaveLength(2);
    const kept = say(r, r.holder, { t: 'gear', v: { on: true, vol: 30, keep: true, x: 1 } });
    await settle();
    await answer('live', LIVE);
    await kept;
    expect(got(r.stage, 'gear').at(-1)).toEqual({ t: 'gear', v: { on: true, vol: 30, keep: true } });
  });

  it('不是主控、是舞台或報到站：都不理，還把現在的狀態送回去；看不懂的內容不收', async () => {
    const r = makeRoom();
    for (const m of [{ t: 'music', v: V }, { t: 'sfx', k: 'applause' }]) {
      const work = say(r, r.viewer, m);
      await settle();
      await answer('live', LIVE);
      await work;
      await say(r, r.stage, m);
      await say(r, r.station, m);
    }
    expect(got(r.viewer, 'music')).toEqual([{ t: 'music', v: { on: true, vol: 70, picks: {} } }]);
    for (const m of [{ t: 'music', v: { ...V, vol: 200 } }, { t: 'music' }, { t: 'sfx', k: 'nope' }, { t: 'sfx' }]) await say(r, r.holder, m);
    expect(waiting).toEqual([]);
    expect([...got(r.stage, 'sfx'), ...got(r.stage, 'music')]).toEqual([]);
  });

  it('自己的音樂：舞台回報清單，只有控台收到、之後連上的控台也有；其他角色與看不懂的不收（AC-BGM-08）', async () => {
    const r = makeRoom();
    const songs = [{ id: 'my-1a2b3c4d', name: '公司之歌' }];
    const v = [['my-1a2b3c4d', '公司之歌']];
    await say(r, r.stage, { t: 'songs', v });
    await say(r, r.stage, { t: 'songs', v });
    for (const ws of [r.holder, r.viewer]) expect(got(ws, 'songs')).toEqual([{ t: 'songs', v: songs }]);
    for (const ws of [r.stage, r.station]) expect(got(ws, 'songs')).toEqual([]);
    vi.mocked(queryOnce).mockImplementation((async (_env: unknown, sql: string) => (sql.includes('event_members') ? [{ id: USER }] : [{ v: sql.includes('welcome_feed') ? null : LIVE }])) as never);
    expect((await r.join('console')).sent.find((m) => m.t === 'welcome')).toMatchObject({ songs });
    expect((await r.join('stage')).sent.find((m) => m.t === 'welcome')).toMatchObject({ songs: [] });
    expect((await r.join('station')).sent.find((m) => m.t === 'welcome')).not.toHaveProperty('songs');
    const before = JSON.stringify(r.state());
    for (const bad of [[['x', 'y']], [['my-1a2b3c4d', '']], 'x', Array(21).fill(v[0])]) await say(r, r.stage, { t: 'songs', v: bad });
    await say(r, r.viewer, { t: 'songs', v: [] });
    expect(JSON.stringify(r.state())).toBe(before);
  });

  it('審查回歸：兩台舞台各記一份；移除最後一首、其中一台離開，控台都馬上跟著變；全部斷線時留著最後知道的', async () => {
    const r = makeRoom();
    vi.mocked(queryOnce).mockImplementation((async (_env: unknown, sql: string) => (sql.includes('event_members') ? [{ id: USER }] : [{ v: sql.includes('welcome_feed') ? null : LIVE }])) as never);
    const [one, two] = [await r.join('stage'), await r.join('stage')];
    const last = () => (got(r.holder, 'songs').at(-1) as unknown as { v: { id: string }[] }).v.map((s) => s.id);
    const A1 = ['my-aaaaaaaa', '甲'], B1 = ['my-bbbbbbbb', '乙'];
    await say(r, one, { t: 'songs', v: [A1] });
    await say(r, two, { t: 'songs', v: [B1, A1] });
    expect(last()).toEqual([A1[0], B1[0]]);
    // 同一台電腦的兩個舞台視窗：都說沒有了，就是沒有
    await say(r, one, { t: 'songs', v: [] });
    await say(r, two, { t: 'songs', v: [] });
    expect(last()).toEqual([]);
    await say(r, one, { t: 'songs', v: [A1] });
    await say(r, two, { t: 'songs', v: [B1] });
    const leave = async (ws: typeof one) => { ws.readyState = 3; await r.room.webSocketClose(ws as never, 1001, '', true); };
    await leave(one);
    expect(last()).toEqual([B1[0]]);
    await leave(two);
    expect(last()).toHaveLength(2);
  });

  it('審查回歸：換人接手後，舊主控較晚才問到的結果不能蓋掉新主控的音樂', async () => {
    const r = makeRoom();
    const old = say(r, r.holder, { t: 'music', v: { ...V, vol: 10 } });
    await settle();
    const taken = say(r, r.viewer, { t: 'music', v: { ...V, vol: 90 } });
    await settle();
    // 新主控的先問到
    waiting.reverse();
    await answer('live', { control: { epoch: 2, key: 'x'.repeat(64) }, offline: null });
    await taken;
    await answer('live', LIVE);
    await old;
    expect(got(r.stage, 'music')).toEqual([{ t: 'music', v: { ...V, vol: 90 } }]);
  });

  it('連續拉音量：等資料庫的時候又拉了一次，只放出最後那一次', async () => {
    const r = makeRoom();
    const works = [10, 20, 30].map((vol) => say(r, r.holder, { t: 'music', v: { ...V, vol } }));
    await settle();
    while (waiting.length) await answer('live', LIVE);
    await Promise.all(works);
    expect(got(r.stage, 'music')).toEqual([{ t: 'music', v: { ...V, vol: 30 } }]);
  });
});

describe('房間：大螢幕歡迎', () => {
  it('AC-SEA-08 剛報到的人只送控台與舞台，名字照主辦的設定遮；看不懂的設定當成不顯示', async () => {
    const people = [{ k: 7, n: '李小哲', q: '阿哲', t: '3', at: 1 }, { k: 8, n: '王大明', q: null, t: null, at: 2 }];
    for (const [mode, names, recent] of [['nick', ['阿哲', '王○明'], ['王○明', '阿哲']], ['masked', ['李○哲', '王○明'], ['王○明', '李○哲']], ['full', ['李小哲', '王大明'], ['王大明', '李小哲']], ['off', ['', ''], []], ['新設定', ['', ''], []]] as const) {
      const r = makeRoom();
      vi.mocked(queryOnce).mockImplementation((async () => [{ v: { n: 2, total: 9, mode, here: [], recent: mode === 'off' ? [] : ['王大明', '李小哲'], nicks: mode === 'nick' ? [null, '阿哲'] : null, guests: people } }]) as never);
      await r.room.checkinChanged(EVENT);
      const got = r.stage.sent.filter((m) => m.t === 'checkin.count').at(-1) as unknown as { recent: string[]; guests: { n: string }[] };
      expect(got.recent, mode).toEqual(recent);
      expect(got.guests.map((g) => g.n), mode).toEqual(names);
      expect(JSON.stringify(got), '暱稱的來源欄位不送出去').not.toContain('"q"');
      if (mode !== 'full') expect(JSON.stringify(got)).not.toContain('李小哲');
      const desk = r.station.sent.filter((m) => m.t === 'checkin.count').at(-1);
      expect(desk).toMatchObject({ n: 2, recent });
      expect(desk).not.toHaveProperty('guests');
    }
  });
});

describe('房間：這台是主控，但登入的人不能控制現場（AC-ONE-14 審查回歸）', () => {
  it('換畫面、音樂、音效、音量、換上大螢幕都不動；問的時候帶著是誰；開關還在的照常', async () => {
    const r = makeRoom();
    r.holder.serializeAttachment({ ...r.holder.deserializeAttachment(), userId: USER });
    const say = async (m: object, may: boolean) => {
      const work = r.room.webSocketMessage(r.holder as never, JSON.stringify(m));
      await settle();
      expect(vi.mocked(queryOnce).mock.calls.at(-1)!.slice(1)).toEqual([expect.stringContaining('room_live($1, $2)'), [EVENT, USER]]);
      await answer('live', { ...LIVE, may });
      await work;
    };
    const orders = [{ t: 'scene', s: 'standby' }, { t: 'sfx', k: 'applause' }, { t: 'gear', v: { solid: true } }, { t: 'look', put: true }];
    for (const m of orders) await say(m, false);
    expect(r.stage.sent).toEqual([]);
    expect(r.state().scene).toBe('welcome');
    expect(r.holder.sent.some((m) => m.t === 'control')).toBe(true);
    for (const m of orders) await say(m, true);
    expect(r.stage.sent.map((m) => m.t)).toEqual(['scene', 'sfx', 'gear', 'look']);
  });
});
