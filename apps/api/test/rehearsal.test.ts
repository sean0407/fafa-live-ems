import { readFileSync } from 'node:fs';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { secretFromString, signRoomToken } from '@fafa/core';
import { call, room, TEST_DEVICE, wiped } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';
import { solidPng } from './png';

// T14：彩排（AC-LIV-03）。彩排用的是活動的分身：真名單、真獎項、真題庫，結果寫在分身上；結束彩排整個刪掉，正式活動一筆都不多。

const SECRET = secretFromString('test-room-secret-test-room-secret');
let owner: TestUser;
let orgId: string;
let other: TestUser;
let otherOrg: string;
const admin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const api = (method: string, path: string, body?: unknown, raw?: Uint8Array) => call(method, path, { user: owner, org: orgId, body, raw });

beforeAll(async () => {
  owner = await createUser('rehearsal');
  orgId = (await asApp({ userId: owner.id }, async (c) => (await c.query('select app.create_org($1) as id', ['彩排測試公司'])).rows[0] as { id: string })).id;
  other = await createUser('rehearsal-other');
  otherOrg = (await asApp({ userId: other.id }, async (c) => (await c.query('select app.create_org($1) as id', ['別家公司'])).rows[0] as { id: string })).id;
}, 60_000);
beforeEach(() => { wiped.length = 0; room.down = false; });

const RULES = { requireEligible: true, categories: [], departments: [], tags: [], hiredOnOrBefore: null, requireCheckedIn: true, excludeWinners: true };
async function makeEvent(people = 6) {
  const res = await api('POST', '/api/events', { name: '彩排測試尾牙', date: '2027-01-22' });
  const ev = res.json.event as { id: string; code: string };
  await admin("update events set activated_at = now(), attendee_limit = 100, primary_color = '#123456', theme = 'newspaper', welcome_names = 'full' where id = $1", [ev.id]);
  await admin(`select app.attendee_insert($1, $2, jsonb_build_object('name', '同仁' || g, 'employee_no', 'R' || g, 'department', '業務部', 'table_label', '第 ' || g || ' 桌'), 'manual', $3, null) from generate_series(1, $4::int) g`, [orgId, ev.id, owner.id, people]);
  const prize = await api('POST', `/api/events/${ev.id}/prizes`, { name: '頭獎', quantity: 2, perDraw: 1, animation: 'slot', provider: '董事長', rules: RULES, autoReveal: 8 });
  expect(prize.status, prize.text).toBe(200);
  const prizeId = prize.json.id as string;
  expect((await api('PUT', `/api/events/${ev.id}/prizes/${prizeId}/image`, undefined, solidPng([9, 9, 9]))).status).toBe(200);
  const quiz = await api('POST', `/api/events/${ev.id}/quizzes`, { name: '暖身題' });
  const quizId = quiz.json.id as string;
  const qs = await api('PUT', `/api/events/${ev.id}/quizzes/${quizId}/questions`, { version: 1, questions: [{ kind: 'single', text: '公司幾歲', options: ['10', '20'], answer: 1, limit: 10, points: 'standard' }] });
  expect(qs.status, qs.text).toBe(200);
  const questionId = (qs.json.quizzes as { id: string; questions: { id: string }[] }[]).find((z) => z.id === quizId)!.questions[0]!.id;
  expect((await api('PUT', `/api/events/${ev.id}/questions/${questionId}/image`, undefined, solidPng([7, 7, 7]))).status).toBe(200);
  expect((await api('PUT', `/api/events/${ev.id}/assets/logo`, undefined, solidPng([1, 2, 3]))).status).toBe(200);
  expect((await api('PUT', `/api/events/${ev.id}/look`, { claim: '請到服務台領獎' })).status).toBe(200);
  return { ...ev, prizeId, quizId };
}
/** 正式活動裡所有會被現場操作寫到的表，各有幾筆。 */
const footprint = async (eventId: string) => (await admin(`select
  (select count(*) from checkin_events where event_id = $1)::int as checkins,
  (select count(*) from draws where event_id = $1)::int as draws,
  (select count(*) from draw_actions where event_id = $1)::int as draw_actions,
  (select count(*) from winners where event_id = $1)::int as winners,
  (select count(*) from winner_actions where event_id = $1)::int as winner_actions,
  (select count(*) from prize_claims where event_id = $1)::int as claims,
  (select count(*) from quiz_games where event_id = $1)::int as games,
  (select count(*) from quiz_answers where event_id = $1)::int as answers,
  (select count(*) from prizes where event_id = $1)::int as prizes,
  (select count(*) from attendees where event_id = $1)::int as attendees,
  (select status from events where id = $1) as status,
  (select control_epoch from events where id = $1) as epoch`, [eventId]))[0];
async function consoleTk(eventId: string) {
  const x = Math.floor(Date.now() / 1000) + 600;
  return signRoomToken(SECRET, { e: eventId, r: 'console', u: owner.id, i: x - 600, x, d: TEST_DEVICE });
}
const live = async (eventId: string, path: string, body: unknown = {}) =>
  call('POST', `/api/live/${eventId}/${path}`, { body, headers: { authorization: `Room ${await consoleTk(eventId)}` } });

