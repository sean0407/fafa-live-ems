import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { chainRecord, CHAIN_START, secretFromString, signRoomToken, type StationRecordBody } from '@fafa/core';
import { call, holdControl, resets, room, TEST_DEVICE } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';
import { tidyRounds } from '../src/scheduled.js';
import { env } from './api-client';

// O06：正式開始之後退回並清除、7 天內復原、退回之前就斷線的電腦（AC-ONE-10～13）。

const SECRET = secretFromString('test-room-secret-test-room-secret');
const uuid = () => crypto.randomUUID();
let owner: TestUser;
let mate: TestUser;
let orgId: string;
const admin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const as = (user: TestUser) => (method: string, path: string, body?: unknown) => call(method, path, { user, org: orgId, body });
const api = (method: string, path: string, body?: unknown) => as(owner)(method, path, body);
const live = async (event: string, path: string, body: unknown = {}) => {
  const x = Math.floor(Date.now() / 1000) + 600;
  const tk = await signRoomToken(SECRET, { e: event, r: 'console', u: owner.id, i: x - 600, x, d: TEST_DEVICE });
  return call('POST', `/api/live/${event}/${path}`, { headers: { authorization: `Room ${tk}` }, body });
};
const NAME = '退回測試';
/** 一輪裡會產生的紀錄：整份的內容（除了照片的圖）與筆數 */
const TABLES = ['checkin_events', 'checkin_replays', 'draws', 'draw_actions', 'winners', 'winner_actions', 'prize_claims', 'quiz_games', 'quiz_answers', 'party_games', 'wall_photos', 'reconcile_items'];
const dump = async (event: string) => Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, (await admin<{ v: string }>(`select to_jsonb(x)::text as v from ${t} x where event_id = $1 order by 1`, [event])).map((r) => r.v)])));
const look = async (event: string, user = owner) => (await as(user)('GET', `/api/events/${event}/retreat`)).json as { name: string; may: boolean; counts: Record<string, number | boolean> };
const back = async (event: string, name: string | undefined = NAME, user = owner) => as(user)('POST', `/api/events/${event}/retreat`, { counts: (await look(event, user)).counts, name });
const ev = async (event: string) => (await admin<{ status: string; round: number; epoch: number; floor: number; opens: string | null }>(
  'select status, round, control_epoch as epoch, epoch_floor as floor, checkin_opens_at as opens from events where id = $1', [event]))[0]!;
const cleared = async (event: string, user = owner) => (await as(user)('GET', `/api/events/${event}/cleared`)).json as { rounds: { id: string; why: string | null; counts: Record<string, number> }[]; late: { from: string; kind: string; who: string | null; prize: string | null }[] };

