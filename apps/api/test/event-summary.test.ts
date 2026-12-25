import { beforeAll, describe, expect, it } from 'vitest';
import { secretFromString, signRoomToken, type EventSummary } from '@fafa/core';
import { call, holdControl, TEST_DEVICE } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// 活動成果與抽獎說明：數字和報到看板、得獎清冊一樣；沒有姓名；揭曉前不給任何和得獎者有關的數字；
// 名單刪除後不能變成 0；抽獎序號是這一場的第幾次；得獎來源的標示。需要本機 Supabase。

const admin = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const SECRET = secretFromString('test-room-secret-test-room-secret');
let owner: TestUser;
let orgId: string;
const api = (method: string, path: string, body?: unknown, user = owner) => call(method, path, { user, org: orgId, body });

beforeAll(async () => {
  owner = await createUser('summary');
  orgId = (await asApp({ userId: owner.id }, async (c) => (await c.query('select app.create_org($1) as id', ['成果測試公司'])).rows[0] as { id: string })).id;
}, 60_000);

const DATE = '2027-01-22';
const DEPTS = ['業務部', '研發部', null];
async function makeEvent(n: number): Promise<{ id: string; ids: string[] }> {
  const id = ((await api('POST', '/api/events', { name: '成果測試', date: DATE })).json.event as { id: string }).id;
  await holdControl(id);
  await admin('update events set activated_at = now(), attendee_limit = 5000 where id = $1', [id]);
  const rows = await admin<{ id: string }>(
    `select app.attendee_insert($1, $2, r, 'manual', $3, null) as id from jsonb_array_elements($4::jsonb) with ordinality as x(r, n) order by n`,
    [orgId, id, owner.id, JSON.stringify(Array.from({ length: n }, (_, i) => ({ name: `成果同仁${i + 1}號`, employee_no: `SUM${i + 1}X`, department: DEPTS[i % 3] })))]);
  expect((await api('POST', `/api/events/${id}/open-checkin`)).status).toBe(200);
  return { id, ids: rows.map((r) => r.id) };
}
/** 指定時間的報到紀錄（kind 也可以是取消） */
const checkin = (event: string, who: string[], at: string, kind = 'checkin') => admin(
  `insert into checkin_events (id, org_id, event_id, attendee_id, kind, method, source, occurred_at)
   select gen_random_uuid(), $1, $2, a, $4, 'search', 'online', $5 from unnest($3::uuid[]) a`, [orgId, event, who, kind, at]);

async function live(eventId: string, path: string, body: unknown = {}, role: 'console' | 'stage' = 'console') {
  const x = Math.floor(Date.now() / 1000) + 600;
  const tk = await signRoomToken(SECRET, { e: eventId, r: role, u: owner.id, i: x - 600, x, d: TEST_DEVICE });
  const r = await call('POST', `/api/live/${eventId}/${path}`, { body, headers: { authorization: `Room ${tk}` } });
  expect(r.status, `${path} ${r.text}`).toBeLessThan(300);
  return r.json;
}
const addPrize = async (eventId: string, name: string, quantity: number, perDraw: number, rules: Record<string, unknown> = {}): Promise<string> => {
  const r = await api('POST', `/api/events/${eventId}/prizes`, { name, quantity, perDraw, animation: 'slot', rules });
  expect(r.status, r.text).toBe(200);
  return r.json.id as string;
};
async function start(eventId: string, prize: string, redraw = false): Promise<string> {
  const sel = await live(eventId, 'draw/select', { prize, redraw });
  const s = await live(eventId, 'draw/start', { prize, epoch: 0, request: crypto.randomUUID(), version: sel.version, count: (sel.view as { count: number }).count, redraw });
  return (s.view as { id: string }).id;
}
const reveal = async (eventId: string, draw: string) => ((await live(eventId, 'draw/reveal', { draw, epoch: 0 })).view as { winners: { id: string }[] }).winners.map((w) => w.id);
const summary = async (eventId: string): Promise<EventSummary> => {
  const r = await api('GET', `/api/events/${eventId}/summary`);
  expect(r.status, r.text).toBe(200);
  // 不論活動走到哪裡，都不能有姓名與員工編號；揭曉前任何回應都不能有 winners 欄位
  expect(r.text).not.toMatch(/成果同仁|SUM\d+X|"winners"/);
  return r.json as unknown as EventSummary;
};
const claim = (winner: string, kind = 'claim') => admin(
  `insert into prize_claims (id, winner_id, org_id, event_id, kind, method, source, occurred_at) select gen_random_uuid(), w.id, w.org_id, w.event_id, $2, 'search', 'online', now() from winners w where w.id = $1`, [winner, kind]);
