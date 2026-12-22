import { beforeAll, describe, expect, it } from 'vitest';
import { boardPrize, offlinePool, offlineStageBoard, pendingDraw, replayControl, secretFromString, signRoomToken, type BaseDraw, type BasePending, type BasePerson, type BasePrize, type OfflineBase } from '@fafa/core';
import { call } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// T16：離線抽獎用的資料包，以及「離線算出來的獎池與獎項數字」和資料庫的是不是同一份（AC-OFF-05）。

const SECRET = secretFromString('test-room-secret-test-room-secret');
const A = 'device-offdraw-aaaa-0001';
let owner: TestUser;
let orgId: string;

const admin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const api = (method: string, path: string, body?: unknown) => call(method, path, { user: owner, org: orgId, body });
async function token(eventId: string) {
  const x = Math.floor(Date.now() / 1000) + 600;
  return signRoomToken(SECRET, { e: eventId, r: 'console', u: owner.id, i: x - 600, x, d: A });
}
const live = async (eventId: string, path: string, body: unknown = {}) =>
  call('POST', `/api/live/${eventId}/${path}`, { body, headers: { authorization: `Room ${await token(eventId)}` } });
const ok = async (eventId: string, path: string, body: unknown = {}) => {
  const r = await live(eventId, path, body);
  expect(r.status, `${path}: ${JSON.stringify(r.json)}`).toBeLessThan(300);
  return r.json as Record<string, unknown>;
};

beforeAll(async () => {
  owner = await createUser('offdraw');
  orgId = (await asApp({ userId: owner.id }, async (c) => (await c.query('select app.create_org($1) as id', ['離線抽獎測試公司'])).rows[0] as { id: string })).id;
}, 60_000);

interface Pack {
  v: number; event: { status: string; epoch: number }; roster: (BasePerson & { s: string })[]; here: { a: string }[]; prizes: BasePrize[];
  draws: BaseDraw[]; lastSeq: number; pendingDraw: BasePending | null; pending: boolean;
}
const baseOf = (pack: Pack): OfflineBase => ({
  status: pack.event.status, roster: pack.roster, prizes: pack.prizes, draws: pack.draws, lastSeq: Number(pack.lastSeq), pendingDraw: pack.pendingDraw,
  here: new Set(pack.here.map((h) => h.a)),
});

/** 離線算的每個獎項的獎池、剩餘、缺額、下一輪人數，和資料庫現在的比對。 */
async function compare(eventId: string) {
  const pack = (await ok(eventId, 'offline/pack')) as unknown as Pack;
  const base = baseOf(pack);
  const state = replayControl(base, []);
  expect(state.skipped).toBe(0);
  const board = (await ok(eventId, 'draw/board')) as { pending: string | null; prizes: { id: string; left: number; vacant: number; next: number; rounds: number; quantity: number }[] };
  expect(pendingDraw(state)?.id ?? null).toBe(board.pending);
  const mine = state.prizes.filter((p) => p.kind === 'normal' || p.kind === 'bonus');
  expect(mine.map((p) => p.id)).toEqual(board.prizes.map((p) => p.id));
  for (const p of mine) {
    const want = board.prizes.find((x) => x.id === p.id)!;
    const got = boardPrize(state, p);
    expect({ left: got.left, vacant: got.vacant, next: got.next, rounds: got.rounds, quantity: got.quantity }, `獎項 ${p.name}`)
      .toEqual({ left: want.left, vacant: want.vacant, next: want.next, rounds: want.rounds, quantity: want.quantity });
    const rows = await admin<{ id: string }>('select x as id from app.prize_pool($1, (select rules from prizes where id = $2), $2) x', [eventId, p.id]);
    const pool = offlinePool(base, state, p);
    // 有一輪還沒揭曉時，那一輪的得獎者只有伺服器知道：離線算的獎池會多出他們（所以這時離線不能抽，要先整輪取消）
    if (board.pending) expect(rows.every((r) => pool.includes(r.id)), `獎池 ${p.name}`).toBe(true);
    else expect(pool.sort(), `獎池 ${p.name}`).toEqual(rows.map((r) => r.id).sort());
  }
  return { pack, base, state };
}