async function make(n = 8) {
  const e = (await api('POST', '/api/events', { name: NAME, date: '2027-01-22' })).json.event as { id: string; code: string };
  await admin('update events set activated_at = now(), attendee_limit = 5000 where id = $1', [e.id]);
  const ids = (await admin<{ id: string }>(`select app.attendee_insert($1, $2, jsonb_build_object('name', '同仁' || n, 'employee_no', 'R' || n), 'manual', $3, null) as id from generate_series(1, $4) n`, [orgId, e.id, owner.id, n])).map((r) => r.id);
  await holdControl(e.id);
  expect((await api('POST', `/api/events/${e.id}/open-checkin`)).status).toBe(200);
  return { ...e, ids };
}
/** 每一種正式紀錄都有 */
async function busy() {
  const e = await make();
  await admin("select app.checkin_record($1, a, gen_random_uuid(), 'search', null, false) from unnest($2::uuid[]) a", [e.id, e.ids]);
  await admin("insert into checkin_events (id, org_id, event_id, attendee_id, kind, method, source, occurred_at) values (gen_random_uuid(), $1, $2, $3, 'cancel', 'search', 'online', now())", [orgId, e.id, e.ids[7]]);
  await admin('insert into checkin_replays (id, org_id, event_id, attendee_id) values (gen_random_uuid(), $1, $2, $3)', [orgId, e.id, e.ids[0]]);
  const prize = (await api('POST', `/api/events/${e.id}/prizes`, { name: '頭獎', quantity: 3, perDraw: 3, animation: 'slot' })).json.id as string;
  const sel = await live(e.id, 'draw/select', { prize });
  const s = (await live(e.id, 'draw/start', { prize, epoch: 0, request: uuid(), version: sel.json.version, count: 3 })).json.view as { id: string };
  expect((await live(e.id, 'draw/reveal', { draw: s.id, epoch: 0 })).status).toBe(200);
  const won = await admin<{ id: string; attendee_id: string }>('select id, attendee_id from winners where event_id = $1 order by position', [e.id]);
  await admin("insert into winner_actions (winner_id, org_id, event_id, action, reason, return_to_pool, control_epoch) values ($1, $2, $3, 'void', 'absent', false, 0)", [won[2]!.id, orgId, e.id]);
  await admin("insert into prize_claims (id, winner_id, org_id, event_id, kind, method) values (gen_random_uuid(), $1, $2, $3, 'claim', 'search')", [won[0]!.id, orgId, e.id]);
  await admin(`with g as (insert into quiz_games (org_id, event_id, quiz_name, questions, request_id, control_epoch, status) values ($1, $2, '問答', '[{}]', gen_random_uuid(), 0, 'ended') returning id)
    insert into quiz_answers (game_id, org_id, event_id, idx, attendee_id, choice, time_ms, observed_ms, correct, points) select id, $1, $2, 0, $3, 1, 100, 100, true, 10 from g`, [orgId, e.id, e.ids[0]]);
  await admin("insert into party_games (org_id, event_id, kind, options, request_id, control_epoch, status) values ($1, $2, 'rps', '{}', gen_random_uuid(), 0, 'ended')", [orgId, e.id]);
  await admin('insert into photo_walls (org_id, event_id, open) values ($1, $2, true)', [orgId, e.id]);
  await admin("insert into wall_photos (org_id, event_id, attendee_id, status, bytes, hash) values ($1, $2, $3, 'on', '\\xffd8ff0102'::bytea, repeat('a', 16)), ($1, $2, $3, 'off', null, repeat('b', 16))", [orgId, e.id, e.ids[1]]);
  await admin(`insert into reconcile_items (org_id, event_id, kind, key, detail) values ($1, $2, 'walkin_dup', 'k1', '{}')`, [orgId, e.id]);
  return { ...e, prize, won };
}

beforeAll(async () => {
  [owner, mate] = await Promise.all([createUser('retreat-owner'), createUser('retreat-mate')]);
  orgId = (await asApp({ userId: owner.id }, async (c) => (await c.query('select app.create_org($1) as id', ['退回測試公司'])).rows[0] as { id: string })).id;
  await admin("insert into org_members (org_id, user_id, role) values ($1, $2, 'member')", [orgId, mate.id]);
}, 60_000);
beforeEach(async () => {
  resets.length = 0; room.down = false;
  await admin('update org_members set can_edit = true, can_live = true, can_undo = false where org_id = $1 and user_id = $2', [orgId, mate.id]);
});

