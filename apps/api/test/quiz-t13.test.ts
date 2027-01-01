import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { secretFromString, signRoomToken } from '@fafa/core';
import { call, holdControl, TEST_DEVICE, quizRoom, quizzes, openEmpty } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// T13 問答：舞台模式的開始與指令（AC-QUZ-08）、排行榜人數、問答紀錄與匯出（AC-QUZ-07）。需要本機 Supabase。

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
  owner = await createUser('quiz13');
  const { id } = await one<{ id: string }>({ userId: owner.id }, 'select app.create_org($1) as id', ['問答二測試公司']);
  ctx = { userId: owner.id, orgId: id };
  const user = await createUser('quiz13-other');
  const o = await one<{ id: string }>({ userId: user.id }, 'select app.create_org($1) as id', ['別家公司']);
  other = { user, orgId: o.id };
}, 60_000);

beforeEach(() => {
  quizzes.started.length = 0;
  quizzes.commands.length = 0;
  quizzes.teamCommands.length = 0;
  Object.assign(quizRoom, { active: false, down: false, reply: { ok: true, view: { step: 2 } } });
});

/** tables：每位參加者的桌次（null 是沒有桌次）。 */
async function makeEvent(tables: (string | null)[] = []) {
  const res = await api('POST', '/api/events', { name: '問答二測試', date: '2027-01-22' });
  const ev = res.json.event as { id: string; code: string };
  await admin('update events set activated_at = now(), attendee_limit = 5000 where id = $1', [ev.id]);
  await holdControl(ev.id);
  const ids: string[] = [];
  for (const [i, t] of tables.entries()) {
    const [r] = await admin<{ id: string }>(`select app.attendee_insert($1, $2, $3::jsonb, 'manual', $4, null) as id`,
      [ctx.orgId, ev.id, JSON.stringify({ name: `參加者${i + 1}`, employee_no: `E${i + 1}`, department: '業務部', ...(t ? { table_label: t } : {}) }), owner.id]);
    ids.push(r!.id);
  }
  if (tables.length === 0) await openEmpty(ev.id);
  else expect((await api('POST', `/api/events/${ev.id}/open-checkin`)).status).toBe(200);
  return { ...ev, ids };
}
const Q1 = { kind: 'single', text: '公司幾歲？', options: ['10', '15', '20'], answer: 1, limit: 20, points: 'standard' };
const Q2 = { kind: 'truefalse', text: '尾牙在晚上', options: [], answer: 0, limit: 10, points: 'double' };
async function makeQuiz(eventId: string) {
  const res = await api('POST', `/api/events/${eventId}/quizzes`, { name: '桌次賽' });
  const id = res.json.id as string;
  const version = (res.json.quizzes as { id: string; version: number }[]).find((z) => z.id === id)!.version;
  expect((await api('PUT', `/api/events/${eventId}/quizzes/${id}/questions`, { version, questions: [Q1, Q2] })).status).toBe(200);
  return id;
}
async function token(eventId: string, userId = owner.id): Promise<string> {
  const x = Math.floor(Date.now() / 1000) + 600;
  return signRoomToken(SECRET, { e: eventId, r: 'console', u: userId, i: x - 600, x, d: TEST_DEVICE });
}
const live = async (eventId: string, path: string, body: unknown = {}, tk?: string) =>
  call('POST', `/api/live/${eventId}/${path}`, { body, headers: { authorization: `Room ${tk ?? (await token(eventId))}` } });

