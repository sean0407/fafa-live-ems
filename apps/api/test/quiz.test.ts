import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rankStandings, secretFromString, signRoomToken } from '@fafa/core';
import { call, holdControl, TEST_DEVICE, quizRoom, quizzes, openEmpty } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';
import { makePng } from './png';

// T12 問答：題庫（AC-QUZ-01）、控台開始與指令（AC-QUZ-06 的 API 部分）、截止寫入與累計（AC-QUZ-03）。需要本機 Supabase。

type Ctx = { userId: string; orgId: string };
const admin = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const one = async <T>(ctx: Partial<Ctx>, sql: string, params: unknown[] = []): Promise<T> =>
  asApp(ctx, async (c) => (await c.query(sql, params)).rows[0] as T);
const SECRET = secretFromString('test-room-secret-test-room-secret');
const uuid = () => crypto.randomUUID();

let owner: TestUser;
let ctx: Ctx;
let other: { user: TestUser; orgId: string };
const api = (method: string, path: string, body?: unknown) => call(method, path, { user: owner, org: ctx.orgId, body });
const theirs = (method: string, path: string, body?: unknown) => call(method, path, { user: other.user, org: other.orgId, body });

beforeAll(async () => {
  owner = await createUser('quiz');
  const { id } = await one<{ id: string }>({ userId: owner.id }, 'select app.create_org($1) as id', ['問答測試公司']);
  ctx = { userId: owner.id, orgId: id };
  const user = await createUser('quiz-other');
  const o = await one<{ id: string }>({ userId: user.id }, 'select app.create_org($1) as id', ['別家公司']);
  other = { user, orgId: o.id };
}, 60_000);

beforeEach(() => {
  quizzes.started.length = 0;
  quizzes.commands.length = 0;
  Object.assign(quizRoom, { active: false, down: false, reply: { ok: true, view: { step: 2 } } });
});

async function makeEvent(open = true, people = 0) {
  const res = await api('POST', '/api/events', { name: '問答測試', date: '2027-01-22' });
  const ev = res.json.event as { id: string; code: string };
  await admin('update events set activated_at = now(), attendee_limit = 5000 where id = $1', [ev.id]);
  await holdControl(ev.id);
  const rows = await admin<{ id: string }>(
    `select app.attendee_insert($1, $2, jsonb_build_object('name', '參加者' || g), 'manual', $3, null) as id from generate_series(1, $4::int) g`,
    [ctx.orgId, ev.id, owner.id, people]);
  if (open && people === 0) await openEmpty(ev.id);
  else if (open) expect((await api('POST', `/api/events/${ev.id}/open-checkin`)).status).toBe(200);
  return { ...ev, ids: rows.map((r) => r.id) };
}
const Q1 = { kind: 'single', text: '公司幾歲？', options: ['10', '15', '20'], answer: 1, limit: 20, points: 'standard' };
const Q2 = { kind: 'truefalse', text: '尾牙在晚上', options: [], answer: 0, limit: 10, points: 'double' };
type Quiz = { id: string; name: string; version: number; questions: (typeof Q1 & { id: string; image: string | null })[] };
async function makeQuiz(eventId: string, questions: unknown[] = [Q1, Q2], name = '暖身題') {
  const res = await api('POST', `/api/events/${eventId}/quizzes`, { name });
  expect(res.status, res.text).toBe(200);
  const id = res.json.id as string;
  const list = res.json.quizzes as Quiz[];
  const version = list.find((z) => z.id === id)!.version;
  const put = await api('PUT', `/api/events/${eventId}/quizzes/${id}/questions`, { version, questions });
  expect(put.status, put.text).toBe(200);
  return { id, quiz: (put.json.quizzes as Quiz[]).find((z) => z.id === id)! };
}
async function token(eventId: string, userId = owner.id): Promise<string> {
  const x = Math.floor(Date.now() / 1000) + 600;
  return signRoomToken(SECRET, { e: eventId, r: 'console', u: userId, i: x - 600, x, d: TEST_DEVICE });
}
const live = async (eventId: string, path: string, body: unknown = {}, tk?: string) =>
  call('POST', `/api/live/${eventId}/quiz/${path}`, { body, headers: { authorization: `Room ${tk ?? (await token(eventId))}` } });