/** 稽核匯出的「紀錄、抽獎序號、獎項」 */
const audit = async (eventId: string) => (await api('GET', `/api/events/${eventId}/draws/export`)).text.replace(/^\uFEFF/, '').trim().split('\r\n').slice(1).map((l) => l.split(',').slice(1, 4));

describe('報到的統計', () => {
  it('還沒有名單、還沒有人報到：尖峰是空的，不是硬湊一個時間', async () => {
    const id = ((await api('POST', '/api/events', { name: '空的', date: DATE })).json.event as { id: string }).id;
    expect(await summary(id)).toMatchObject({
      name: '空的', date: DATE, status: 'draft', rehearsal: false, purgedAt: null, reconcile: 0,
      checkin: { total: 0, checkedIn: 0, walkIns: 0, departments: [], peak: null }, prizes: { prizes: 0, awarded: 0, claimed: 0, tracked: false }, draws: [], quiz: { players: 0, games: [] },
    });
  });

  it('人數與各部門和報到看板一樣；現場新增算在內；取消的不算；尖峰是最多人的那 15 分鐘', async () => {
    const ev = await makeEvent(11);
    await admin(`select app.attendee_insert($1, $2, '{"name":"成果同仁現場"}'::jsonb, 'walk_in', $3, null)`, [orgId, ev.id, owner.id]);
    await checkin(ev.id, ev.ids.slice(0, 2), '2027-01-22T18:05:00+08:00');
    await checkin(ev.id, ev.ids.slice(2, 6), '2027-01-22T18:29:59+08:00');
    await checkin(ev.id, ev.ids.slice(6, 9), '2027-01-22T18:30:00+08:00');
    // 取消後沒有再報到的不算；取消後又報到的，算後面那一次的時間
    await checkin(ev.id, ev.ids.slice(2, 3), '2027-01-22T18:40:00+08:00', 'cancel');
    await checkin(ev.id, ev.ids.slice(0, 1), '2027-01-22T18:41:00+08:00', 'cancel');
    await checkin(ev.id, ev.ids.slice(0, 1), '2027-01-22T18:42:00+08:00');
    const s = await summary(ev.id);
    const board = (await api('POST', `/api/events/${ev.id}/checkin/board`, {})).json as { total: number; checkedIn: number; departments: unknown[] };
    expect(s.checkin).toMatchObject({ total: 12, checkedIn: 8, walkIns: 1 });
    expect({ total: s.checkin!.total, checkedIn: s.checkin!.checkedIn, departments: s.checkin!.departments }).toEqual({ total: board.total, checkedIn: board.checkedIn, departments: board.departments });
    // 18:15 起 3 位（4 位裡取消 1 位）；18:30 起 4 位（18:30 的 3 位，加上 18:42 重新報到的那一位）
    expect(new Date(s.checkin!.peak!.at).toISOString()).toBe('2027-01-22T10:30:00.000Z');
    expect(s.checkin!.peak!.n).toBe(4);
  });
});