describe('開始：個人或舞台模式（AC-QUZ-07、08）', () => {
  it('控台面板告訴他依桌次會有幾隊；依桌次開始時，隊名照桌號排，數字桌次顯示成「第 N 桌」', async () => {
    const ev = await makeEvent(['10', '2', '2', 'VIP', null, ' 1 ']);
    const quiz = await makeQuiz(ev.id);
    expect((await live(ev.id, 'quiz/board')).json.tables).toBe(4);
    const start = await live(ev.id, 'quiz/start', { quiz, epoch: 0, request: uuid(), mode: 'stage' });
    expect(start.status, start.text).toBe(200);
    expect(quizzes.started[0]!.game).toMatchObject({ mode: 'stage', teams: ['第 1 桌', '第 2 桌', '第 10 桌', 'VIP'] });
    expect(await admin('select mode, teams from quiz_games where id = $1', [start.json.game])).toEqual([{ mode: 'stage', teams: ['第 1 桌', '第 2 桌', '第 10 桌', 'VIP'] }]);
    expect(await admin("select detail->>'mode' as mode, (detail->>'teams')::int as teams from audit_log where event_id = $1 and action = 'quiz.start'", [ev.id])).toEqual([{ mode: 'stage', teams: 4 }]);
  });

  it('自訂隊名：整理空白行；太少、重複、太長的擋在 API；名單上不到 2 桌時不能依桌次', async () => {
    const ev = await makeEvent(['A']);
    const quiz = await makeQuiz(ev.id);
    const tables = await live(ev.id, 'quiz/start', { quiz, epoch: 0, request: uuid(), mode: 'stage' });
    expect(tables.status).toBe(409);
    expect(tables.json.code).toBe('team_tables');
    for (const teams of [['只有一隊'], ['甲', '甲'], ['一二三四五六七八九十一二三四五六七八九十一', '乙'], '甲\n乙']) {
      const r = await live(ev.id, 'quiz/start', { quiz, epoch: 0, request: uuid(), mode: 'stage', teams });
      expect(r.status, JSON.stringify(teams)).toBe(400);
    }
    const ok = await live(ev.id, 'quiz/start', { quiz, epoch: 0, request: uuid(), mode: 'stage', teams: [' 紅隊 ', '', '藍隊'] });
    expect(ok.status, ok.text).toBe(200);
    expect(quizzes.started.at(-1)!.game.teams).toEqual(['紅隊', '藍隊']);
  });

  it('個人模式可以選排行榜前 10 名；沒帶就是前 5 名；其他數字不收', async () => {
    const ev = await makeEvent();
    const quiz = await makeQuiz(ev.id);
    expect((await live(ev.id, 'quiz/start', { quiz, epoch: 0, request: uuid(), top: 7 })).status).toBe(400);
    expect((await live(ev.id, 'quiz/start', { quiz, epoch: 0, request: uuid(), mode: 'team' })).status).toBe(400);
    await live(ev.id, 'quiz/start', { quiz, epoch: 0, request: uuid(), top: 10 });
    expect(quizzes.started[0]!.game).toMatchObject({ mode: 'solo', teams: null, top: 10 });
    const g = quizzes.started[0]!.game.id;
    await one({}, 'select app.quiz_game_end($1, $2)', [ev.id, g]);
    await live(ev.id, 'quiz/start', { quiz, epoch: 0, request: uuid() });
    expect(quizzes.started[1]!.game).toMatchObject({ mode: 'solo', top: 5 });
  });

  it('同一個請求換了模式重送：不會開成另一種（回請求衝突）', async () => {
    const ev = await makeEvent();
    const quiz = await makeQuiz(ev.id);
    const request = uuid();
    const first = await live(ev.id, 'quiz/start', { quiz, epoch: 0, request });
    expect(first.status).toBe(200);
    await one({}, 'select app.quiz_game_end($1, $2)', [ev.id, first.json.game]);
    quizzes.started.length = 0;
    const again = await live(ev.id, 'quiz/start', { quiz, epoch: 0, request, mode: 'stage', teams: ['甲', '乙'] });
    expect(again.status).toBe(409);
    expect(await admin('select count(*)::int as n from quiz_games where event_id = $1', [ev.id])).toEqual([{ n: 1 }]);
  });
});