describe('題庫（AC-QUZ-01）', () => {
  it('新增題庫、存題目（單選、是非、時限、分數），讀回來順序與內容都對', async () => {
    const ev = await makeEvent(false);
    const { quiz } = await makeQuiz(ev.id);
    expect(quiz.name).toBe('暖身題');
    expect(quiz.questions.map((q) => [q.kind, q.text, q.options, q.answer, q.limit, q.points])).toEqual([
      ['single', '公司幾歲？', ['10', '15', '20'], 1, 20, 'standard'],
      ['truefalse', '尾牙在晚上', ['對', '錯'], 0, 10, 'double'],
    ]);
  });

  it('調整順序、修改、刪除題目：帶著原本的編號，圖片跟著題目走', async () => {
    const ev = await makeEvent(false);
    const { id, quiz } = await makeQuiz(ev.id);
    const [a, b] = quiz.questions;
    const img = await call('PUT', `/api/events/${ev.id}/questions/${a!.id}/image`, { user: owner, org: ctx.orgId, raw: makePng(40, 30, () => [200, 30, 30]) });
    expect(img.status, img.text).toBe(200);
    const v = (img.json.quizzes as Quiz[])[0]!.version;
    const res = await api('PUT', `/api/events/${ev.id}/quizzes/${id}/questions`, { version: v, questions: [{ ...b, text: '尾牙在晚上嗎' }, a, { ...Q1, text: '新題' }] });
    expect(res.status, res.text).toBe(200);
    const now = (res.json.quizzes as Quiz[])[0]!;
    expect(now.questions.map((q) => q.text)).toEqual(['尾牙在晚上嗎', '公司幾歲？', '新題']);
    expect(now.questions[1]!.id).toBe(a!.id);
    expect(now.questions[1]!.image).toMatch(new RegExp(`^/api/look/${ev.id}/question-${a!.id}-[0-9a-f]{16}$`));
    // 圖片公開可讀（舞台用）
    const pic = await call('GET', now.questions[1]!.image!);
    expect(pic.status).toBe(200);
    expect(pic.headers.get('content-type')).toBe('image/png');
    // 刪掉一題
    const del = await api('PUT', `/api/events/${ev.id}/quizzes/${id}/questions`, { version: now.version, questions: [now.questions[1]] });
    expect((del.json.quizzes as Quiz[])[0]!.questions).toHaveLength(1);
  });

  it('兩個人同時編：後存的不會蓋掉先存的', async () => {
    const ev = await makeEvent(false);
    const { id, quiz } = await makeQuiz(ev.id);
    const stale = quiz.version - 1;
    const res = await api('PUT', `/api/events/${ev.id}/quizzes/${id}/questions`, { version: stale, questions: [Q1] });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe('quiz_changed');
    const rename = await api('PUT', `/api/events/${ev.id}/quizzes/${id}`, { name: '新名字', version: stale });
    expect(rename.json.code).toBe('quiz_changed');
    expect((await api('PUT', `/api/events/${ev.id}/quizzes/${id}`, { name: '新名字', version: quiz.version })).status).toBe(200);
  });

  it('題目不合規則就不存，指出第幾題；不能放身分證字號；不能帶別份題庫的題目編號', async () => {
    const ev = await makeEvent(false);
    const { id, quiz } = await makeQuiz(ev.id);
    const bad = await api('PUT', `/api/events/${ev.id}/quizzes/${id}/questions`, { version: quiz.version, questions: [Q1, { ...Q1, limit: 3 }] });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/^第 2 題：/);
    const pid = await api('PUT', `/api/events/${ev.id}/quizzes/${id}/questions`, { version: quiz.version, questions: [{ ...Q1, text: 'A123456789 是誰' }] });
    expect(pid.status).toBe(400);
    const other2 = await makeQuiz(ev.id, [Q1], '另一份');
    const steal = await api('PUT', `/api/events/${ev.id}/quizzes/${id}/questions`, { version: quiz.version, questions: [{ ...Q1, id: other2.quiz.questions[0]!.id }] });
    expect(steal.status).toBe(400);
    expect(steal.json.code).toBe('bad_question');
  });

  it('複製題庫：同一場（加「複本」）或同組織的另一場，題目與圖片一起', async () => {
    const ev = await makeEvent(false);
    const target = await makeEvent(false);
    const { id, quiz } = await makeQuiz(ev.id);
    await call('PUT', `/api/events/${ev.id}/questions/${quiz.questions[0]!.id}/image`, { user: owner, org: ctx.orgId, raw: makePng(20, 20, () => [1, 2, 3]) });
    const same = await api('POST', `/api/events/${ev.id}/quizzes/${id}/copy`, {});
    expect(same.status, same.text).toBe(200);
    expect((same.json.quizzes as Quiz[]).map((z) => z.name)).toEqual(['暖身題', '暖身題（複本）']);
    const there = await api('POST', `/api/events/${ev.id}/quizzes/${id}/copy`, { to: target.id });
    expect(there.status, there.text).toBe(200);
    const copied = ((await api('GET', `/api/events/${target.id}/quizzes`)).json.quizzes as Quiz[])[0]!;
    expect(copied.questions.map((q) => q.text)).toEqual(['公司幾歲？', '尾牙在晚上']);
    expect(copied.questions[0]!.image).toContain(`/api/look/${target.id}/question-${copied.questions[0]!.id}-`);
  });

  it('別的組織看不到、改不到、複製不到；也不能把題庫複製到別的組織', async () => {
    const ev = await makeEvent(false);
    const { id, quiz } = await makeQuiz(ev.id);
    expect((await theirs('GET', `/api/events/${ev.id}/quizzes`)).status).toBe(404);
    expect((await theirs('PUT', `/api/events/${ev.id}/quizzes/${id}/questions`, { version: quiz.version, questions: [Q1] })).status).toBe(404);
    expect((await theirs('POST', `/api/events/${ev.id}/quizzes/${id}/copy`, {})).status).toBe(404);
    const theirEvent = (await theirs('POST', '/api/events', { name: '別家活動', date: '2027-01-22' })).json.event as { id: string };
    expect((await api('POST', `/api/events/${ev.id}/quizzes/${id}/copy`, { to: theirEvent.id })).status).toBe(404);
    expect((await theirs('DELETE', `/api/events/${ev.id}/quizzes/${id}`)).status).toBe(404);
  });

  it('刪除題庫；活動結束後不能再改', async () => {
    const ev = await makeEvent(false);
    const { id } = await makeQuiz(ev.id);
    expect((await api('DELETE', `/api/events/${ev.id}/quizzes/${id}`)).json.quizzes).toEqual([]);
    const { id: id2, quiz } = await makeQuiz(ev.id);
    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    const res = await api('PUT', `/api/events/${ev.id}/quizzes/${id2}/questions`, { version: quiz.version, questions: [Q1] });
    expect(res.json.code).toBe('event_closed');
  });
});

