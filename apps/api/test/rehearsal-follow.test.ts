import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { secretFromString, signRoomToken } from '@fafa/core';
import { call, imaged, notified, room, TEST_DEVICE, wiped } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';
import { solidPng } from './png';

// O04：設定與彩排隨時切換（AC-ONE-07、08）。再進彩排時帶入後來改的名單、獎項、題目、流程；彩排的紀錄不動，正式活動一筆都不變。需要本機 Supabase。

const SECRET = secretFromString('test-room-secret-test-room-secret');
let owner: TestUser;
let orgId: string;
const admin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const api = (method: string, path: string, body?: unknown, raw?: Uint8Array) => call(method, path, { user: owner, org: orgId, body, raw });
beforeAll(async () => {
  owner = await createUser('rehearsal-follow');
  orgId = (await asApp({ userId: owner.id }, async (c) => (await c.query('select app.create_org($1) as id', ['來回切換公司'])).rows[0] as { id: string })).id;
}, 60_000);
beforeEach(() => { wiped.length = 0; imaged.length = 0; notified.length = 0; room.down = false; });

const RULES = { requireEligible: true, categories: [], departments: [], tags: [], hiredOnOrBefore: null, requireCheckedIn: true, excludeWinners: true };
async function live(eventId: string, path: string, body: unknown = {}) {
  const x = Math.floor(Date.now() / 1000) + 600;
  const tk = await signRoomToken(SECRET, { e: eventId, r: 'console', u: owner.id, i: x - 600, x, d: TEST_DEVICE });
  return call('POST', `/api/live/${eventId}/${path}`, { headers: { authorization: `Room ${tk}` }, body });
}
const prize = (name: string, quantity = 3) => ({ name, quantity, perDraw: 1, animation: 'slot', rules: RULES });
async function make() {
  const id = ((await api('POST', '/api/events', { name: '來回切換', date: '2027-01-22' })).json.event as { id: string }).id;
  await admin('update events set activated_at = now(), attendee_limit = 100 where id = $1', [id]);
  await admin(`select app.attendee_insert($1, $2, jsonb_build_object('name', '同仁' || g, 'employee_no', 'F' || g, 'department', '業務部'), 'manual', $3, null) from generate_series(1, 6) g`, [orgId, id, owner.id]);
  const prizes: string[] = [];
  for (const p of [prize('頭獎', 2), prize('二獎'), prize('三獎')]) { const r = await api('POST', `/api/events/${id}/prizes`, p); expect(r.status, r.text).toBe(200); prizes.push(r.json.id as string); }
  const quiz = (await api('POST', `/api/events/${id}/quizzes`, { name: '暖身題' })).json.id as string;
  const q = { kind: 'single', text: '公司幾歲', options: ['10', '20'], answer: 1, limit: 10, points: 'standard' };
  expect((await api('PUT', `/api/events/${id}/quizzes/${quiz}/questions`, { version: 1, questions: [q] })).status).toBe(200);
  return { id, prizes, quiz, q };
}
const enter = async (id: string, allHere = true) => (await api('POST', `/api/events/${id}/rehearsal`, { allHere })).json as { rehearsal: string; created: boolean; changed: boolean; stale?: boolean };
/** 抽一輪並揭曉；回傳中獎的人 */
async function drawOne(clone: string, name: string) {
  const [{ id: p }] = await admin<{ id: string }>('select id from prizes where event_id = $1 and name = $2', [clone, name]) as [{ id: string }];
  const sel = await live(clone, 'draw/select', { prize: p });
  const [{ epoch }] = await admin<{ epoch: number }>('select control_epoch as epoch from events where id = $1', [clone]) as [{ epoch: number }];
  const start = await live(clone, 'draw/start', { prize: p, epoch, request: crypto.randomUUID(), version: sel.json.version, count: 1 });
  expect(start.status, start.text).toBe(200);
  const draw = (start.json.view as { id: string }).id;
  const reveal = async () => expect((await live(clone, 'draw/reveal', { draw, epoch })).status).toBe(200);
  const who = async () => (await admin<{ id: string; source: string }>('select a.id, a.source_id as source from winners w join attendees a on a.id = w.attendee_id where w.draw_id = $1', [draw]))[0]!;
  return { prize: p, draw, reveal, who };
}
const records = async (id: string) => (await admin(`select
  (select jsonb_agg(to_jsonb(d) order by d.id) from draws d where d.event_id = $1) as draws,
  (select jsonb_agg(to_jsonb(w) order by w.id) from winners w where w.event_id = $1) as winners,
  (select jsonb_agg(to_jsonb(x) order by x.draw_id) from draw_actions x where x.event_id = $1) as actions`, [id]))[0];
