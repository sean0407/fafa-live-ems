import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GRACE_MS, COLLECT_MARGIN_MS } from '@fafa/core';
import { newPartyFlow, PARTY_DEFAULTS, type PartyFlow, type PartyKind } from '@fafa/core/party';
import { bingoCard, bingoLines, bingoMarks } from '@fafa/core/bingo';
import type { PartyView } from '@fafa/protocol';
import { queryOnce } from '../src/db.js';
import { EventRoom } from '../src/room.js';
import { partyView, partyWindow, takePicks, tellsPick, type RoomParty } from '../src/party-room.js';
import type { Env } from '../src/env.js';

// 房間物件跑完整場團康遊戲：不需要資料庫，也不需要 Workers 環境。
vi.mock('cloudflare:workers', () => ({ DurableObject: class { constructor(readonly ctx: unknown, readonly env: unknown) {} } }));
vi.mock('../src/db.js', () => ({ queryOnce: vi.fn() }));
vi.mock('../src/errors.js', () => ({ recordError: vi.fn(async () => undefined) }));
vi.stubGlobal('WebSocketRequestResponsePair', class {});

const EVENT = '11111111-1111-4111-8111-111111111111';
const REQ = { user: 'u1', kind: 'rps' as PartyKind, opts: PARTY_DEFAULTS, epoch: 1, request: 'r1' };
const people = ['p0', 'p1', 'p2', 'p3', 'p4', 'p5'];

type Row = { a: string; q: number; c: number; id: string; at: number; e?: 1 };
function setup(over: object = {}) {
  const store = new Map<string, unknown>([['state', { eventId: EVENT, seq: 5, scene: 'welcome', quizRound: 3, shards: [0], ...over }]]);
  const sql: { q: string; args: unknown[] }[] = [];
  const answers: { rows: Row[] } = { rows: [] };
  const shard: { t: string; v?: PartyView; snap?: { quiz?: { round: number; only?: string[] } | null; alive?: string[] | null } }[] = [];
  const stage: { t: string; v?: PartyView; s?: string }[] = [];
  const consoleSent: { t: string; v?: PartyView }[] = [];
  let here = new Set(people);
  const db = { fail: '' as string, gate: '' };
  const seats = { list: people.map((a, i) => ({ a, t: String(1 + (i % 2)) })) };
  vi.mocked(queryOnce).mockImplementation((async (_e: unknown, q: string, args: unknown[]) => {
    sql.push({ q, args });
    if (db.fail && q.includes(db.fail)) throw new Error('連不上');
    if (db.gate && q.includes('room_gate')) throw new Error(`fafa:${db.gate}`);
    if (q.includes('party_start')) return [{ v: { game: 'g1', status: 'running', here: people.length } }];
    if (q.includes('party_tables')) return [{ v: seats.list }];
    if (q.includes('party_here')) return [{ v: ((args[1] as string[] | null) ?? [...here]).filter((a) => here.has(a)) }];
    if (q.includes('party_names')) return [{ v: { mode: 'nick', rows: (args[1] as string[]).map((a) => ({ n: `王小${a}`, k: null, t: '3' })) } }];
    return [{ v: null }];
  }) as never);
  /** 舞台回報的畫面；p 是認得到第幾批遊戲 */
  const later: Promise<unknown>[] = [];
  const seen: { shown: { s: string; p?: number } | undefined } = { shown: { s: 'welcome', p: 1 } };
  const sock = (role: string, out: object[]) => ({ readyState: 1, send: (d: string) => { out.push(JSON.parse(d) as object); }, close: () => undefined, serializeAttachment: () => undefined, deserializeAttachment: () => ({ role, eventId: EVENT, openedAt: 0, exp: Math.floor(Date.now() / 1000) + 6000 , ...(role === 'stage' ? { shown: seen.shown, saidAt: Date.now() } : {}) }) });
  const sockets = [sock('stage', stage), sock('console', consoleSent)];
  const ctx = {
    storage: { get: async (k: string) => structuredClone(store.get(k)), put: async (k: string, v: unknown) => { store.set(k, structuredClone(v)); }, getAlarm: async () => null, setAlarm: async () => undefined },
    getWebSockets: () => sockets, setWebSocketAutoResponse: () => undefined, getWebSocketAutoResponseTimestamp: () => null, waitUntil: (p: Promise<unknown>) => { later.push(p); },
  };
  const stub = { deliver: async (...a: unknown[]) => { const m = a.find((x) => (x as { t?: string })?.t) as never; const snap = a.find((x) => x && typeof x === 'object' && 'seq' in x && 'scene' in x) as never; shard.push({ ...(m as object), snap } as never); return null; }, collect: async () => answers.rows, purgeAnswers: vi.fn(async () => undefined), configure: async () => undefined };
  const env = { ROOM_SHARD: { idFromName: (n: string) => n, get: () => stub } } as unknown as Env;
  const make = () => new EventRoom(ctx as never, env);
  const room = { r: make() };
  const state = () => store.get('state') as { party: RoomParty | null; scene: string; quizRound: number };
  const step = async (cmd: 'next' | 'cancel' | 'close' | 'end' | 'right' | 'wrong', epoch = 1) => room.r.partyCommand(EVENT, 'g1', cmd, state().party!.flow.step, epoch);
  const at = async (ms: number) => { vi.setSystemTime(ms); await room.r.alarm(); };
  return { seen, settle: () => Promise.all(later), seats, room, make, sql, answers, shard, stage, consoleSent, state, step, at, db, stub, setHere: (s: string[]) => { here = new Set(s); } };
}
const champs = (h: ReturnType<typeof setup>) => h.sql.filter((x) => x.q.includes('party_finish')).map((x) => x.args[2]);
/** 從大廳走到截止；picks 是每個人選什麼 */
async function playTo(h: ReturnType<typeof setup>, picks: Record<string, number>) {
  expect(await h.step('next')).toMatchObject({ ok: true });
  await h.at(h.state().party!.flow.readyUntil!);
  const f = h.state().party!.flow;
  expect(f.phase).toBe('open');
  h.answers.rows = Object.entries(picks).map(([a, c]) => ({ a, q: f.round, c, id: a, at: f.at! + 100, e: 1 as const }));
  await h.at(f.end!);
  expect(h.state().party!.flow.phase).toBe('closing');
  await h.at(f.end! + GRACE_MS + COLLECT_MARGIN_MS);
  expect(h.state().party!.flow.phase).toBe('closed');
  return f.round;
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(1_800_000_000_000); return () => { vi.useRealTimers(); vi.restoreAllMocks(); }; });

