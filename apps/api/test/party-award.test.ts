import { poolFingerprint, secretFromString, signRoomToken } from '@fafa/core';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { call, holdControl, TEST_DEVICE } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// 遊戲贏家頒獎（AC-GAM-10）：贏家只能來自遊戲紀錄、抽獎資格不變、不會頒兩次、別家公司碰不到。需要本機 Supabase。
vi.setConfig({ testTimeout: 60_000 });
const SECRET = secretFromString('test-room-secret-test-room-secret');
let owner: TestUser, orgId: string, stranger: TestUser;
const org = async (user: TestUser, name: string) => (await asApp({ userId: user.id }, async (c) => (await c.query('select app.create_org($1) as id', [name])).rows[0] as { id: string })).id;
const api = (method: string, path: string, body?: unknown) => call(method, path, { user: owner, org: orgId, body });
const admin = async <T = Record<string, unknown>>(text: string, args: unknown[] = []) => (await asAdmin((c) => c.query(text, args))).rows as T[];
const room = async <T = unknown>(text: string, args: unknown[]) => (await asApp({}, async (c) => (await c.query(`select ${text} as v`, args)).rows[0] as { v: T })).v;
beforeAll(async () => {
  owner = await createUser('paward'); orgId = await org(owner, '贏家公司');
  stranger = await createUser('paward-other'); await org(stranger, '別家贏家公司');
}, 60_000);
type Ev = { id: string; ids: string[] };
async function makeEvent(names: string[]): Promise<Ev> {
  const ev = (await api('POST', '/api/events', { name: '贏家測試', date: '2027-01-22' })).json.event as { id: string };
  const ids: string[] = [];
  for (const n of names) {
    await api('POST', `/api/events/${ev.id}/attendees`, { name: n, table: '3' });
    ids.push((await admin<{ id: string }>('select id from attendees where event_id = $1 and name = $2', [ev.id, n]))[0]!.id);
  }
  await admin("update events set status = 'checkin_open' where id = $1", [ev.id]);
  for (const a of ids) await admin("insert into checkin_events (id, org_id, event_id, attendee_id, kind, method, source, occurred_at) values (gen_random_uuid(), $1, $2, $3, 'checkin', 'walk_in', 'online', now())", [orgId, ev.id, a]);
  await api('PUT', `/api/events/${ev.id}/party`, { on: true });
  await holdControl(ev.id);
  return { id: ev.id, ids };
}
const desk = async (id: string, path: string, body: object = {}, o: { user?: TestUser; role?: 'console' | 'stage'; device?: string } = {}) => {
  const x = Math.floor(Date.now() / 1000) + 600;
  const tk = await signRoomToken(SECRET, { e: id, r: o.role ?? 'console', u: (o.user ?? owner).id, i: x - 600, x, d: o.device ?? TEST_DEVICE } as never);
  return call('POST', `/api/live/${id}/award/${path}`, { body, headers: { authorization: `Room ${tk}` } });
};
/** 玩一場；winners 是公布到最後的贏家，null 是提早結束 */
async function play(ev: Ev, winners: string[] | null, end = true): Promise<string> {
  const g = await room<{ game: string }>('app.party_start($1, $2, $3, $4, $5, $6::jsonb)', [ev.id, owner.id, 'rps', 0, crypto.randomUUID(), JSON.stringify({ limit: 10 })]);
  await room('app.party_round($1, $2, 1, $3::jsonb, $4::uuid[])', [ev.id, g.game, JSON.stringify({ sys: 1 }), winners ?? ev.ids]);
  if (end) await room('app.party_finish($1, $2, $3::uuid[])', [ev.id, g.game, winners ?? []]);
  return g.game;
}
type Row = { id: string; name: string | null; gone: boolean; won: { prize: string; v: boolean }[] };
const games = async (ev: Ev) => (await desk(ev.id, 'party-winners')).json.games as { id: string; kind: string; rows: Row[] }[];
const give = async (ev: Ev, game: string, ids: string[], o: object = {}, who = {}) =>
  desk(ev.id, 'party', { epoch: 0, request: crypto.randomUUID(), game, exclude: [], confirm: await poolFingerprint(ids), name: '猜拳王獎', provider: null, ...o }, who);