describe('控台開始問答', () => {
  it('列出題庫（不含答案）；開始時把題目（含正解）交給房間；同一個請求再送一次不會開第二場', async () => {
    const ev = await makeEvent();
    const { id } = await makeQuiz(ev.id);
    const board = await live(ev.id, 'board');
    expect(board.status, board.text).toBe(200);
    expect(board.json.quizzes).toEqual([{ id, name: '暖身題', count: 2 }]);
    expect(board.text).not.toContain('answer');
    const request = uuid();
    const start = await live(ev.id, 'start', { quiz: id, epoch: 0, request });
    expect(start.status, start.text).toBe(200);
    const game = start.json.game as string;
    expect(quizzes.started).toHaveLength(1);
    expect(quizzes.started[0]!.game).toMatchObject({ id: game, name: '暖身題', questions: [{ text: '公司幾歲？', answer: 1, limit: 20 }, { options: ['對', '錯'], answer: 0 }] });
    expect((await live(ev.id, 'start', { quiz: id, epoch: 0, request })).json.game).toBe(game);
    expect(await admin('select count(*)::int as n from quiz_games where event_id = $1', [ev.id])).toEqual([{ n: 1 }]);
    // 稽核紀錄
    expect(await admin("select count(*)::int as n from audit_log where event_id = $1 and action = 'quiz.start'", [ev.id])).toEqual([{ n: 1 }]);
  });

  it('開始之後改題庫，不影響已經開始的那一場（題目抄在場次上）', async () => {
    const ev = await makeEvent();
    const { id, quiz } = await makeQuiz(ev.id);
    const game = (await live(ev.id, 'start', { quiz: id, epoch: 0, request: uuid() })).json.game as string;
    await one({}, 'select app.quiz_game_end($1, $2)', [ev.id, game]);
    await api('PUT', `/api/events/${ev.id}/quizzes/${id}/questions`, { version: quiz.version, questions: [{ ...Q1, text: '改過了' }] });
    const [row] = await admin<{ q: { text: string }[] }>('select questions as q from quiz_games where id = $1', [game]);
    expect(row!.q.map((x) => x.text)).toEqual(['公司幾歲？', '尾牙在晚上']);
  });

  it('還沒開放報到、題庫是空的、主控權不對、已經有一場在跑：都不開', async () => {
    const draft = await makeEvent(false);
    const d = await makeQuiz(draft.id);
    expect((await live(draft.id, 'start', { quiz: d.id, epoch: 0, request: uuid() })).json.code).toBe('quiz_not_open');
    const ev = await makeEvent();
    const empty = await makeQuiz(ev.id, [], '空的');
    expect((await live(ev.id, 'start', { quiz: empty.id, epoch: 0, request: uuid() })).json.code).toBe('quiz_empty');
    const { id } = await makeQuiz(ev.id);
    expect((await live(ev.id, 'start', { quiz: id, epoch: 3, request: uuid() })).json.code).toBe('control_lost');
    quizRoom.active = true;
    const busy = await live(ev.id, 'start', { quiz: id, epoch: 0, request: uuid() });
    expect(busy.status).toBe(409);
    expect(busy.json.code).toBe('quiz_running');
    expect(quizzes.started).toHaveLength(0);
    expect(await admin("select count(*)::int as n from quiz_games where event_id = $1", [ev.id])).toEqual([{ n: 0 }]);
  });

  it('房間裡還有一場在跑時按開始：進行中的那一場在資料庫維持進行中（審查回歸）', async () => {
    const ev = await makeEvent();
    const { id } = await makeQuiz(ev.id);
    const first = (await live(ev.id, 'start', { quiz: id, epoch: 0, request: uuid() })).json.game as string;
    quizRoom.active = true;
    expect((await live(ev.id, 'start', { quiz: id, epoch: 0, request: uuid() })).json.code).toBe('quiz_running');
    expect(await admin('select id, status from quiz_games where event_id = $1', [ev.id])).toEqual([{ id: first, status: 'running' }]);
  });

  it('已經結束的場次，舊的開始請求晚到：不會重開（審查回歸）', async () => {
    const ev = await makeEvent();
    const { id } = await makeQuiz(ev.id);
    const request = uuid();
    const g = (await live(ev.id, 'start', { quiz: id, epoch: 0, request })).json.game as string;
    await one({}, 'select app.quiz_game_end($1, $2)', [ev.id, g]);
    quizzes.started.length = 0;
    const again = await live(ev.id, 'start', { quiz: id, epoch: 0, request });
    expect(again.status).toBe(409);
    expect(again.json.code).toBe('quiz_state');
    expect(quizzes.started).toHaveLength(0);
    // 主控權換人之後，舊請求也不行
    await admin('update events set control_epoch = 5 where id = $1', [ev.id]);
    expect((await live(ev.id, 'start', { quiz: id, epoch: 0, request })).json.code).toBe('control_lost');
  });

  it('同一場活動資料庫裡最多一場進行中；房間說沒在跑時，沒開成的舊場次會被收掉', async () => {
    const ev = await makeEvent();
    const { id } = await makeQuiz(ev.id);
    const a = (await live(ev.id, 'start', { quiz: id, epoch: 0, request: uuid() })).json.game as string;
    // 假房間沒有記住 a（模擬房間沒開成）：新的一場開始時把 a 收掉
    quizzes.started.length = 0;
    const b = (await live(ev.id, 'start', { quiz: id, epoch: 0, request: uuid() })).json.game as string;
    expect(await admin('select id, status from quiz_games where event_id = $1 order by started_at', [ev.id])).toEqual([{ id: a, status: 'ended' }, { id: b, status: 'running' }]);
    await expect(admin("update quiz_games set status = 'running' where id = $1", [a])).rejects.toThrow(/quiz_games_one_running/);
  });

  it('正在進行的問答用的題庫：不能改題目、換圖、刪圖、刪題庫（審查回歸）', async () => {
    const ev = await makeEvent();
    const { id, quiz } = await makeQuiz(ev.id);
    const qid = (quiz.questions as { id: string }[])[0]!.id;
    const g = (await live(ev.id, 'start', { quiz: id, epoch: 0, request: uuid() })).json.game as string;
    expect((await api('PUT', `/api/events/${ev.id}/quizzes/${id}/questions`, { version: quiz.version, questions: [Q1] })).json.code).toBe('quiz_in_use');
    expect((await call('PUT', `/api/events/${ev.id}/questions/${qid}/image`, { user: owner, org: ctx.orgId, raw: makePng(4, 4, () => [1, 2, 3]) })).json.code).toBe('quiz_in_use');
    expect((await api('DELETE', `/api/events/${ev.id}/questions/${qid}/image`)).json.code).toBe('quiz_in_use');
    expect((await api('DELETE', `/api/events/${ev.id}/quizzes/${id}`)).json.code).toBe('quiz_in_use');
    await one({}, 'select app.quiz_game_end($1, $2)', [ev.id, g]);
    expect((await api('PUT', `/api/events/${ev.id}/quizzes/${id}/questions`, { version: quiz.version, questions: [Q1] })).status).toBe(200);
  });

  it('房間沒回應：回 503 請控台再按一次', async () => {
    const ev = await makeEvent();
    const { id } = await makeQuiz(ev.id);
    quizRoom.down = true;
    const res = await live(ev.id, 'start', { quiz: id, epoch: 0, request: uuid() });
    expect(res.status).toBe(503);
  });

  it('別的組織的人、沒有憑證：不能開始，也看不到題庫', async () => {
    const ev = await makeEvent();
    const { id } = await makeQuiz(ev.id);
    const stranger = await token(ev.id, other.user.id);
    expect((await live(ev.id, 'board', {}, stranger)).status).toBe(401);
    expect((await live(ev.id, 'start', { quiz: id, epoch: 0, request: uuid() }, stranger)).status).toBe(401);
    expect((await call('POST', `/api/live/${ev.id}/quiz/board`)).status).toBe(401);
  });
});

