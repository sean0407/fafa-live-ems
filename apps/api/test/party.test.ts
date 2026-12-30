import { beforeAll, describe, expect, it } from 'vitest';
import { call } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// 團康遊戲（AC-GAM-01、02、09、11）的資料庫規則與入口：開關、彩排、開一場、每一輪只記一次、別家公司。需要本機 Supabase。

let owner: TestUser, orgId: string, other: { user: TestUser; orgId: string };
const org = async (user: TestUser, name: string) => (await asApp({ userId: user.id }, async (c) => (await c.query('select app.create_org($1) as id', [name])).rows[0] as { id: string })).id;
const api = (method: string, path: string, body?: unknown) => call(method, path, { user: owner, org: orgId, body });
const admin = async <T = Record<string, unknown>>(text: string, args: unknown[] = []) => (await asAdmin((c) => c.query(text, args))).rows as T[];
/** 房間物件與控台入口用的連線：沒有登入的人，權限由函式自己查 */
const room = async <T = unknown>(text: string, args: unknown[]) => (await asApp({}, async (c) => (await c.query(`select ${text} as v`, args)).rows[0] as { v: T })).v;
beforeAll(async () => {
  owner = await createUser('party');
  orgId = await org(owner, '遊戲公司');
  const user = await createUser('party-other');
  other = { user, orgId: await org(user, '別家遊戲公司') };
}, 60_000);

async function makeEvent(names: string[] = [], open = true) {
  const ev = (await api('POST', '/api/events', { name: '遊戲測試', date: '2027-01-22' })).json.event as { id: string; code: string };
  const ids: string[] = [];
  for (const n of names) {
    expect((await api('POST', `/api/events/${ev.id}/attendees`, { name: n, table: '3' })).status).toBeLessThan(300);
    ids.push((await admin<{ id: string }>('select id from attendees where event_id = $1 and name = $2', [ev.id, n]))[0]!.id);
  }
  if (open) await admin("update events set status = 'checkin_open' where id = $1", [ev.id]);
  return { ...ev, ids };
}
const path = (id: string) => `/api/events/${id}/party`;
const start = (id: string, o: { kind?: string; request?: string; epoch?: number; user?: string; options?: object } = {}) =>
  room<{ game: string; status: string; here: number }>("app.party_start($1, $2, $3, $4, $5, $6::jsonb)", [id, o.user ?? owner.id, o.kind ?? 'rps', o.epoch ?? 0, o.request ?? crypto.randomUUID(), JSON.stringify(o.options ?? { limit: 10 })]);