describe('沒有正式紀錄時退回（AC-ONE-10）', () => {
  it('有「控制現場」就可以，不用打名稱；回到準備中、定時開始一起拿掉，不留備份', async () => {
    const e = await make();
    await admin("update events set checkin_opens_at = now() - interval '1 hour' where id = $1", [e.id]);
    const was = await ev(e.id);
    expect(await look(e.id, mate)).toMatchObject({ name: NAME, may: false, counts: { checkins: 0, winners: 0, claims: 0, games: 0, photos: 0, any: false } });
    const r = await back(e.id, undefined, mate);
    expect([r.status, r.json]).toEqual([200, { ok: true, kept: false, room: true }]);
    expect(await ev(e.id)).toEqual({ status: 'draft', round: 1, epoch: was.epoch + 1, floor: was.epoch + 1, opens: null });
    expect(resets).toEqual([{ eventId: e.id, shards: 14, round: 1 }]);
    expect((await cleared(e.id)).rounds).toEqual([]);
    // 定時開始的排程不會把它又打開
    await asApp({}, (c) => c.query('select * from app.opened_recently()'));
    expect((await ev(e.id)).status).toBe('draft');
    // 可以再開始
    expect((await api('POST', `/api/events/${e.id}/open-checkin`)).status).toBe(200);
  });
  it('沒有「控制現場」、還沒開始、已經結束、離線中、彩排分身都不行', async () => {
    const e = await make();
    await admin('update org_members set can_live = false where user_id = $1', [mate.id]);
    expect((await back(e.id, NAME, mate)).json.code).toBe('no_live');
    await admin('update events set offline_since = now(), offline_source = $2 where id = $1', [e.id, 'all']);
    expect((await back(e.id)).json.code).toBe('event_offline');
    await admin('update events set offline_since = null, offline_source = null, status = $2 where id = $1', [e.id, 'ended']);
    expect((await back(e.id)).json.code).toBe('event_closed');
    await admin("update events set status = 'draft' where id = $1", [e.id]);
    expect((await back(e.id)).json.code).toBe('not_started');
    const clone = (await api('POST', `/api/events/${e.id}/rehearsal`, { allHere: true })).json.rehearsal as string;
    expect((await api('GET', `/api/events/${clone}/retreat`)).status).toBe(404);
    expect((await api('POST', `/api/events/${clone}/retreat`, { counts: {} })).json.code).toBe('is_rehearsal');
  });
});