describe('彩排（AC-LIV-03）', () => {
  it('開始彩排：分身帶著真名單、獎項（含圖）、題庫（含圖）、主視覺；舞台標示彩排；個人連結和正式的不一樣；清單裡不列分身', async () => {
    const ev = await makeEvent();
    const before = await footprint(ev.id);
    const started = await api('POST', `/api/events/${ev.id}/rehearsal`, { allHere: true });
    expect(started.status, started.text).toBe(201);
    const clone = started.json.rehearsal as string;
    expect(clone).not.toBe(ev.id);
    // 再按一次：同一個分身，不會多一個
    const again = await api('POST', `/api/events/${ev.id}/rehearsal`, { allHere: false });
    expect([again.status, again.json.rehearsal]).toEqual([200, clone]);
    expect(await admin('select count(*)::int as n from events where rehearsal_of = $1', [ev.id])).toEqual([{ n: 1 }]);

    const [c] = await admin<Record<string, unknown>>('select code, name, status, activated_at is not null as active, attendee_limit, primary_color, welcome_names, rehearsal_of, control_epoch from events where id = $1', [clone]);
    expect(c).toMatchObject({ name: '【彩排】彩排測試尾牙', status: 'checkin_open', active: true, attendee_limit: 100, primary_color: '#123456', welcome_names: 'full', rehearsal_of: ev.id, control_epoch: 0 });
    expect(c!.code).not.toBe(ev.code);
    // 名單：同樣的人（編號是新的），全部已報到
    const roster = (id: string) => admin('select short_id, name, employee_no, department, table_label, category, lottery_eligible from attendees where event_id = $1 order by short_id', [id]);
    expect(await roster(clone)).toEqual(await roster(ev.id));
    expect(await admin('select count(*)::int as n from attendees a join attendees b on a.id = b.id where a.event_id = $1 and b.event_id = $2', [ev.id, clone])).toEqual([{ n: 0 }]);
    expect((await footprint(clone)).checkins).toBe(6);
    // 獎項、題庫、圖片
    expect(await admin('select p.name, p.quantity, p.per_draw, p.provider, p.rules, p.auto_reveal, (select count(*)::int from prize_images i where i.prize_id = p.id) as images from prizes p where event_id = $1', [clone]))
      .toEqual([{ name: '頭獎', quantity: 2, per_draw: 1, provider: '董事長', rules: RULES, auto_reveal: 8, images: 1 }]);
    expect(await admin('select z.name, (select count(*)::int from questions x where x.quiz_id = z.id) as questions, (select count(*)::int from question_images i where i.event_id = z.event_id) as images from quizzes z where event_id = $1', [clone]))
      .toEqual([{ name: '暖身題', questions: 1, images: 1 }]);
    expect(await admin('select kind from event_assets where event_id = $1', [clone])).toEqual([{ kind: 'logo' }]);

    // 舞台與控台用主視覺知道這是彩排；正式的不是
    expect(((await call('GET', `/api/look/${clone}`)).json.look as { rehearsal: boolean }).rehearsal).toBe(true);
    expect(((await call('GET', `/api/look/${ev.id}`)).json.look as { rehearsal: boolean }).rehearsal).toBe(false);
    // 分身跟正式的同一個主題（T02a）
    expect(((await call('GET', `/api/look/${clone}`)).json.look as { theme: string }).theme).toBe('newspaper');
    // 領獎說明也一起帶
    expect(((await call('GET', `/api/look/${clone}`)).json.look as { claim: string }).claim).toBe('請到服務台領獎');
    // 個人連結：分身的金鑰不同，正式的個人碼在彩排用不了，彩排的也進不了正式的
    const linkOf = async (id: string) => ((await api('GET', `/api/events/${id}`)).json.attendees as { link: string }[])[0]!.link;
    const codeOf = (link: string) => /#t=(.+)$/.exec(link)![1]!;
    const real = await linkOf(ev.id);
    const fake = await linkOf(clone);
    expect(codeOf(real)).not.toBe(codeOf(fake));
    expect((await call('POST', `/api/a/${c!.code as string}/session`, { body: { code: codeOf(real) } })).status).not.toBe(200);
    expect((await call('POST', `/api/a/${ev.code}/session`, { body: { code: codeOf(fake) } })).status).not.toBe(200);
    expect((await call('POST', `/api/a/${c!.code as string}/session`, { body: { code: codeOf(fake) } })).status).toBe(200);

    // 後台：清單不列分身；正式活動的頁面知道分身在哪；分身知道自己是誰的
    const list = (await api('GET', '/api/events')).json.events as { id: string }[];
    expect(list.map((e) => e.id)).toContain(ev.id);
    expect(list.map((e) => e.id)).not.toContain(clone);
    expect((await api('GET', `/api/events/${ev.id}`)).json.rehearsal).toBe(clone);
    expect(((await api('GET', `/api/events/${clone}`)).json.event as { rehearsal_of: string }).rehearsal_of).toBe(ev.id);
    // 正式活動一筆都沒變
    expect(await footprint(ev.id)).toEqual(before);
    expect(await admin("select action, detail from audit_log where event_id = $1 and action like 'rehearsal.%'", [ev.id])).toEqual([{ action: 'rehearsal.start', detail: { all_here: true } }]);
  });

  it('彩排時試報到、試抽、試玩問答：都寫在分身；結束彩排一鍵清掉，正式紀錄是空的，房間也清掉', async () => {
    const ev = await makeEvent();
    const before = await footprint(ev.id);
    const clone = (await api('POST', `/api/events/${ev.id}/rehearsal`, { allHere: false })).json.rehearsal as string;
    // 不勾「都算已報到」：自己試報到
    expect((await footprint(clone)).checkins).toBe(0);
    const people = await admin<{ id: string }>('select id from attendees where event_id = $1 order by short_id', [clone]);
    await admin("select app.checkin_record($1, a, gen_random_uuid(), 'search', null, false) from unnest($2::uuid[]) a", [clone, people.map((p) => p.id)]);
    // 分身的控台：開場、抽獎、揭曉、作廢一位、再抽
    expect((await live(clone, 'control/take')).json).toMatchObject({ epoch: 1, holder: 'me' });
    const board = await live(clone, 'draw/board');
    const prize = (board.json.prizes as { id: string }[])[0]!.id;
    expect(prize).not.toBe(ev.prizeId);
    const sel = await live(clone, 'draw/select', { prize });
    const start = await live(clone, 'draw/start', { prize, epoch: 1, request: crypto.randomUUID(), version: sel.json.version, count: 1 });
    expect(start.status, start.text).toBe(200);
    const draw = (start.json.view as { id: string }).id;
    expect((await live(clone, 'draw/reveal', { draw, epoch: 1 })).status).toBe(200);
    // 問答也能試玩
    const quizzes = await live(clone, 'quiz/board');
    const quiz = (quizzes.json.quizzes as { id: string }[])[0]!.id;
    expect((await live(clone, 'quiz/start', { quiz, epoch: 1, request: crypto.randomUUID() })).status).toBe(200);
    const during = await footprint(clone);
    expect(during).toMatchObject({ checkins: 6, draws: 1, winners: 1, games: 1 });
    // 正式活動沒有任何變化
    expect(await footprint(ev.id)).toEqual(before);
    // 用正式活動的獎項在分身抽、用分身的獎項在正式活動抽：都不行
    expect((await live(clone, 'draw/select', { prize: ev.prizeId })).status).not.toBe(200);

    // 審查回歸：彩排時匯出的得獎清冊，每一列的活動名稱都帶「【彩排】」，不會被當成正式清冊
    const csv = await call('GET', `/api/events/${clone}/winners/export`, { user: owner, org: orgId });
    expect(csv.status).toBe(200);
    const lines = csv.text.trim().split('\n').slice(1);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toContain('【彩排】彩排測試尾牙');

    const ended = await call('DELETE', `/api/events/${ev.id}/rehearsal?expect=${clone}`, { user: owner, org: orgId });
    expect(ended.json).toMatchObject({ ok: true, ended: true, cleared: true, event: ev.id, rehearsal: clone });
    expect(wiped).toEqual([{ eventId: clone, shards: 1 }]);
    expect(await admin('select count(*)::int as n from events where id = $1', [clone])).toEqual([{ n: 0 }]);
    for (const t of ['attendees', 'checkin_events', 'draws', 'draw_actions', 'winners', 'prizes', 'prize_images', 'quizzes', 'questions', 'question_images', 'quiz_games', 'party_games', 'photo_walls', 'wall_photos', 'event_assets', 'stage_images', 'intros', 'event_secrets', 'audit_log', 'stage_pairings']) {
      expect(await admin(`select count(*)::int as n from ${t} where event_id = $1`, [clone]), t).toEqual([{ n: 0 }]);
    }
    // 正式紀錄是空的（AC-LIV-03）
    expect(await footprint(ev.id)).toEqual(before);
    expect(before).toMatchObject({ checkins: 0, draws: 0, winners: 0, games: 0, status: 'draft', epoch: 0 });
    expect(await admin("select action, detail from audit_log where event_id = $1 and action like 'rehearsal.%' order by id", [ev.id]))
      .toEqual([{ action: 'rehearsal.start', detail: { all_here: false } }, { action: 'rehearsal.end', detail: { draws: 1, games: 1 } }]);
    // 分身的憑證不能再用；彩排的主視覺也讀不到
    expect((await live(clone, 'draw/board')).status).toBe(401);
    expect((await call('GET', `/api/look/${clone}`)).status).toBe(404);
    // 沒有彩排時再按結束：不出錯
    expect((await call('DELETE', `/api/events/${ev.id}/rehearsal?expect=${clone}`, { user: owner, org: orgId })).json).toEqual({ ok: true, ended: false });
    // 可以再彩排一次
    expect((await api('POST', `/api/events/${ev.id}/rehearsal`, {})).status).toBe(201);
  });

  it('從分身自己的頁面也能結束彩排；房間沒回應時資料照樣刪掉；結束彩排絕不會刪到正式活動', async () => {
    const ev = await makeEvent(2);
    const clone = (await api('POST', `/api/events/${ev.id}/rehearsal`, {})).json.rehearsal as string;
    room.down = true;
    const ended = await call('DELETE', `/api/events/${clone}/rehearsal?expect=${clone}`, { user: owner, org: orgId });
    expect(ended.json).toMatchObject({ ok: true, ended: true, cleared: false, event: ev.id });
    expect(await admin('select count(*)::int as n from events where id = any($1::uuid[])', [[ev.id, clone]])).toEqual([{ n: 1 }]);
    // 沒有分身的正式活動按結束彩排：什麼都不刪
    expect((await call('DELETE', `/api/events/${ev.id}/rehearsal`, { user: owner, org: orgId })).json).toEqual({ ok: true, ended: false });
    expect(await admin('select count(*)::int as n from events where id = $1', [ev.id])).toEqual([{ n: 1 }]);
    expect((await footprint(ev.id)).attendees).toBe(2);
  });

  it('分身不能再開彩排；別家公司的人不能開始或結束別人的彩排；試用活動的分身也是試用', async () => {
    const ev = await makeEvent(2);
    const clone = (await api('POST', `/api/events/${ev.id}/rehearsal`, {})).json.rehearsal as string;
    const nested = await api('POST', `/api/events/${clone}/rehearsal`, {});
    expect([nested.status, nested.json.code]).toEqual([409, 'is_rehearsal']);
    expect((await call('POST', `/api/events/${ev.id}/rehearsal`, { user: other, org: otherOrg, body: {} })).status).toBe(404);
    expect((await call('DELETE', `/api/events/${ev.id}/rehearsal?expect=${clone}`, { user: other, org: otherOrg })).status).toBe(404);
    expect((await call('DELETE', `/api/events/${clone}/rehearsal?expect=${clone}`, { user: other, org: otherOrg })).status).toBe(404);
    expect((await call('POST', `/api/events/${ev.id}/rehearsal`, { user: other, org: orgId, body: {} })).status).toBe(403);
    expect((await call('POST', `/api/events/${ev.id}/rehearsal`, { body: {} })).status).toBe(401);
    expect(await admin('select count(*)::int as n from events where id = $1', [clone])).toEqual([{ n: 1 }]);

    const trial = (await api('POST', '/api/events', { name: '試用的', date: '2027-01-22' })).json.event as { id: string };
    await admin(`select app.attendee_insert($1, $2, jsonb_build_object('name', '人' || g), 'manual', $3, null) from generate_series(1, 20) g`, [orgId, trial.id, owner.id]);
    const t = await api('POST', `/api/events/${trial.id}/rehearsal`, { allHere: true });
    expect(t.status, t.text).toBe(201);
    expect(((await call('GET', `/api/look/${t.json.rehearsal as string}`)).json.look as { trial: boolean; rehearsal: boolean })).toMatchObject({ trial: true, rehearsal: true });
  });

  it('刪掉正式活動的資料時，分身跟著消失（不會留下沒有主人的名單副本）', async () => {
    const ev = await makeEvent(2);
    const clone = (await api('POST', `/api/events/${ev.id}/rehearsal`, { allHere: true })).json.rehearsal as string;
    await admin('delete from events where id = $1', [ev.id]);
    expect(await admin('select count(*)::int as n from events where id = $1', [clone])).toEqual([{ n: 0 }]);
    expect(await admin('select count(*)::int as n from attendees where event_id = $1', [clone])).toEqual([{ n: 0 }]);
  });

  it('審查回歸：開著舊確認框的人刪不到別人剛開的新一輪彩排；沒指定是哪一輪也不刪', async () => {
    const ev = await makeEvent(2);
    const first = (await api('POST', `/api/events/${ev.id}/rehearsal`, {})).json.rehearsal as string;
    expect((await call('DELETE', `/api/events/${ev.id}/rehearsal?expect=${first}`, { user: owner, org: orgId })).json).toMatchObject({ ended: true });
    const second = (await api('POST', `/api/events/${ev.id}/rehearsal`, {})).json.rehearsal as string;
    expect(second).not.toBe(first);
    // 甲的畫面還停在第一輪的確認框
    const stale = await call('DELETE', `/api/events/${ev.id}/rehearsal?expect=${first}`, { user: owner, org: orgId });
    expect([stale.status, stale.json.code]).toEqual([409, 'rehearsal_changed']);
    expect((await call('DELETE', `/api/events/${ev.id}/rehearsal`, { user: owner, org: orgId })).status).toBe(400);
    expect((await call('DELETE', `/api/events/${second}/rehearsal?expect=${first}`, { user: owner, org: orgId })).status).toBe(409);
    expect(await admin('select count(*)::int as n from events where id = $1', [second])).toEqual([{ n: 1 }]);
    expect(wiped.filter((w) => w.eventId === second)).toEqual([]);
  });

  it('審查回歸：有分片沒清到時照實回報（cleared 是 false），不說都清掉了', async () => {
    const ev = await makeEvent(2);
    const clone = (await api('POST', `/api/events/${ev.id}/rehearsal`, {})).json.rehearsal as string;
    room.wipeOk = false;
    try {
      const ended = await call('DELETE', `/api/events/${ev.id}/rehearsal?expect=${clone}`, { user: owner, org: orgId });
      expect(ended.json).toMatchObject({ ok: true, ended: true, cleared: false });
    } finally { room.wipeOk = true; }
  });

  it('審查回歸：彩排的每個出口都看得出是彩排（名稱帶「【彩排】」，匯出的清冊也是）；分身不能改名、不能複製；已結束的活動不能開彩排', async () => {
    const ev = await makeEvent(2);
    const clone = (await api('POST', `/api/events/${ev.id}/rehearsal`, {})).json.rehearsal as string;
    const detail = await api('GET', `/api/events/${clone}`);
    expect((detail.json.event as { name: string }).name).toBe('【彩排】彩排測試尾牙');
    const renamed = await api('PATCH', `/api/events/${clone}`, { name: '正式尾牙', date: '2027-01-22' });
    expect([renamed.status, renamed.json.code]).toEqual([409, 'is_rehearsal']);
    const copied = await api('POST', `/api/events/${clone}/copy`, { name: '複製的', date: '2027-02-01' });
    expect([copied.status, copied.json.code]).toEqual([409, 'is_rehearsal']);
    expect(await admin('select name from events where id = $1', [clone])).toEqual([{ name: '【彩排】彩排測試尾牙' }]);
    // 名稱很長時截在 100 字以內
    const long = (await api('POST', '/api/events', { name: '長'.repeat(100), date: '2027-01-22' })).json.event as { id: string };
    const longClone = (await api('POST', `/api/events/${long.id}/rehearsal`, {})).json.rehearsal as string;
    expect(await admin('select char_length(name) as n, left(name, 4) as head from events where id = $1', [longClone])).toEqual([{ n: 100, head: '【彩排】' }]);
    // 已結束的活動不能開彩排
    const done = await makeEvent(1);
    await admin("update events set status = 'ended' where id = $1", [done.id]);
    const late = await api('POST', `/api/events/${done.id}/rehearsal`, {});
    expect([late.status, late.json.code]).toEqual([409, 'event_closed']);
    expect(await admin('select count(*)::int as n from events where rehearsal_of = $1', [done.id])).toEqual([{ n: 0 }]);
  });
});