describe('控台的問答指令（AC-QUZ-06）', () => {
  it('指令連同控台看到的步驟編號轉給房間；房間說編號舊了就回 409 並附上最新狀態', async () => {
    const ev = await makeEvent();
    const { id } = await makeQuiz(ev.id);
    const game = (await live(ev.id, 'start', { quiz: id, epoch: 0, request: uuid() })).json.game as string;
    const ok = await live(ev.id, 'command', { game, cmd: 'next', step: 1, epoch: 0 });
    expect(ok.status, ok.text).toBe(200);
    expect(quizzes.commands).toEqual([{ eventId: ev.id, game, cmd: 'next', step: 1 }]);
    quizRoom.reply = { ok: false, error: 'stale', view: { step: 9 } };
    const stale = await live(ev.id, 'command', { game, cmd: 'next', step: 1, epoch: 0 });
    expect(stale.status).toBe(409);
    expect(stale.json).toMatchObject({ code: 'quiz_stale', view: { step: 9 } });
    quizRoom.reply = { ok: false, error: 'bad_state' };
    expect((await live(ev.id, 'command', { game, cmd: 'void', step: 9, epoch: 0 })).json.code).toBe('quiz_state');
  });

  it('不認得的指令、主控權不對、活動已結束：不轉給房間', async () => {
    const ev = await makeEvent();
    const { id } = await makeQuiz(ev.id);
    const game = (await live(ev.id, 'start', { quiz: id, epoch: 0, request: uuid() })).json.game as string;
    expect((await live(ev.id, 'command', { game, cmd: 'skip', step: 1, epoch: 0 })).status).toBe(400);
    expect((await live(ev.id, 'command', { game, cmd: 'next', step: 1, epoch: 2 })).json.code).toBe('control_lost');
    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    expect((await live(ev.id, 'command', { game, cmd: 'next', step: 1, epoch: 0 })).json.code).toBe('event_closed');
    expect(quizzes.commands).toEqual([]);
  });
});