describe('團康遊戲：房間', () => {
  it('開始：舞台換到遊戲、同一個請求再送一次是同一場、進行中不能再開', async () => {
    const h = setup();
    expect(await h.room.r.partyStart(EVENT, REQ)).toEqual({ ok: true, game: 'g1' });
    expect(h.state().scene).toBe('party');
    expect(await h.room.r.partyStart(EVENT, REQ)).toEqual({ ok: true, game: 'g1' });
    expect(await h.room.r.partyStart(EVENT, { ...REQ, request: 'r2' })).toEqual({ ok: false, code: 'party_live' });
    expect(h.sql.filter((x) => x.q.includes('party_start')).length).toBe(1);
  });

  it('問答還在進行時不能開；救場畫面不掀開', async () => {
    const quiz = { game: 'q1', name: '暖身', questions: [], flow: { phase: 'lobby', step: 1, round: 0, idx: -1, total: 1 } };
    expect(await setup({ quiz }).room.r.partyStart(EVENT, REQ)).toEqual({ ok: false, code: 'quiz_running' });
    const h = setup({ scene: 'hold' });
    await h.room.r.partyStart(EVENT, REQ);
    expect(h.state().scene).toBe('hold');
  });

  it('一整場：只留贏的人，剩一個人就公布贏家；編號接著問答的數', async () => {
    const h = setup();
    await h.room.r.partyStart(EVENT, REQ);
    expect(await playTo(h, { p0: 0, p1: 1, p2: 2, p3: 1 })).toBe(4);
    // 截止後、還沒按：誰都看不到系統的拳，房間裡也還沒有
    expect(h.state().party!.drawn).toBeUndefined();
    for (const m of [...h.stage, ...h.consoleSent, ...h.shard]) if (m.t === 'party') expect(m.v).not.toHaveProperty('sys');
    for (const m of [...h.stage, ...h.consoleSent]) if (m.t === 'party') expect(m.v).not.toHaveProperty('dist');
    vi.spyOn(crypto, 'getRandomValues').mockImplementation(((b: Uint8Array) => b.fill(0)) as never);
    const r = await h.step('next');
    expect(r).toMatchObject({ ok: true, view: { phase: 'reveal', sys: 0, left: 2, dist: [1, 2, 1] } });
    expect(h.state().party!.alive).toEqual(['p1', 'p3']);
    expect(h.shard.at(-1)!.snap?.alive).toEqual(['p1', 'p3']);
    // 手機收到的沒有各選項幾人
    expect(h.shard.at(-1)!.v).not.toHaveProperty('dist');
    await playTo(h, { p1: 1, p3: 0, p0: 1 });
    expect(await h.step('next')).toMatchObject({ ok: true, view: { left: 1, dist: [1, 1, 0] } });
    const w = await h.step('next');
    expect(w).toMatchObject({ ok: true, view: { phase: 'final', winners: [{ n: '王小p1', t: '3' }] } });
    // 舞台照主辦選的顯示方式（沒填暱稱就遮名），不是全名
    expect(h.stage.at(-1)!.v?.winners?.[0]?.n).not.toBe('王小p1');
    expect(h.shard.at(-1)!.v).not.toHaveProperty('winners');
    expect(await h.step('next')).toMatchObject({ ok: true });
    expect(h.state().party!.endSynced).toBe(true);
    // 贏家記進資料庫給頒獎用；呼叫端沒有地方可以改
    expect(champs(h)).toEqual([['p1']]);
    // 只清到這一場為止：清理晚到時，下一場的答案不能一起不見
    expect(h.stub.purgeAnswers).toHaveBeenCalledWith(EVENT, 0, h.state().party!.flow.round);
    // 結束之後還沒淘汰的名單不再送給分片：不然之後問答的可作答人數只算到贏家
    expect(h.shard.at(-1)!.snap!.alive ?? null).toBeNull();
  });

  it('全部淘汰：這一輪不算，同一批人再來，輪數不加', async () => {
    const h = setup();
    h.setHere(people.slice(0, 5));
    await h.room.r.partyStart(EVENT, REQ);
    await playTo(h, { p0: 0, p1: 2 });
    vi.spyOn(crypto, 'getRandomValues').mockImplementation(((b: Uint8Array) => b.fill(0)) as never);
    expect(await h.step('next')).toMatchObject({ ok: true, view: { void: true, left: null } });
    // 重來的是同一批人：這時才報到的不加進來
    expect(h.state().party!.alive).toEqual(people.slice(0, 5));
    h.setHere(people);
    await playTo(h, { p5: 1 });
    expect(h.state().party!.picks).toEqual([]);
    expect(h.state().party!.flow.no).toBe(1);
  });

  it('沒報到的人不算；讀不到報到名單就等一下再收，不會把大家都算淘汰', async () => {
    const h = setup();
    h.setHere(['p1']);
    await h.room.r.partyStart(EVENT, REQ);
    await h.step('next'); await h.at(h.state().party!.flow.readyUntil!);
    const f = h.state().party!.flow;
    h.answers.rows = ['p0', 'p1'].map((a) => ({ a, q: f.round, c: 1, id: a, at: f.at! + 1 }));
    h.db.fail = 'party_here';
    await h.at(f.end!); await h.at(f.end! + 60_000);
    expect(h.state().party!.flow.phase).toBe('closing');
    h.db.fail = '';
    await h.at(f.end! + 61_000);
    expect(h.state().party!.picks).toEqual([['p1', 1]]);
  });

  it('按了系統出拳但資料庫沒回應：再按一次（就算房間重開過）還是同一個結果，不會重抽', async () => {
    const h = setup();
    await h.room.r.partyStart(EVENT, REQ);
    await playTo(h, { p0: 0, p1: 1, p2: 2 });
    h.db.fail = 'party_round';
    await expect(h.step('next')).rejects.toThrow();
    const drawn = h.state().party!.drawn!.sys;
    // 還沒公布的結果不能從任何地方看到
    expect(partyView(h.state().party!, 'console')).not.toHaveProperty('sys');
    h.db.fail = '';
    h.room.r = h.make();
    expect(await h.step('next')).toMatchObject({ ok: true, view: { sys: drawn } });
  });

  it('被別台接手：不出拳、不前進；舊的步驟編號不做', async () => {
    const h = setup();
    await h.room.r.partyStart(EVENT, REQ);
    expect(await h.room.r.partyCommand(EVENT, 'g1', 'next', 99, 1)).toMatchObject({ ok: false, error: 'stale' });
    await playTo(h, { p0: 0 });
    h.db.gate = 'control_lost';
    expect(await h.step('next')).toMatchObject({ ok: false, error: 'control_lost' });
    expect(h.state().party!.drawn).toBeUndefined();
    expect(h.state().party!.flow.phase).toBe('closed');
  });

  it('結束很久之後：名字與編號從房間清掉', async () => {
    const h = setup();
    await h.room.r.partyStart(EVENT, REQ);
    await h.step('end');
    await h.at(Date.now() + 13 * 3600_000);
    expect(h.state().party).toBeNull();
  });
});