/** 正式活動的每一筆：彩排怎麼試都不能變 */
const whole = async (id: string) => (await admin(`select
  (select to_jsonb(e) from events e where e.id = $1) as event,
  (select jsonb_agg(to_jsonb(a) order by a.id) from attendees a where a.event_id = $1) as people,
  (select jsonb_agg(to_jsonb(p) order by p.id) from prizes p where p.event_id = $1) as prizes,
  (select jsonb_agg(to_jsonb(q) order by q.id) from questions q where q.event_id = $1) as questions,
  (select count(*)::int from checkin_events c where c.event_id = $1) as checkins,
  (select count(*)::int from draws d where d.event_id = $1) as draws`, [id]))[0];
const people = (id: string) => admin<{ id: string; name: string; no: string | null; ok: boolean; source: string | null; here: boolean }>(`select a.id, a.name, a.employee_no as no, a.lottery_eligible as ok, a.source_id as source,
  exists (select 1 from checkin_events c where c.attendee_id = a.id) as here from attendees a where a.event_id = $1 order by a.short_id`, [id]);
const prizesOf = (id: string) => admin<{ id: string; name: string; quantity: number }>('select id, name, quantity from prizes where event_id = $1 order by position, created_at', [id]);

/** 從正式名單刪掉一個人（後台會帶著當時看到的姓名與編號） */
const drop = async (event: string, id: string) => {
  const [p] = await admin<{ name: string; employeeNo: string | null }>('select name, employee_no as "employeeNo" from attendees where id = $1', [id]);
  const res = await api('DELETE', `/api/events/${event}/attendees/${id}`, p);
  expect(res.status, res.text).toBe(200);
};