describe('問答進行中改還沒出的題目（AC-CON-17、18）', () => {
  const edit = (event: string, epoch: number, game: string, fixed: number, before: unknown[], questions: unknown[], more: { state?: unknown; settle?: boolean } = {}) =>
    one<{ v: boolean }>({}, 'select app.quiz_game_edit($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9) as v', [event, epoch, owner.id, game, fixed, JSON.stringify(before), JSON.stringify(questions), more.state ? JSON.stringify(more.state) : null, more.settle ?? false]);
  async function started() {
    const ev = await makeEvent();
    const { id } = await makeQuiz(ev.id);
    const game = (await live(ev.id, 'start', { quiz: id, epoch: 0, request: uuid() })).json.game as string;
    const [row] = await admin<{ questions: { text: string }[] }>('select questions from quiz_games where id = $1', [game]);
    return { ev, quiz: id, game, questions: row!.questions };
  }

  it('資料庫只讓還沒出的題目變；題庫不動；留下稽核紀錄；主控換人、切到離線、結束後都擋下', async () => {
    const { ev, quiz, game, questions } = await started();
    const next = [questions[0], { ...questions[1], text: '改過的第二題' }, { ...questions[1], id: uuid(), text: '新加的' }];
    expect((await edit(ev.id, 0, game, 1, questions, next)).v).toBe(true);
    expect((await admin<{ questions: unknown }>('select questions from quiz_games where id = $1', [game]))[0]!.questions).toEqual(next);
    expect((await admin<{ text: string }>('select text from questions where quiz_id = $1 order by position', [quiz])).map((q) => q.text)).toEqual(['公司幾歲？', '尾牙在晚上']);
    expect(await admin("select count(*)::int as n from audit_log where event_id = $1 and action = 'quiz.live_edit'", [ev.id])).toEqual([{ n: 1 }]);
    await expect(edit(ev.id, 0, game, 1, next, [{ ...questions[0], answer: 0 }, questions[1]])).rejects.toThrow('quiz_state');
    await expect(edit(ev.id, 0, game, 1, next, [])).rejects.toThrow('bad_question');
    // 晚到的舊請求（拿改之前的題目來改）不能蓋掉；同一份再送一次沒有作用，也不重複記稽核
    await expect(edit(ev.id, 0, game, 1, questions, [questions[0]])).rejects.toThrow('quiz_state');
    expect((await edit(ev.id, 0, game, 1, questions, next)).v).toBe(true);
    expect(await admin("select count(*)::int as n from audit_log where event_id = $1 and action = 'quiz.live_edit'", [ev.id])).toEqual([{ n: 1 }]);
    const last = [...next, { ...questions[1], id: uuid(), text: '再加一題' }];
    await expect(edit(ev.id, 1, game, 1, next, last)).rejects.toThrow('control_lost');
    const other = await started();
    await expect(edit(other.ev.id, 0, game, 1, next, last)).rejects.toThrow('quiz_not_found');
    await admin("update events set offline_since = now(), offline_source = 'all' where id = $1", [ev.id]);
    await expect(edit(ev.id, 0, game, 1, next, last)).rejects.toThrow('event_offline');
    // 房間問上一次沒等到回應的修改：其實早就存好了，切到離線也回有存；還沒存的照樣擋下
    expect((await edit(ev.id, 0, game, 1, questions, next, { settle: true })).v).toBe(true);
    await expect(edit(ev.id, 0, game, 1, next, last, { settle: true })).rejects.toThrow('event_offline');
    await admin("update events set offline_since = null, offline_source = null where id = $1", [ev.id]);
    await admin("update quiz_games set status = 'ended' where id = $1", [game]);
    await expect(edit(ev.id, 0, game, 1, next, last)).rejects.toThrow('quiz_state');
  });

  it('舞台模式：進度跟著存；房間的進度比資料庫舊時不改；已經計的分留著', async () => {
    const ev = await makeEvent();
    const { id } = await makeQuiz(ev.id);
    const start = await live(ev.id, 'start', { quiz: id, epoch: 0, request: uuid(), mode: 'stage', teams: ['甲隊', '乙隊'] });
    expect(start.status, start.text).toBe(200);
    const game = start.json.game as string;
    const read = async () => (await admin<{ questions: { text: string }[]; team_state: unknown }>('select questions, team_state from quiz_games where id = $1', [game]))[0]!;
    const { questions } = await read();
    const state = (step: number, total: number) => ({ phase: 'scores', step, idx: 0, total, teams: ['甲隊', '乙隊'], points: [[10, 0], ...Array(total - 1).fill(null)], correct: [[0], ...Array(total - 1).fill(null)], adjust: [0, 0] });
    await admin('update quiz_games set team_state = $2::jsonb where id = $1', [game, JSON.stringify(state(5, 2))]);
    const next = [...questions, { ...questions[1], id: uuid(), text: '加的一題' }];
    await expect(edit(ev.id, 0, game, 1, questions, next, { state: state(4, 3) })).rejects.toThrow('quiz_state');
    await expect(edit(ev.id, 0, game, 1, questions, next)).rejects.toThrow('quiz_state');
    expect((await edit(ev.id, 0, game, 1, questions, next, { state: state(5, 3) })).v).toBe(true);
    expect(await read()).toEqual({ questions: next, team_state: state(5, 3) });
  });

  it('API：主控讀得到、改得動，正解不給快取；題目有問題指出是第幾題', async () => {
    const { ev, game } = await started();
    quizzes.edits.length = 0;
    quizRoom.reply = { questions: [{ ...Q1, image: null }], fixed: 1, rev: 'r1' };
    const read = await live(ev.id, 'questions', { game, epoch: 0 });
    expect(read.status, read.text).toBe(200);
    expect(read.json).toEqual({ questions: [{ ...Q1, image: null }], fixed: 1, rev: 'r1' });
    expect(read.headers.get('cache-control')).toContain('no-store');
    quizRoom.reply = { ok: true, questions: [Q1], fixed: 1, rev: 'r2' };
    const saved = await live(ev.id, 'edit', { game, epoch: 0, fixed: 1, rev: 'r1', rest: [Q1] });
    expect(saved.json).toMatchObject({ fixed: 1, rev: 'r2' });
    expect(quizzes.edits.at(-1)).toMatchObject({ eventId: ev.id, game, fixed: 1, rev: 'r1', user: owner.id, epoch: 0 });
    quizRoom.reply = { ok: false, error: 'changed' };
    const old = await live(ev.id, 'edit', { game, epoch: 0, fixed: 1, rev: 'r1', rest: [Q1] });
    expect([old.status, old.json.code]).toEqual([409, 'quiz_edit_changed']);
    // 進了房間的佇列才發現主控換人：不給正解
    quizRoom.reply = 'control_lost';
    const late = await live(ev.id, 'questions', { game, epoch: 0 });
    expect([late.status, late.json.code]).toEqual([409, 'control_lost']);
    quizzes.edits.length = 0;
    expect((await live(ev.id, 'edit', { game, epoch: 0, fixed: 1, rest: [Q1] })).json.code).toBe('bad_option');
    const bad = await live(ev.id, 'edit', { game, epoch: 0, fixed: 1, rev: 'r1', rest: [{ ...Q1, text: '' }] });
    expect(bad.status).toBe(400);
    expect(bad.text).toContain('第 2 題');
    expect((await live(ev.id, 'edit', { game, epoch: 0, fixed: 1, rev: 'r1', rest: [{ ...Q1, text: 'A123456789' }] })).text).toContain('身分證');
    expect(quizzes.edits).toEqual([]);
  });

  it('API：舞台、別場活動、別家公司、同一場但不是主控的電腦、舊的主控世代都擋下，不會問到房間', async () => {
    const { ev, game } = await started();
    quizzes.edits.length = 0;
    const x = Math.floor(Date.now() / 1000) + 600;
    const sign = (over: object) => signRoomToken(SECRET, { e: ev.id, r: 'console', u: owner.id, i: x - 600, x, d: TEST_DEVICE, ...over });
    const elsewhere = await makeEvent();
    for (const path of ['questions', 'edit']) {
      const body = { game, epoch: 0, fixed: 1, rev: 'r1', rest: [Q1] };
      const ask = async (tk: string, more: object = {}) => { const r = await live(ev.id, path, { ...body, ...more }, tk); return [r.status, r.json.code]; };
      for (const tk of [await sign({ r: 'stage' }), await sign({ e: elsewhere.id }), await sign({ u: other.user.id })]) expect([401, 403, 404]).toContain((await ask(tk))[0]);
      expect(await ask(await sign({ d: 'device-other-000001' }))).toEqual([409, 'not_holder']);
      expect(await ask(await sign({}), { epoch: 3 })).toEqual([409, 'control_lost']);
    }
    expect(quizzes.edits).toEqual([]);
  });
});

