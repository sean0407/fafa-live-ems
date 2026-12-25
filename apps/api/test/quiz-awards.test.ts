import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { poolFingerprint, rankStandings, secretFromString, signRoomToken } from '@fafa/core';
import { call, holdControl, prized, quizRoom, quizzes, staged, TEST_DEVICE } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// T27a 問答頒獎與各桌、各部門平均分（AC-QUZ-09）。需要本機 Supabase。
// 每個測試要建活動、開問答、寫答案，雲端主機忙的時候會超過預設的 5 秒
vi.setConfig({ testTimeout: 60_000 });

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

beforeAll(async () => {
  owner = await createUser('award');
  const { id } = await one<{ id: string }>({ userId: owner.id }, 'select app.create_org($1) as id', ['頒獎測試公司']);
  ctx = { userId: owner.id, orgId: id };
  const user = await createUser('award-other');
  const o = await one<{ id: string }>({ userId: user.id }, 'select app.create_org($1) as id', ['別家公司']);
  other = { user, orgId: o.id };
}, 60_000);
beforeEach(() => {
  quizzes.shows.length = 0;
  Object.assign(quizRoom, { active: false, down: false, reply: { ok: true, view: { step: 2 } } });
});

async function token(eventId: string, role: 'console' | 'stage' = 'console', userId = owner.id): Promise<string> {
  const x = Math.floor(Date.now() / 1000) + 600;
  return signRoomToken(SECRET, { e: eventId, r: role, u: userId, i: x - 600, x, d: TEST_DEVICE });
}
const live = async (eventId: string, path: string, body: unknown = {}, tk?: string) =>
  call('POST', `/api/live/${eventId}/${path}`, { body, headers: { authorization: `Room ${tk ?? (await token(eventId))}` } });

type Seat = { table?: string; dept?: string };
async function makeEvent(n: number, seat: (i: number) => Seat = () => ({})) {
  const res = await api('POST', '/api/events', { name: '頒獎測試', date: '2027-01-22' });
  const ev = res.json.event as { id: string; code: string };
  await admin('update events set activated_at = now(), attendee_limit = 5000 where id = $1', [ev.id]);
  await holdControl(ev.id);
  const people = Array.from({ length: n }, (_, i) => ({ name: `參加者${i + 1}`, employee_no: `A${i + 1}`, department: seat(i).dept ?? '業務部', ...(seat(i).table === undefined ? {} : { table_label: seat(i).table }) }));
  const rows = await admin<{ id: string }>(
    `select app.attendee_insert($1, $2, r, 'manual', $3, null) as id from jsonb_array_elements($4::jsonb) with ordinality as x(r, n) order by n`,
    [ctx.orgId, ev.id, owner.id, JSON.stringify(people)]);
  expect((await api('POST', `/api/events/${ev.id}/open-checkin`)).status).toBe(200);
  return { ...ev, ids: rows.map((r) => r.id) };
}
type Event = Awaited<ReturnType<typeof makeEvent>>;
const Q = { kind: 'truefalse', text: '尾牙在晚上', options: [], answer: 0, limit: 10, points: 'standard' };
/** 一題裡每個人的得分與作答時間：null 是沒作答，0 是答錯。 */
type Answers = (readonly [points: number, ms: number] | null)[];
/** 開一場、把每一題的答案寫進去、（預設）結束。回傳場次編號。 */
async function play(ev: Event, rounds: Answers[], { voided = [], unscored = [], end = true, name = '暖身題' }: { voided?: number[]; unscored?: number[]; end?: boolean; name?: string } = {}): Promise<string> {
  const quiz = await api('POST', `/api/events/${ev.id}/quizzes`, { name });
  const id = quiz.json.id as string;
  const version = (quiz.json.quizzes as { id: string; version: number }[]).find((z) => z.id === id)!.version;
  expect((await api('PUT', `/api/events/${ev.id}/quizzes/${id}/questions`, { version, questions: rounds.map((_, i) => (unscored.includes(i) ? { ...Q, points: 'none' } : Q)) })).status).toBe(200);
  const start = await live(ev.id, 'quiz/start', { quiz: id, epoch: 0, request: uuid() });
  expect(start.status, start.text).toBe(200);
  const game = start.json.game as string;
  for (const [idx, answers] of rounds.entries()) {
    const list = answers.flatMap((x, i) => (x ? [{ a: ev.ids[i], c: x[0] > 0 ? 0 : 1, t: x[1], r: x[1], o: x[1], ok: x[0] > 0, p: x[0] }] : []));
    await one({}, 'select app.quiz_record($1, $2, $3, $4::jsonb)', [ev.id, game, idx, JSON.stringify(list)]);
  }
  for (const i of voided) await one({}, 'select app.quiz_void($1, $2, $3)', [ev.id, game, i]);
  if (end) await one({}, 'select app.quiz_game_end($1, $2)', [ev.id, game]);
  return game;
}
type Row = { id: string; rank: number; score: number; name: string | null; gone: boolean; won: { prize: string; v: boolean }[] };
const ranks = async (ev: Event, game: string, top: number) => {
  const r = await live(ev.id, 'award/ranks', { game, top });
  expect(r.status, r.text).toBe(200);
  return r.json as unknown as { name: string; rows: Row[]; awards: { prize: string; name: string; count: number; live: number }[] };
};
/** 和控台一樣：照看到的名單（前幾名扣掉不頒的人）算指紋再送。over.confirm 可以指定「當時看到的是哪一批」。 */
const award = async (ev: Event, game: string, over: Record<string, unknown> = {}, tk?: string) => {
  const body = { epoch: 0, request: uuid(), game, top: 1, exclude: [] as unknown, name: '問答冠軍獎', ...over };
  const seen = await live(ev.id, 'award/ranks', { game, top: body.top });
  const off = Array.isArray(body.exclude) ? body.exclude : [];
  const confirm = await poolFingerprint(((seen.json.rows ?? []) as Row[]).filter((r) => !off.includes(r.id)).map((r) => r.id));
  return live(ev.id, 'award/quiz', { confirm, ...body }, tk);
};
type View = { phase: string; id: string; count: number; prize: { id: string; name: string; kind: string; provider: string | null }; winners: { id: string; n: string; v?: boolean }[] };
const viewOf = (r: { json: Record<string, unknown> }) => r.json.view as View;
const names = (r: { json: Record<string, unknown> }) => viewOf(r).winners.map((w) => w.n);
const code = (r: { status: number; json: Record<string, unknown> }) => [r.status, r.json.code];
const contests = async (ev: Event) => Number((await admin<{ n: string }>("select count(*) as n from prizes where event_id = $1 and kind = 'contest'", [ev.id]))[0]!.n);