const code = (r: { status: number; json: Record<string, unknown> }) => [r.status, r.json.code];

describe('遊戲贏家頒獎', () => {
  it('AC-GAM-10 贏家直接頒獎：記成指定頒獎、當場公布；同一份再送不會多頒；抽獎資格不變', async () => {
    const ev = await makeEvent(['林志強', '陳美惠', '王大明']);
    const [a, b] = ev.ids as [string, string];
    const game = await play(ev, [a, b]);
    expect((await games(ev)).map((g) => [g.id, g.kind, g.rows.map((r) => r.id).sort()])).toEqual([[game, 'rps', [a, b].sort()]]);
    const rules = JSON.stringify({ requireEligible: true, categories: [], departments: [], tags: [], hiredOnOrBefore: null, requireCheckedIn: true, excludeWinners: true });
    const pool = async () => (await admin<{ x: string }>('select x from app.prize_pool($1, $2::jsonb, null) x order by x', [ev.id, rules])).map((r) => r.x);
    const before = await pool();
    expect(before).toHaveLength(3);
    const request = crypto.randomUUID();
    const one = await give(ev, game, [a, b], { request });
    expect(one.status, one.text).toBe(200);
    expect(one.json).toMatchObject({ view: { phase: 'revealed', prize: { name: '猜拳王獎', kind: 'assigned' } } });
    expect((await give(ev, game, [a, b], { request })).status).toBe(200);
    expect(await admin("select d.kind, d.rng, d.rules->'party' as party, p.kind as prize, count(*)::int as n from draws d join prizes p on p.id = d.prize_id join winners w on w.draw_id = d.id where d.event_id = $1 group by 1,2,3,4", [ev.id]))
      .toEqual([{ kind: 'assigned', rng: 'none (assigned)', party: { game, kind: 'rps' }, prize: 'assigned', n: 2 }]);
    expect(await pool()).toEqual(before);
    expect(code(await give(ev, game, [a, b], { request, name: '別的獎' }))).toEqual([409, 'request_conflict']);
    expect(code(await give(ev, game, [a, b]))).toEqual([409, 'party_award_dup']);
    expect((await give(ev, game, [b], { exclude: [a], name: '加碼獎' })).status).toBe(200);
    expect((await games(ev))[0]!.rows.map((r) => [r.name, r.won.map((w) => w.prize)]).sort()).toEqual([['林志強', ['猜拳王獎']], ['陳美惠', ['猜拳王獎', '加碼獎']]].sort());
    expect((await admin('select action from audit_log where event_id = $1 and action = $2', [ev.id, 'award.party']))).toHaveLength(2);
  });
  it('AC-GAM-10 不能說頒給誰：不是贏家的塞不進來；提早結束、還沒結束的沒有贏家可以頒', async () => {
    const ev = await makeEvent(['林志強', '陳美惠', '王大明']);
    const [a, b, c] = ev.ids as [string, string, string];
    const game = await play(ev, [a, b]);
    expect(code(await give(ev, game, [a, b, c]))).toEqual([409, 'party_award_changed']);
    expect(code(await give(ev, game, [c], { exclude: [a, b] }))).toEqual([409, 'quiz_award_none']);
    expect(code(await give(ev, game, [a, b], { exclude: [c] }))).toEqual([409, 'party_award_changed']);
    const early = await play(ev, null), running = await play(ev, [a], false);
    expect(code(await give(ev, early, ev.ids))).toEqual([409, 'quiz_award_none']);
    expect(code(await give(ev, running, [a]))).toEqual([409, 'party_no_winners']);
    const board = (await desk(ev.id, 'party-winners')).json as { saved: string[]; games: { id: string }[] };
    expect(board.games.map((g) => g.id)).toEqual([game]);
    // 沒有贏家的也算存好了；還沒結束的不算
    expect(board.saved.sort()).toEqual([game, early].sort());
    // 記好之後不能再改贏家
    await room('app.party_finish($1, $2, $3::uuid[])', [ev.id, game, [c]]);
    expect((await games(ev))[0]!.rows.map((r) => r.id).sort()).toEqual([a, b].sort());
    expect(await admin('select 1 from winners where event_id = $1', [ev.id])).toEqual([]);
  });
  it('頒錯了：作廢之後可以重頒同一個獎；超過 10 場時，最早的那一場還找得到', async () => {
    const ev = await makeEvent(['林志強']);
    const a = ev.ids[0]!, first = await play(ev, [a]);
    const one = await give(ev, first, [a]);
    expect(one.status, one.text).toBe(200);
    const w = (await admin<{ id: string }>('select id from winners where event_id = $1', [ev.id]))[0]!.id;
    const x = Math.floor(Date.now() / 1000) + 600;
    const tk = await signRoomToken(SECRET, { e: ev.id, r: 'console', u: owner.id, i: x - 600, x, d: TEST_DEVICE } as never);
    const off = await call('POST', `/api/live/${ev.id}/draw/void`, { body: { epoch: 0, winner: w, reason: 'mistake', returnToPool: false }, headers: { authorization: `Room ${tk}` } });
    expect(off.status, off.text).toBe(200);
    expect((await games(ev))[0]!.rows[0]!.won).toEqual([{ prize: '猜拳王獎', v: true }]);
    expect((await give(ev, first, [a])).status).toBe(200);
    for (let i = 0; i < 11; i += 1) await play(ev, [a]);
    expect((await games(ev)).at(-1)!.id).toBe(first);
  });
  it('確認之後有人被取消報到：整筆不頒；重看之後只頒給還在的人', async () => {
    const ev = await makeEvent(['林志強', '陳美惠']);
    const [a, b] = ev.ids as [string, string];
    const game = await play(ev, [a, b]);
    await admin("insert into checkin_events (id, org_id, event_id, attendee_id, kind, method, source, occurred_at) values (gen_random_uuid(), $1, $2, $3, 'cancel', 'walk_in', 'online', now() + interval '1 second')", [orgId, ev.id, b]);
    expect(code(await give(ev, game, [a, b]))).toEqual([409, 'party_award_changed']);
    expect((await games(ev))[0]!.rows.map((r) => [r.id, r.gone]).sort()).toEqual([[a, false], [b, true]].sort());
    expect((await give(ev, game, [a], { exclude: [b] })).status).toBe(200);
  });
  it('別家公司、舞台、別場活動、過期的主控、不是主控的控台都頒不了', async () => {
    const ev = await makeEvent(['林志強']), far = await makeEvent(['別場的人']);
    const a = ev.ids[0]!, game = await play(ev, [a]);
    for (const p of ['party-winners', 'party']) {
      expect((await desk(ev.id, p, {}, { user: stranger })).status, p).toBe(401);
      expect((await desk(ev.id, p, {}, { role: 'stage' })).status, p).toBeGreaterThanOrEqual(400);
      expect((await call('POST', `/api/live/${ev.id}/award/${p}`, { body: {} })).status, p).toBe(401);
    }
    expect(code(await give(far, game, [a]))).toEqual([409, 'party_no_winners']);
    expect((await give(ev, game, [a], { epoch: 7 })).status).toBe(409);
    expect((await give(ev, game, [a], {}, { device: 'x'.repeat(43) })).status).toBeGreaterThanOrEqual(400);
    expect((await give(ev, game, [a], { name: '' })).status).toBe(400);
    expect((await give(ev, game, [a], { confirm: 'x' })).status).toBe(400);
    expect(await admin('select 1 from winners where event_id = any($1)', [[ev.id, far.id]])).toEqual([]);
  });
});