describe('設定與彩排來回切換（AC-ONE-07）', () => {
  it('來回 5 次：彩排抽過的、報到過的都在；名單、獎項、題目、流程跟上；沒改就什麼都不動；正式活動不受影響', async () => {
    const ev = await make();
    const first = await enter(ev.id);
    expect(first).toMatchObject({ created: true });
    const clone = first.rehearsal;
    expect((await live(clone, 'control/take')).status).toBe(200);
    const won = await drawOne(clone, '頭獎');
    await won.reveal();
    const winner = await won.who();
    const was = await records(clone);

    for (let round = 1; round <= 5; round += 1) {
      const name = `加入的人${round}`;
      expect((await api('POST', `/api/events/${ev.id}/attendees`, { name, employeeNo: `N${round}` })).status).toBe(201);
      const p = await api('POST', `/api/events/${ev.id}/prizes`, prize(`加的獎${round}`, round));
      expect(p.status, p.text).toBe(200);
      const quizzes = (await api('GET', `/api/events/${ev.id}/quizzes`)).json.quizzes as { id: string; version: number }[];
      expect((await api('PUT', `/api/events/${ev.id}/quizzes/${ev.quiz}/questions`, { version: quizzes.find((z) => z.id === ev.quiz)!.version, questions: [{ ...ev.q, text: `第 ${round} 版` }] })).status).toBe(200);
      const real = await whole(ev.id);
      imaged.length = 0;
      expect(await enter(ev.id)).toEqual({ rehearsal: clone, created: false, changed: true });
      await expect.poll(() => imaged.map((i) => i.eventId)).toEqual([clone]);
      expect((await people(clone)).find((a) => a.name === name)).toMatchObject({ no: `N${round}`, here: true });
      expect((await prizesOf(clone)).map((x) => [x.name, x.quantity])).toEqual((await prizesOf(ev.id)).map((x) => [x.name, x.quantity]));
      expect(await admin('select text from questions where event_id = $1', [clone])).toEqual([{ text: `第 ${round} 版` }]);
      expect(await records(clone)).toEqual(was);
      // 沒改再進去：不動、也不通知
      const same = [await people(clone), await admin('select * from prizes where event_id = $1 order by id', [clone])];
      imaged.length = 0;
      expect(await enter(ev.id)).toEqual({ rehearsal: clone, created: false, changed: false });
      expect([await people(clone), await admin('select * from prizes where event_id = $1 order by id', [clone])]).toEqual(same);
      expect(imaged).toEqual([]);
      expect(await whole(ev.id)).toEqual(real);
    }
    expect((await people(clone)).some((a) => a.id === winner.id && a.source === winner.source)).toBe(true);
    // 帶過去之後還能接著抽
    await (await drawOne(clone, '加的獎5')).reveal();
  });

  it('正式刪掉的人與獎項：彩排有紀錄的留著（人不再參加抽獎），沒有的拿掉；名額不會小於已經中獎的人數', async () => {
    const ev = await make();
    const { rehearsal: clone } = await enter(ev.id);
    await live(clone, 'control/take');
    const a = await drawOne(clone, '頭獎'); await a.reveal();
    const b = await drawOne(clone, '頭獎'); await b.reveal();
    const c = await drawOne(clone, '二獎'); await c.reveal();
    const winners = [(await a.who()).source, (await b.who()).source, (await c.who()).source];
    const loser = (await people(ev.id)).find((p) => !winners.includes(p.id))!;
    const was = await records(clone);
    for (const id of [winners[0]!, loser.id]) await drop(ev.id, id);
    const [top] = await admin<{ version: number }>('select version from prizes where id = $1', [ev.prizes[0]]);
    expect((await api('PUT', `/api/events/${ev.id}/prizes/${ev.prizes[0]}`, { ...prize('特獎', 1), version: top!.version })).status).toBe(200);
    for (const id of ev.prizes.slice(1)) expect((await api('DELETE', `/api/events/${ev.id}/prizes/${id}`)).status).toBe(200);
    expect(await enter(ev.id)).toMatchObject({ changed: true });
    const now = await people(clone);
    expect(now.find((p) => p.source === winners[0])).toMatchObject({ ok: false, here: true });
    expect(now.find((p) => p.source === loser.id)).toBeUndefined();
    expect((await prizesOf(clone)).map((p) => [p.name, p.quantity])).toEqual([['特獎', 2], ['二獎', 3]]);
    expect(await records(clone)).toEqual(was);
    // 紀錄留著的人：規則不看抽獎資格、不排除得過獎的，也抽不到他（審查回歸）
    const open2 = JSON.stringify({ ...RULES, requireEligible: false, requireCheckedIn: false, excludeWinners: false });
    const pool = async (id: string) => (await admin<{ id: string }>('select x as id from app.prize_pool($1, $2::jsonb, null) x', [id, open2])).map((x) => x.id);
    const ghost = now.find((p) => p.source === winners[0])!.id;
    expect(await pool(clone)).not.toContain(ghost);
    expect(await pool(clone)).toHaveLength(now.length - 1);
    expect(await pool(ev.id)).toHaveLength(4);
    // 刪掉的那個編號給了新的人：也帶得過去
    const no = (await admin<{ no: string }>('select employee_no as no from attendees where event_id = $1 and source_id = $2', [clone, winners[0]]))[0]!.no;
    expect((await api('POST', `/api/events/${ev.id}/attendees`, { name: '接編號的人', employeeNo: no })).status).toBe(201);
    await enter(ev.id);
    expect((await people(clone)).find((p) => p.no === no)).toMatchObject({ name: '接編號的人', here: true });
  });

  it('兩個人的員工編號對調、改名、換桌：帶得過去；彩排裡自己新增的人與加碼獎留著，正式後來加了同一個編號就是同一個人', async () => {
    const ev = await make();
    const { rehearsal: clone } = await enter(ev.id);
    await admin(`select app.attendee_insert($1, $2, '{"name": "現場來的", "employee_no": "W1"}', 'walk_in', $3, null)`, [orgId, clone, owner.id]);
    await admin(`select app.attendee_insert($1, $2, '{"name": "只在彩排的"}', 'walk_in', $3, null)`, [orgId, clone, owner.id]);
    const before = await people(clone);
    await admin("update attendees set employee_no = null where event_id = $1 and employee_no = 'F1'", [ev.id]);
    await admin("update attendees set employee_no = 'F1' where event_id = $1 and employee_no = 'F2'", [ev.id]);
    await admin("update attendees set employee_no = 'F2', name = '改過名', table_label = '9' where event_id = $1 and employee_no is null", [ev.id]);
    expect((await api('POST', `/api/events/${ev.id}/attendees`, { name: '後來補的', employeeNo: 'W1' })).status).toBe(201);
    await enter(ev.id);
    const after = await people(clone);
    expect(after).toHaveLength(before.length);
    expect(after.map((p) => p.id)).toEqual(before.map((p) => p.id));
    expect(after.slice(0, 2).map((p) => [p.name, p.no])).toEqual([['改過名', 'F2'], ['同仁2', 'F1']]);
    expect(after.find((p) => p.no === 'W1')).toMatchObject({ name: '後來補的', source: expect.any(String) });
    expect(after.find((p) => p.name === '只在彩排的')).toMatchObject({ source: null });
  });

  it('彩排現場加的人、在彩排裡改過編號的人，占到正式名單後來給別人的編號：讓出來，不會卡住', async () => {
    const ev = await make();
    const { rehearsal: clone } = await enter(ev.id);
    await admin(`select app.attendee_insert($1, $2, '{"name": "現場來的", "employee_no": "W1"}', 'walk_in', $3, null)`, [orgId, clone, owner.id]);
    await admin("update attendees set employee_no = 'W2' where event_id = $1 and employee_no = 'F3'", [clone]);
    await admin("update attendees set employee_no = 'W1' where event_id = $1 and employee_no = 'F1'", [ev.id]);
    await admin("update attendees set employee_no = 'W2' where event_id = $1 and employee_no = 'F2'", [ev.id]);
    await enter(ev.id);
    const now = await people(clone);
    expect(now.find((p) => p.name === '同仁1')!.no).toBe('W1');
    expect(now.find((p) => p.name === '同仁2')!.no).toBe('W2');
    expect(now.find((p) => p.name === '現場來的')).toMatchObject({ no: null, source: null });
  });

  it('節目流程表：指到分身自己的獎項；正式沒再改時，彩排裡排的不被蓋掉', async () => {
    const ev = await make();
    const { rehearsal: clone } = await enter(ev.id);
    const flow = (ids: string[]) => JSON.stringify([{ id: 'aaaaaaaa', k: 'welcome' }, ...ids.map((ref, i) => ({ id: `bbbbbbb${i}`, k: 'prize', ref }))]);
    const set = (id: string, v: string) => admin("update events set settings = jsonb_set(settings, '{flow}', $2::jsonb) where id = $1", [id, v]);
    const get = async (id: string) => (await admin<{ v: { k: string; ref?: string }[] }>("select settings->'flow' as v from events where id = $1", [id]))[0]!.v;
    await set(ev.id, flow([ev.prizes[1]!, ev.prizes[0]!]));
    await enter(ev.id);
    const mine = await prizesOf(clone);
    expect((await get(clone)).map((i) => i.ref ?? i.k)).toEqual(['welcome', mine[1]!.id, mine[0]!.id]);
    await set(clone, flow([mine[2]!.id]));
    await api('POST', `/api/events/${ev.id}/attendees`, { name: '無關的修改' });
    await enter(ev.id);
    expect((await get(clone)).map((i) => i.ref ?? i.k)).toEqual(['welcome', mine[2]!.id]);
    await admin("update events set settings = settings - 'flow' where id = $1", [ev.id]);
    await enter(ev.id);
    expect(await get(clone)).toBeNull();
  });

  it('審查回歸：離線進行中、問答進行中不帶；結束了就帶', async () => {
    const ev = await make();
    const { rehearsal: clone } = await enter(ev.id);
    await live(clone, 'control/take');
    await api('POST', `/api/events/${ev.id}/attendees`, { name: '後來的人' });
    await admin("update events set offline_since = now(), offline_source = 'all' where id = $1", [clone]);
    expect(await enter(ev.id)).toMatchObject({ changed: false, skipped: true });
    await admin('update events set offline_since = null, offline_source = null where id = $1', [clone]);
    await admin(`insert into quiz_games (org_id, event_id, quiz_name, questions, request_id, control_epoch) values ($1, $2, '進行中', '[{"id": "x"}]', gen_random_uuid(), 1)`, [orgId, clone]);
    expect(await enter(ev.id)).toMatchObject({ changed: false, skipped: true });
    await admin("update quiz_games set status = 'ended', ended_at = now() where event_id = $1", [clone]);
    expect(await enter(ev.id)).toMatchObject({ changed: true });
    expect((await people(clone)).map((p) => p.name)).toContain('後來的人');
  });

  it('抽獎轉動中先不帶，收完再進就帶；上線前開的彩排分不出來源，回報要重新彩排；名單滿了也帶得過去', async () => {
    const ev = await make();
    const { rehearsal: clone } = await enter(ev.id);
    await live(clone, 'control/take');
    const spin = await drawOne(clone, '頭獎');
    await api('POST', `/api/events/${ev.id}/attendees`, { name: '轉動時加的' });
    expect(await enter(ev.id)).toMatchObject({ changed: false, skipped: true });
    await spin.reveal();
    expect(await enter(ev.id)).toMatchObject({ changed: true });
    // 刪掉中獎的人、補一個新的：正式剛好滿，分身多了留著的那一位
    await admin('update events set attendee_limit = 7 where id = $1', [ev.id]);
    await drop(ev.id, (await spin.who()).source);
    expect((await api('POST', `/api/events/${ev.id}/attendees`, { name: '補上的' })).status).toBe(201);
    expect(await enter(ev.id)).toMatchObject({ changed: true });
    expect((await people(clone)).map((p) => p.name)).toContain('補上的');
    await admin('update events set twin = null where id = $1', [clone]);
    expect(await enter(ev.id)).toEqual({ rehearsal: clone, created: false, changed: false, stale: true });
  });
});