describe('截止寫入與累計（房間物件呼叫的資料庫函式，AC-QUZ-03、06）', () => {
  async function game(people: number) {
    const ev = await makeEvent(true, people);
    const { id } = await makeQuiz(ev.id);
    const g = (await live(ev.id, 'start', { quiz: id, epoch: 0, request: uuid() })).json.game as string;
    evOf.set(g, ev.id);
    return { ev, game: g };
  }
  const evOf = new Map<string, string>();
  const record = (g: string, idx: number, answers: unknown[], event = evOf.get(g)) => one<{ v: number[] }>({}, 'select app.quiz_record($1, $2, $3, $4::jsonb) as v', [event, g, idx, JSON.stringify(answers)]);
  const standings = (g: string, idx: number, event = evOf.get(g)) => one<{ v: { mode: string; voided: number[]; rows: { a: string; s: number; c: number; t: number; ok: boolean | null; p: number | null; n: string }[] } }>({}, 'select app.quiz_standings($1, $2, $3) as v', [event, g, idx]);
  const ans = (a: string, c: number, t: number, ok: boolean, p: number) => ({ a, c, t, r: t, o: t, ok, p });

  it('寫入答案（重送同一批不會重複），回傳各選項人數；累計分數、答對題數、答對的作答時間', async () => {
    const { ev, game: g } = await game(4);
    const [a, b, c, d] = ev.ids as [string, string, string, string];
    const dist = await record(g, 0, [ans(a, 1, 2000, true, 950), ans(b, 1, 2000, true, 950), ans(c, 0, 900, false, 0)]);
    expect(dist.v).toEqual([1, 2, 0, 0]);
    expect((await record(g, 0, [ans(a, 2, 100, false, 0)])).v).toEqual([1, 2, 0, 0]);
    await record(g, 1, [ans(a, 0, 3000, true, 1700), ans(d, 0, 1000, true, 1900), ans(c, 1, 500, false, 0)]);
    const st = (await standings(g, 1)).v;
    const by = Object.fromEntries(st.rows.map((r) => [r.a, r]));
    expect(by[a]).toMatchObject({ s: 2650, c: 2, t: 5000, ok: true, p: 1700 });
    expect(by[b]).toMatchObject({ s: 950, c: 1, t: 2000, ok: null, p: null });
    expect(by[d]).toMatchObject({ s: 1900, c: 1, t: 1000 });
    expect(by[c]).toMatchObject({ s: 0, c: 0, ok: false });
    expect(st.mode).toBe('nick');
    expect(by[a]!.n).toMatch(/^參加者/);
    expect(rankStandings(st.rows).map((r) => [r.a, r.r])).toEqual([[a, 1], [d, 2], [b, 3], [c, 4]]);
  });

  it('作廢一題：那一題的分數從累計扣掉、名次重算；再作廢一次不會重複；留下稽核紀錄', async () => {
    const { ev, game: g } = await game(2);
    const [a, b] = ev.ids as [string, string];
    await record(g, 0, [ans(a, 1, 1000, true, 975), ans(b, 0, 1000, false, 0)]);
    await record(g, 1, [ans(a, 1, 1000, false, 0), ans(b, 0, 1000, true, 1900)]);
    expect(rankStandings((await standings(g, 1)).v.rows).map((r) => r.a)).toEqual([b, a]);
    await one({}, 'select app.quiz_void($1, $2, 1)', [ev.id, g]);
    await one({}, 'select app.quiz_void($1, $2, 1)', [ev.id, g]);
    const st = (await standings(g, 1)).v;
    expect(st.voided).toEqual([1]);
    expect(rankStandings(st.rows).map((r) => [r.a, r.s])).toEqual([[a, 975], [b, 0]]);
    expect(await admin("select count(*)::int as n from audit_log where event_id = $1 and action = 'quiz.void'", [ev.id])).toEqual([{ n: 1 }]);
  });

  it('答案的格式不對（選項超出、分數超出）整批不寫', async () => {
    const { ev, game: g } = await game(1);
    await expect(record(g, 0, [{ ...ans(ev.ids[0]!, 1, 100, true, 1000), c: 5 }])).rejects.toThrow();
    await expect(record(g, 0, [{ ...ans(ev.ids[0]!, 1, 100, true, 5000) }])).rejects.toThrow();
    await expect(record(g, 7, [])).rejects.toThrow(/bad_option/);
    expect(await admin('select count(*)::int as n from quiz_answers where game_id = $1', [g])).toEqual([{ n: 0 }]);
  });

  it('結束場次', async () => {
    const { ev, game: g } = await game(0);
    await one({}, 'select app.quiz_game_end($1, $2)', [ev.id, g]);
    expect(await admin('select status, ended_at is not null as done from quiz_games where id = $1', [g])).toEqual([{ status: 'ended', done: true }]);
  });

  it('房間用的函式要帶對活動：別場活動的場次當作找不到，別場活動的人不寫入、讀不到姓名（審查回歸）', async () => {
    const { ev, game: g } = await game(1);
    const otherEv = await makeEvent(true, 1);
    await expect(record(g, 0, [ans(ev.ids[0]!, 1, 100, true, 1000)], otherEv.id)).rejects.toThrow(/quiz_not_found/);
    await expect(one({}, 'select app.quiz_void($1, $2, 0)', [otherEv.id, g])).rejects.toThrow(/quiz_not_found/);
    await one({}, 'select app.quiz_game_end($1, $2)', [otherEv.id, g]);
    expect(await admin('select status from quiz_games where id = $1', [g])).toEqual([{ status: 'running' }]);
    // 別場活動的參加者混進來：不寫入
    expect((await record(g, 0, [ans(otherEv.ids[0]!, 1, 100, true, 1000), ans(ev.ids[0]!, 0, 100, false, 0)])).v).toEqual([1, 0, 0, 0]);
    expect((await standings(g, 0, otherEv.id)).v.rows).toEqual([]);
    expect((await standings(g, 0)).v.rows.map((r) => r.a)).toEqual([ev.ids[0]]);
  });

  it('應用程式角色不能直接讀寫問答的資料表（只能透過函式）', async () => {
    await expect(one({ userId: owner.id, orgId: ctx.orgId }, 'select * from quiz_answers limit 1')).rejects.toThrow(/permission denied/);
    await expect(one({ userId: owner.id, orgId: ctx.orgId }, 'select * from questions limit 1')).rejects.toThrow(/permission denied/);
  });
});