describe('得獎與抽獎的經過', () => {
  it('取消、作廢、重抽、加碼、指定、離線都列出來；得獎與領取的數字和得獎清冊一樣；揭曉前沒有得獎者的任何數字', async () => {
    const ev = await makeEvent(12);
    await checkin(ev.id, ev.ids.slice(0, 10), '2027-01-22T18:05:00+08:00');
    const first = await addPrize(ev.id, '頭獎', 3, 3);
    // 只有沒報到的那兩位抽得到（到不到場都可以抽）
    await admin("update attendees set tags = array['沒到'] where id = any($1::uuid[])", [ev.ids.slice(10)]);
    const absent = await addPrize(ev.id, '不在場獎', 2, 2, { requireCheckedIn: false, tags: ['沒到'] });

    const cancelled = await start(ev.id, first);
    const pending = await summary(ev.id);
    expect(pending.draws).toHaveLength(1);
    expect(pending.draws[0]).toMatchObject({ n: 1, state: 'pending', prize: '頭獎', count: 3, pool: 10, absent: null, gone: null, voids: {} });
    expect(pending.prizes).toMatchObject({ prizes: 0, awarded: 0 });
    await live(ev.id, 'draw/cancel', { draw: cancelled, epoch: 0, reason: 'host' });
    const won = await reveal(ev.id, await start(ev.id, first));
    await live(ev.id, 'draw/void', { winner: won[0], epoch: 0, reason: 'absent', returnToPool: false });
    await reveal(ev.id, await start(ev.id, first, true));
    await reveal(ev.id, await start(ev.id, absent));
    const bonus = await live(ev.id, 'draw/bonus', { epoch: 0, request: crypto.randomUUID(), name: '加碼紅包', quantity: 1, provider: null, repeat: true });
    await reveal(ev.id, await start(ev.id, (bonus.view as { prize: { id: string } }).prize.id));
    await live(ev.id, 'award/assign', { epoch: 0, request: crypto.randomUUID(), name: '年度貢獻獎', provider: null, attendee: ev.ids[0] });
    const s = await summary(ev.id);
    expect(s.draws.map((d) => [d.n, d.prize, d.type, d.round, d.redraw, d.state, d.cancelReason, d.count, d.voids, d.absent])).toEqual([
      [1, '頭獎', 'normal', 1, false, 'cancelled', 'host', 3, {}, null],
      [2, '頭獎', 'normal', 2, false, 'revealed', null, 3, { absent: 1 }, 0],
      [3, '頭獎', 'normal', 3, true, 'revealed', null, 1, {}, 0],
      [4, '不在場獎', 'normal', 1, false, 'revealed', null, 2, {}, 2],
      [5, '加碼紅包', 'bonus', 1, false, 'revealed', null, 1, {}, 0],
      [6, '年度貢獻獎', 'assigned', 1, false, 'revealed', null, 1, {}, 0],
    ]);
    expect(s.draws[3]!.rules).toMatchObject({ requireCheckedIn: false, tags: ['沒到'] });

    // 沒有核銷過任何一筆：tracked 是 false，畫面才不會寫成領獎率 0%
    expect(s.prizes).toEqual({ prizes: 4, awarded: 7, assigned: 1, contest: 0, claimed: 0, tracked: false });
    await claim(won[1]!);
    await claim(won[2]!);
    await claim(won[2]!, 'cancel');
    const after = await summary(ev.id);
    const list = (await api('GET', `/api/events/${ev.id}/winners`)).json.rows as { state: string }[];
    expect(after.prizes).toMatchObject({ awarded: list.filter((w) => w.state !== 'void').length, claimed: list.filter((w) => w.state === 'claimed').length, tracked: true });
    expect(after.prizes.claimed).toBe(1);
    // 稽核匯出的序號和這裡是同一個
    const numbers = new Map((await audit(ev.id)).filter((r) => r[0] === '抽獎').map((r) => [Number(r[1]), r[2]]));
    expect([...numbers]).toEqual(after.draws.map((d) => [d.n, d.prize]));

    // 得獎之後從名單移除：查不到有沒有報到，要另外算，不能說他沒報到
    await admin('delete from attendees where id = $1', [ev.ids[10]]);
    expect((await summary(ev.id)).draws[3]).toMatchObject({ absent: 1, gone: 1 });
  });

  it('獎池另外的規則照實標：和真正的獎池一致，沒用到的不標', async () => {
    const ev = await makeEvent(6);
    await checkin(ev.id, ev.ids, '2027-01-22T18:05:00+08:00');
    const basis = async () => (await summary(ev.id)).draws.map((d) => d.basis);
    const eligible = async (prize: string) => (await admin<{ n: number }>('select count(*)::int as n from app.prize_pool($1, (select rules from prizes where id = $2), $2)', [ev.id, prize]))[0]!.n;
    const none = { assigned: false, contest: false, returned: false, kept: false, barred: false, mistake: false };
    const assign = async (name: string, who: string) => live(ev.id, 'award/assign', { epoch: 0, request: crypto.randomUUID(), name, provider: null, attendee: who });
    const voidOne = (winner: string, reason: string, returnToPool: boolean) => live(ev.id, 'draw/void', { winner, epoch: 0, reason, returnToPool });
    const [a, b] = [await addPrize(ev.id, '甲獎', 6, 1), await addPrize(ev.id, '乙獎', 6, 1)];

    // 指定頒獎不占資格：6 個人都還在獎池裡
    await assign('貢獻獎', ev.ids[0]!);
    expect(await eligible(a)).toBe(6);
    const [w1] = await reveal(ev.id, await start(ev.id, a));
    expect(await basis()).toEqual([null, { ...none, assigned: true }]);

    // 作廢又放回：別的獎項抽得到他，同一個獎項不行
    await voidOne(w1!, 'absent', true);
    const before = [await eligible(a), await eligible(b)];
    expect(before[1]! - before[0]!).toBe(1);
    await reveal(ev.id, await start(ev.id, a, true));
    const [w2] = await reveal(ev.id, await start(ev.id, b));
    expect((await basis()).slice(2)).toEqual([{ ...none, assigned: true, barred: true }, { ...none, assigned: true, returned: true }]);

    // 操作錯誤又放回：同一個獎項也抽得到
    const mid = await eligible(b);
    await voidOne(w2!, 'mistake', true);
    expect(await eligible(b)).toBe(mid + 1);
    const [w3] = await reveal(ev.id, await start(ev.id, b, true));
    expect((await basis())[4]).toEqual({ ...none, assigned: true, returned: true, mistake: true });

    // 沒放回：當作中過獎
    await voidOne(w3!, 'declined', false);
    await reveal(ev.id, await start(ev.id, a));
    expect((await basis())[5]).toMatchObject({ kept: true, barred: true, mistake: false });

    // 可以重複中獎的獎項沒有「中過獎」這回事，頒獎、別的獎項作廢都影響不到
    await reveal(ev.id, await start(ev.id, await addPrize(ev.id, '可重複獎', 1, 1, { excludeWinners: false })));
    expect((await basis())[6]).toEqual(none);
  });

  it('與資格不符、主辦決定保留的得獎者：那一輪有幾位；還沒決定、已作廢的不算，超出名額的另外算', async () => {
    const ev = await makeEvent(5);
    await checkin(ev.id, ev.ids, '2027-01-22T18:05:00+08:00');
    const won = await reveal(ev.id, await start(ev.id, await addPrize(ev.id, '離線獎', 5, 5)));
    const item = (kind: string, winner: string, status: string) => admin(
      `insert into reconcile_items (org_id, event_id, kind, key, winner_id, draw_id, status) select org_id, event_id, $2, $1::text, id, draw_id, $3 from winners where id = $1::uuid`, [winner, kind, status]);
    await item('offline_check', won[0]!, 'kept');
    await item('double_win', won[0]!, 'kept');
    await item('double_win', won[1]!, 'kept');
    await item('offline_check', won[2]!, 'open');
    await item('over_quota', won[3]!, 'kept');
    await item('offline_check', won[4]!, 'kept');
    await live(ev.id, 'draw/void', { winner: won[4]!, epoch: 0, reason: 'mistake', returnToPool: false });
    expect(await summary(ev.id)).toMatchObject({ reconcile: 1, draws: [{ accepted: 2, over: 1 }] });
  });

  it('離線抽的與「名單上的人都算已到」照實標', async () => {
    const ev = await makeEvent(3);
    const prize = await addPrize(ev.id, '離線獎', 1, 1);
    await admin(`insert into draws (org_id, event_id, prize_id, round, request_id, count, pool_size, pool_hash, rules, rng, source, device, control_epoch)
      select $1, $2, $3, 1, gen_random_uuid(), 1, 3, repeat('a', 64), jsonb_build_object('prize', jsonb_build_object('name', '離線獎'), 'rules', p.rules, 'attendance', 'all'), 'webcrypto', 'offline', 'c-1', 0 from prizes p where p.id = $3`, [orgId, ev.id, prize]);
    expect((await summary(ev.id)).draws[0]).toMatchObject({ offline: true, attendance: 'all', state: 'pending' });
  });
});