describe('舞台模式的指令（AC-QUZ-08）', () => {
  async function stageGame() {
    const ev = await makeEvent();
    const quiz = await makeQuiz(ev.id);
    const game = (await live(ev.id, 'quiz/start', { quiz, epoch: 0, request: uuid(), mode: 'stage', teams: ['甲', '乙', '丙'] })).json.game as string;
    return { ev, game };
  }

  it('下一步、計分（答對的隊伍）、加減分、結束：連同步驟編號轉給房間；格式不對的不轉', async () => {
    const { ev, game } = await stageGame();
    expect((await live(ev.id, 'team/command', { game, cmd: 'next', step: 1, epoch: 0 })).status).toBe(200);
    expect((await live(ev.id, 'team/command', { game, cmd: 'score', correct: [0, 2], step: 3, epoch: 0 })).status).toBe(200);
    expect((await live(ev.id, 'team/command', { game, cmd: 'adjust', team: 1, delta: -5, step: 4, epoch: 0 })).status).toBe(200);
    expect(quizzes.teamCommands.map((c) => [c.command, c.step])).toEqual([
      [{ cmd: 'next' }, 1], [{ cmd: 'score', correct: [0, 2] }, 3], [{ cmd: 'adjust', team: 1, delta: -5 }, 4],
    ]);
    for (const bad of [
      { cmd: 'skip', step: 1 }, { cmd: 'score', correct: 'all', step: 1 }, { cmd: 'score', correct: [0.5], step: 1 },
      { cmd: 'adjust', team: 0, step: 1 }, { cmd: 'adjust', team: '0', delta: 5, step: 1 },
    ]) expect((await live(ev.id, 'team/command', { game, epoch: 0, ...bad })).status, JSON.stringify(bad)).toBe(400);
    expect(quizzes.teamCommands).toHaveLength(3);
  });

  it('房間說編號舊了：回 409 附上最新狀態；房間說隊伍編號不對：回 400', async () => {
    const { ev, game } = await stageGame();
    quizRoom.reply = { ok: false, error: 'stale', view: { step: 7 } };
    const stale = await live(ev.id, 'team/command', { game, cmd: 'next', step: 1, epoch: 0 });
    expect(stale.status).toBe(409);
    expect(stale.json).toMatchObject({ code: 'quiz_stale', view: { step: 7 } });
    quizRoom.reply = { ok: false, error: 'bad_option' };
    expect((await live(ev.id, 'team/command', { game, cmd: 'adjust', team: 9, delta: 5, step: 7, epoch: 0 })).status).toBe(400);
  });

  it('主控權不對、活動已結束、不是成員、房間沒回應：不轉或回 503', async () => {
    const { ev, game } = await stageGame();
    expect((await live(ev.id, 'team/command', { game, cmd: 'next', step: 1, epoch: 3 })).json.code).toBe('control_lost');
    const stranger = await token(ev.id, other.user.id);
    expect((await live(ev.id, 'team/command', { game, cmd: 'next', step: 1, epoch: 0 }, stranger)).status).toBe(401);
    quizRoom.down = true;
    expect((await live(ev.id, 'team/command', { game, cmd: 'next', step: 1, epoch: 0 })).status).toBe(503);
    quizRoom.down = false;
    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    expect((await live(ev.id, 'team/command', { game, cmd: 'next', step: 1, epoch: 0 })).json.code).toBe('event_closed');
    expect(quizzes.teamCommands).toEqual([]);
  });

  const save = (event: string, game: string, state: unknown, end = false, user = owner.id, epoch = 0) =>
    one<{ v: { state: unknown } | null }>({}, 'select app.quiz_team_save($1, $2, $3, $4, $5::jsonb, $6) as v', [event, game, user, epoch, JSON.stringify(state), end]);

  it('房間寫回整份進度：只寫得進這場活動的舞台模式場次；結束時一起標成已結束；結束後不能再改', async () => {
    const { ev, game } = await stageGame();
    const state = { step: 4, points: [[10, 0, 10], null], correct: [[0, 2], null], adjust: [0, -5, 0] };
    expect((await save(ev.id, game, state)).v).toBeNull();
    expect(await admin('select status, team_state from quiz_games where id = $1', [game])).toEqual([{ status: 'running', team_state: state }]);
    const otherEv = await makeEvent();
    await expect(save(otherEv.id, game, { ...state, step: 9 }, true)).rejects.toThrow(/quiz_not_found/);
    await save(ev.id, game, { ...state, step: 5 }, true);
    expect(await admin('select status, ended_at is not null as ended from quiz_games where id = $1', [game])).toEqual([{ status: 'ended', ended: true }]);
    // 審查回歸：結束了的場次不能再覆寫分數
    await expect(save(ev.id, game, { ...state, step: 6, adjust: [99, 0, 0] })).rejects.toThrow(/quiz_state/);
    // 個人模式的場次寫不進去
    const quiz = await makeQuiz(otherEv.id);
    const solo = (await live(otherEv.id, 'quiz/start', { quiz, epoch: 0, request: uuid() })).json.game as string;
    await expect(save(otherEv.id, solo, state)).rejects.toThrow(/quiz_not_found/);
  });

  it('審查回歸：寫入時再確認一次成員、主控權、活動狀態', async () => {
    const { ev, game } = await stageGame();
    const state = { step: 4, points: [[10, 0, 10], null], correct: [[0, 2], null], adjust: [0, 0, 0] };
    await expect(save(ev.id, game, state, false, other.user.id)).rejects.toThrow(/not_member/);
    await expect(save(ev.id, game, state, false, owner.id, 3)).rejects.toThrow(/control_lost/);
    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    await expect(save(ev.id, game, state)).rejects.toThrow(/event_closed/);
    expect(await admin('select team_state from quiz_games where id = $1', [game])).toEqual([{ team_state: null }]);
  });

  it('審查回歸：資料庫的進度比房間新或一樣（房間重啟、回應沒收到）：不覆寫，回傳資料庫的進度', async () => {
    const { ev, game } = await stageGame();
    const newer = { step: 6, points: [[10, 0, 10], null], correct: [[0, 2], null], adjust: [5, 0, 0] };
    await save(ev.id, game, newer);
    const older = { step: 6, points: [[0, 0, 0], null], correct: [[], null], adjust: [0, 0, 0] };
    expect((await save(ev.id, game, older)).v).toEqual({ state: newer });
    expect((await save(ev.id, game, { ...older, step: 3 })).v).toEqual({ state: newer });
    expect(await admin('select team_state from quiz_games where id = $1', [game])).toEqual([{ team_state: newer }]);
  });

  it('審查回歸：依桌次分隊時 5 和 05 是同一桌；轉成隊名會撞名（「5」和「第 5 桌」）就請主辦改用自訂隊名', async () => {
    const same = await makeEvent(['5', '05', '7']);
    const q1 = await makeQuiz(same.id);
    expect((await live(same.id, 'quiz/board')).json).toMatchObject({ tables: 2, tablesClash: false });
    expect((await live(same.id, 'quiz/start', { quiz: q1, epoch: 0, request: uuid(), mode: 'stage' })).status).toBe(200);
    expect(quizzes.started.at(-1)!.game.teams).toEqual(['第 5 桌', '第 7 桌']);
    const clash = await makeEvent(['5', '第 5 桌', '7']);
    const q2 = await makeQuiz(clash.id);
    expect((await live(clash.id, 'quiz/board')).json).toMatchObject({ tables: 0, tablesClash: true });
    const r = await live(clash.id, 'quiz/start', { quiz: q2, epoch: 0, request: uuid(), mode: 'stage' });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('team_clash');
  });
});