describe('名單是空的（AC-ONE-04 審查回歸）', () => {
  it('還沒放名單也能先彩排；正式的那一場一樣不能開始', async () => {
    const ev = (await api('POST', '/api/events', { name: '先試畫面', date: '2027-01-22' })).json.event as { id: string };
    const made = await api('POST', `/api/events/${ev.id}/rehearsal`, {});
    expect(made.status, made.text).toBeLessThan(300);
    expect(await admin('select status from events where rehearsal_of = $1', [ev.id])).toEqual([{ status: 'checkin_open' }]);
    expect((await api('POST', `/api/events/${ev.id}/open-checkin`)).json.code).toBe('no_roster');
    expect(await admin('select status from events where id = $1', [ev.id])).toEqual([{ status: 'draft' }]);
  });
});

describe('後台總覽：準備到哪裡', () => {
  const ready = async (id: string, user = owner, org = orgId) => (await call('GET', `/api/events/${id}/ready`, { user, org })).json;

  it('照實數名單、獎項、題目、報到站；現場新增的人、加碼的獎項、停用的連結不算準備好；只有數字，沒有名字', async () => {
    const blank = (await api('POST', '/api/events', { name: '剛建立', date: '2027-01-22' })).json.event as { id: string };
    expect(await ready(blank.id)).toEqual({ status: 'draft', roster: 0, checkin: { checkedIn: 0, total: 0 }, unseated: 0, opensAt: null, prizes: 0, questions: 0, stations: 0, selfCheckin: 'static', rehearsing: false, rehearsed: false, purged: false, reconcile: 0, console: 'off', rehearsalConsole: null });

    const ev = await makeEvent(6);
    const link = (await api('POST', `/api/events/${ev.id}/staff-links`, { label: '大門' })).json.link as { id: string };
    expect(await ready(ev.id)).toMatchObject({ roster: 6, prizes: 1, questions: 1, stations: 1 });
    await admin("update attendees set source = 'walk_in' where id = (select id from attendees where event_id = $1 limit 1)", [ev.id]);
    await admin("update prizes set kind = 'bonus', auto_reveal = null where event_id = $1", [ev.id]);
    await admin('update staff_links set revoked_at = now() where id = $1', [link.id]);
    const res = await call('GET', `/api/events/${ev.id}/ready`, { user: owner, org: orgId });
    expect(res.json).toMatchObject({ roster: 5, prizes: 0, questions: 1, stations: 0 });
    expect(res.text).not.toContain('同仁');
    // 要主辦決定的離線紀錄只算還沒決定的；個資刪掉之後，0 人不是到場人數
    await admin("insert into reconcile_items (org_id, event_id, kind, key, status) values ($1, $2, 'chain_gap', 'a', 'open'), ($1, $2, 'chain_gap', 'b', 'kept')", [orgId, ev.id]);
    expect(await ready(ev.id)).toMatchObject({ reconcile: 1, purged: false });
    await admin('update events set purged_at = now() where id = $1', [ev.id]);
    expect(await ready(ev.id)).toMatchObject({ purged: true });
  });

  it('活動頁只要設定時不給名單：沒有姓名、員工編號與個人連結；打開名單才給', async () => {
    const ev = await makeEvent(3);
    const light = await call('GET', `/api/events/${ev.id}?roster=0`, { user: owner, org: orgId });
    expect(light.json).toMatchObject({ listed: false, attendees: [], usage: { roster: 3 } });
    expect(light.text).not.toContain('同仁');
    const full = await call('GET', `/api/events/${ev.id}`, { user: owner, org: orgId });
    expect(full.json.listed).toBe(true);
    expect(full.json.attendees).toHaveLength(3);
  });

  it('彩排中、彩排過都看得到；不能讀操作紀錄的成員也一樣；別家公司讀不到', async () => {
    const ev = await makeEvent(2);
    expect(await ready(ev.id)).toMatchObject({ rehearsing: false, rehearsed: false });
    const clone = (await api('POST', `/api/events/${ev.id}/rehearsal`, { allHere: false })).json.rehearsal as string;
    const member = await createUser('ready-member');
    await admin("insert into org_members (org_id, user_id, role) values ($1, $2, 'member')", [orgId, member.id]);
    expect(await ready(ev.id, member)).toMatchObject({ rehearsing: true, rehearsed: true });
    expect(await ready(clone)).toMatchObject({ rehearsing: false, rehearsed: false, roster: 2 });
    expect(await ready(ev.id)).toMatchObject({ console: 'off', rehearsalConsole: 'off' });
    expect((await call('GET', `/api/events/${ev.id}/ready`, { user: other, org: otherOrg })).status).toBe(404);
    expect((await call('GET', `/api/events/${ev.id}/ready`, { user: other, org: orgId })).status).toBe(403);
  });
});