describe('手機抖抖樂：房間（AC-GAM-05）', () => {
  const SHAKE = { ...REQ, kind: 'shake' as PartyKind, opts: { ...PARTY_DEFAULTS, limit: 20 } };
  it('進行中每秒更新各桌；時間到收齊後的名次和每個人加起來一致；手機到公布才看得到', async () => {
    const h = setup();
    expect(await h.room.r.partyStart(EVENT, SHAKE)).toEqual({ ok: true, game: 'g1' });
    await h.step('next'); await h.at(h.state().party!.flow.readyUntil!);
    const f = h.state().party!.flow;
    expect(h.shard.at(-1)!.snap!.quiz).toMatchObject({ round: f.round, shake: true });
    await vi.waitFor(() => expect(h.sql.some((x) => x.q.includes('party_tables'))).toBe(true));
    await h.room.r.partyShakes(EVENT, 0, f.round, [['p0', 10], ['p1', 30]], 4, Date.now());
    await vi.waitFor(() => expect(h.stage.at(-1)!.v!.rows).toEqual([['第 2 桌', 30, 1], ['第 1 桌', 10, 2]]), { timeout: 3000 });
    expect(h.stage.at(-1)!.v!.count).toBe(2);
    // 別場的、晚到的舊數字都不影響
    await h.room.r.partyShakes(EVENT, 0, f.round - 1, [['p0', 99]], 0, 0);
    h.answers.rows = [['p0', 50], ['p1', 30], ['p2', 5], ['zz', 90], ['p3', 9999]].map(([a, c]) => ({ a: String(a), q: f.round, c: Number(c), id: '', at: 0 }));
    await h.at(f.end!); await h.at(f.end! + GRACE_MS + COLLECT_MARGIN_MS);
    expect(h.state().party!.flow.phase).toBe('closed');
    // 沒報到或沒桌次的（zz）不算；p3 最多只算搖得出來的次數
    expect(h.state().party!.rows).toEqual([['第 2 桌', 190, 1], ['第 1 桌', 55, 2]]);
    expect(h.shard.at(-1)!.v).not.toHaveProperty('rows');
    expect(await h.step('next')).toMatchObject({ ok: true, view: { phase: 'final', rows: [['第 2 桌', 190, 1], ['第 1 桌', 55, 2]] } });
    expect(h.shard.at(-1)!.v!.rows).toHaveLength(2);
    expect(JSON.parse(h.sql.find((x) => x.q.includes('party_round'))!.args[4] as string)).toEqual({ rows: [['第 2 桌', 190, 1], ['第 1 桌', 55, 2]] });
    expect(await h.step('next')).toMatchObject({ ok: true });
  });
  it('讀不到桌次就等一下再收，不會公布一份空的名次；沒有人有桌次時不開', async () => {
    const h = setup();
    await h.room.r.partyStart(EVENT, SHAKE);
    await h.step('next'); await h.at(h.state().party!.flow.readyUntil!);
    const f = h.state().party!.flow;
    h.db.fail = 'party_tables';
    await h.at(f.end!); await h.at(f.end! + 60_000);
    expect(h.state().party!.flow.phase).toBe('closing');
    h.db.fail = ''; await h.at(f.end! + 61_000);
    expect(h.state().party!.flow.phase).toBe('closed');
    const none = setup(); none.seats.list = [];
    expect(await none.room.r.partyStart(EVENT, SHAKE)).toEqual({ ok: false, code: 'party_no_tables' });
    expect(none.sql.some((x) => x.q.includes('party_start'))).toBe(false);
  });
});