describe('頒給前幾名：名次由資料庫照成績算（AC-QUZ-09）', () => {
  it('頒給前 2 名：順序照名次；獎項是競賽、不是抽獎（沒有用亂數）；舞台直接公布；稽核紀錄記下哪一場、前幾名', async () => {
    const ev = await makeEvent(4);
    const game = await play(ev, [[[500, 4000], [900, 1000], [700, 2000], [0, 500]]]);
    const list = await ranks(ev, game, 2);
    expect(list.name).toBe('暖身題');
    expect(list.rows.map((r) => [r.rank, r.name, r.score, r.gone, r.won])).toEqual([[1, '參加者2', 900, false, []], [2, '參加者3', 700, false, []]]);
    staged.length = 0;
    const res = await award(ev, game, { top: 2, provider: ' 總經理 ' });
    expect(res.status, res.text).toBe(200);
    expect(viewOf(res)).toMatchObject({ phase: 'revealed', count: 2, prize: { name: '問答冠軍獎', kind: 'contest', provider: '總經理' } });
    expect(names(res)).toEqual(['參加者2', '參加者3']);
    expect(res.json.stage).toBe(true);
    expect(staged.map((s) => (s.view as View).phase)).toEqual(['revealed']);
    const [draw] = await admin<{ kind: string; rng: string; count: number; rules: { quiz: unknown } }>('select kind, rng, count, rules from draws where id = $1', [viewOf(res).id]);
    expect(draw).toMatchObject({ kind: 'assigned', rng: 'none (assigned)', count: 2, rules: { assigned: true, quiz: { game, name: '暖身題', top: 2, ranks: [1, 2], skipped: [] } } });
    expect(await admin('select kind, quantity from prizes where id = $1', [viewOf(res).prize.id])).toEqual([{ kind: 'contest', quantity: 2 }]);
    expect(await admin("select detail->>'game' as game, (detail->>'top')::int as top, (detail->>'count')::int as count from audit_log where event_id = $1 and action = 'award.quiz'", [ev.id]))
      .toEqual([{ game, top: 2, count: 2 }]);
    // 沒得分的人沒有名次，取再多名也不會出現
    expect((await ranks(ev, game, 50)).rows.map((r) => r.name)).toEqual(['參加者2', '參加者3', '參加者1']);
    // 不會出現在抽獎面板，也不能拿來抽
    expect((await live(ev.id, 'draw/board')).json.prizes).toEqual([]);
    expect((await live(ev.id, 'draw/select', { prize: viewOf(res).prize.id })).status).toBe(404);
  });

  it('不計分的題目不影響名次：同分的人只比計分題；全部不計分就沒有名次；名單上移除的人標出來', async () => {
    const ev = await makeEvent(3);
    const game = await play(ev, [[[0, 900], null, null], [[1000, 400], [1000, 400], [1000, 400]]], { unscored: [0] });
    // 第 2 位答對不計分題（沒有分數）
    await admin("insert into quiz_answers (org_id, event_id, game_id, idx, attendee_id, choice, time_ms, observed_ms, correct, points) select org_id, event_id, game_id, 0, $2, 0, 700, 700, true, 0 from quiz_answers where game_id = $1 limit 1", [game, ev.ids[1]]);
    expect((await ranks(ev, game, 1)).rows.map((r) => r.rank)).toEqual([1, 1, 1]);
    const all = await play(ev, [[[0, 900], null, null]], { unscored: [0], name: '全部不計分' });
    await admin("update quiz_answers set correct = true where game_id = $1", [all]);
    expect((await ranks(ev, all, 10)).rows).toEqual([]);
    const st = async () => (await one<{ v: { rows: { a: string; gone: boolean }[] } }>({}, 'select app.quiz_standings($1, $2, 0) as v', [ev.id, game])).v.rows;
    expect((await st()).map((r) => r.gone)).toEqual([false, false, false]);
    await admin('delete from attendees where id = $1', [ev.ids[2]]);
    expect((await st()).filter((r) => r.gone).map((r) => r.a)).toEqual([ev.ids[2]]);
  });

  it('同分並列：取前 2 名時並列第 2 的都在內；名次和 packages/core 的排法完全一樣', async () => {
    const ev = await makeEvent(12);
    // 分數、答對題數、作答時間交錯：有完全一樣的（並列）、同分但時間不同的、沒得分的
    const r1: Answers = [[900, 1000], [800, 2000], [800, 2000], [800, 2500], [500, 100], [500, 100], [0, 50], null, [900, 900], [800, 2000], [0, 10], [500, 100]];
    const r2: Answers = [[0, 10], [100, 500], [100, 500], [100, 500], [400, 900], [400, 900], [0, 50], null, [0, 700], [100, 500], null, null];
    const game = await play(ev, [r1, r2]);
    const { rows: st } = (await one<{ v: { rows: { a: string; s: number; c: number; t: number }[] } }>({}, 'select app.quiz_standings($1, $2, 0) as v', [ev.id, game])).v;
    const want = rankStandings(st).filter((r) => r.s > 0 || r.c > 0).map((r) => [r.a, r.r, r.s]);
    const all = (await ranks(ev, game, 50)).rows;
    expect(all.map((r) => [r.id, r.rank, r.score])).toEqual(want);
    expect(new Set(all.map((r) => r.rank)).size).toBeLessThan(all.length);
    // 匯出的名次也是同一套
    const csv = (await api('GET', `/api/events/${ev.id}/quiz-games/${game}/export`)).text.replace(/^﻿/, '').trim().split(/\r?\n/).slice(1).map((l) => l.split(','));
    expect(csv.slice(0, all.length).map((l) => [Number(l[0]), l[1], Number(l[5])])).toEqual(all.map((r) => [r.rank, r.name, r.score]));

    const tie = await makeEvent(4);
    const g2 = await play(tie, [[[900, 1000], [700, 2000], [700, 2000], [600, 100]]]);
    expect((await ranks(tie, g2, 2)).rows.map((r) => r.rank)).toEqual([1, 2, 2]);
    const res = await award(tie, g2, { top: 2 });
    expect(names(res).sort()).toEqual(['參加者1', '參加者2', '參加者3']);
    // 第 3 名因為並列被跳過：取前 3 名還是同樣 3 位
    expect((await ranks(tie, g2, 3)).rows).toHaveLength(3);
  });

  it('作廢的題目不算：名次跟著變', async () => {
    const ev = await makeEvent(3);
    const game = await play(ev, [[[1000, 100], [500, 5000], null], [[0, 100], [600, 4000], [900, 1000]]], { voided: [0] });
    const res = await award(ev, game, { top: 3 });
    // 第 1 題作廢：參加者 1 沒有分數，不在名次裡
    expect(names(res)).toEqual(['參加者3', '參加者2']);
  });

  it('取消勾選的人不頒，其他人不遞補；名單對不上（排除了不在前幾名的人、有人已經從名單刪掉）就整筆不頒', async () => {
    const ev = await makeEvent(4);
    const game = await play(ev, [[[900, 1000], [800, 1000], [700, 1000], [600, 1000]]]);
    const [first, second, third, fourth] = ev.ids as [string, string, string, string];
    expect(code(await award(ev, game, { top: 3, exclude: [fourth] }))).toEqual([409, 'quiz_award_changed']);
    expect(code(await award(ev, game, { top: 3, exclude: [uuid()] }))).toEqual([409, 'quiz_award_changed']);
    expect(code(await award(ev, game, { top: 2, exclude: [first, second] }))).toEqual([409, 'quiz_award_none']);
    // 操作者看過名單之後第 3 名被刪掉：不默默少頒一位
    await admin('delete from attendees where id = $1', [third]);
    expect(code(await award(ev, game, { top: 3, exclude: [] }))).toEqual([409, 'quiz_award_changed']);
    expect(await contests(ev)).toBe(0);
    // 重看名單：刪掉的人還佔著名次、標明不能頒；排除他之後就頒得了
    const list = (await ranks(ev, game, 3)).rows;
    expect(list.map((r) => [r.rank, r.name, r.gone])).toEqual([[1, '參加者1', false], [2, '參加者2', false], [3, null, true]]);
    const res = await award(ev, game, { top: 3, exclude: [third, first] });
    expect(res.status, res.text).toBe(200);
    expect(names(res)).toEqual(['參加者2']);
    expect(await admin("select rules->'quiz'->'ranks' as ranks, rules->'quiz'->'skipped' as skipped from draws where id = $1", [viewOf(res).id])).toEqual([{ ranks: [2], skipped: [1, 3] }]);
  });

  it('審查回歸：操作者確認之後名次變了（不是同一批人）：整筆不頒，重看名單再確認才頒；指紋不能用來指定頒給誰', async () => {
    const ev = await makeEvent(3);
    const game = await play(ev, [[[1000, 100], [500, 1000], [300, 1000]], [[0, 100], [300, 1000], [600, 1000]]]);
    const seen = await poolFingerprint((await ranks(ev, game, 1)).rows.map((r) => r.id));
    // 看過名單之後第 1 題作廢：第 1 名從參加者 1 換成參加者 3
    const before = (await ranks(ev, game, 1)).rows.map((r) => r.name);
    await one({}, 'select app.quiz_void($1, $2, 0)', [ev.id, game]);
    const after = (await ranks(ev, game, 1)).rows.map((r) => r.name);
    expect(after).not.toEqual(before);
    expect(code(await award(ev, game, { confirm: seen }))).toEqual([409, 'quiz_award_changed']);
    // 送別人的指紋：只會被拒絕
    expect(code(await award(ev, game, { confirm: await poolFingerprint([ev.ids[1]!]) }))).toEqual([409, 'quiz_award_changed']);
    expect(await contests(ev)).toBe(0);
    expect(names(await award(ev, game))).toEqual(after);
  });

  it('控台多送名單、名次、分數都沒有作用：只看資料庫的成績', async () => {
    const ev = await makeEvent(3);
    const game = await play(ev, [[[900, 1000], [800, 1000], [100, 9000]]]);
    const res = await award(ev, game, { attendee: ev.ids[2], attendees: [ev.ids[2]], winners: [ev.ids[2]], rows: [{ id: ev.ids[2], rank: 1 }], ranks: [1] });
    expect(names(res)).toEqual(['參加者1']);
    const [src] = await admin<{ body: string; args: string }>("select prosrc as body, pg_get_function_arguments(p.oid) as args from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'app' and p.proname = 'award_quiz'");
    expect(src!.args).toBe('p_event uuid, p_user uuid, p_epoch integer, p_request uuid, p_game uuid, p_top integer, p_exclude uuid[], p_name text, p_provider text, p_confirm text');
    expect(src!.body).not.toMatch(/pick_random|pick_from_stream/);
  });
});