describe('重新彩排（AC-ONE-08）', () => {
  it('從報到開始：歸零、用現在的設定開新的一輪；全部已報到：馬上能抽；正式資料不變', async () => {
    const ev = await make();
    const { rehearsal: clone } = await enter(ev.id);
    await live(clone, 'control/take');
    await (await drawOne(clone, '頭獎')).reveal();
    const real = await whole(ev.id);
    const again = await api('POST', `/api/events/${ev.id}/rehearsal/restart`, { expect: clone, allHere: false });
    expect(again.status, again.text).toBe(201);
    const next = again.json.rehearsal as string;
    expect(next).not.toBe(clone);
    expect(wiped.map((w) => w.eventId)).toEqual([clone]);
    expect((await people(next)).map((p) => p.here)).toEqual(Array(6).fill(false));
    expect(await records(next)).toEqual({ draws: null, winners: null, actions: null });
    expect(await whole(ev.id)).toEqual(real);
    // 從報到開始的那一輪：後來加的人也還沒報到
    await api('POST', `/api/events/${ev.id}/attendees`, { name: '後來的人' });
    await enter(ev.id);
    expect((await people(next)).at(-1)).toMatchObject({ name: '後來的人', here: false });
    // 畫面上看到的那一輪已經不在了：不清、不開
    expect((await api('POST', `/api/events/${ev.id}/rehearsal/restart`, { expect: clone, allHere: true })).json).toMatchObject({ code: 'rehearsal_changed' });
    expect((await api('POST', `/api/events/${ev.id}/rehearsal/restart`, { allHere: true })).status).toBe(400);
    const third = (await api('POST', `/api/events/${ev.id}/rehearsal/restart`, { expect: next, allHere: true })).json.rehearsal as string;
    await live(third, 'control/take');
    await (await drawOne(third, '頭獎')).reveal();
  });

  it('審查回歸：那一輪已經被別人結束了，不會另外開一輪', async () => {
    const ev = await make();
    const { rehearsal: clone } = await enter(ev.id);
    expect((await api('DELETE', `/api/events/${ev.id}/rehearsal?expect=${clone}`)).status).toBe(200);
    expect((await api('POST', `/api/events/${ev.id}/rehearsal/restart`, { expect: clone, allHere: true })).json).toMatchObject({ code: 'rehearsal_changed' });
    expect(await admin('select 1 from events where rehearsal_of = $1', [ev.id])).toEqual([]);
  });

  it('別家公司的人不能重新彩排', async () => {
    const ev = await make();
    const { rehearsal: clone } = await enter(ev.id);
    const other = await createUser('rehearsal-follow-other');
    const otherOrg = (await asApp({ userId: other.id }, async (c) => (await c.query('select app.create_org($1) as id', ['別家'])).rows[0] as { id: string })).id;
    expect((await call('POST', `/api/events/${ev.id}/rehearsal/restart`, { user: other, org: otherOrg, body: { expect: clone, allHere: true } })).status).toBe(404);
    expect(await admin('select 1 as n from events where id = $1', [clone])).toEqual([{ n: 1 }]);
  });
});