describe('問答紀錄與匯出（AC-QUZ-07、08）', () => {
  const ans = (a: string, c: number, t: number, ok: boolean, p: number) => ({ a, c, t, r: t, o: t, ok, p });

  it('個人模式：列出場次；匯出完整名次與每題明細（選了什麼、得幾分，作廢的標「作廢」）；留下匯出紀錄', async () => {
    const ev = await makeEvent([null, null, null]);
    const [a, b, c] = ev.ids as [string, string, string];
    const quiz = await makeQuiz(ev.id);
    const game = (await live(ev.id, 'quiz/start', { quiz, epoch: 0, request: uuid() })).json.game as string;
    await one({}, 'select app.quiz_record($1, $2, 0, $3::jsonb)', [ev.id, game, JSON.stringify([ans(a, 1, 2000, true, 950), ans(b, 1, 1000, true, 980), ans(c, 0, 900, false, 0)])]);
    await one({}, 'select app.quiz_record($1, $2, 1, $3::jsonb)', [ev.id, game, JSON.stringify([ans(a, 0, 3000, true, 1700), ans(c, 0, 500, true, 1950)])]);
    await one({}, 'select app.quiz_void($1, $2, 0)', [ev.id, game]);
    await one({}, 'select app.quiz_game_end($1, $2)', [ev.id, game]);

    const list = await api('GET', `/api/events/${ev.id}/quiz-games`);
    expect(list.status, list.text).toBe(200);
    expect(list.json.games).toMatchObject([{ id: game, name: '桌次賽', mode: 'solo', status: 'ended', questions: 2, players: 3 }]);

    const res = await api('GET', `/api/events/${ev.id}/quiz-games/${game}/export`);
    expect(res.status, res.text).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/csv');
    const lines = res.text.replace(/^﻿/, '').trim().split(/\r?\n/);
    expect(lines[0]).toBe('名次,姓名,員工編號,部門,桌次,總分,答對題數,答對題目的作答秒數合計,第 1 題選擇（正解 B）,第 1 題得分,第 2 題選擇（正解 A）,第 2 題得分');
    // 第 1 題作廢：只算第 2 題。c 答得比 a 快，排第 1；b 只答了第 1 題（作廢），0 分
    expect(lines.slice(1)).toEqual([
      '1,參加者3,E3,業務部,,1950,1,0.5,A,作廢,A,1950',
      '2,參加者1,E1,業務部,,1700,1,3,B,作廢,A,1700',
      '3,參加者2,E2,業務部,,0,0,0,B,作廢,,0',
    ]);
    expect(await admin("select (detail->>'rows')::int as rows from audit_log where event_id = $1 and action = 'quiz.export'", [ev.id])).toEqual([{ rows: 3 }]);
  });

  it('不計分的題目：答對與秒數不影響匯出的名次，和頒獎名單一致；選了什麼照樣列出', async () => {
    const ev = await makeEvent([null, null, null]);
    const [a, b, c] = ev.ids as [string, string, string];
    const quiz = await makeQuiz(ev.id);
    await admin("update questions set points = 'none' where quiz_id = $1 and position = (select min(position) from questions where quiz_id = $1)", [quiz]);
    const game = (await live(ev.id, 'quiz/start', { quiz, epoch: 0, request: uuid() })).json.game as string;
    await one({}, 'select app.quiz_record($1, $2, 0, $3::jsonb)', [ev.id, game, JSON.stringify([ans(a, 0, 2000, false, 0), ans(b, 1, 1000, true, 0)])]);
    await one({}, 'select app.quiz_record($1, $2, 1, $3::jsonb)', [ev.id, game, JSON.stringify([ans(a, 0, 500, true, 2000), ans(b, 0, 500, true, 2000), ans(c, 0, 500, true, 2000)])]);
    await one({}, 'select app.quiz_game_end($1, $2)', [ev.id, game]);
    const res = await api('GET', `/api/events/${ev.id}/quiz-games/${game}/export`);
    const rows = res.text.replace(/^﻿/, '').trim().split(/\r?\n/).slice(1).map((l) => l.split(','));
    expect(rows.map((r) => [r[0], r[5], r[6], r[7]])).toEqual([['1', '2000', '1', '0.5'], ['1', '2000', '1', '0.5'], ['1', '2000', '1', '0.5']]);
    expect(rows.find((r) => r[1] === '參加者2')!.slice(8)).toEqual(['B', '不計分', 'A', '2000']);
  });

  it('舞台模式：每隊總分、加減分、每題得分，依總分排名', async () => {
    const ev = await makeEvent();
    const quiz = await makeQuiz(ev.id);
    const game = (await live(ev.id, 'quiz/start', { quiz, epoch: 0, request: uuid(), mode: 'stage', teams: ['甲', '乙', '丙'] })).json.game as string;
    await one({}, 'select app.quiz_team_save($1, $2, $3, 0, $4::jsonb, true)', [ev.id, game, owner.id,
      JSON.stringify({ step: 9, points: [[10, 0, 10], [0, 20, 20]], correct: [[0, 2], [1, 2]], adjust: [0, -5, 5] })]);
    const list = await api('GET', `/api/events/${ev.id}/quiz-games`);
    expect(list.json.games).toMatchObject([{ id: game, mode: 'stage', players: 3 }]);
    const res = await api('GET', `/api/events/${ev.id}/quiz-games/${game}/export`);
    const lines = res.text.replace(/^﻿/, '').trim().split(/\r?\n/);
    expect(lines).toEqual([
      '名次,隊伍,總分,加減分,第 1 題得分,第 2 題得分',
      '1,丙,35,5,10,20',
      '2,乙,15,-5,0,20',
      '3,甲,10,0,10,0',
    ]);
  });

  it('別的組織看不到紀錄、匯出不了；別場活動的場次編號也匯出不了', async () => {
    const ev = await makeEvent();
    const quiz = await makeQuiz(ev.id);
    const game = (await live(ev.id, 'quiz/start', { quiz, epoch: 0, request: uuid() })).json.game as string;
    expect((await theirs('GET', `/api/events/${ev.id}/quiz-games`)).status).toBe(404);
    expect((await theirs('GET', `/api/events/${ev.id}/quiz-games/${game}/export`)).status).toBe(404);
    const second = await makeEvent();
    expect((await api('GET', `/api/events/${second.id}/quiz-games/${game}/export`)).status).toBe(404);
    expect((await api('GET', `/api/events/${ev.id}/quiz-games/not-a-uuid/export`)).status).toBe(404);
  });
});