describe('抽獎序號', () => {
  it('每一場從 1 開始、照開始時間、不跳號，看不出別場抽了幾次；欄位順序不變', async () => {
    const [x, y] = [await makeEvent(6), await makeEvent(6)];
    for (const ev of [x, y]) await checkin(ev.id, ev.ids, '2027-01-22T18:05:00+08:00');
    const [px, py] = [await addPrize(x.id, '甲場獎', 3, 1), await addPrize(y.id, '乙場獎', 3, 1)];
    for (let i = 0; i < 3; i++) { await reveal(x.id, await start(x.id, px)); await reveal(y.id, await start(y.id, py)); }
    for (const id of [x.id, y.id]) expect((await audit(id)).filter((r) => r[0] === '抽獎').map((r) => r[1])).toEqual(['1', '2', '3']);
    // 同一輪的揭曉和抽獎是同一個號碼
    expect((await audit(y.id)).map((r) => [r[0], r[1]])).toEqual([['抽獎', '1'], ['揭曉', '1'], ['抽獎', '2'], ['揭曉', '2'], ['抽獎', '3'], ['揭曉', '3']]);
    // 回線才補傳的離線抽獎：照當時開始的時間排，不是照上傳的先後
    await admin(`insert into draws (org_id, event_id, prize_id, round, request_id, count, pool_size, pool_hash, rules, rng, source, device, control_epoch, started_at)
      select org_id, event_id, prize_id, 9, gen_random_uuid(), 1, 6, pool_hash, rules, rng, 'offline', 'c-1', 0, started_at - interval '1 hour' from draws where event_id = $1 order by seq limit 1`, [y.id]);
    expect((await summary(y.id)).draws.map((d) => [d.n, d.round])).toEqual([[1, 9], [2, 1], [3, 2], [4, 3]]);
  });
});