describe('不會重複頒（AC-QUZ-09）', () => {
  it('同一個請求重送、同時按好幾次：只頒一次；同一個編號換了內容是衝突', async () => {
    const ev = await makeEvent(3);
    const game = await play(ev, [[[900, 1000], [800, 1000], [700, 1000]]]);
    const request = uuid();
    const all = await Promise.all(Array.from({ length: 5 }, () => award(ev, game, { request, top: 2 })));
    expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(new Set(all.map((r) => viewOf(r).id)).size).toBe(1);
    expect(await contests(ev)).toBe(1);
    expect(Number((await admin<{ n: string }>('select count(*) as n from winners where event_id = $1', [ev.id]))[0]!.n)).toBe(2);
    for (const change of [{ top: 3 }, { name: '別的獎' }, { exclude: [ev.ids[0]] }, { provider: '董事長' }, { confirm: 'a'.repeat(64) }]) {
      expect(code(await award(ev, game, { request, top: 2, ...change })), JSON.stringify(change)).toEqual([409, 'request_conflict']);
    }
    // 同一個編號拿去加碼、指定頒獎也是衝突；反過來也是
    expect(code(await live(ev.id, 'draw/bonus', { epoch: 0, request, name: '加碼', quantity: 1 }))).toEqual([409, 'request_conflict']);
    expect(code(await live(ev.id, 'award/assign', { epoch: 0, request, name: '特別獎', attendee: ev.ids[0] }))).toEqual([409, 'request_conflict']);
    const assigned = uuid();
    expect((await live(ev.id, 'award/assign', { epoch: 0, request: assigned, name: '特別獎', attendee: ev.ids[0] })).status).toBe(200);
    expect(code(await award(ev, game, { request: assigned }))).toEqual([409, 'request_conflict']);
  });

  it('不同的請求同時頒同一個獎（兩台控台、重新整理後再按）：只有一筆成立', async () => {
    const ev = await makeEvent(3);
    const game = await play(ev, [[[900, 1000], [800, 1000], [700, 1000]]]);
    const all = await Promise.all(['冠軍獎', '冠軍獎', ' 冠軍獎 ', '冠 軍 獎'].map((name) => award(ev, game, { name })));
    expect(all.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
    expect(all.filter((r) => r.status === 409).every((r) => r.json.code === 'quiz_award_dup')).toBe(true);
    expect(await contests(ev)).toBe(1);
  });

  it('第一名一個獎、第二三名另一個獎；看得到這一場頒過什麼；同一個人同一個獎不能兩次，作廢之後可以再頒', async () => {
    const ev = await makeEvent(4);
    const game = await play(ev, [[[900, 1000], [800, 1000], [700, 1000], [600, 1000]]]);
    const gold = await award(ev, game, { name: '冠軍獎' });
    const list = await ranks(ev, game, 3);
    expect(list.awards).toMatchObject([{ name: '冠軍獎', count: 1, live: 1 }]);
    expect(list.rows.map((r) => r.won)).toEqual([[{ prize: '冠軍獎', v: false }], [], []]);
    const silver = await award(ev, game, { name: '優勝獎', top: 3, exclude: [ev.ids[0]] });
    expect(names(silver)).toEqual(['參加者2', '參加者3']);
    // 優勝獎再補第 4 名：可以；但名單裡有已經得過的人就整筆不頒
    expect(code(await award(ev, game, { name: '優勝獎', top: 4, exclude: [ev.ids[0]] }))).toEqual([409, 'quiz_award_dup']);
    expect(names(await award(ev, game, { name: '優勝獎', top: 4, exclude: ev.ids.slice(0, 3) }))).toEqual(['參加者4']);
    // 另一場問答的同名獎項不受影響
    const second = await play(ev, [[[900, 1000], null, null, null]], { name: '第二場' });
    expect((await award(ev, second, { name: '冠軍獎' })).status).toBe(200);
    expect((await live(ev.id, 'quiz/board')).json.games).toMatchObject([{ id: second, name: '第二場', at: expect.stringMatching(/^20/) }, { id: game, name: '暖身題' }]);
    // 冠軍離場：作廢後可以再頒同一個獎
    expect((await live(ev.id, 'draw/void', { winner: viewOf(gold).winners[0]!.id, epoch: 0, reason: 'mistake', returnToPool: false })).status).toBe(200);
    expect((await ranks(ev, game, 1))).toMatchObject({ rows: [{ won: [{ prize: '冠軍獎', v: true }] }], awards: [{ name: '冠軍獎', count: 1, live: 0 }, { count: 2, live: 2 }, { count: 1, live: 1 }] });
    expect((await award(ev, game, { name: '冠軍獎' })).status).toBe(200);
  });

  it('審查回歸：頒過的全部作廢之後，拿同一個編號重送不會回成功；還有人有效就照樣回同一筆；換新的編號可以重頒', async () => {
    const ev = await makeEvent(2);
    const game = await play(ev, [[[900, 1000], [800, 1000]]]);
    const request = uuid();
    const first = await award(ev, game, { request, top: 2 });
    const [w1, w2] = viewOf(first).winners;
    const drop = (winner: string) => live(ev.id, 'draw/void', { winner, epoch: 0, reason: 'mistake', returnToPool: false });
    expect((await drop(w1!.id)).status).toBe(200);
    const partly = await award(ev, game, { request, top: 2 });
    expect([partly.status, viewOf(partly).id, viewOf(partly).winners.map((w) => !!w.v)]).toEqual([200, viewOf(first).id, [true, false]]);
    expect((await drop(w2!.id)).status).toBe(200);
    staged.length = 0;
    expect(code(await award(ev, game, { request, top: 2 }))).toEqual([409, 'quiz_award_voided']);
    expect(staged).toEqual([]);
    const again = await award(ev, game, { top: 2 });
    expect([again.status, viewOf(again).winners.map((w) => !!w.v)]).toEqual([200, [false, false]]);
    expect(viewOf(again).id).not.toBe(viewOf(first).id);
  });

  it('超過 300 人並列：一次頒不了，照訊息取消勾選一部分、分兩次頒得完，同一個人不會得兩次', async () => {
    const ev = await makeEvent(305);
    const game = await play(ev, [ev.ids.map(() => [500, 1000] as const)]);
    const all = (await ranks(ev, game, 1)).rows;
    expect(all).toHaveLength(305);
    const many = await award(ev, game);
    expect(code(many)).toEqual([409, 'quiz_award_many']);
    expect(many.json.error).toContain('取消勾選');
    const late = all.slice(300).map((r) => r.id);
    expect(viewOf(await award(ev, game, { exclude: late })).count).toBe(300);
    const rest = (await ranks(ev, game, 1)).rows.filter((r) => r.won.length > 0).map((r) => r.id);
    expect(viewOf(await award(ev, game, { exclude: rest })).count).toBe(5);
  });

  it('控台選得到最近 20 場，帶著開始時間（同一份題庫開好幾場分得出來）', async () => {
    const ev = await makeEvent(1);
    await play(ev, [[[900, 1000]]]);
    await admin(`with g as (insert into quiz_games (org_id, event_id, quiz_id, quiz_name, questions, request_id, control_epoch, status, started_at)
        select g.org_id, g.event_id, g.quiz_id, g.quiz_name, g.questions, gen_random_uuid(), 0, 'ended', now() + n * interval '1 minute' from quiz_games g, generate_series(1, 24) n where g.event_id = $1 returning id, org_id, event_id)
      insert into quiz_answers (game_id, org_id, event_id, idx, attendee_id, choice, time_ms, observed_ms, correct, points) select g.id, g.org_id, g.event_id, 0, $2, 0, 1, 1, true, 500 from g`, [ev.id, ev.ids[0]]);
    const games = (await live(ev.id, 'quiz/board')).json.games as { name: string; at: string }[];
    expect(games).toHaveLength(20);
    expect(new Set(games.map((g) => g.at)).size).toBe(20);
    expect(games.map((g) => g.at)).toEqual([...games.map((g) => g.at)].sort().reverse());
  });

  it('不算「中過獎」：得到的人之後照樣抽得到「中過獎的不再抽」的獎，中過獎的人也照樣領得到問答的獎', async () => {
    const ev = await makeEvent(1);
    const prize = await api('POST', `/api/events/${ev.id}/prizes`, { name: '頭獎', quantity: 1, perDraw: 1, animation: 'slot', rules: { excludeWinners: true, requireCheckedIn: false } });
    expect(prize.status, prize.text).toBe(200);
    const game = await play(ev, [[[900, 1000]]]);
    expect((await award(ev, game)).status).toBe(200);
    const sel = await live(ev.id, 'draw/select', { prize: prize.json.id, redraw: false });
    expect((sel.json.view as { eligible: number }).eligible).toBe(1);
    const s = await live(ev.id, 'draw/start', { prize: prize.json.id, epoch: 0, request: uuid(), version: sel.json.version, count: 1, redraw: false });
    expect(s.status, s.text).toBe(200);
    // 還沒揭曉時不能頒（和指定頒獎一樣）
    expect(code(await award(ev, game, { name: '另一個獎' }))).toEqual([409, 'draw_pending']);
    expect((await live(ev.id, 'draw/reveal', { draw: viewOf(s).id, epoch: 0 })).status).toBe(200);
    expect(names(await award(ev, game, { name: '另一個獎' }))).toEqual(['參加者1']);
  });
});

describe('誰能頒、什麼時候能頒', () => {
  it('內容不對、找不到場次、舞台模式、還沒結束、別場活動的場次', async () => {
    const ev = await makeEvent(2);
    const game = await play(ev, [[[900, 1000], [800, 1000]]]);
    for (const bad of [{ top: 0 }, { top: 51 }, { top: '1' }, { exclude: 'all' }, { exclude: ['x'] }, { exclude: undefined }, { request: 'x' }, { epoch: null }, { confirm: null }, { confirm: 'x' }, { confirm: 'A'.repeat(64) }]) {
      expect(code(await award(ev, game, bad)), JSON.stringify(bad)).toEqual([400, 'bad_option']);
    }
    for (const bad of [{ name: '' }, { name: '   ' }, { name: 'x'.repeat(61) }, { name: 5 }, { provider: 'y'.repeat(61) }]) {
      expect(code(await award(ev, game, bad)), JSON.stringify(bad)).toEqual([400, 'bad_prize']);
    }
    expect((await live(ev.id, 'award/ranks', { game, top: 51 })).status).toBe(400);
    for (const g of [uuid(), 'x', undefined]) {
      expect(code(await award(ev, g as string))).toEqual([404, 'quiz_game_not_found']);
      expect((await live(ev.id, 'award/ranks', { game: g, top: 1 })).status).toBe(404);
    }
    const elsewhere = await makeEvent(1);
    expect((await award(elsewhere, game)).status).toBe(404);
    expect((await live(elsewhere.id, 'award/ranks', { game, top: 1 })).status).toBe(404);
    const running = await play(ev, [[[900, 1000], [800, 1000]]], { end: false, name: '進行中' });
    expect(code(await award(ev, running))).toEqual([409, 'quiz_not_ended']);
    expect(code(await live(ev.id, 'award/ranks', { game: running, top: 1 }))).toEqual([409, 'quiz_not_ended']);
    await admin("update quiz_games set mode = 'stage', teams = '[\"甲\",\"乙\"]', status = 'ended' where id = $1", [running]);
    expect((await award(ev, running)).status).toBe(404);
    expect(await contests(ev)).toBe(0);
  });

  it('舞台的憑證、別家公司、沒有憑證、不是主控、舊的世代編號：都擋下', async () => {
    const ev = await makeEvent(2);
    const game = await play(ev, [[[900, 1000], [800, 1000]]]);
    const stage = await token(ev.id, 'stage');
    const stranger = await token(ev.id, 'console', other.user.id);
    for (const path of ['award/ranks', 'award/quiz', 'quiz/show']) {
      const body = { game, top: 1, epoch: 0, request: uuid(), exclude: [], confirm: 'a'.repeat(64), name: '獎', by: 'person' };
      expect((await live(ev.id, path, body, stage)).status, path).toBe(403);
      expect((await live(ev.id, path, body, stranger)).status, path).toBe(401);
      expect((await call('POST', `/api/live/${ev.id}/${path}`, { body })).status, path).toBe(401);
    }
    expect(code(await award(ev, game, { epoch: 3 }))).toEqual([409, 'control_lost']);
    // 別台接手之後：這台只能看名單，不能頒，也不能換舞台的排行
    await holdControl(ev.id, 'another-device-00000001');
    expect(code(await award(ev, game))).toEqual([409, 'not_holder']);
    expect(code(await live(ev.id, 'quiz/show', { game, by: 'table', epoch: 0 }))).toEqual([409, 'not_holder']);
    expect((await live(ev.id, 'award/ranks', { game, top: 1 })).status).toBe(200);
    expect(await contests(ev)).toBe(0);
    expect(quizzes.shows).toEqual([]);
  });

  it('離線進行中、活動結束、唯讀：不能頒；已經頒過的重送照樣回同一筆（活動剛結束時）', async () => {
    const ev = await makeEvent(2);
    const game = await play(ev, [[[900, 1000], [800, 1000]]]);
    const request = uuid();
    const first = await award(ev, game, { request });
    await admin("update events set offline_since = now(), offline_source = 'all' where id = $1", [ev.id]);
    expect(code(await award(ev, game, { name: '第二個獎' }))).toEqual([409, 'event_offline']);
    expect(code(await live(ev.id, 'quiz/show', { game, by: 'person', epoch: 0 }))).toEqual([409, 'event_offline']);
    await admin("update events set offline_since = null, offline_source = null, status = 'ended' where id = $1", [ev.id]);
    expect(code(await award(ev, game, { name: '第二個獎' }))).toEqual([409, 'event_closed']);
    expect(viewOf(await award(ev, game, { request })).id).toBe(viewOf(first).id);
    await admin("update events set status = 'readonly' where id = $1", [ev.id]);
    expect(code(await award(ev, game, { name: '第二個獎' }))).toEqual([409, 'event_closed']);
    expect(await contests(ev)).toBe(1);
  });

  it('頒獎的次數有上限（和指定頒獎一樣 300 個獎項）', async () => {
    const ev = await makeEvent(1);
    const game = await play(ev, [[[900, 1000]]]);
    await admin(`insert into prizes (org_id, event_id, name, quantity, per_draw, kind, rules)
      select $1, $2, '獎' || g, 1, 1, 'contest', '{"requireEligible":false,"categories":[],"departments":[],"tags":[],"hiredOnOrBefore":null,"requireCheckedIn":false,"excludeWinners":false}'::jsonb from generate_series(1, 300) g`, [ctx.orgId, ev.id]);
    expect(code(await award(ev, game))).toEqual([409, 'too_many_prizes']);
  });

  it('彩排的分身：照樣能頒，紀錄只在分身上；結束彩排一起刪掉', async () => {
    const ev = await makeEvent(2);
    const started = await api('POST', `/api/events/${ev.id}/rehearsal`, { allHere: true });
    const clone = started.json.rehearsal as string;
    await holdControl(clone);
    const ids = (await admin<{ id: string }>('select id from attendees where event_id = $1 order by short_id', [clone])).map((r) => r.id);
    const copy = { id: clone, code: '', ids };
    const game = await play(copy, [[[900, 1000], [800, 1000]]]);
    const res = await award(copy, game, { top: 2 });
    expect(res.status, res.text).toBe(200);
    expect(await contests(ev)).toBe(0);
    expect((await call('DELETE', `/api/events/${ev.id}/rehearsal?expect=${clone}`, { user: owner, org: ctx.orgId })).status).toBe(200);
    expect(await admin('select 1 from prizes where event_id = $1', [clone])).toEqual([]);
    expect(await admin('select 1 from winners where event_id = $1', [clone])).toEqual([]);
  });
});

describe('登記之後和其他得獎一樣', () => {
  it('手機收到通知與兌獎碼、進清冊與稽核匯出（競賽）、出現在得獎者總覽、能核銷、能作廢', async () => {
    const ev = await makeEvent(3);
    const game = await play(ev, [[[900, 1000], [800, 1000], [700, 1000]]]);
    prized.length = 0;
    const res = await award(ev, game, { top: 2, provider: '福委會' });
    expect(res.status, res.text).toBe(200);
    await expect.poll(() => prized.filter((p) => p.eventId === ev.id).length).toBe(1);
    expect(prized.find((p) => p.eventId === ev.id)!.who.sort()).toEqual(ev.ids.slice(0, 2).sort());
    const mine = async (i: number) => {
      const tk = await signRoomToken(SECRET, { e: ev.id, r: 'attendee', a: ev.ids[i]!, v: 1, s: 0, x: Math.floor(Date.now() / 1000) + 600 });
      return (await call('POST', '/api/a/prizes', { headers: { authorization: `Room ${tk}` } })).json.prizes as { prize: string; state: string; code: string | null }[];
    };
    const [prize1] = await mine(0);
    expect(prize1).toMatchObject({ prize: '問答冠軍獎', state: 'won', code: expect.stringMatching(/^P\./) });
    expect(await mine(2)).toEqual([]);

    const board = (await live(ev.id, 'stage/board')).json as { winners: { prize: string; list: { n: string }[] }[] };
    expect(board.winners.map((g) => [g.prize, g.list.map((w) => w.n)])).toEqual([['問答冠軍獎', ['參加者1', '參加者2']]]);

    // 領獎台掃兌獎碼
    const link = (await api('POST', `/api/events/${ev.id}/staff-links`, { label: '領獎台' })).json.link as { url: string; pin: string };
    const st = (await call('POST', `/api/station/${ev.code}/login`, { body: { key: link.url.split('#k=')[1]!, pin: link.pin, name: '平板' } })).json.token as string;
    const claim = await call('POST', '/api/station/claim', { body: { id: uuid(), code: prize1!.code }, headers: { authorization: `Station ${st}` } });
    expect(claim.json.result, claim.text).toBe('claimed');
    // 第 2 名作廢；已經領走的不能作廢
    const [w1, w2] = viewOf(res).winners;
    expect(code(await live(ev.id, 'draw/void', { winner: w1!.id, epoch: 0, reason: 'absent', returnToPool: false }))).toEqual([409, 'winner_claimed']);
    const gone = await live(ev.id, 'draw/void', { winner: w2!.id, epoch: 0, reason: 'absent', returnToPool: false });
    expect(gone.status, gone.text).toBe(200);
    expect((await mine(1))[0]).toMatchObject({ state: 'void', code: null });

    const csv = async (path: string) => { const r = await api('GET', `/api/events/${ev.id}/${path}/export`); expect(r.status, r.text).toBe(200); return r.text.replace(/^﻿/, '').trim().split(/\r?\n/); };
    const roster = await csv('winners');
    const at = (h: string) => roster[0]!.split(',').indexOf(h);
    expect(roster.slice(1).map((l) => l.split(',')).map((c) => ['獎項', '姓名', '提供者', '抽出方式', '狀態'].map((h) => c[at(h)]))).toEqual([
      ['問答冠軍獎', '參加者1', '福委會', '競賽', '已領取'], ['問答冠軍獎', '參加者2', '福委會', '競賽', '已作廢（不在場）'],
    ]);
    const audit = await csv('draws');
    expect(audit.slice(1).length).toBeGreaterThanOrEqual(4);
    expect(audit.slice(1).every((l) => l.includes(',競賽,'))).toBe(true);
    expect(((await api('GET', `/api/events/${ev.id}/winners`)).json.rows as { method: string }[]).map((r) => r.method)).toEqual(['競賽', '競賽']);
    expect(((await api('GET', `/api/audit?event=${ev.id}`)).json.entries as { label: string }[]).map((e) => e.label)).toContain('問答頒獎');
  });
});

describe('各桌、各部門平均分的資料（AC-QUZ-09）', () => {
  const groups = async (ev: Event, game: string, by: string) => (await one<{ v: { g: string | null; s: number; n: number }[] }>({}, 'select app.quiz_groups($1, $2, $3) as v', [ev.id, game, by])).v;

  it('桌名和依桌次分隊同一個寫法；總分和排行榜一致；作廢的題目不算；不交出姓名與編號', async () => {
    const tables = ['5', '05', ' 5 ', '主桌', undefined, '10'];
    const ev = await makeEvent(6, (i) => ({ table: tables[i], dept: i < 3 ? '業務部' : '研發部' }));
    const game = await play(ev, [[[900, 100], [600, 100], [0, 100], [300, 100], [100, 100], null], [[1000, 100], null, null, null, null, [500, 100]]], { voided: [1] });
    const byTable = await groups(ev, game, 'table');
    expect(byTable.map((r) => [r.g, r.s, r.n]).sort()).toEqual([[null, 100, 1], ['主桌', 300, 1], ['第 10 桌', 0, 0], ['第 5 桌', 0, 1], ['第 5 桌', 600, 1], ['第 5 桌', 900, 1]].sort());
    expect(Object.keys(byTable[0]!).sort()).toEqual(['g', 'n', 's']);
    expect(new Set(byTable.map((r) => r.g).filter(Boolean))).toEqual(new Set((await admin<{ v: string[] }>('select app.table_teams($1) as v', [ev.id]))[0]!.v));
    const byDept = await groups(ev, game, 'dept');
    expect(byDept.filter((r) => r.g === '業務部').map((r) => r.s).sort((a, b) => a - b)).toEqual([0, 600, 900]);
    const board = (await live(ev.id, 'quiz/board')).json;
    expect(board).toMatchObject({ tables: 3, tablesClash: false, depts: 2 });
  });

  it('桌名會撞名：請主辦先統一；別場活動的場次什麼都拿不到', async () => {
    const ev = await makeEvent(2, (i) => ({ table: i ? '第 5 桌' : '5' }));
    const game = await play(ev, [[[900, 100], [600, 100]]]);
    await expect(groups(ev, game, 'table')).rejects.toThrow(/table_clash/);
    expect(await groups(ev, game, 'dept')).toHaveLength(2);
    await expect(groups(ev, game, 'name')).rejects.toThrow(/bad_option/);
    expect(await groups(await makeEvent(1), game, 'dept')).toEqual([]);
  });

  it('換舞台的排行：確認過主控才轉給房間；格式不對的不轉；房間的回應照樣說清楚', async () => {
    const ev = await makeEvent(1);
    const game = await play(ev, [[[900, 100]]], { end: false });
    for (const by of ['table', 'dept', 'person', null]) expect((await live(ev.id, 'quiz/show', { game, by, epoch: 0 })).status).toBe(200);
    expect(quizzes.shows.map((s) => s.by)).toEqual(['table', 'dept', 'person', null]);
    for (const bad of [{ by: 'name' }, { by: undefined }, { epoch: 'x' }]) expect((await live(ev.id, 'quiz/show', { game, by: 'table', epoch: 0, ...bad })).status).toBe(400);
    expect((await live(ev.id, 'quiz/show', { game: 'x', by: 'table', epoch: 0 })).status).toBe(404);
    expect(code(await live(ev.id, 'quiz/show', { game, by: 'table', epoch: 2 }))).toEqual([409, 'control_lost']);
    for (const [error, status, want] of [['bad_state', 409, 'quiz_state'], ['table_clash', 409, 'table_clash'], ['draw_pending', 409, 'draw_pending'], ['no_game', 404, 'quiz_not_found'], ['control_lost', 409, 'control_lost']] as const) {
      quizRoom.reply = { ok: false, error };
      expect(code(await live(ev.id, 'quiz/show', { game, by: 'table', epoch: 0 }))).toEqual([status, want]);
    }
    quizRoom.down = true;
    expect((await live(ev.id, 'quiz/show', { game, by: 'table', epoch: 0 })).status).toBe(503);
    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    quizRoom.down = false;
    expect(code(await live(ev.id, 'quiz/show', { game, by: 'table', epoch: 0 }))).toEqual([409, 'event_closed']);
    expect(quizzes.shows).toHaveLength(9);
  });

  it('這次新增的函式：外部角色叫不動；沒有直接開放給應用程式的只能從別的函式裡用', async () => {
    const rows = await admin<{ name: string; anon: boolean; auth: boolean; app: boolean; definer: boolean; config: string[] | null }>(
      `select p.proname as name, has_function_privilege('anon', p.oid, 'execute') as anon, has_function_privilege('authenticated', p.oid, 'execute') as auth,
         has_function_privilege('fafa_app', p.oid, 'execute') as app, p.prosecdef as definer, p.proconfig as config
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'app' and p.proname in ('quiz_ranks', 'live_quiz_ranks', 'award_quiz', 'quiz_groups', 'table_team_name', 'live_quiz_board') order by 1`);
    expect(rows.map((r) => [r.name, r.anon, r.auth, r.app])).toEqual([
      ['award_quiz', false, false, true], ['live_quiz_board', false, false, true], ['live_quiz_ranks', false, false, true],
      ['quiz_groups', false, false, true], ['quiz_ranks', false, false, false], ['table_team_name', false, false, false],
    ]);
    for (const r of rows) {
      expect(r.config?.join(), r.name).toContain('search_path=public, pg_temp');
      if (r.name !== 'table_team_name') expect(r.definer, r.name).toBe(true);
    }
  });
});