describe('有正式紀錄時退回並清除（AC-ONE-10、11）', () => {
  it('要「退回並清除」的權限、名稱要對、數字要是現在的；清完全部歸零，名單與設定不動', async () => {
    const e = await busy();
    expect((await look(e.id)).counts).toEqual({ checkins: 7, winners: 2, claims: 1, games: 2, photos: 1, any: true });
    expect((await back(e.id, NAME, mate)).json.code).toBe('no_undo');
    expect((await back(e.id, '退回測')).json.code).toBe('wrong_name');
    expect((await api('POST', `/api/events/${e.id}/retreat`, { counts: { ...(await look(e.id)).counts, checkins: 6 }, name: NAME })).json.code).toBe('round_changed');
    expect((await ev(e.id)).status).toBe('checkin_open');

    const keep = await admin('select (select count(*) from attendees where event_id = $1)::int as a, (select jsonb_agg(p) from prizes p where event_id = $1) as p', [e.id]);
    await admin('update org_members set can_undo = true where user_id = $1', [mate.id]);
    const r = await back(e.id, ` ${NAME} `, mate);
    expect([r.status, r.json]).toEqual([200, { ok: true, kept: true, room: true }]);
    expect(Object.values(await dump(e.id)).every((rows) => rows.length === 0)).toBe(true);
    expect(await admin('select (select count(*) from attendees where event_id = $1)::int as a, (select jsonb_agg(p) from prizes p where event_id = $1) as p', [e.id])).toEqual(keep);
    expect(await admin('select open from photo_walls where event_id = $1', [e.id])).toEqual([{ open: false }]);
    expect(await admin("select actor_user_id, detail from audit_log where event_id = $1 and action = 'event.retreat'", [e.id])).toEqual([{ actor_user_id: mate.id, detail: { checkins: 7, winners: 2, claims: 1, games: 2, photos: 1 } }]);
    // 手機：不再有得獎，也還不能報到
    const [me] = await admin<{ v: unknown[] }>('select app.attendee_prizes($1, $2, code_version) as v from attendees where id = $2', [e.id, e.won[0]!.attendee_id]);
    expect(me!.v).toEqual([]);
    // 紀錄表平常還是只能新增：不在搬的時候刪不掉
    expect((await api('POST', `/api/events/${e.id}/open-checkin`)).status).toBe(200);
    const again = await busy();
    await expect(admin('delete from winners where event_id = $1', [again.id])).rejects.toThrow('fafa:append_only');
  });
  it('抽獎還沒揭曉、問答還在進行時不能退回', async () => {
    const e = await busy();
    await admin("update quiz_games set status = 'running' where event_id = $1", [e.id]);
    expect((await back(e.id)).json.code).toBe('round_running');
    await admin("update quiz_games set status = 'ended' where event_id = $1", [e.id]);
    const prize = (await api('POST', `/api/events/${e.id}/prizes`, { name: '二獎', quantity: 1, perDraw: 1, animation: 'slot' })).json.id as string;
    const sel = await live(e.id, 'draw/select', { prize });
    expect((await live(e.id, 'draw/start', { prize, epoch: 0, request: uuid(), version: sel.json.version, count: 1 })).status).toBe(200);
    expect((await back(e.id)).json.code).toBe('draw_pending');
  });
  it('退回和報到同一瞬間：不會在清空的活動裡留下一筆報到', async () => {
    const e = await make();
    await asAdmin(async (c) => {
      await c.query('begin');
      await c.query('select 1 from events where id = $1 for update', [e.id]);
      const late = admin("select app.checkin_record($1, $2, gen_random_uuid(), 'search', null, false)", [e.id, e.ids[0]]).then(() => 'in', (x: Error) => x.message);
      await new Promise((r) => setTimeout(r, 150));
      await c.query("update events set status = 'draft', round = 1, round_last = 1 where id = $1", [e.id]);
      await c.query('commit');
      expect(await late).toContain('fafa:checkin_not_open');
    });
    expect((await dump(e.id)).checkin_events).toEqual([]);
  });
  it('房間沒回應也算退回成功，排程再清一次', async () => {
    const e = await make();
    room.down = true;
    expect((await back(e.id)).json).toMatchObject({ ok: true, room: false });
    room.down = false;
    await tidyRounds(env());
    expect(resets.filter((r) => r.eventId === e.id)).toEqual([{ eventId: e.id, shards: 14, round: 1 }]);
  });
});