describe('問答的統計', () => {
  const question = (text: string, points = 'standard') => ({ kind: 'single', text, options: ['1', '2'], answer: 0, limit: 10, points });
  it('參與人數照人算；作廢與不計分的題目不算答對率；名單刪除之後不寫成 0', async () => {
    const ev = await makeEvent(5);
    await checkin(ev.id, ev.ids, '2027-01-22T18:05:00+08:00');
    const prize = await addPrize(ev.id, '頭獎', 1, 1);
    const [w] = await reveal(ev.id, await start(ev.id, prize));
    await claim(w!);
    const game = async (name: string, answers: [number, number, boolean][], voided: number[] = []) => {
      const qs = [question('一'), question('二'), question('三', 'none')];
      const [g] = await admin<{ id: string }>(`insert into quiz_games (org_id, event_id, quiz_name, mode, questions, request_id, control_epoch, status, ended_at, voided, top)
        values ($1, $2, $3, 'solo', $4::jsonb, gen_random_uuid(), 0, 'ended', now(), $5, 5) returning id`, [orgId, ev.id, name, JSON.stringify(qs), voided]);
      for (const [who, idx, ok] of answers) {
        await admin(`insert into quiz_answers (game_id, org_id, event_id, idx, attendee_id, choice, time_ms, reported_ms, observed_ms, correct, points) values ($1, $2, $3, $4, $5, 0, 100, 100, 100, $6, 0)`, [g!.id, orgId, ev.id, idx, ev.ids[who], ok]);
      }
    };
    await game('第一場', [[0, 0, true], [1, 0, false], [0, 1, true], [0, 2, false]]);
    await game('第二場', [[0, 0, true], [2, 0, true], [2, 1, false]], [1]);
    const s = await summary(ev.id);
    expect(s.quiz).toEqual({ players: 3, games: [
      { name: '第一場', mode: 'solo', running: false, questions: 3, teams: null, players: 2, answers: 3, correct: 2 },
      { name: '第二場', mode: 'solo', running: false, questions: 3, teams: null, players: 2, answers: 2, correct: 2 },
    ] });
    // 和後台問答場次的參加人數一樣
    const games = (await api('GET', `/api/events/${ev.id}/quiz-games`)).json.games as { name: string; players: number }[];
    expect(Object.fromEntries(games.map((g) => [g.name, g.players]))).toEqual({ 第一場: 2, 第二場: 2 });

    await admin("select app.purge_event($1, 'event_data', null)", [ev.id]);
    await admin("select app.purge_winners($1, 'winners', null)", [ev.id]);
    const gone = await summary(ev.id);
    expect(gone.purgedAt).toEqual(expect.any(String));
    expect(gone.checkin).toBeNull();
    expect(gone.quiz).toMatchObject({ players: null, games: [{ name: '第一場', players: null, answers: null, correct: null }, { name: '第二場', players: null }] });
    // 抽獎與領獎的紀錄照保留規則還在
    expect(gone.prizes).toEqual({ prizes: 1, awarded: 1, assigned: 0, contest: 0, claimed: 1, tracked: true });
    expect(gone.draws).toMatchObject([{ n: 1, prize: '頭獎', count: 1, pool: 5, absent: null, gone: null }]);
  });
});