describe('團康遊戲', () => {
  it('AC-GAM-01 預設關；打開留紀錄、再按一次不重複留；關著的時候開不了；複製活動不帶過去', async () => {
    const ev = await makeEvent();
    expect((await api('GET', path(ev.id))).json).toEqual({ on: false, locked: false, banks: [] });
    await expect(start(ev.id)).rejects.toThrow('fafa:party_off');
    for (let i = 0; i < 2; i++) expect((await api('PUT', path(ev.id), { on: true })).json).toMatchObject({ on: true, locked: false, banks: [{ game: 'supply', version: 1 }] });
    expect(await admin("select detail from audit_log where event_id = $1 and action = 'event.party'", [ev.id])).toEqual([{ detail: { on: true } }]);
    expect((await api('PUT', path(ev.id), { on: 'yes' })).status).toBe(400);
    const copy = await api('POST', `/api/events/${ev.id}/copy`, { name: '遊戲測試複本', date: '2028-01-22' });
    expect(copy.status, copy.text).toBeLessThan(300);
    expect((await api('GET', path((copy.json.event as { id: string }).id))).json).toEqual({ on: false, locked: false, banks: [] });
  });

  it('AC-GAM-01 玩到一半不能關；彩排看正式活動的開關、彩排裡不能改，彩排正在玩也不能關', async () => {
    const ev = await makeEvent(['林志強'], false);
    await api('PUT', path(ev.id), { on: true });
    expect((await api('POST', `/api/events/${ev.id}/rehearsal`)).status).toBeLessThan(300);
    const clone = (await admin<{ id: string }>('select id from events where rehearsal_of = $1', [ev.id]))[0]!.id;
    expect((await api('GET', path(clone))).json).toMatchObject({ on: true, locked: true, banks: [{ game: 'supply' }] });
    expect(await api('PUT', path(clone), { on: false })).toMatchObject({ status: 409, json: { code: 'party_in_rehearsal' } });
    await admin("update events set status = 'checkin_open' where id = $1", [clone]);
    const g = await start(clone);
    expect(await api('PUT', path(ev.id), { on: false })).toMatchObject({ status: 409, json: { code: 'party_running' } });
    await room('app.party_end($1, $2)', [clone, g.game]);
    expect((await api('PUT', path(ev.id), { on: false })).status).toBe(200);
    expect((await api('GET', path(clone))).json).toEqual({ on: false, locked: true, banks: [] });
  });

  it('開一場：還沒開放報到、主控權過期、活動結束都擋下；同一個編號再送是同一場，內容不同擋下；新的一場收掉舊的', async () => {
    const ev = await makeEvent([], false);
    await api('PUT', path(ev.id), { on: true });
    await expect(start(ev.id)).rejects.toThrow('fafa:party_not_open');
    await admin("update events set status = 'checkin_open' where id = $1", [ev.id]);
    await expect(start(ev.id, { epoch: 7 })).rejects.toThrow('fafa:control_lost');
    const request = crypto.randomUUID();
    const first = await start(ev.id, { request });
    expect((await start(ev.id, { request })).game).toBe(first.game);
    await expect(start(ev.id, { request, kind: 'number' })).rejects.toThrow('fafa:request_conflict');
    await expect(start(ev.id, { request, options: { limit: 20 } })).rejects.toThrow('fafa:request_conflict');
    const second = await start(ev.id);
    expect(await admin('select id, status from party_games where event_id = $1 order by started_at', [ev.id])).toEqual([{ id: first.game, status: 'ended' }, { id: second.game, status: 'running' }]);
    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    await expect(start(ev.id)).rejects.toThrow('fafa:event_closed');
  });

  it('AC-GAM-01 彩排開始一場和正式活動關掉開關同時按：不會變成關著卻還在玩', async () => {
    const ev = await makeEvent(['林志強'], false);
    await api('PUT', path(ev.id), { on: true });
    expect((await api('POST', `/api/events/${ev.id}/rehearsal`)).status).toBeLessThan(300);
    const clone = (await admin<{ id: string }>('select id from events where rehearsal_of = $1', [ev.id]))[0]!.id;
    await admin("update events set status = 'checkin_open' where id = $1", [clone]);
    for (let i = 0; i < 4; i++) {
      await api('PUT', path(ev.id), { on: true });
      await Promise.allSettled([start(clone), api('PUT', path(ev.id), { on: false })]);
      const [r] = await admin<{ on: boolean; n: string }>("select party_on as on, (select count(*) from party_games where event_id = $2 and status = 'running') as n from events where id = $1", [ev.id, clone]);
      expect(!r!.on && Number(r!.n) > 0).toBe(false);
      await admin("update party_games set status = 'ended' where event_id = $1", [clone]);
    }
  });

  it('AC-GAM-02 只算已經報到的人；一輪只記一次，換一個結果記不進去；結束的場次不能再記；贏家名字照順序', async () => {
    const ev = await makeEvent(['林志強', '陳美惠']);
    const elsewhere = await makeEvent(['別場的人']);
    await api('PUT', path(ev.id), { on: true });
    await admin("insert into checkin_events (id, org_id, event_id, attendee_id, kind, method, source, occurred_at) values (gen_random_uuid(), $1, $2, $3, 'checkin', 'walk_in', 'station', now())", [orgId, ev.id, ev.ids[1]]);
    expect(await room('app.party_here($1, $2::uuid[])', [ev.id, [...ev.ids, ...elsewhere.ids]])).toEqual([ev.ids[1]]);
    expect(await room('app.live_party($1, $2)', [ev.id, owner.id])).toMatchObject({ on: true, here: 1, total: 2, status: 'checkin_open' });
    const g = await start(ev.id);
    expect(g.here).toBe(1);
    const round = (data: object, winners: string[] = []) => room('app.party_round($1, $2, 1, $3::jsonb, $4::uuid[])', [ev.id, g.game, JSON.stringify(data), winners]);
    await round({ sys: 1, dist: [0, 0, 1] }, [ev.ids[1]!]);
    await round({ sys: 1, dist: [0, 0, 1] }, [ev.ids[1]!]);
    await expect(round({ sys: 2, dist: [0, 0, 1] }, [ev.ids[0]!])).rejects.toThrow('fafa:party_state');
    expect(await admin('select rounds, winners from party_games where id = $1', [g.game])).toEqual([{ rounds: { 1: { sys: 1, dist: [0, 0, 1] } }, winners: [ev.ids[1]] }]);
    await expect(room('app.party_round($1, $2, 2, $3::jsonb, $4::uuid[])', [elsewhere.id, g.game, '{}', []])).rejects.toThrow('fafa:party_state');
    // 別場的人不會有名字
    expect(await room('app.party_names($1, $2::uuid[])', [ev.id, [ev.ids[1], elsewhere.ids[0], ev.ids[0]]])).toMatchObject({ rows: [{ n: '陳美惠', t: '3' }, { n: '林志強', t: '3' }] });
    await room('app.party_end($1, $2)', [ev.id, g.game]);
    await expect(room('app.party_round($1, $2, 2, $3::jsonb, $4::uuid[])', [ev.id, g.game, '{}', []])).rejects.toThrow('fafa:party_state');
  });

  it('AC-GAM-09 別家公司讀不到、改不了、開不了；沒有憑證、舞台都碰不到控台入口', async () => {
    const ev = await makeEvent();
    await api('PUT', path(ev.id), { on: true });
    expect((await call('GET', path(ev.id), { user: other.user, org: other.orgId })).status).toBe(404);
    expect((await call('PUT', path(ev.id), { user: other.user, org: other.orgId, body: { on: false } })).status).toBe(404);
    expect((await api('GET', path(ev.id))).json).toMatchObject({ on: true });
    await expect(start(ev.id, { user: other.user.id })).rejects.toThrow('fafa:');
    await expect(room('app.live_party($1, $2)', [ev.id, other.user.id])).rejects.toThrow('fafa:');
    for (const p of ['board', 'start', 'command']) expect((await call('POST', `/api/live/${ev.id}/party/${p}`, { body: {} })).status, p).toBe(401);
    expect(await admin('select count(*)::int as n from party_games where event_id = $1', [ev.id])).toEqual([{ n: 0 }]);
  });

  it('AC-GAM-11 清除個資時整份刪掉，之後也寫不進去', async () => {
    const ev = await makeEvent(['林志強']);
    await api('PUT', path(ev.id), { on: true });
    const g = await start(ev.id);
    await room('app.party_round($1, $2, 1, $3::jsonb, $4::uuid[])', [ev.id, g.game, '{"sys":1}', [ev.ids[0]]]);
    await admin('update events set activated_at = now(), attendee_limit = 100 where id = $1', [ev.id]);
    const gone = await api('POST', `/api/events/${ev.id}/delete`, { confirmName: '遊戲測試', whole: false });
    expect(gone.status, gone.text).toBeLessThan(300);
    expect(await admin('select count(*)::int as n from party_games where event_id = $1', [ev.id])).toEqual([{ n: 0 }]);
    await expect(start(ev.id)).rejects.toThrow();
  });

  it('AC-GAM-05 抖抖樂只拿得到已經報到、有桌次的人；別場活動的不會混進來', async () => {
    const ev = await makeEvent(['林志強', '陳雅婷']); const far = await makeEvent(['別場的人']);
    expect(await room('app.party_tables($1)', [ev.id])).toEqual([]);
    for (const [e, id] of [[ev.id, ev.ids[0]], [far.id, far.ids[0]]]) await admin("insert into checkin_events (id, org_id, event_id, attendee_id, kind, method, source, occurred_at) values (gen_random_uuid(), $1, $2, $3, 'checkin', 'walk_in', 'station', now())", [orgId, e, id]);
    expect(await room('app.party_tables($1)', [ev.id])).toEqual([{ a: ev.ids[0], t: '3' }]);
  });

  type Bank = { id: string; game: string; version: number; questions: { id: string; kind: string; text: string; options: string[]; limit: number }[] };
  const bankOf = async (id: string) => ((await api('GET', path(id))).json as { banks: Bank[] }).banks[0]!;
  const quizStart = (id: string, quiz: string, mode = 'stage', teams: string[] | null = ['紅', '藍']) =>
    room<{ id: string }>('app.quiz_game_start($1, $2, $3, 0, $4, $5, $6::jsonb, 5)', [id, owner.id, quiz, crypto.randomUUID(), mode, teams && JSON.stringify(teams)]);

  it('AC-GAM-07 支援前線：打開就有一份可以改的清單；關掉再開不會蓋掉改過的；一般題庫看不到它', async () => {
    const ev = await makeEvent();
    await api('PUT', path(ev.id), { on: true });
    const bank = await bankOf(ev.id);
    expect(bank.questions).toHaveLength(10);
    expect(bank.questions[0]).toMatchObject({ kind: 'task', text: '一支口紅', options: [], limit: 60 });
    const mine = [{ ...bank.questions[2]!, text: '一把扇子' }, { kind: 'task', text: '兩顆糖', limit: 30, points: 'double' }];
    expect((await api('PUT', `/api/events/${ev.id}/quizzes/${bank.id}/questions`, { version: bank.version, questions: mine })).status).toBe(200);
    for (const on of [false, true]) await api('PUT', path(ev.id), { on });
    expect((await bankOf(ev.id)).questions.map((q) => [q.text, q.limit])).toEqual([['一把扇子', 60], ['兩顆糖', 30]]);
    // 題庫、控台的問答、節目流程、準備進度都不會出現
    expect((await api('GET', `/api/events/${ev.id}/quizzes`)).json).toEqual({ quizzes: [] });
    expect(await room('app.live_quiz_board($1, $2)', [ev.id, owner.id])).toMatchObject({ quizzes: [] });
    expect((await api('GET', `/api/events/${ev.id}/flow`)).json).toMatchObject({ quizzes: [] });
    expect((await api('PUT', `/api/events/${ev.id}/flow`, { items: [{ k: 'quiz', ref: bank.id }], was: null })).status).toBeGreaterThanOrEqual(400);
    expect((await api('GET', `/api/events/${ev.id}/ready`)).json).toMatchObject({ questions: 0 });
    expect(await room('app.live_party($1, $2)', [ev.id, owner.id])).toMatchObject({ banks: [{ id: bank.id, game: 'supply', name: '支援前線', count: 2 }] });
  });

  it('AC-GAM-07 清單只收任務、一般題庫不收任務', async () => {
    const ev = await makeEvent();
    await api('PUT', path(ev.id), { on: true });
    const bank = await bankOf(ev.id);
    const put = async (quiz: string, version: number, q: object) => (await api('PUT', `/api/events/${ev.id}/quizzes/${quiz}/questions`, { version, questions: [q] })).status;
    expect(await put(bank.id, bank.version, { kind: 'truefalse', text: '對嗎', options: ['O', 'X'], answer: 0, limit: 20, points: 'standard' })).toBe(400);
    await api('POST', `/api/events/${ev.id}/quizzes`, { name: '小學堂' });
    const [quiz] = ((await api('GET', `/api/events/${ev.id}/quizzes`)).json as { quizzes: { id: string; version: number }[] }).quizzes;
    expect(await put(quiz!.id, quiz!.version, { kind: 'task', text: '一支口紅', limit: 60, points: 'standard' })).toBe(400);
  });

  it('AC-GAM-07、01 開關關著開不了；只有分桌計分一種玩法；玩到一半不能關；彩排帶著同一份清單', async () => {
    const ev = await makeEvent(['林志強']);
    await api('PUT', path(ev.id), { on: true });
    const bank = await bankOf(ev.id);
    await expect(quizStart(ev.id, bank.id, 'solo', null)).rejects.toThrow('fafa:bad_option');
    const g = await quizStart(ev.id, bank.id);
    expect(await api('PUT', path(ev.id), { on: false })).toMatchObject({ status: 409, json: { code: 'party_running' } });
    await admin("update quiz_games set status = 'ended' where id = $1", [g.id]);
    expect((await api('PUT', path(ev.id), { on: false })).status).toBe(200);
    await expect(quizStart(ev.id, bank.id)).rejects.toThrow('fafa:party_off');
    await api('PUT', path(ev.id), { on: true });
    expect((await api('POST', `/api/events/${ev.id}/rehearsal`)).status).toBeLessThan(300);
    const clone = (await admin<{ id: string }>('select id from events where rehearsal_of = $1', [ev.id]))[0]!.id;
    const twin = await bankOf(clone);
    expect(twin.questions.map((q) => q.text)).toEqual((await bankOf(ev.id)).questions.map((q) => q.text));
    expect(twin.id).not.toBe(bank.id);
  });

  it('AC-GAM-12 離線資料帶著清單；關著的時候不帶，一般題庫裡也不會混進來', async () => {
    const ev = await makeEvent(['林志強']);
    const device = 'party-offline-device-01';
    await room('app.live_control_take($1, $2, $3, 0)', [ev.id, owner.id, device]);
    const pack = () => room<{ party: boolean; banks: Bank[]; quizzes: unknown[] }>('app.offline_pack($1, $2, $3)', [ev.id, owner.id, device]);
    await api('PUT', path(ev.id), { on: true });
    expect(await pack()).toMatchObject({ party: true, quizzes: [], banks: [{ game: 'supply', name: '支援前線' }] });
    await api('PUT', path(ev.id), { on: false });
    expect(await pack()).toMatchObject({ party: false, quizzes: [], banks: [] });
  });
});