async function round(eventId: string, epoch: number, prize: string, redraw = false) {
  const sel = await ok(eventId, 'draw/select', { prize, redraw });
  const count = (sel.view as { count: number }).count;
  const started = await ok(eventId, 'draw/start', { prize, epoch, request: crypto.randomUUID(), version: sel.version, count, redraw });
  return (started.view as { id: string }).id;
}
const reveal = async (eventId: string, epoch: number, draw: string) =>
  ((await ok(eventId, 'draw/reveal', { draw, epoch })).view as { winners: { id: string; n: string }[] }).winners;

describe('離線抽獎的資料包與規則比對（AC-OFF-05）', () => {
  it('抽過、作廢（放回與不放回）、重抽、整輪取消、加碼、指定頒獎、還沒揭曉的一輪：離線算的和資料庫一樣', async () => {
    const res = await api('POST', '/api/events', { name: '離線抽獎比對', date: '2027-01-22' });
    const ev = (res.json.event as { id: string }).id;
    await admin('update events set activated_at = now(), attendee_limit = 5000 where id = $1', [ev]);
    // 14 位：一位不可抽獎、一位廠商；3 位沒報到
    const people = await admin<{ id: string }>(
      `select app.attendee_insert($1, $2, jsonb_build_object('name', '同仁' || g, 'employee_no', 'K' || g, 'department', case when g % 2 = 0 then '業務部' else '研發部' end,
         'category', case when g = 13 then 'vendor' else 'employee' end, 'lottery_eligible', g <> 12), 'manual', $3, null) as id from generate_series(1, 14) g`, [orgId, ev, owner.id]);
    expect((await api('POST', `/api/events/${ev}/open-checkin`)).status).toBe(200);
    await admin("select app.checkin_record($1, a, gen_random_uuid(), 'search', null, false) from unnest($2::uuid[]) a", [ev, people.slice(0, 11).concat(people.slice(13)).map((r) => r.id)]);
    const first = (await api('POST', `/api/events/${ev}/prizes`, { name: '頭獎', quantity: 4, perDraw: 2, animation: 'slot' })).json.id as string;
    const second = (await api('POST', `/api/events/${ev}/prizes`, { name: '參加獎', quantity: 6, perDraw: 3, animation: 'cards' })).json.id as string;
    const epoch = (await live(ev, 'control/take')).json.epoch as number;

    // 一開始：沒抽過
    const start = await compare(ev);
    expect(start.pack.v).toBe(2);
    expect(start.pack.draws).toEqual([]);
    expect(start.pack.pendingDraw).toBeNull();

    // 頭獎第一輪：揭曉，一位作廢（不放回）、一位作廢（操作錯誤、放回）
    const w1 = await reveal(ev, epoch, await round(ev, epoch, first));
    await ok(ev, 'draw/void', { winner: w1[0]!.id, epoch, reason: 'absent', returnToPool: false });
    await ok(ev, 'draw/void', { winner: w1[1]!.id, epoch, reason: 'mistake', returnToPool: true });
    await compare(ev);
    // 重抽一輪補缺額
    await reveal(ev, epoch, await round(ev, epoch, first, true));
    await compare(ev);
    // 參加獎：一輪取消、一輪揭曉後作廢一位（不在場、放回）
    const cancelled = await round(ev, epoch, second);
    await ok(ev, 'draw/cancel', { draw: cancelled, epoch, reason: 'mistake' });
    const w2 = await reveal(ev, epoch, await round(ev, epoch, second));
    await ok(ev, 'draw/void', { winner: w2[0]!.id, epoch, reason: 'absent', returnToPool: true });
    // 加碼（可重複中獎）與指定頒獎
    const bonus = await ok(ev, 'draw/bonus', { epoch, request: crypto.randomUUID(), name: '加碼紅包', quantity: 2, provider: '總經理', repeat: true });
    await reveal(ev, epoch, await round(ev, epoch, (bonus.view as { prize: { id: string } }).prize.id));
    await ok(ev, 'award/assign', { epoch, request: crypto.randomUUID(), name: '最佳服裝獎', provider: null, attendee: people[5]!.id });
    const mid = await compare(ev);
    // 資料包裡每一輪的得獎者帶著作廢狀態；取消的那一輪不在裡面
    expect(mid.pack.draws.some((d) => d.id === cancelled)).toBe(false);
    const voids = mid.pack.draws.flatMap((d) => d.w).filter((w) => w.v);
    expect(voids.map((w) => w.v).sort((a, b) => a!.r.localeCompare(b!.r) || Number(a!.ret) - Number(b!.ret)))
      .toEqual([{ r: 'absent', ret: false }, { r: 'absent', ret: true }, { r: 'mistake', ret: true }]);
    expect(mid.pack.draws.find((d) => d.kind === 'assigned')?.w).toHaveLength(1);
    expect(mid.pack.prizes.find((p) => p.id === second)?.round).toBe(2);

    // 還沒揭曉的一輪：資料包只有編號與人數，沒有得獎者
    const pending = await round(ev, epoch, second);
    const held = await compare(ev);
    expect(held.pack.pendingDraw).toMatchObject({ id: pending, p: second, kind: 'draw' });
    expect(JSON.stringify(held.pack.pendingDraw)).not.toContain('同仁');
    expect(held.pack.draws.some((d) => d.id === pending)).toBe(false);
    const names = (await admin<{ name: string }>('select name from winners where draw_id = $1', [pending])).map((r) => r.name);
    const known = new Set(held.pack.draws.flatMap((d) => d.w.map((w) => w.id)));
    expect((await admin<{ id: string }>('select id from winners where draw_id = $1', [pending])).some((r) => known.has(r.id))).toBe(false);
    expect(names.length).toBeGreaterThan(0);
    expect(Number(held.pack.lastSeq)).toBe(Number((await admin<{ v: string }>('select app.last_draw_seq($1) as v', [ev]))[0]!.v));
    // 取消之後再比一次
    await ok(ev, 'draw/cancel', { draw: pending, epoch, reason: 'other' });
    await compare(ev);
  }, 60_000);

  it('資料包帶著每個獎項的自動揭曉秒數與領獎說明：離線抽的那一輪有揭曉的時刻，舞台規則用同一句', async () => {
    const ev = ((await api('POST', '/api/events', { name: '離線自動揭曉', date: '2027-01-22' })).json.event as { id: string }).id;
    await admin(`select app.attendee_insert($1, $2, jsonb_build_object('name', '同仁' || g, 'employee_no', 'A' || g), 'manual', $3, null) from generate_series(1, 4) g`, [orgId, ev, owner.id]);
    const auto = (await api('POST', `/api/events/${ev}/prizes`, { name: '頭獎', quantity: 1, perDraw: 1, animation: 'slot', autoReveal: 7 })).json.id as string;
    await api('POST', `/api/events/${ev}/prizes`, { name: '二獎', quantity: 1, perDraw: 1, animation: 'slot' });
    expect((await api('PUT', `/api/events/${ev}/look`, { claim: '到服務台領獎' })).status).toBe(200);
    expect((await api('POST', `/api/events/${ev}/open-checkin`)).status).toBe(200);
    expect((await live(ev, 'control/take')).status).toBe(200);
    const pack = (await ok(ev, 'offline/pack')) as unknown as Pack & { look: { claim: string | null } };
    expect(pack.prizes.map((p) => [p.name, p.autoReveal])).toEqual([['頭獎', 7], ['二獎', null]]);
    expect(pack.look.claim).toBe('到服務台領獎');
    const state = replayControl(baseOf(pack), []);
    expect(state.prizes.find((p) => p.id === auto)!.autoReveal).toBe(7);
    expect(offlineStageBoard(state, null, pack.look.claim).rules.at(-1)).toBe('到服務台領獎');
  });

  it('不是主控、或沒有憑證：拿不到離線抽獎的資料', async () => {
    const res = await api('POST', '/api/events', { name: '離線抽獎權限', date: '2027-01-22' });
    const ev = (res.json.event as { id: string }).id;
    expect((await call('POST', `/api/live/${ev}/offline/pack`, { body: {} })).status).toBe(401);
    // 還沒開場（沒有主控）
    expect((await live(ev, 'offline/pack')).status).toBe(409);
  });
});