describe('7 天內復原（AC-ONE-12）', () => {
  it('每一筆都和清掉之前一模一樣；復原後可以接著抽', async () => {
    const e = await busy();
    const before = await dump(e.id);
    const was = await ev(e.id);
    expect((await back(e.id)).status).toBe(200);
    const [r] = (await cleared(e.id)).rounds;
    expect(r).toMatchObject({ why: null, counts: { checkins: 7, winners: 2, claims: 1, games: 2, photos: 1 } });
    expect(await cleared(e.id, mate)).toEqual({ rounds: [], late: [] });
    expect((await as(mate)('GET', `/api/events/${e.id}/cleared/${r!.id}`)).json.code).toBe('not_owner');
    expect((await as(mate)('POST', `/api/events/${e.id}/cleared/${r!.id}/restore`)).json.code).toBe('not_owner');
    const other = await make();
    expect((await api('POST', `/api/events/${other.id}/cleared/${r!.id}/restore`)).json.code).toBe('cleared_gone');
    expect((await api('POST', `/api/events/${e.id}/cleared/${r!.id}/restore`)).json).toEqual({ ok: true, room: true });
    expect(await dump(e.id)).toEqual(before);
    expect(await ev(e.id)).toEqual({ ...was, epoch: was.epoch + 2 });
    expect(await admin('select open from photo_walls where event_id = $1', [e.id])).toEqual([{ open: true }]);
    expect((await cleared(e.id)).rounds).toEqual([]);
    expect(await admin('select count(*)::int as n from cleared_records where event_id = $1', [e.id])).toEqual([{ n: 0 }]);
    // 接著抽：編號接得上
    await holdControl(e.id);
    const epoch = (await ev(e.id)).epoch;
    const prize = (await api('POST', `/api/events/${e.id}/prizes`, { name: '二獎', quantity: 1, perDraw: 1, animation: 'slot' })).json.id as string;
    const sel = await live(e.id, 'draw/select', { prize });
    const s = await live(e.id, 'draw/start', { prize, epoch, request: uuid(), version: sel.json.version, count: 1 });
    expect(s.status, s.text).toBe(200);
    // 復原後再退回：輪次不會和之前的重複
    expect((await live(e.id, 'draw/reveal', { draw: (s.json.view as { id: string }).id, epoch })).status).toBe(200);
    expect((await back(e.id)).status).toBe(200);
    expect((await ev(e.id)).round).toBe(2);
  });
  it('當場頒獎才建的獎項跟著得獎一起清掉、一起放回；事先準備的與加碼的獎留著', async () => {
    const e = await busy();
    const add = async (name: string, kind: string) => (await admin<{ id: string }>("insert into prizes (org_id, event_id, name, quantity, per_draw, animation, kind, position, rules) select $1, $2, $3, 1, 1, 'slot', $4, 9, p.rules from prizes p where p.event_id = $2 and p.kind = 'normal' limit 1 returning id", [orgId, e.id, name, kind]))[0]!.id;
    for (const [n, k] of [['董事長獎', 'assigned'], ['問答第一名', 'contest'], ['加碼', 'bonus']] as const) await add(n, k);
    const names = async () => (await admin<{ name: string }>('select name from prizes where event_id = $1 order by name', [e.id])).map((r) => r.name).sort();
    const was = await admin('select to_jsonb(p)::text as v from prizes p where event_id = $1 order by 1', [e.id]);
    expect((await back(e.id)).status).toBe(200);
    expect(await names()).toEqual(['加碼', '頭獎'].sort());
    const [r] = (await cleared(e.id)).rounds;
    expect((await api('POST', `/api/events/${e.id}/cleared/${r!.id}/restore`)).status).toBe(200);
    expect(await admin('select to_jsonb(p)::text as v from prizes p where event_id = $1 order by 1', [e.id])).toEqual(was);
  });
  it('退回之後有新的正式紀錄：不能復原，可以看、可以匯出', async () => {
    const e = await busy();
    await back(e.id);
    await api('POST', `/api/events/${e.id}/open-checkin`);
    await admin("select app.checkin_record($1, $2, gen_random_uuid(), 'search', null, false)", [e.id, e.ids[0]]);
    const [r] = (await cleared(e.id)).rounds;
    expect(r!.why).toBe('taken');
    expect((await api('POST', `/api/events/${e.id}/cleared/${r!.id}/restore`)).json.code).toBe('restore_taken');
    const v = (await api('GET', `/api/events/${e.id}/cleared/${r!.id}`)).json as { checkins: unknown[]; winners: { state: string; prize: string }[] };
    expect(v.checkins).toHaveLength(7);
    expect(v.winners.map((w) => w.state)).toEqual(['claimed', 'won', 'void']);
    expect(v.winners[0]!.prize).toBe('頭獎');
    const csv = await api('GET', `/api/events/${e.id}/cleared/${r!.id}/export`);
    expect(csv.text.trim().split('\n')).toHaveLength(1 + 7 + 3 + 1);
    expect(csv.text).toMatch(/已領取,[^,]+,\d{4}/);
    expect(csv.text).toMatch(/問答,同仁\d,R\d,問答,10 分/);
  });
  it('名單或獎項少了東西：不能復原，而且什麼都沒放進去；刪掉的人從備份消失', async () => {
    const e = await busy();
    await back(e.id);
    await admin('update prizes set quantity = 1, per_draw = 1 where id = $1', [e.prize]);
    const [r] = (await cleared(e.id)).rounds;
    expect((await api('POST', `/api/events/${e.id}/cleared/${r!.id}/restore`)).json.code).toBe('restore_changed');
    expect((await dump(e.id)).checkin_events).toEqual([]);
    expect((await ev(e.id)).status).toBe('draft');
    await admin('update prizes set quantity = 3, per_draw = 3 where id = $1', [e.prize]);
    await admin('delete from attendees where id = $1', [e.ids[1]]);
    expect((await cleared(e.id)).rounds[0]!.why).toBe('changed');
    expect((await api('POST', `/api/events/${e.id}/cleared/${r!.id}/restore`)).json.code).toBe('restore_changed');
    expect(await admin('select (select count(*) from cleared_records where event_id = $1 and rows::text like $3)::int as r, (select count(*) from cleared_photos where event_id = $2)::int as p', [e.id, e.id, `%${e.ids[1]}%`])).toEqual([{ r: 0, p: 0 }]);
  });
  it('滿 7 天、活動資料刪除：備份都找不到', async () => {
    const [a, b] = [await busy(), await busy()];
    for (const e of [a, b]) await back(e.id);
    const left = (id: string) => admin('select (select count(*) from cleared_records where event_id = $1)::int as r, (select count(*) from cleared_photos where event_id = $1)::int as p', [id]);
    await admin("update cleared_rounds set keep_until = now() - interval '1 second' where event_id = $1", [a.id]);
    const [old] = await admin<{ id: string }>('select id from cleared_rounds where event_id = $1', [a.id]);
    expect((await api('POST', `/api/events/${a.id}/cleared/${old!.id}/restore`)).json.code).toBe('cleared_gone');
    await tidyRounds(env());
    expect(await left(a.id)).toEqual([{ r: 0, p: 0 }]);
    expect((await cleared(a.id)).rounds).toEqual([]);
    expect((await left(b.id))[0]!.r).toBeGreaterThan(0);
    await admin('update events set purged_at = now() where id = $1', [b.id]);
    expect(await left(b.id)).toEqual([{ r: 0, p: 0 }]);
    expect((await cleared(b.id)).rounds).toEqual([]);
  });
});