describe('賓果連線：房間（AC-GAM-06）', () => {
  const BINGO = { ...REQ, kind: 'bingo' as PartyKind, opts: { ...PARTY_DEFAULTS, keep: 1 } };
  it('一直開到有人連線：不重複、和人工核對一致，公布前手機與舞台都沒有名字', async () => {
    const h = setup();
    expect(await h.room.r.partyStart(EVENT, BINGO)).toEqual({ ok: true, game: 'g1' });
    const byHand = (called: number[]) => people.filter((p) => bingoLines(bingoMarks(bingoCard('g1', p), new Set(called))) >= 1);
    for (let i = 1; i <= 75; i++) {
      expect(await h.step('next')).toMatchObject({ ok: true, view: { phase: 'reveal', no: i } });
      const p = h.state().party!;
      expect(new Set(p.flow.called).size).toBe(i);
      expect(p.won).toEqual(byHand(p.flow.called!));
      expect(h.state().quizRound).toBe(3 + i);
      if (p.won!.length) break;
    }
    const p = h.state().party!;
    expect(p.won!.length).toBeGreaterThan(0);
    for (const m of [...h.stage, ...h.consoleSent, ...h.shard]) if (m.t === 'party') { expect(m.v).not.toHaveProperty('winners'); expect(m.v?.called ?? []).not.toContain(0); }
    for (const m of h.shard) if (m.t === 'party') expect(m.v).not.toHaveProperty('near');
    expect(await h.step('end')).toMatchObject({ ok: false, error: 'bad_state' });
    const r = await h.step('next');
    expect(r).toMatchObject({ ok: true, view: { phase: 'final' } });
    expect((r as { view: PartyView }).view.winners).toHaveLength(p.won!.length);
    expect(h.sql.filter((x) => x.q.includes('party_round')).at(-1)!.args[5]).toEqual(p.won);
  });
  it('開號時資料庫沒回應、房間重開：再按一次還是同一個號碼', async () => {
    const h = setup();
    await h.room.r.partyStart(EVENT, BINGO);
    h.db.fail = 'party_round';
    await h.step('next').catch(() => undefined);
    const drawn = h.state().party!.drawn!.sys;
    expect(h.state().party!.flow.phase).toBe('lobby');
    h.db.fail = ''; h.room.r = h.make();
    expect(await h.step('next')).toMatchObject({ ok: true, view: { called: [drawn] } });
  });
  it('審查回歸：公布前被取消報到的不上榜；提早公布時大螢幕切回遊戲；一個都不剩就繼續開號', async () => {
    const h = setup();
    await h.room.r.partyStart(EVENT, { ...BINGO, opts: { ...BINGO.opts, keep: 10 } });
    while ((h.state().party!.won ?? []).length < 2) await h.step('next');
    const [gone, ...stay] = h.state().party!.won!;
    if (stay.length + 1 >= 10) return;
    h.state().scene = 'welcome';
    h.setHere([]);
    expect(await h.step('close')).toMatchObject({ ok: true, view: { phase: 'reveal', won: 0 } });
    h.setHere(people);
    await h.step('next');
    expect(h.state().party!.won!.length).toBeGreaterThanOrEqual(2);
    h.setHere(people.filter((p) => p !== gone));
    h.state().scene = 'welcome';
    const before = h.state().party!.won!;
    const r = await h.step('close');
    expect(r).toMatchObject({ ok: true, view: { phase: 'final', won: before.length - 1 } });
    expect((r as { view: PartyView }).view.winners).toHaveLength(before.length - 1);
    expect(h.state().party!.won).toEqual(before.filter((p) => p !== gone));
    expect(h.sql.filter((x) => x.q.includes('party_round')).at(-1)!.args[5]).not.toContain(gone);
    expect(h.state().scene).toBe('party');
    await h.step('next');
    expect(champs(h)).toEqual([before.filter((p) => p !== gone)]);
  });
  it('提早結束的那一場沒有贏家可以頒獎；資料庫沒回應時之後再記', async () => {
    const h = setup();
    await h.room.r.partyStart(EVENT, { ...BINGO, opts: { ...BINGO.opts, keep: 10 } });
    await h.step('next');
    h.db.fail = 'party_finish';
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await h.step('end')).toMatchObject({ ok: true });
    expect(h.state().party!.endSynced).toBeUndefined();
    h.db.fail = '';
    await h.at(Date.now() + 6_000);
    expect(h.state().party!.endSynced).toBe(true);
    expect(champs(h)).toEqual([[], []]);
  });
  it('審查回歸：上一場的贏家還沒存好就按開始：先存好才開；存不進去就不開，贏家還在', async () => {
    const h = setup();
    await h.room.r.partyStart(EVENT, { ...BINGO, opts: { ...BINGO.opts, keep: 1 } });
    while (h.state().party!.flow.phase !== 'final') await h.step('next');
    const won = h.state().party!.won!;
    h.db.fail = 'party_finish';
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await h.step('next');
    expect(await h.room.r.partyStart(EVENT, { ...REQ, request: 'r2' })).toEqual({ ok: false, code: 'party_saving' });
    expect(h.state().party).toMatchObject({ champs: won, flow: { phase: 'ended' } });
    h.db.fail = '';
    const before = champs(h).length;
    await h.room.r.partyStart(EVENT, { ...REQ, request: 'r2' });
    expect(champs(h).slice(before)).toEqual([won]);
    const order = h.sql.map((x) => x.q);
    expect(order.findLastIndex((q) => q.includes('party_finish'))).toBeLessThan(order.findLastIndex((q) => q.includes('party_start')));
  });
  it('開始之後才報到的等下一場；被取消報到的不算；沒有人報到時不開；被接手不抽', async () => {
    const h = setup();
    h.setHere(['p0', 'p1']);
    await h.room.r.partyStart(EVENT, { ...BINGO, opts: { ...BINGO.opts, keep: 10 } });
    await h.step('next');
    h.setHere(people);
    expect(h.state().party!.alive).toEqual(['p0', 'p1']);
    h.setHere(['p1', 'p5']);
    for (let i = 0; i < 74; i++) await h.step('next');
    expect(h.state().party!.won).toEqual(['p1']);
    expect(h.state().party!.flow.called).toHaveLength(75);
    expect(await h.step('next')).toMatchObject({ ok: true, view: { phase: 'final' } });
    const none = setup(); none.setHere([]);
    expect(await none.room.r.partyStart(EVENT, BINGO)).toEqual({ ok: false, code: 'party_nobody' });
    const lost = setup(); await lost.room.r.partyStart(EVENT, BINGO); lost.db.gate = 'control_lost';
    expect(await lost.step('next')).toMatchObject({ ok: false, error: 'control_lost' });
    expect(lost.state().party!.drawn).toBeUndefined();
  });
});