describe('示範活動（尾牙test）', () => {
  const fresh = async (name: string) => { const user = await createUser('demo'); const res = await call('POST', '/api/orgs', { user, body: { name } }); expect(res.status, res.text).toBe(201); return { user, org: (res.json.org as { id: string }).id }; };
  const events = (org: string) => admin<{ id: string; name: string }>('select id, name from events where org_id = $1 and rehearsal_of is null', [org]);

  it('組織一建好就有一場：名單、獎項、題目、自助報到都好了，彩排開著，前兩桌已報到、第三桌還沒', async () => {
    const { user, org } = await fresh('第一次用的公司');
    const [ev, ...more] = await events(org);
    expect([ev?.name, more.length]).toEqual(['尾牙test', 0]);
    const id = ev!.id;
    const get = async (path: string) => (await call('GET', path, { user, org })).json;
    expect(await get(`/api/events/${id}/ready`)).toMatchObject({ status: 'draft', roster: 18, prizes: 3, questions: 3, selfCheckin: 'static', rehearsing: true, checkin: { checkedIn: 12, total: 18 } });
    const detail = await get(`/api/events/${id}`);
    expect(detail.event).toMatchObject({ trial: true });
    expect(new Date(detail.event.trial_delete_at as string).getTime()).toBeLessThan(Date.parse(detail.event.event_date as string));
    expect(await get(`/api/events/${detail.rehearsal}/ready`)).toMatchObject({ checkin: { checkedIn: 12, total: 18 }, prizes: 3, selfCheckin: 'static' });
    const away = await admin<{ n: string }>('select a.employee_no as n from attendees a where a.event_id = $1 and not exists (select 1 from checkin_events c where c.attendee_id = a.id) order by a.short_id', [detail.rehearsal]);
    expect(away.map((r) => r.n)).toEqual(['D013', 'D014', 'D015', 'D016', 'D017', 'D018']);
    // 照名單、照抽的順序
    expect((await admin<{ n: string }>('select employee_no as n from attendees where event_id = $1 order by short_id limit 2', [id])).map((r) => r.n)).toEqual(['D001', 'D002']);
    expect(((await get(`/api/events/${id}/prizes`)).prizes as { name: string }[]).map((p) => p.name)).toEqual(['三獎 咖啡機', '二獎 平板電腦', '頭獎 雙人機票']);
    // 獎項與三位出場的人都有照片，彩排那一份也有
    for (const event of [id, detail.rehearsal as string]) {
      const prizes = (await get(`/api/events/${event}/prizes`)).prizes as { image: string | null }[];
      const intros = (await get(`/api/events/${event}/intros`)).intros as { name: string; photo: string | null }[];
      expect(intros.map((x) => x.name)).toEqual(['林佳穎', '星光鼓樂團', '張志宏']);
      for (const url of [...prizes.map((x) => x.image), ...intros.map((x) => x.photo)]) expect(url).toMatch(/^\/api\/look\//);
      expect(prizes).toHaveLength(3);
    }
  });

  it('每個組織各有一份，彼此看不到；按「試跑」打開的是自己那一場，不會多做；刪掉了再按會重新放一場', async () => {
    const [a, b] = await Promise.all([fresh('甲'), fresh('乙')]);
    const [mine] = await events(a.org), [theirs] = await events(b.org);
    expect(mine!.id).not.toBe(theirs!.id);
    expect((await call('GET', `/api/events/${theirs!.id}`, { user: a.user, org: a.org })).status).toBe(404);
    const press = async () => (await call('POST', '/api/events/demo', { user: a.user, org: a.org })).json.event.id as string;
    expect(await Promise.all([press(), press()])).toEqual([mine!.id, mine!.id]);
    expect(await events(a.org)).toHaveLength(1);
    await admin('delete from events where id = $1', [mine!.id]);
    const again = await press();
    expect((await events(a.org)).map((e) => e.id)).toEqual([again]);
    expect((await call('GET', `/api/events/${again}/ready`, { user: a.user, org: a.org })).json).toMatchObject({ roster: 18, prizes: 3, questions: 3, rehearsing: true });
  });

  it('重新開始：清掉再開，又是 12 位已報到；畫面上那一輪已經不在了就不動', async () => {
    const { user, org } = await fresh('重來的公司');
    const id = (await events(org))[0]!.id;
    const demo = async () => (await call('GET', `/api/events/${id}/demo`, { user, org })).json.rehearsal as { id: string; code: string; checkedIn: number; total: number; missing: { employeeNo: string }[] };
    const restart = (expect: string | null) => call('POST', `/api/events/${id}/demo/restart`, { user, org, body: { expect } });
    const first = await demo();
    expect(first).toMatchObject({ checkedIn: 12, total: 18 });
    expect(first.missing.map((p) => p.employeeNo)).toEqual(['D013', 'D014', 'D015', 'D016', 'D017', 'D018']);
    // 沒說是哪一輪、或說的是別的：不清也不多開
    for (const wrong of [null, crypto.randomUUID()]) expect((await restart(wrong)).status).toBe(409);
    expect((await demo()).id).toBe(first.id);
    // 審查回歸：把自助報到關掉過，重新開始一樣走得通
    expect((await call('PUT', `/api/events/${id}/live-options`, { user, org, body: { selfCheckin: 'off', welcomeNames: 'off' } })).status).toBe(200);
    // 兩個人同時按：只有一個成功，留下的那一輪人數是對的
    const both = await Promise.all([restart(first.id), restart(first.id)]);
    expect(both.map((x) => x.status).sort()).toEqual([201, 409]);
    const second = await demo();
    expect(second.id).not.toBe(first.id);
    expect(second.code).not.toBe(first.code);
    expect(second).toMatchObject({ checkedIn: 12, total: 18 });
    expect((await call('GET', `/api/events/${second.id}/checkin`, { user, org })).json).toMatchObject({ selfCheckin: 'static' });
    // 正式活動的報到不受彩排影響
    expect((await call('GET', `/api/events/${id}/ready`, { user, org })).json).toMatchObject({ checkin: { checkedIn: 12, total: 18 } });
  });

  it('正式控台也是前 12 位已報到；示範的人還能從名單移除、真的報到過的不行；開通時清掉預設的，真的留著', async () => {
    const { user, org } = await fresh('直接開正式控台的公司');
    const id = (await events(org))[0]!.id;
    const count = async () => (await call('GET', `/api/events/${id}/ready`, { user, org })).json.checkin as { checkedIn: number; total: number };
    const here = await admin<{ id: string; n: string }>('select a.id, a.employee_no as n from checkin_events c join attendees a on a.id = c.attendee_id where c.event_id = $1 order by a.short_id', [id]);
    expect(here.map((r) => r.n)).toEqual(Array.from({ length: 12 }, (_, i) => `D${String(i + 1).padStart(3, '0')}`));
    // 有報到紀錄的不會再放一次
    await admin('select app.demo_fill($1)', [id]);
    expect(await count()).toEqual({ checkedIn: 12, total: 18 });
    const [late] = await admin<{ id: string }>("select id from attendees where event_id = $1 and employee_no = 'D013'", [id]);
    await admin("insert into checkin_events (id, org_id, event_id, attendee_id, kind, method, occurred_at) values (gen_random_uuid(), $1, $2, $3, 'checkin', 'self', now())", [org, id, late!.id]);
    await admin('delete from attendees where id = $1', [here[0]!.id]);
    await expect(admin('delete from attendees where id = $1', [late!.id])).rejects.toThrow();
    expect(await count()).toEqual({ checkedIn: 12, total: 17 });
    // 審查回歸：編號一樣、換成自己人的（匯入時會更新同一筆），不能算已報到；只改部門的照舊
    await admin("update attendees set name = '真的同仁' where id = $1", [here[1]!.id]);
    await admin("update attendees set department = '會計部' where id = $1", [here[2]!.id]);
    expect(await count()).toEqual({ checkedIn: 11, total: 17 });
    await admin('update events set activated_at = now() where id = $1', [id]);
    expect(await count()).toEqual({ checkedIn: 1, total: 17 });
  });

  it('預設的報到：別家公司放不進來；開通後不佔掉免費改期', async () => {
    const [a, b] = [await fresh('甲公司'), await fresh('乙公司')];
    const id = (await events(a.org))[0]!.id;
    await expect(asApp({ userId: b.user.id, orgId: b.org }, (c) => c.query('select app.demo_here($1)', [id]))).rejects.toThrow(/event_not_found/);
    await admin("update events set activated_at = now(), usable_until = ((event_date + 8)::timestamp at time zone 'Asia/Taipei') where id = $1", [id]);
    expect((await call('GET', `/api/events/${id}`, { user: a.user, org: a.org })).json.event).toMatchObject({ can_reschedule: true });
  });

  it('審查回歸：匯入自己的名單後，假的人不再算已報到；編號剛好是 D001 的真人也不算', async () => {
    const { user, org } = await fresh('匯入自己名單的公司');
    const id = (await events(org))[0]!.id;
    const go = (method: string, path: string, body?: unknown) => call(method, `/api/events/${id}/imports${path}`, { user, org, body });
    const batch = (await go('POST', '', { fileName: '名單.csv', rows: 1 })).json.batch as string;
    expect((await go('PUT', `/${batch}/rows`, { rows: [{ row_no: 1, employee_no: 'D001', name: '真的同仁', category: 'employee', lottery_eligible: true, tags: [] }] })).status).toBe(200);
    const pre = await go('POST', `/${batch}/preview`, {});
    const done = await go('POST', `/${batch}/apply`, { remove: false, rosterVersion: (pre.json.preview as { rosterVersion: number }).rosterVersion });
    expect(done.status, done.text).toBe(200);
    expect((await call('GET', `/api/events/${id}/ready`, { user, org })).json).toMatchObject({ checkin: { checkedIn: 0, total: 18 } });
  });

  it('升級時替已經建好的示範活動補上；自己的活動、已開通的不動', async () => {
    const [old, mine, paid] = [await fresh('以前建的'), await fresh('換成自己的'), await fresh('開通了')];
    const ids = await Promise.all([old, mine, paid].map(async (x) => (await events(x.org))[0]!.id));
    await admin('delete from checkin_events where event_id = any($1)', [ids]);
    await admin('update events set roster_version = roster_version + 1 where id = $1', [ids[1]]);
    await admin('update events set activated_at = now() where id = $1', [ids[2]]);
    const sql = readFileSync(new URL('../../../supabase/migrations/20270129000058_demo_here.sql', import.meta.url), 'utf8');
    await admin(/^select app\.demo_fill[\s\S]*?;$/m.exec(sql)![0]);
    expect(await Promise.all(ids.map(async (id) => (await admin<{ n: number }>('select count(*)::int as n from checkin_events where event_id = $1', [id]))[0]!.n))).toEqual([12, 0, 0]);
  });

  it('審查回歸：自己取名「尾牙test」的、複製出去的、名單改過的、開通的，都不是示範活動', async () => {
    const { user, org } = await fresh('取一樣名字的公司');
    const id = (await events(org))[0]!.id;
    const isDemo = async (event: string) => (await call('GET', `/api/events/${event}`, { user, org })).json.event.demo as boolean;
    const made = await call('POST', '/api/events', { user, org, body: { name: '尾牙test', date: '2027-02-01' } });
    const mine = (made.json.event as { id: string }).id;
    const copy = ((await call('POST', `/api/events/${id}/copy`, { user, org, body: { name: '尾牙test', date: '2027-02-02' } })).json.event as { id: string }).id;
    expect([await isDemo(id), await isDemo(mine), await isDemo(copy)]).toEqual([true, false, false]);
    for (const other of [mine, copy]) {
      expect((await call('GET', `/api/events/${other}/demo`, { user, org })).status).toBe(404);
      expect((await call('POST', `/api/events/${other}/demo/restart`, { user, org, body: {} })).status).toBe(404);
    }
    expect((await call('POST', '/api/events/demo', { user, org })).json.event.id).toBe(id);
    // 名單放進自己人之後就是自己的活動；再按「試跑」會放一場新的
    const person = await call('POST', `/api/events/${id}/attendees`, { user, org, body: { name: '自己人', employeeNo: 'Z1', category: 'employee', lotteryEligible: true } });
    expect(person.status, person.text).toBeLessThan(300);
    expect(await isDemo(id)).toBe(false);
    const again = (await call('POST', '/api/events/demo', { user, org })).json.event.id as string;
    expect(again).not.toBe(id);
    expect(await isDemo(again)).toBe(true);
    await admin('update events set activated_at = now() where id = $1', [again]);
    expect(await isDemo(again)).toBe(false);
  });

  it('要登入而且是組織的人；別家公司看不到', async () => {
    expect((await call('POST', '/api/events/demo')).status).toBe(401);
    expect((await call('POST', '/api/events/demo', { user: other, org: orgId })).status).toBeGreaterThanOrEqual(400);
    const id = (await api('POST', '/api/events/demo')).json.event.id as string;
    expect((await call('GET', `/api/events/${id}`, { user: other, org: otherOrg })).status).toBe(404);
  });
});