describe('退回之前就斷線的電腦（AC-ONE-13）', () => {
  it('控台：舊世代的離線抽獎收下來給擁有者看，不進新的一輪；新的一輪照常入帳', async () => {
    const e = await busy();
    await back(e.id);
    const { floor } = await ev(e.id);
    const device = `c-${'a'.repeat(40)}`;
    await admin('insert into control_holders (event_id, org_id, device, epoch) values ($1, $2, $3, $4), ($1, $2, $3, $5)', [e.id, orgId, device, floor - 1, floor]);
    const rec = (seq: number, epoch: number) => ({ seq, id: uuid(), kind: 'draw', epoch, at: new Date().toISOString(), since: 0, prev: seq === 1 ? '0'.repeat(64) : 'b'.repeat(64), hash: (seq === 1 ? 'b' : 'c').repeat(64), hashOk: true,
      data: { winners: [{ a: e.ids[2] }], snap: { name: '頭獎' } } });
    const out = await admin<{ v: unknown }>('select app.control_ingest($1, $2, $3, $4::jsonb) as v', [e.id, owner.id, device, JSON.stringify([rec(1, floor - 1)])]);
    expect(out).toHaveLength(1);
    expect(await admin('select result from control_records where event_id = $1 and device = $2', [e.id, device])).toEqual([{ result: 'late' }]);
    expect((await dump(e.id)).draws).toEqual([]);
    expect((await dump(e.id)).reconcile_items).toEqual([]);
    expect((await cleared(e.id)).late).toMatchObject([{ from: 'console', kind: 'draw', who: '同仁3', prize: '頭獎' }]);
  });
  it('報到站：舊一輪的報到與現場新增只列給擁有者看；這一輪的照常；準備中也收得下舊的', async () => {
    const e = await make();
    const link = (await api('POST', `/api/events/${e.id}/staff-links`, { label: '入口', ttl: 'event' })).json.link as { url: string; pin: string };
    const login = await call('POST', `/api/station/${e.code}/login`, { body: { key: link.url.split('#k=')[1], pin: link.pin, name: '手機 A' } });
    const token = login.json.token as string;
    await admin("select app.checkin_record($1, $2, gen_random_uuid(), 'search', null, false)", [e.id, e.ids[0]]);
    expect((await back(e.id)).status).toBe(200);
    const device = 'd'.repeat(16);
    let prev = CHAIN_START;
    const rec = (b: Omit<StationRecordBody, 'id' | 'at' | 'since'>) => { const r = chainRecord(device, prev, { ...b, id: uuid(), at: new Date().toISOString(), since: 0 }); prev = r.hash; return r; };
    const sync = (records: unknown[]) => call('POST', '/api/station/sync', { headers: { authorization: `Station ${token}` }, body: { device, records } });
    const old = [rec({ seq: 1, kind: 'checkin', s: 2, method: 'search' }), rec({ seq: 2, kind: 'walk_in', method: 'walk_in', walkIn: { name: '臨時來賓', category: 'guest', table: null } })];
    const first = await sync(old);
    expect(first.status, first.text).toBe(200);
    expect(first.json).toMatchObject({ results: [{ result: 'late' }, { result: 'late' }], state: { round: 1, here: [], status: 'draft' } });
    expect(await admin('select count(*)::int as n from attendees where event_id = $1', [e.id])).toEqual([{ n: 8 }]);
    await api('POST', `/api/events/${e.id}/open-checkin`);
    const now = await sync([rec({ seq: 3, kind: 'checkin', s: 3, method: 'search', g: 1 })]);
    expect(now.json).toMatchObject({ results: [{ result: 'ok' }] });
    expect((now.json.state as { here: unknown[] }).here).toHaveLength(1);
    expect((await cleared(e.id)).late.map((l) => [l.from, l.kind, l.who])).toEqual([['station', 'checkin', '同仁2'], ['station', 'walk_in', '臨時來賓']]);
    // 每一輪的同步金鑰不同：舊的同步碼控台讀不進來
    const keys = await admin<{ k: string }>('select app.sync_key(id) as k from events where id = $1', [e.id]);
    await admin('update events set round = 0 where id = $1', [e.id]);
    expect((await admin<{ k: string }>('select app.sync_key(id) as k from events where id = $1', [e.id]))[0]!.k).not.toBe(keys[0]!.k);
  });
});

describe('彩排的進度（提案 2）', () => {
  it('正式開始了但還沒有紀錄：彩排還在；有第一筆正式紀錄才清掉', async () => {
    const e = await make();
    await admin("update events set status = 'draft' where id = $1", [e.id]);
    const clone = (await api('POST', `/api/events/${e.id}/rehearsal`, { allHere: true })).json.rehearsal as string;
    await api('POST', `/api/events/${e.id}/open-checkin`);
    await tidyRounds(env());
    expect(await admin('select id from events where id = $1', [clone])).toHaveLength(1);
    await admin("select app.checkin_record($1, $2, gen_random_uuid(), 'search', null, false)", [e.id, e.ids[0]]);
    await tidyRounds(env());
    expect(await admin('select id from events where id = $1', [clone])).toHaveLength(0);
    // 正式進行中才另外開的彩排：不會一分鐘後被清掉
    const late = (await api('POST', `/api/events/${e.id}/rehearsal`, { allHere: true })).json.rehearsal as string;
    await tidyRounds(env());
    expect(await admin('select id from events where id = $1', [late])).toHaveLength(1);
  });
});