describe('前奏搶答：房間（AC-GAM-08）', () => {
  const A = 'my-0000000a', B = 'my-0000000b';
  const SONGS = { songs: [{ by: 's1', v: [{ id: A, name: '月亮代表我的心' }, { id: B, name: '朋友' }] }] };
  const req = (over: object = {}) => ({ ...REQ, kind: 'song' as PartyKind, opts: { ...PARTY_DEFAULTS, limit: 30, songs: [A, B], licensed: true, ...over } });
  const play = async (h: ReturnType<typeof setup>) => { await h.step('next'); await h.at(h.state().party!.flow.readyUntil!); const f = h.state().party!.flow; expect(f.phase).toBe('open'); vi.setSystemTime(f.at! + 1_000); return f; };
  /** 這幾個人按了，等到看誰最快 */
  const buzz = async (h: ReturnType<typeof setup>, list: [string, number][]) => { await h.room.r.partyBuzz(EVENT, h.state().party!.flow.round, list); await h.at(Date.now() + 700); };
  const last = (list: { t: string; v?: PartyView }[]) => list.filter((m) => m.t === 'party').at(-1)!.v!;

  it('先送到的不一定贏：反應快的搶到；答錯換下一位；沒人了接著放，答過的不能再搶；答對才得分', async () => {
    const h = setup(SONGS);
    expect(await h.room.r.partyStart(EVENT, req())).toEqual({ ok: true, game: 'g1' });
    const f = await play(h);
    expect(h.shard.at(-1)!.snap!.quiz).toMatchObject({ round: f.round, buzz: true });
    await h.room.r.partyBuzz(EVENT, f.round, [['p1', 900]]);
    await buzz(h, [['p0', 700]]);
    expect(h.state().party!.flow.phase).toBe('closed');
    expect(last(h.stage).song).toMatchObject({ who: { n: '王○○0', ms: 700 }, track: A });
    expect(last(h.consoleSent).song).toMatchObject({ who: { n: '王小p0' }, more: 1, title: '月亮代表我的心' });
    // 歌名公布之前，舞台與手機都拿不到；手機也看不到是誰
    for (const m of [...h.stage, ...h.shard]) if (m.t === 'party') expect(m.v?.song).not.toHaveProperty('title');
    expect(last(h.shard).song).toEqual({ total: 2, buzz: true, turn: 'p0' });
    expect(await h.step('next')).toMatchObject({ ok: false, error: 'bad_state' });
    expect(await h.step('wrong')).toMatchObject({ ok: true, view: { phase: 'closed', song: { who: { n: '王小p1' }, more: 0 } } });
    expect(await h.step('wrong')).toMatchObject({ ok: true, view: { phase: 'open', no: 1 } });
    expect(last(h.shard).song).toMatchObject({ out: ['p0', 'p1'] });
    vi.setSystemTime(h.state().party!.flow.at! + 2_000);
    await h.room.r.partyBuzz(EVENT, h.state().party!.flow.round, [['p0', 1]]);
    await buzz(h, [['p2', 1500]]);
    expect(await h.step('right')).toMatchObject({ ok: true, view: { phase: 'reveal', won: 1, song: { title: '月亮代表我的心', who: { n: '王小p2' } } } });
    expect(last(h.shard).song!.title).toBe('月亮代表我的心');
    expect(h.sql.filter((x) => x.q.includes('party_round')).at(-1)!.args[5]).toEqual(['p2']);
    // 第二首：重新來過，上一首答錯的人可以搶
    await play(h);
    await buzz(h, [['p0', 300]]);
    await h.step('right');
    const r = await h.step('next');
    expect(r).toMatchObject({ ok: true, view: { phase: 'final', rows: [['王小p2', 1, 1], ['王小p0', 1, 1]] } });
    expect(last(h.stage).rows).toEqual([['王○○2', 1, 1], ['王○○0', 1, 1]]);
    expect(await h.step('next')).toMatchObject({ ok: true });
    expect([...(champs(h)[0] as string[])].sort()).toEqual(['p0', 'p2']);
  });
  it('按的人都沒報到就繼續放；時間到沒人搶就公布歌名；全部沒人答對就沒有名次', async () => {
    const h = setup(SONGS);
    await h.room.r.partyStart(EVENT, req({ songs: [A] }));
    const f = await play(h);
    await buzz(h, [['zz', 10]]);
    expect(h.state().party!.flow.phase).toBe('open');
    await h.at(f.end!); await h.at(f.end! + 60_000);
    expect(h.state().party!.flow.phase).toBe('closed');
    expect(await h.step('next')).toMatchObject({ ok: true, view: { phase: 'reveal', song: { title: '月亮代表我的心' } } });
    expect(await h.step('next')).toMatchObject({ ok: true, view: { phase: 'ended' } });
  });
  it('最後一秒按的算：時間到之後收得到的還是搶到；讀不到名單時等一下再判', async () => {
    const h = setup(SONGS);
    await h.room.r.partyStart(EVENT, req());
    const f = await play(h);
    await h.at(f.end!);
    expect(h.state().party!.flow.phase).toBe('closing');
    await h.room.r.partyBuzz(EVENT, f.round, [['p3', 29_900]]);
    h.db.fail = 'party_here';
    await h.at(f.end! + 60_000);
    expect(h.state().party!.flow.phase).toBe('closing');
    h.db.fail = ''; await h.at(f.end! + 61_000);
    expect(last(h.consoleSent)).toMatchObject({ phase: 'closed', song: { who: { n: '王小p3' } } });
  });
  it('舉手搶答：不收手機的；停、繼續放、公布都能用', async () => {
    const h = setup(SONGS);
    await h.room.r.partyStart(EVENT, req({ buzz: false }));
    const f = await play(h);
    expect(h.shard.at(-1)!.snap!.quiz).toBeNull();
    await h.room.r.partyBuzz(EVENT, f.round, [['p0', 1]]);
    expect(h.state().party!.song!.queue).toEqual([]);
    expect(await h.step('close')).toMatchObject({ ok: true, view: { phase: 'closed' } });
    expect(await h.step('wrong')).toMatchObject({ ok: true, view: { phase: 'open', no: 1 } });
    await h.step('close');
    expect(await h.step('next')).toMatchObject({ ok: true, view: { phase: 'reveal' } });
  });
  it('更新前就開著的舞台不認得這個遊戲：先請人重新整理，不開始；其他遊戲照常', async () => {
    const h = setup(SONGS);
    h.seen.shown = { s: 'welcome' };
    expect(await h.room.r.partyStart(EVENT, req())).toEqual({ ok: false, code: 'party_old_stage' });
    h.seen.shown = undefined; // 剛連上，還沒回報
    expect(await h.room.r.partyStart(EVENT, req())).toMatchObject({ ok: true });
    const old = setup();
    old.seen.shown = { s: 'welcome' };
    expect(await old.room.r.partyStart(EVENT, REQ)).toMatchObject({ ok: true });
  });
  it('有人剛按、還在等誰最快時主持人按了停：照樣算搶到', async () => {
    const h = setup(SONGS);
    await h.room.r.partyStart(EVENT, req());
    const f = await play(h);
    await h.room.r.partyBuzz(EVENT, f.round, [['p1', 900], ['p0', 700]]);
    expect(await h.step('close')).toMatchObject({ ok: true, view: { phase: 'closed', song: { who: { n: '王小p0' }, more: 1 } } });
    expect(await h.step('wrong')).toMatchObject({ ok: true, view: { phase: 'closed', song: { who: { n: '王小p1' } } } });
  });
  it('放到一半大螢幕換到救場：先停、不再收搶答；按繼續放才接著來', async () => {
    const h = setup(SONGS);
    await h.room.r.partyStart(EVENT, req());
    const f = await play(h);
    const r = h.room.r as unknown as { load(): Promise<object>; toScene(s: object, scene: string): Promise<void> };
    await r.toScene(await r.load(), 'hold');
    await h.settle();
    expect(h.state().party!.flow.phase).toBe('closed');
    await h.room.r.partyBuzz(EVENT, f.round, [['p0', 900]]);
    expect(h.state().party!.song!.queue).toEqual([]);
    await r.toScene(await r.load(), 'party');
    expect(await h.step('wrong')).toMatchObject({ ok: true, view: { phase: 'open', no: 1 } });
  });
  it('舞台電腦上沒有的歌不開始；被接手時判對錯不算', async () => {
    const none = setup();
    expect(await none.room.r.partyStart(EVENT, req())).toEqual({ ok: false, code: 'party_songs' });
    const h = setup(SONGS);
    await h.room.r.partyStart(EVENT, req());
    await play(h); await buzz(h, [['p0', 100]]);
    h.db.gate = 'control_lost';
    expect(await h.step('right')).toMatchObject({ ok: false, error: 'control_lost' });
    expect(h.state().party!.song!.got).toEqual([]);
    expect(h.state().party!.flow.phase).toBe('closed');
  });
});