describe('誰看得到', () => {
  it('沒登入、別家公司、離開組織的人都看不到；一般成員和名單一樣看得到', async () => {
    const ev = await makeEvent(2);
    const path = `/api/events/${ev.id}/summary`;
    expect((await call('GET', path)).status).toBe(401);
    const other = await createUser('summary-other');
    const otherOrg = (await asApp({ userId: other.id }, async (c) => (await c.query('select app.create_org($1) as id', ['別家'])).rows[0] as { id: string })).id;
    expect((await call('GET', path, { user: other, org: otherOrg })).status).toBe(404);
    expect((await call('GET', path, { user: other, org: orgId })).status).toBe(403);
    expect((await api('GET', '/api/events/not-a-uuid/summary')).status).toBe(404);
    const member = await createUser('summary-member');
    await admin("insert into org_members (org_id, user_id, role) values ($1, $2, 'member')", [orgId, member.id]);
    const seen = await api('GET', path, undefined, member);
    expect([seen.status, (await api('GET', `/api/events/${ev.id}`, undefined, member)).status]).toEqual([200, 200]);
    expect(seen.headers.get('cache-control')).toContain('no-store');
    await admin('delete from org_members where org_id = $1 and user_id = $2', [orgId, member.id]);
    expect((await api('GET', path, undefined, member)).status).toBe(403);
  });
  it('資料庫函式自己也檢查組織；公開角色不能呼叫', async () => {
    const ev = await makeEvent(1);
    const other = await createUser('summary-db');
    const get = (ctx: { userId?: string; orgId?: string }) => asApp(ctx, async (c) => (await c.query('select app.event_summary($1) as v', [ev.id])).rows[0].v as unknown);
    expect(await get({})).toBeNull();
    expect(await get({ userId: other.id, orgId })).toBeNull();
    expect(await get({ userId: owner.id, orgId })).toMatchObject({ name: '成果測試' });
    await expect(asApp({ userId: owner.id, orgId }, (c) => c.query('select * from app.draw_numbers($1)', [ev.id]))).rejects.toThrow(/permission denied/);
  });
});

describe('得獎來源（手機、舞台得獎者總覽）', () => {
  it('加碼、指定頒獎、問答頒獎帶 kind；一般抽獎不帶', async () => {
    const ev = await makeEvent(4);
    await checkin(ev.id, ev.ids, '2027-01-22T18:05:00+08:00');
    await reveal(ev.id, await start(ev.id, await addPrize(ev.id, '一般獎', 4, 4, { excludeWinners: false })));
    const bonus = await live(ev.id, 'draw/bonus', { epoch: 0, request: crypto.randomUUID(), name: '加碼紅包', quantity: 4, provider: null, repeat: true });
    const bonusId = (bonus.view as { prize: { id: string } }).prize.id;
    await admin('update prizes set per_draw = 4 where id = $1', [bonusId]);
    await reveal(ev.id, await start(ev.id, bonusId));
    await live(ev.id, 'award/assign', { epoch: 0, request: crypto.randomUUID(), name: '貢獻獎', provider: null, attendee: ev.ids[0] });
    await live(ev.id, 'award/assign', { epoch: 0, request: crypto.randomUUID(), name: '知識王', provider: null, attendee: ev.ids[0] });
    await admin("update prizes set kind = 'contest' where event_id = $1 and name = '知識王'", [ev.id]);
    const x = Math.floor(Date.now() / 1000) + 600;
    const mine = (await call('POST', '/api/a/prizes', { headers: { authorization: `Room ${await signRoomToken(SECRET, { e: ev.id, r: 'attendee', a: ev.ids[0]!, v: 1, s: 0, x })}` } })).json.prizes as { prize: string; kind?: string }[];
    const want = [['一般獎', undefined], ['加碼紅包', 'bonus'], ['知識王', 'contest'], ['貢獻獎', 'assigned']];
    const sorted = (list: { prize: string; kind?: string }[]) => list.map((p) => [p.prize, p.kind]).sort((a, b) => want.findIndex((w) => w[0] === a[0]) - want.findIndex((w) => w[0] === b[0]));
    expect(sorted(mine)).toEqual(want);
    expect(mine.find((p) => p.prize === '一般獎')).not.toHaveProperty('kind');
    const board = await live(ev.id, 'stage/board', {}, 'stage') as unknown as { winners: { prize: string; kind?: string }[] };
    expect(sorted(board.winners)).toEqual(want);
  });
});