describe('團康遊戲：計算', () => {
  const rp = (flow: Partial<PartyFlow>, alive: string[] | null = null): RoomParty => ({ game: 'g', request: 'r', kind: 'rps', opts: PARTY_DEFAULTS, here: 9, alive, flow: { ...newPartyFlow(0, 3), ...flow } });
  it('收答案：每人最後一次、時間內、還沒淘汰、選項對', () => {
    const row = (a: string, c: number, at: number) => ({ a, q: 1, c, id: a, at });
    expect(takePicks([row('a', 0, 10), row('a', 2, 20), row('b', 1, 99_999), row('c', 1, 10), row('d', 5, 10)], rp({}, ['a', 'b', 'd']), 3, 0, 1000)).toEqual([['a', 2]]);
  });
  it('審查回歸：公布名次之後手機重新整理，還是會補送搖了幾下', () => {
    expect((['lobby', 'ready', 'open', 'closed', 'reveal', 'final', 'ended'] as const).filter(tellsPick)).toEqual(['open', 'closed', 'reveal', 'final']);
  });
  it('只有作答中與收答案時收；第二輪起帶還在的人', () => {
    expect(partyWindow(rp({ phase: 'ready' }))).toBeNull();
    expect(partyWindow(rp({ phase: 'open', at: 1, end: 2 }, ['a']))).toMatchObject({ edit: true, only: ['a'] });
  });
  it('主辦選了不顯示姓名：舞台的贏家也遮起來', () => {
    const v = partyView({ ...rp({ phase: 'final' }), winners: [{ n: '王小明', k: '阿明', t: null }], mode: 'off' }, 'stage');
    expect(v.winners).toEqual([{ n: '王○明', t: null }]);
  });
});
