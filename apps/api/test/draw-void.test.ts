import { beforeAll, describe, expect, it } from 'vitest';
import { secretFromString, signRoomToken } from '@fafa/core';
import { call, holdControl, TEST_DEVICE, staged } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// T09 作廢與重抽、整輪取消、現場加碼、指定頒獎（AC-DRW-05、06、07）。需要本機 Supabase。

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
  owner = await createUser('void');
  const { id } = await one<{ id: string }>({ userId: owner.id }, 'select app.create_org($1) as id', ['作廢測試公司']);
  ctx = { userId: owner.id, orgId: id };
  const user = await createUser('void-other');
  const o = await one<{ id: string }>({ userId: user.id }, 'select app.create_org($1) as id', ['別家公司']);
  other = { user, orgId: o.id };
}, 60_000);

const people = (n: number, prefix = '同仁') =>
  Array.from({ length: n }, (_, i) => ({ name: `${prefix}${String(i + 1).padStart(3, '0')}`, employee_no: `V${String(i + 1).padStart(4, '0')}`, department: `部門${(i % 3) + 1}` }));

async function makeEvent(n: number, checkIn = true, open = true) {
  const res = await api('POST', '/api/events', { name: '作廢測試', date: '2027-01-22' });
  const ev = res.json.event as { id: string };
  await holdControl(ev.id);
  await admin('update events set activated_at = now(), attendee_limit = 5000 where id = $1', [ev.id]);
  const rows = await admin<{ id: string }>(
    `select app.attendee_insert($1, $2, r, 'manual', $3, null) as id from jsonb_array_elements($4::jsonb) with ordinality as x(r, n) order by n`,
    [ctx.orgId, ev.id, owner.id, JSON.stringify(people(n))]);
  const ids = rows.map((r) => r.id);
  if (open) expect((await api('POST', `/api/events/${ev.id}/open-checkin`)).status).toBe(200);
  if (checkIn && open) await admin("select app.checkin_record($1, a, gen_random_uuid(), 'search', null, false) from unnest($2::uuid[]) a", [ev.id, ids]);
  return { id: ev.id, ids };
}
async function token(eventId: string, role: 'console' | 'stage' = 'console', userId = owner.id): Promise<string> {
  const x = Math.floor(Date.now() / 1000) + 600;
  return signRoomToken(SECRET, { e: eventId, r: role, u: userId, i: x - 600, x, d: TEST_DEVICE });
}
const post = async (eventId: string, path: string, body: unknown = {}, tk?: string) =>
  call('POST', `/api/live/${eventId}/${path}`, { body, headers: { authorization: `Room ${tk ?? (await token(eventId))}` } });
const live = (eventId: string, path: string, body: unknown = {}, tk?: string) => post(eventId, `draw/${path}`, body, tk);

async function addPrize(eventId: string, p: Record<string, unknown> = {}): Promise<string> {
  const res = await api('POST', `/api/events/${eventId}/prizes`, { name: '頭獎', quantity: 1, perDraw: 1, animation: 'slot', ...p });
  expect(res.status, res.text).toBe(200);
  return res.json.id as string;
}
type Winner = { id: string; n: string; d: string; v?: boolean };
type View = { phase: string; id: string; seq: number; count: number; round: number; redraw?: boolean; eligible?: number;
  prize: { id: string; left: number; name: string; kind: string; provider: string | null }; winners?: Winner[] };
const viewOf = (res: { json: Record<string, unknown> }) => res.json.view as View;
/** 和控台一樣：先選（拿到版本與這一輪抽幾位）再開始。 */
async function start(eventId: string, prize: string, redraw = false) {
  const sel = await live(eventId, 'select', { prize, redraw });
  if (sel.status !== 200) return sel;
  return live(eventId, 'start', { prize, epoch: 0, request: uuid(), version: sel.json.version, count: viewOf(sel).count, redraw });
}
/** 抽一輪並揭曉，回傳揭曉後的畫面。 */
async function round(eventId: string, prize: string, redraw = false): Promise<View> {
  const s = await start(eventId, prize, redraw);
  expect(s.status, s.text).toBe(200);
  const r = await live(eventId, 'reveal', { draw: viewOf(s).id, epoch: 0 });
  expect(r.status, r.text).toBe(200);
  return viewOf(r);
}
const voidWinner = (eventId: string, winner: string, extra: Record<string, unknown> = {}) =>
  live(eventId, 'void', { winner, epoch: 0, reason: 'absent', returnToPool: false, ...extra });
const attendeeOf = async (winner: string) => (await admin<{ attendee_id: string }>('select attendee_id from winners where id = $1', [winner]))[0]!.attendee_id;
const count = async (sql: string, params: unknown[]) => Number((await admin<{ n: string }>(`select count(*) as n from ${sql}`, params))[0]!.n);

describe('作廢：只限已經揭曉的得獎者（AC-DRW-05）', () => {
  it('揭曉後作廢：原本的得獎紀錄留著、多一筆作廢紀錄與稽核紀錄；畫面上標示作廢；重送不會多寫', async () => {
    const ev = await makeEvent(6);
    const prize = await addPrize(ev.id, { quantity: 3, perDraw: 3 });
    const shown = await round(ev.id, prize);
    expect(shown.winners).toHaveLength(3);
    const target = shown.winners![1]!;
    const before = await admin('select id, attendee_id, position, name, employee_no, department from winners where draw_id = $1 order by position', [shown.id]);

    staged.length = 0;
    const res = await voidWinner(ev.id, target.id, { reason: 'declined', returnToPool: true });
    expect(res.status, res.text).toBe(200);
    expect(viewOf(res).winners!.map((w) => [w.id, w.v])).toEqual(shown.winners!.map((w) => [w.id, w.id === target.id]));
    expect(res.json.vacant).toBe(1);
    // 舞台收到同一輪、標了作廢的名單
    expect((staged.at(-1)!.view as View).winners!.find((w) => w.id === target.id)!.v).toBe(true);
    // 原紀錄一個字都沒變
    expect(await admin('select id, attendee_id, position, name, employee_no, department from winners where draw_id = $1 order by position', [shown.id])).toEqual(before);
    const acts = await admin<{ action: string; reason: string; return_to_pool: boolean; actor_user_id: string }>(
      'select action, reason, return_to_pool, actor_user_id from winner_actions where winner_id = $1', [target.id]);
    expect(acts).toEqual([{ action: 'void', reason: 'declined', return_to_pool: true, actor_user_id: owner.id }]);
    expect(await count("audit_log where event_id = $1 and action = 'winner.void' and detail->>'winner' = $2", [ev.id, target.id])).toBe(1);

    // 重送（網路重試）：一樣成功，不會多一筆，原因也不會被第二次的蓋掉
    const again = await voidWinner(ev.id, target.id, { reason: 'mistake', returnToPool: false });
    expect(again.status).toBe(200);
    expect(await admin('select reason, return_to_pool from winner_actions where winner_id = $1', [target.id])).toEqual([{ reason: 'declined', return_to_pool: true }]);
    // 控台查這個獎項的得獎者：看得到那一輪與作廢標記
    const list = await live(ev.id, 'winners', { prize });
    expect((list.json.rounds as View[]).map((r) => r.winners!.filter((w) => w.v).map((w) => w.id))).toEqual([[target.id]]);
  });

  it('還沒揭曉的得獎者不能作廢（連編號存不存在都看不出來）；整輪取消之後也不行；控台查不到還沒揭曉的那一輪', async () => {
    const ev = await makeEvent(5);
    const prize = await addPrize(ev.id, { quantity: 4, perDraw: 2 });
    const s = await start(ev.id, prize);
    expect(s.status, s.text).toBe(200);
    const hidden = await admin<{ id: string }>('select id from winners where draw_id = $1', [viewOf(s).id]);
    expect(hidden).toHaveLength(2);
    const unknown = await voidWinner(ev.id, uuid());
    for (const w of hidden) {
      const res = await voidWinner(ev.id, w.id);
      expect([res.status, res.json.code, res.text]).toEqual([unknown.status, unknown.json.code, unknown.text]);
      expect(res.status).toBe(404);
    }
    expect((await live(ev.id, 'winners', { prize })).json.rounds).toEqual([]);
    expect((await live(ev.id, 'cancel', { draw: viewOf(s).id, epoch: 0, reason: 'mistake' })).status).toBe(200);
    expect((await voidWinner(ev.id, hidden[0]!.id)).status).toBe(404);
    expect((await live(ev.id, 'winners', { prize })).json.rounds).toEqual([]);
    expect(await count('winner_actions where event_id = $1', [ev.id])).toBe(0);
  });

  it('內容不對、主控權不在手上、別場活動的得獎者、舞台與別家公司的憑證：都作廢不了', async () => {
    const ev = await makeEvent(4);
    const prize = await addPrize(ev.id);
    const w = (await round(ev.id, prize)).winners![0]!;
    for (const bad of [{ reason: 'because' }, { reason: null }, { returnToPool: 'yes' }, { returnToPool: null }, { epoch: 'x' }]) {
      expect((await voidWinner(ev.id, w.id, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await live(ev.id, 'void', { winner: 'abc', epoch: 0, reason: 'absent', returnToPool: false })).status).toBe(404);
    const lost = await voidWinner(ev.id, w.id, { epoch: 7 });
    expect([lost.status, lost.json.code]).toEqual([409, 'control_lost']);
    const ev2 = await makeEvent(2);
    expect((await voidWinner(ev2.id, w.id)).status).toBe(404);
    expect((await live(ev.id, 'void', { winner: w.id, epoch: 0, reason: 'absent', returnToPool: false }, await token(ev.id, 'stage'))).status).toBe(403);
    expect((await live(ev.id, 'void', { winner: w.id, epoch: 0, reason: 'absent', returnToPool: false }, await token(ev.id, 'console', other.user.id))).status).toBe(401);
    expect((await call('POST', `/api/live/${ev.id}/draw/void`, { body: { winner: w.id, epoch: 0, reason: 'absent', returnToPool: false } })).status).toBe(401);
    expect(await count('winner_actions where event_id = $1', [ev.id])).toBe(0);
  });

  it('作廢紀錄只增不改：連資料庫管理者直接下指令也改不了、刪不掉；應用程式的角色讀不到', async () => {
    const ev = await makeEvent(3);
    const prize = await addPrize(ev.id);
    const w = (await round(ev.id, prize)).winners![0]!;
    expect((await voidWinner(ev.id, w.id)).status).toBe(200);
    await expect(admin("update winner_actions set reason = 'mistake' where winner_id = $1", [w.id])).rejects.toThrow(/fafa:append_only|只增不改|append/i);
    await expect(admin('delete from winner_actions where winner_id = $1', [w.id])).rejects.toThrow(/fafa:append_only|只增不改|append/i);
    // 同一位得獎者不能有第二筆作廢
    await expect(admin(
      `insert into winner_actions (winner_id, org_id, event_id, action, reason, return_to_pool, control_epoch) values ($1, $2, $3, 'void', 'absent', false, 0)`,
      [w.id, ctx.orgId, ev.id])).rejects.toThrow(/winner_actions_one_void/);
    for (const sql of ['select * from winner_actions', `select app.winner_voided('${w.id}')`, `select app.prize_vacancies('${prize}')`, 'truncate winner_actions']) {
      await expect(one(ctx, sql), sql).rejects.toThrow(/permission denied|row-level security/);
    }
    // 沒有登入身分、直接呼叫函式：用憑證上的使用者確認成員身分，不是成員就不行
    await expect(one({}, 'select app.winner_void($1, $2, $3, 0, $4, false)', [ev.id, other.user.id, w.id, 'absent'])).rejects.toThrow(/fafa:not_member/);
  });

  it('10 個作廢同時送出：只會有一筆', async () => {
    const ev = await makeEvent(3);
    const prize = await addPrize(ev.id);
    const w = (await round(ev.id, prize)).winners![0]!;
    const all = await Promise.all(Array.from({ length: 10 }, (_, i) => voidWinner(ev.id, w.id, { reason: i % 2 ? 'absent' : 'mistake' })));
    expect(all.map((r) => r.status)).toEqual(Array(10).fill(200));
    expect(await count('winner_actions where winner_id = $1', [w.id])).toBe(1);
  });
});

describe('放回獎池與重抽（AC-DRW-05）', () => {
  it('作廢後缺額只能用重抽補：一般的一輪不會用到；重抽標明是重抽、記下補的是誰的缺額；補完就不能再重抽', async () => {
    const ev = await makeEvent(8);
    const prize = await addPrize(ev.id, { quantity: 3, perDraw: 3 });
    const first = await round(ev.id, prize);
    const [a, b] = [first.winners![0]!, first.winners![2]!];
    // 沒有缺額時不能重抽
    const none = await live(ev.id, 'select', { prize, redraw: true });
    expect([none.status, none.json.code]).toEqual([409, 'no_vacancy']);
    expect((await voidWinner(ev.id, a.id)).status).toBe(200);
    expect((await voidWinner(ev.id, b.id, { reason: 'ineligible' })).status).toBe(200);

    // 一般的一輪：名額都是作廢空出來的，請他用重抽
    const normal = await live(ev.id, 'select', { prize });
    expect(viewOf(normal).count).toBe(0);
    const forced = await live(ev.id, 'start', { prize, epoch: 0, request: uuid(), version: normal.json.version, count: 2 });
    expect([forced.status, forced.json.code]).toEqual([409, 'redraw_needed']);
    expect(await count('draws where prize_id = $1', [prize])).toBe(1);

    const sel = await live(ev.id, 'select', { prize, redraw: true });
    expect([viewOf(sel).phase, viewOf(sel).count, viewOf(sel).redraw, viewOf(sel).eligible]).toEqual(['ready', 2, true, 5]);
    const s = await live(ev.id, 'start', { prize, epoch: 0, request: uuid(), version: sel.json.version, count: 2, redraw: true });
    expect(s.status, s.text).toBe(200);
    expect([viewOf(s).phase, viewOf(s).redraw, viewOf(s).count, viewOf(s).round]).toEqual(['spinning', true, 2, 2]);
    expect(s.text).not.toMatch(/winners/);
    const [draw] = await admin<{ kind: string; rules: { redrawFor: string[] }; count: number }>('select kind, rules, count from draws where id = $1', [viewOf(s).id]);
    expect(draw!.kind).toBe('redraw');
    expect(draw!.rules.redrawFor).toEqual([a.id, b.id]);
    const r = await live(ev.id, 'reveal', { draw: viewOf(s).id, epoch: 0 });
    expect([viewOf(r).redraw, viewOf(r).winners!.length]).toEqual([true, 2]);
    // 重抽出來的不是被作廢的那兩位，也不是原本還有效的那一位
    const firstIds = await Promise.all(first.winners!.map((w) => attendeeOf(w.id)));
    const newIds = await Promise.all(viewOf(r).winners!.map((w) => attendeeOf(w.id)));
    expect(newIds.filter((x) => firstIds.includes(x))).toEqual([]);
    expect(await count("audit_log where event_id = $1 and action = 'draw.redraw'", [ev.id])).toBe(1);

    const done = await live(ev.id, 'select', { prize, redraw: true });
    expect([done.status, done.json.code]).toEqual([409, 'no_vacancy']);
    const over = await live(ev.id, 'start', { prize, epoch: 0, request: uuid(), version: 1, count: 1, redraw: true });
    expect([over.status, over.json.code]).toEqual([409, 'no_vacancy']);
    // 後台的清單：已抽出 3 位（作廢的不算）
    const list = (await api('GET', `/api/events/${ev.id}/prizes`)).json.prizes as { id: string; drawn: number; rounds: number }[];
    expect(list.find((p) => p.id === prize)).toMatchObject({ drawn: 3, rounds: 2 });
  });

  it('不放回獎池：這個人之後不會再中任何獎；放回獎池：可以再中別的獎，但不會被同一個獎項重抽到', async () => {
    // 兩個人、頭獎一個：作廢不放回 → 重抽一定是另一位；之後別的獎沒有人可抽
    const ev = await makeEvent(2);
    const top = await addPrize(ev.id);
    const second = await addPrize(ev.id, { name: '二獎' });
    const w = (await round(ev.id, top)).winners![0]!;
    const gone = await attendeeOf(w.id);
    expect((await voidWinner(ev.id, w.id, { returnToPool: false })).status).toBe(200);
    const re = await round(ev.id, top, true);
    expect(await attendeeOf(re.winners![0]!.id)).not.toBe(gone);
    const empty = await start(ev.id, second);
    expect([empty.status, empty.json.code]).toEqual([409, 'pool_empty']);

    // 放回獎池：頭獎重抽一定是另一位（不會又抽到剛作廢的人），二獎則輪到被放回的那一位
    const ev2 = await makeEvent(2);
    const top2 = await addPrize(ev2.id);
    const second2 = await addPrize(ev2.id, { name: '二獎' });
    const w2 = (await round(ev2.id, top2)).winners![0]!;
    const back = await attendeeOf(w2.id);
    expect((await voidWinner(ev2.id, w2.id, { returnToPool: true })).status).toBe(200);
    const re2 = await round(ev2.id, top2, true);
    expect(await attendeeOf(re2.winners![0]!.id)).not.toBe(back);
    const next = await round(ev2.id, second2);
    expect(await attendeeOf(next.winners![0]!.id)).toBe(back);
  });

  it('可以重複中獎的獎項：被作廢、沒放回的人也不會被同一個獎項重抽到；只剩他一個時沒有人可以抽', async () => {
    const ev = await makeEvent(2);
    const prize = await addPrize(ev.id, { rules: { excludeWinners: false } });
    const w = (await round(ev.id, prize)).winners![0]!;
    const gone = await attendeeOf(w.id);
    expect((await voidWinner(ev.id, w.id)).status).toBe(200);
    const re = await round(ev.id, prize, true);
    expect(await attendeeOf(re.winners![0]!.id)).not.toBe(gone);
    // 再把重抽的那位也作廢：兩個人都被這個獎項作廢過
    expect((await voidWinner(ev.id, re.winners![0]!.id)).status).toBe(200);
    const none = await live(ev.id, 'select', { prize, redraw: true });
    expect([viewOf(none).count, viewOf(none).eligible]).toEqual([0, 0]);
    const s = await live(ev.id, 'start', { prize, epoch: 0, request: uuid(), version: none.json.version, count: 1, redraw: true });
    expect([s.status, s.json.code]).toEqual([409, 'pool_empty']);
  });

  it('名單重新匯入後（同一個人拿到新的編號）：被作廢、沒放回的人用員工編號認得出來，重抽不會抽到他', async () => {
    // 已報到的人刪不掉（報到紀錄連著），所以這只會發生在不要求報到的獎項
    const ev = await makeEvent(2, false);
    const prize = await addPrize(ev.id, { rules: { requireCheckedIn: false } });
    const w = (await round(ev.id, prize)).winners![0]!;
    const [row] = await admin<{ employee_no: string }>('select employee_no from winners where id = $1', [w.id]);
    expect((await voidWinner(ev.id, w.id)).status).toBe(200);
    // 重新匯入：同樣兩個人、同樣的員工編號（大小寫與空白不同），全部是新的編號
    await admin('delete from attendees where event_id = $1', [ev.id]);
    const rows = await admin<{ id: string }>(
      `select app.attendee_insert($1, $2, r, 'manual', $3, null) as id from jsonb_array_elements($4::jsonb) with ordinality as x(r, n) order by n`,
      [ctx.orgId, ev.id, owner.id, JSON.stringify(people(2).map((p) => ({ ...p, employee_no: ` ${p.employee_no.toLowerCase()} ` })))]);
    expect(rows.map((r) => r.id).some((id) => ev.ids.includes(id))).toBe(false);
    const sel = await live(ev.id, 'select', { prize, redraw: true });
    expect([viewOf(sel).eligible, viewOf(sel).count]).toEqual([1, 1]);
    const re = await round(ev.id, prize, true);
    const [got] = await admin<{ employee_no: string }>('select employee_no from winners where id = $1', [re.winners![0]!.id]);
    expect(got!.employee_no.trim().toUpperCase()).not.toBe(row!.employee_no);
  });

  it('原因是「操作錯誤」而且放回獎池：當成這次沒抽過，這個人對同一個獎項的資格完全恢復', async () => {
    const ev = await makeEvent(1);
    const prize = await addPrize(ev.id);
    const w = (await round(ev.id, prize)).winners![0]!;
    expect((await voidWinner(ev.id, w.id, { reason: 'mistake', returnToPool: true })).status).toBe(200);
    const re = await round(ev.id, prize, true);
    expect(await attendeeOf(re.winners![0]!.id)).toBe(ev.ids[0]);
    // 同樣是操作錯誤、但沒放回：就不會再被這個獎項抽到
    expect((await voidWinner(ev.id, re.winners![0]!.id, { reason: 'mistake', returnToPool: false })).status).toBe(200);
    const none = await live(ev.id, 'select', { prize, redraw: true });
    expect(viewOf(none).eligible).toBe(0);
  });

  it('20 個重抽同時送出：只有一個成立，補上的人數不超過缺額', async () => {
    const ev = await makeEvent(30);
    const prize = await addPrize(ev.id, { quantity: 5, perDraw: 5 });
    const first = await round(ev.id, prize);
    for (const w of first.winners!.slice(0, 2)) expect((await voidWinner(ev.id, w.id)).status).toBe(200);
    const sel = await live(ev.id, 'select', { prize, redraw: true });
    const all = await Promise.all(Array.from({ length: 20 }, () =>
      live(ev.id, 'start', { prize, epoch: 0, request: uuid(), version: sel.json.version, count: 2, redraw: true })));
    expect(all.filter((r) => r.status === 200)).toHaveLength(1);
    for (const r of all.filter((x) => x.status !== 200)) expect(['draw_pending', 'no_vacancy']).toContain(r.json.code);
    expect(await count("winners w join draws d on d.id = w.draw_id where d.prize_id = $1 and d.kind = 'redraw'", [prize])).toBe(2);
  });
});

describe('整輪取消：還沒揭曉的抽獎（AC-DRW-05）', () => {
  it('取消的回應與送給舞台的內容都不含名單；名額與人回到獎池；取消留在稽核紀錄；之後不能揭曉', async () => {
    const ev = await makeEvent(4);
    const prize = await addPrize(ev.id, { quantity: 4, perDraw: 4 });
    const s = await start(ev.id, prize);
    expect(s.status, s.text).toBe(200);
    const names = (await admin<{ name: string }>('select name from winners where draw_id = $1', [viewOf(s).id])).map((w) => w.name);
    expect(names).toHaveLength(4);

    staged.length = 0;
    const res = await live(ev.id, 'cancel', { draw: viewOf(s).id, epoch: 0, reason: 'mistake' });
    expect(res.status, res.text).toBe(200);
    const leak = res.text + JSON.stringify(staged);
    expect(leak).not.toMatch(/winners/);
    for (const n of names) expect(leak).not.toContain(n);
    // 舞台回到這個獎項的「準備抽」，名額與符合人數都回來了
    expect(viewOf(res)).toMatchObject({ phase: 'ready', count: 4, eligible: 4, prize: { id: prize, left: 4 } });
    expect(staged.at(-1)).toMatchObject({ view: { phase: 'ready' }, base: viewOf(s).seq });
    // 紀錄都還在：那一輪與它的得獎者沒有被刪，只是多了一筆取消
    expect(await count('winners where draw_id = $1', [viewOf(s).id])).toBe(4);
    expect(await admin('select action, actor_user_id from draw_actions where draw_id = $1', [viewOf(s).id])).toEqual([{ action: 'cancel', actor_user_id: owner.id }]);
    const [log] = await admin<{ detail: Record<string, unknown> }>("select detail from audit_log where event_id = $1 and action = 'draw.cancel'", [ev.id]);
    expect(log!.detail).toMatchObject({ draw: viewOf(s).id, prize, round: 1, count: 4 });
    expect(JSON.stringify(log!.detail)).not.toMatch(/attendee|winner|name/);

    const late = await live(ev.id, 'reveal', { draw: viewOf(s).id, epoch: 0 });
    expect([late.status, late.json.code]).toEqual([409, 'draw_cancelled']);
    // 重送取消：一樣成功，不會多一筆
    expect((await live(ev.id, 'cancel', { draw: viewOf(s).id, epoch: 0, reason: 'mistake' })).status).toBe(200);
    expect(await count('draw_actions where draw_id = $1', [viewOf(s).id])).toBe(1);
    // 可以馬上再抽一輪，四個人都還能中
    const again = await round(ev.id, prize);
    expect([again.round, again.winners!.length]).toEqual([2, 4]);
  });

  it('已經揭曉的不能整輪取消；主控權不在手上、找不到的、別場活動的、舞台的憑證也不行', async () => {
    const ev = await makeEvent(4);
    const prize = await addPrize(ev.id, { quantity: 2 });
    const shown = await round(ev.id, prize);
    const done = await live(ev.id, 'cancel', { draw: shown.id, epoch: 0, reason: 'mistake' });
    expect([done.status, done.json.code]).toEqual([409, 'draw_revealed']);
    const s = await start(ev.id, prize);
    const id = viewOf(s).id;
    const lost = await live(ev.id, 'cancel', { draw: id, epoch: 3, reason: 'mistake' });
    expect([lost.status, lost.json.code]).toEqual([409, 'control_lost']);
    expect((await live(ev.id, 'cancel', { draw: uuid(), epoch: 0, reason: 'mistake' })).status).toBe(404);
    const ev2 = await makeEvent(2);
    expect((await live(ev2.id, 'cancel', { draw: id, epoch: 0, reason: 'mistake' })).status).toBe(404);
    expect((await live(ev.id, 'cancel', { draw: id, epoch: 0, reason: 'mistake' }, await token(ev.id, 'stage'))).status).toBe(403);
    expect(await count("draw_actions where draw_id = $1 and action = 'cancel'", [id])).toBe(0);
    expect((await live(ev.id, 'reveal', { draw: id, epoch: 0 })).status).toBe(200);
  });

  it('取消與揭曉同時送出：只有一個成立，另一個被退回', async () => {
    for (let i = 0; i < 5; i++) {
      const ev = await makeEvent(3);
      const prize = await addPrize(ev.id);
      const s = await start(ev.id, prize);
      const [c, r] = await Promise.all([live(ev.id, 'cancel', { draw: viewOf(s).id, epoch: 0, reason: 'mistake' }), live(ev.id, 'reveal', { draw: viewOf(s).id, epoch: 0 })]);
      expect([c.status, r.status].sort()).toEqual([200, 409]);
      expect(await count('draw_actions where draw_id = $1', [viewOf(s).id])).toBe(1);
    }
  });

  it('取消重抽的那一輪：缺額回來，可以再重抽一次', async () => {
    const ev = await makeEvent(4);
    const prize = await addPrize(ev.id);
    const w = (await round(ev.id, prize)).winners![0]!;
    expect((await voidWinner(ev.id, w.id)).status).toBe(200);
    const s = await start(ev.id, prize, true);
    expect((await live(ev.id, 'cancel', { draw: viewOf(s).id, epoch: 0, reason: 'mistake' })).status).toBe(200);
    const re = await round(ev.id, prize, true);
    expect([re.redraw, re.winners!.length]).toEqual([true, 1]);
  });
});

describe('現場加碼（AC-DRW-06）', () => {
  it('新增加碼獎項（名稱、數量、提供者）後直接可以抽：舞台出現加碼的畫面；清單上標示加碼', async () => {
    const ev = await makeEvent(6);
    await round(ev.id, await addPrize(ev.id));
    staged.length = 0;
    const began = Date.now();
    const request = uuid();
    const res = await live(ev.id, 'bonus', { epoch: 0, request, name: '  董事長加碼紅包 ', quantity: 3, provider: '董事長' });
    expect(res.status, res.text).toBe(200);
    expect(viewOf(res)).toMatchObject({ phase: 'ready', count: 3, eligible: 5, prize: { name: '董事長加碼紅包', kind: 'bonus', provider: '董事長', left: 3 } });
    expect(staged.at(-1)).toMatchObject({ view: { phase: 'ready', prize: { kind: 'bonus', provider: '董事長' } } });
    const id = viewOf(res).prize.id;
    const s = await live(ev.id, 'start', { prize: id, epoch: 0, request: uuid(), version: res.json.version, count: 3 });
    expect(s.status, s.text).toBe(200);
    const r = await live(ev.id, 'reveal', { draw: viewOf(s).id, epoch: 0 });
    expect(viewOf(r)).toMatchObject({ phase: 'revealed', prize: { kind: 'bonus', provider: '董事長' } });
    expect(viewOf(r).winners).toHaveLength(3);
    // 伺服器這一段遠低於 30 秒（整段含操作的計時在流程測試）
    expect(Date.now() - began).toBeLessThan(5000);
    // 那一輪記下來的獎項類型是加碼；後台清單與控台面板都看得到
    const [draw] = await admin<{ rules: { prize: { kind: string; provider: string } } }>('select rules from draws where id = $1', [viewOf(s).id]);
    expect(draw!.rules.prize).toMatchObject({ kind: 'bonus', provider: '董事長' });
    const list = (await api('GET', `/api/events/${ev.id}/prizes`)).json.prizes as { id: string; kind: string; provider: string }[];
    expect(list.find((p) => p.id === id)).toMatchObject({ kind: 'bonus', provider: '董事長' });
    const board = (await live(ev.id, 'board')).json.prizes as { id: string; kind: string }[];
    expect(board.map((p) => p.kind)).toEqual(['normal', 'bonus']);
    expect(await count("audit_log where event_id = $1 and action = 'prize.bonus'", [ev.id])).toBe(1);

    // 同一次按鍵重送：回同一個獎項，不會多建一個
    // （這時已經抽過了，所以伺服器說這是晚到的重送，不動舞台）
    const again = await live(ev.id, 'bonus', { epoch: 0, request, name: '董事長加碼紅包', quantity: 3, provider: '董事長' });
    expect([again.status, again.json.stale]).toEqual([200, true]);
    expect(await count("prizes where event_id = $1 and kind = 'bonus'", [ev.id])).toBe(1);
  });

  it('加碼預設不讓中過獎的人再中；勾了「中過獎的也可以抽」才會', async () => {
    const ev = await makeEvent(3);
    await round(ev.id, await addPrize(ev.id));
    const a = await live(ev.id, 'bonus', { epoch: 0, request: uuid(), name: '加碼一', quantity: 5 });
    expect([viewOf(a).eligible, viewOf(a).count]).toEqual([2, 2]);
    const b = await live(ev.id, 'bonus', { epoch: 0, request: uuid(), name: '加碼二', quantity: 5, repeat: true });
    expect([viewOf(b).eligible, viewOf(b).count]).toEqual([3, 3]);
  });

  it('內容不對、上一輪還沒揭曉、主控權不在手上、活動還沒開始或已結束、舞台的憑證：都加不了', async () => {
    const ev = await makeEvent(3);
    const ok = { epoch: 0, name: '加碼', quantity: 1 };
    for (const bad of [{ name: '' }, { name: '   ' }, { name: 'x'.repeat(61) }, { quantity: 0 }, { quantity: 5001 }, { quantity: 1.5 }, { quantity: '3' }, { provider: 'y'.repeat(61) }, { provider: 7 }]) {
      expect((await live(ev.id, 'bonus', { ...ok, request: uuid(), ...bad })).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await live(ev.id, 'bonus', { ...ok, request: 'nope' })).status).toBe(400);
    const lost = await live(ev.id, 'bonus', { ...ok, request: uuid(), epoch: 2 });
    expect([lost.status, lost.json.code]).toEqual([409, 'control_lost']);
    expect((await live(ev.id, 'bonus', { ...ok, request: uuid() }, await token(ev.id, 'stage'))).status).toBe(403);
    const s = await start(ev.id, await addPrize(ev.id));
    const pending = await live(ev.id, 'bonus', { ...ok, request: uuid() });
    expect([pending.status, pending.json.code]).toEqual([409, 'draw_pending']);
    expect((await live(ev.id, 'reveal', { draw: viewOf(s).id, epoch: 0 })).status).toBe(200);
    expect(await count("prizes where event_id = $1 and kind = 'bonus'", [ev.id])).toBe(0);
    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    const closed = await live(ev.id, 'bonus', { ...ok, request: uuid() });
    expect([closed.status, closed.json.code]).toEqual([409, 'event_closed']);
    // 還沒開放報到的活動
    const draft = await makeEvent(2, false, false);
    const early = await live(draft.id, 'bonus', { ...ok, request: uuid() });
    expect([early.status, early.json.code]).toEqual([409, 'draw_not_open']);
    const assign = await post(draft.id, 'award/assign', { epoch: 0, request: uuid(), name: '特別獎', attendee: draft.ids[0] });
    expect([assign.status, assign.json.code]).toEqual([409, 'draw_not_open']);
    expect(await count('prizes where event_id = $1', [draft.id])).toBe(0);
    expect(await count("audit_log where event_id = $1 and action in ('prize.bonus', 'award.assign')", [draft.id])).toBe(0);
  });
});

describe('指定頒獎（AC-DRW-07）', () => {
  it('把獎直接頒給指定的人：紀錄的類型是「指定」、寫明沒有用亂數；舞台直接顯示結果（不是抽獎）；重送不會多頒一次', async () => {
    const ev = await makeEvent(5);
    const found = await post(ev.id, 'award/search', { q: '同仁003' });
    expect(found.status, found.text).toBe(200);
    const person = (found.json.rows as { id: string; name: string; department: string; employeeNo: string }[])[0]!;
    expect(person).toMatchObject({ id: ev.ids[2], name: '同仁003', employeeNo: 'V0003' });

    staged.length = 0;
    const request = uuid();
    const body = { epoch: 0, request, name: '年度特別貢獻獎', provider: '總經理', value: 20000, attendee: person.id };
    const res = await post(ev.id, 'award/assign', body);
    expect(res.status, res.text).toBe(200);
    expect(viewOf(res)).toMatchObject({ phase: 'revealed', count: 1, prize: { name: '年度特別貢獻獎', kind: 'assigned', provider: '總經理' } });
    expect(viewOf(res).winners!.map((w) => w.n)).toEqual(['同仁003']);
    expect(staged.at(-1)).toMatchObject({ view: { phase: 'revealed', prize: { kind: 'assigned' } } });
    // 舞台從頭到尾沒有收到「轉動中」
    expect(staged.map((x) => (x.view as View).phase)).toEqual(['revealed']);
    const [draw] = await admin<{ kind: string; rng: string; pool_size: number; rules: { assigned: boolean; prize: { kind: string } } }>(
      'select kind, rng, pool_size, rules from draws where id = $1', [viewOf(res).id]);
    expect(draw).toMatchObject({ kind: 'assigned', rng: 'none (assigned)', pool_size: 1, rules: { assigned: true, prize: { kind: 'assigned' } } });
    expect(await admin('select kind, quantity from prizes where id = $1', [viewOf(res).prize.id])).toEqual([{ kind: 'assigned', quantity: 1 }]);
    expect(await count("audit_log where event_id = $1 and action = 'award.assign' and detail->>'attendee' = $2", [ev.id, person.id])).toBe(1);

    const again = await post(ev.id, 'award/assign', body);
    expect([again.status, viewOf(again).id]).toEqual([200, viewOf(res).id]);
    expect(await count("draws where event_id = $1 and kind = 'assigned'", [ev.id])).toBe(1);
    // 同一個請求編號換一個人：回衝突，不會改成頒給別人
    const swap = await post(ev.id, 'award/assign', { ...body, attendee: ev.ids[0] });
    expect([swap.status, swap.json.code]).toEqual([409, 'request_conflict']);
    // 同一個編號拿去開始抽獎：也是衝突
    const prize = await addPrize(ev.id);
    const mix = await live(ev.id, 'start', { prize, epoch: 0, request, version: 1, count: 1 });
    expect([mix.status, mix.json.code]).toEqual([409, 'request_conflict']);
    // 指定頒獎不會出現在抽獎面板與後台的獎項設定裡，也不能拿來抽
    expect(((await live(ev.id, 'board')).json.prizes as { kind: string }[]).map((p) => p.kind)).toEqual(['normal']);
    expect(((await api('GET', `/api/events/${ev.id}/prizes`)).json.prizes as unknown[])).toHaveLength(1);
    expect((await live(ev.id, 'select', { prize: viewOf(res).prize.id })).status).toBe(404);
    expect((await live(ev.id, 'start', { prize: viewOf(res).prize.id, epoch: 0, request: uuid(), version: 1, count: 1 })).status).toBe(404);
  });

  it('指定頒獎不算「中過獎」：這個人之後還是可以被抽中；指定頒獎也可以作廢（頒錯人）', async () => {
    const ev = await makeEvent(1);
    const res = await post(ev.id, 'award/assign', { epoch: 0, request: uuid(), name: '特別獎', attendee: ev.ids[0] });
    expect(res.status, res.text).toBe(200);
    const drawn = await round(ev.id, await addPrize(ev.id));
    expect(await attendeeOf(drawn.winners![0]!.id)).toBe(ev.ids[0]);
    const v = await voidWinner(ev.id, viewOf(res).winners![0]!.id, { reason: 'mistake' });
    expect(v.status, v.text).toBe(200);
    expect(viewOf(v).winners![0]!.v).toBe(true);
  });

  it('找不到的人、別場活動的人、內容不對、上一輪還沒揭曉、舞台與別家公司的憑證：都頒不了、也搜尋不了', async () => {
    const ev = await makeEvent(3);
    const ev2 = await makeEvent(2);
    const ok = { epoch: 0, name: '特別獎', attendee: ev.ids[0] };
    expect((await post(ev.id, 'award/assign', { ...ok, request: uuid(), attendee: uuid() })).status).toBe(404);
    expect((await post(ev.id, 'award/assign', { ...ok, request: uuid(), attendee: ev2.ids[0] })).status).toBe(404);
    expect((await post(ev.id, 'award/assign', { ...ok, request: uuid(), attendee: 'x' })).status).toBe(404);
    for (const bad of [{ name: '' }, { name: 'x'.repeat(61) }, { provider: 'y'.repeat(61) }, { value: -1 }, { value: 100000001 }, { value: '5' }]) {
      expect((await post(ev.id, 'award/assign', { ...ok, request: uuid(), ...bad })).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await post(ev.id, 'award/assign', { ...ok, request: uuid() }, await token(ev.id, 'stage'))).status).toBe(403);
    expect((await post(ev.id, 'award/assign', { ...ok, request: uuid() }, await token(ev.id, 'console', other.user.id))).status).toBe(401);
    expect((await post(ev.id, 'award/search', { q: '同仁' }, await token(ev.id, 'stage'))).status).toBe(403);
    expect((await post(ev.id, 'award/search', { q: '同仁' }, await token(ev.id, 'console', other.user.id))).status).toBe(401);
    expect((await call('POST', `/api/live/${ev.id}/award/search`, { body: { q: '同仁' } })).status).toBe(401);
    const s = await start(ev.id, await addPrize(ev.id));
    const pending = await post(ev.id, 'award/assign', { ...ok, request: uuid() });
    expect([pending.status, pending.json.code]).toEqual([409, 'draw_pending']);
    expect((await live(ev.id, 'reveal', { draw: viewOf(s).id, epoch: 0 })).status).toBe(200);
    expect(await count("draws where event_id = $1 and kind = 'assigned'", [ev.id])).toBe(0);
  });

  it('搜尋：姓名、員工編號、部門都找得到；只回這場活動的人；最多 10 筆並說還有更多；萬用字元當成一般文字', async () => {
    const ev = await makeEvent(25);
    const ev2 = await makeEvent(2);
    const byNo = await post(ev.id, 'award/search', { q: 'v0007' });
    expect((byNo.json.rows as { name: string }[]).map((r) => r.name)).toEqual(['同仁007']);
    const many = await post(ev.id, 'award/search', { q: '部門1' });
    expect([(many.json.rows as unknown[]).length, many.json.more]).toEqual([9, false]);
    const all = await post(ev.id, 'award/search', { q: '同仁' });
    expect([(all.json.rows as unknown[]).length, all.json.more]).toEqual([10, true]);
    const ids = new Set(ev.ids);
    for (const r of all.json.rows as { id: string }[]) expect(ids.has(r.id)).toBe(true);
    expect(ev2.ids.some((x) => ids.has(x))).toBe(false);
    expect((await post(ev.id, 'award/search', { q: '%' })).json.rows).toEqual([]);
    expect((await post(ev.id, 'award/search', { q: '   ' })).json.rows).toEqual([]);
    expect((await post(ev.id, 'award/search', { q: 7 })).status).toBe(400);
  });

  it('抽獎的函式與路徑沒有任何能指定得獎者的參數；能指定人的只有 award_assign，而它寫入的類型固定是「指定」', async () => {
    const fns = await admin<{ name: string; args: string }>(
      `select p.proname as name, pg_get_function_arguments(p.oid) as args from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'app' and p.proname in ('draw_start', 'draw_reveal', 'draw_cancel', 'live_draw_select', 'live_draw_board', 'live_bonus_create', 'pick_random', 'prize_pool')`);
    expect(fns.map((f) => f.name).sort()).toEqual(['draw_cancel', 'draw_reveal', 'draw_start', 'live_bonus_create', 'live_draw_board', 'live_draw_select', 'pick_random', 'prize_pool']);
    expect(fns.find((f) => f.name === 'draw_start')!.args).toBe('p_event uuid, p_user uuid, p_prize uuid, p_epoch integer, p_request uuid, p_version integer, p_expect integer, p_redraw boolean');
    expect(fns.find((f) => f.name === 'live_bonus_create')!.args).toBe('p_event uuid, p_user uuid, p_epoch integer, p_request uuid, p_name text, p_quantity integer, p_provider text, p_repeat boolean');
    for (const f of fns.filter((x) => !['pick_random', 'prize_pool', 'live_bonus_create'].includes(x.name))) expect(f.args, f.name).not.toMatch(/attendee|winner|employee|name|uuid\[\]|json/);
    // 指定頒獎的函式不會呼叫抽選，也寫不出「抽獎」類型的紀錄
    const [src] = await admin<{ body: string }>("select prosrc as body from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'app' and p.proname = 'award_assign'");
    expect(src!.body).not.toMatch(/pick_random|pick_from_stream/);
    expect(src!.body.match(/'assigned'\)\s*returning \* into v_draw/)).not.toBeNull();
    // 重抽時多送想指定的人：沒有任何作用（50 人裡重抽 1 位，連做 12 次，被指定的那位只會偶爾中）
    const ev = await makeEvent(50);
    const prize = await addPrize(ev.id, { quantity: 1, rules: { excludeWinners: false } });
    let w = (await round(ev.id, prize)).winners![0]!;
    let hits = 0;
    for (let i = 0; i < 12; i++) {
      // 操作錯誤＋放回獎池：被作廢的人資格完全恢復，所以每一輪 50 個人都在獎池裡（被指定的那位也一直在）
      expect((await voidWinner(ev.id, w.id, { reason: 'mistake', returnToPool: true })).status).toBe(200);
      const sel = await live(ev.id, 'select', { prize, redraw: true, attendee: ev.ids[0], winner: ev.ids[0] });
      expect(viewOf(sel).eligible).toBe(50);
      const s = await live(ev.id, 'start', { prize, epoch: 0, request: uuid(), version: sel.json.version, count: 1, redraw: true,
        attendee: ev.ids[0], winner: ev.ids[0], winners: [ev.ids[0]], attendeeId: ev.ids[0], pick: ev.ids[0] });
      expect(s.status, s.text).toBe(200);
      const r = await live(ev.id, 'reveal', { draw: viewOf(s).id, epoch: 0, attendee: ev.ids[0] });
      w = viewOf(r).winners![0]!;
      if ((await attendeeOf(w.id)) === ev.ids[0]) hits += 1;
    }
    expect(hits).toBeLessThan(6);
  }, 60_000);
});

describe('審查後補上的保護（T09 交叉審查）', () => {
  it('加碼的請求晚到（重送）：已經有抽獎在轉、或之後抽過別的獎，舞台不會被換回加碼的準備畫面', async () => {
    const ev = await makeEvent(6);
    const other = await addPrize(ev.id);
    const request = uuid();
    const body = { epoch: 0, request, name: '加碼', quantity: 1 };
    expect((await live(ev.id, 'bonus', body)).status).toBe(200);
    // 還沒抽別的之前重送（舞台沒收到時的重送）：照樣送上舞台
    staged.length = 0;
    const retry = await live(ev.id, 'bonus', body);
    expect([retry.status, retry.json.stale ?? false, staged.length]).toEqual([200, false, 1]);
    // 另一個獎項正在轉：重送到了也不動舞台
    const s = await start(ev.id, other);
    staged.length = 0;
    const late = await live(ev.id, 'bonus', body);
    expect([late.status, late.json.stale, late.json.view, staged.length]).toEqual([200, true, null, 0]);
    // 揭曉之後一樣：舞台上是得獎名單，不會被蓋掉
    expect((await live(ev.id, 'reveal', { draw: viewOf(s).id, epoch: 0 })).status).toBe(200);
    staged.length = 0;
    const later = await live(ev.id, 'bonus', body);
    expect([later.status, later.json.stale, staged.length]).toEqual([200, true, 0]);
    expect(await count("prizes where event_id = $1 and kind = 'bonus'", [ev.id])).toBe(1);
  });

  it('整輪取消的請求晚到（重送）：之後已經抽過別的一輪，舞台上的得獎名單不會被蓋掉', async () => {
    const ev = await makeEvent(6);
    const prize = await addPrize(ev.id, { quantity: 3 });
    const a = await start(ev.id, prize);
    expect((await live(ev.id, 'cancel', { draw: viewOf(a).id, epoch: 0, reason: 'mistake' })).status).toBe(200);
    // 馬上重送（舞台可能沒收到）：送給房間，但註明「只有舞台還卡在這一輪的轉動畫面才換」；
    // 控台這時可能已經選了別的獎項，所以回應不帶畫面（控台跟著房間的通知走）
    staged.length = 0;
    const retry = await live(ev.id, 'cancel', { draw: viewOf(a).id, epoch: 0, reason: 'mistake' });
    expect([retry.status, retry.json.stale, retry.json.view, retry.json.stage]).toEqual([200, true, null, true]);
    expect(staged).toHaveLength(1);
    expect(staged[0]).toMatchObject({ view: { phase: 'ready' }, base: viewOf(a).seq, only: viewOf(a).id });
    await round(ev.id, prize);
    staged.length = 0;
    const late = await live(ev.id, 'cancel', { draw: viewOf(a).id, epoch: 0, reason: 'mistake' });
    expect([late.status, late.json.stale, late.json.view, staged.length]).toEqual([200, true, null, 0]);
    // 下一輪正在轉的時候也一樣
    await start(ev.id, prize);
    staged.length = 0;
    const mid = await live(ev.id, 'cancel', { draw: viewOf(a).id, epoch: 0, reason: 'mistake' });
    expect([mid.json.stale, staged.length]).toEqual([true, 0]);
  });

  it('取消的是重抽那一輪：回到「重抽」的準備畫面（不是一般的一輪），缺額還在', async () => {
    const ev = await makeEvent(6);
    const prize = await addPrize(ev.id, { quantity: 2, perDraw: 2 });
    const first = await round(ev.id, prize);
    expect((await voidWinner(ev.id, first.winners![0]!.id)).status).toBe(200);
    const sel = await live(ev.id, 'select', { prize, redraw: true });
    const s = await live(ev.id, 'start', { prize, epoch: 0, request: uuid(), version: sel.json.version, count: 1, redraw: true });
    expect(s.status, s.text).toBe(200);
    staged.length = 0;
    const c = await live(ev.id, 'cancel', { draw: viewOf(s).id, epoch: 0, reason: 'mistake' });
    expect([c.status, viewOf(c).phase, viewOf(c).redraw, viewOf(c).count]).toEqual([200, 'ready', true, 1]);
    expect(staged).toHaveLength(1);
    // 一般的一輪被取消：照舊回一般的準備畫面
    const ev2 = await makeEvent(4);
    const p2 = await addPrize(ev2.id, { quantity: 2 });
    const s2 = await start(ev2.id, p2);
    const c2 = await live(ev2.id, 'cancel', { draw: viewOf(s2).id, epoch: 0, reason: 'mistake' });
    expect([viewOf(c2).redraw ?? false, viewOf(c2).count]).toEqual([false, 1]);
  });

  it('重抽一輪最多 300 位：缺額比 300 多時先補 300，剩下的下一次再補', async () => {
    const ev = await makeEvent(700);
    const prize = await addPrize(ev.id, { quantity: 320, perDraw: 300 });
    await round(ev.id, prize);
    await round(ev.id, prize);
    // 320 位全部作廢（直接呼叫資料庫函式，和控台走的是同一個）
    await admin("select app.winner_void($1, $2, w.id, 0, 'absent', false) from winners w where w.event_id = $1", [ev.id, owner.id]);
    const sel = await live(ev.id, 'select', { prize, redraw: true });
    expect([viewOf(sel).count, viewOf(sel).eligible]).toEqual([300, 380]);
    const s = await live(ev.id, 'start', { prize, epoch: 0, request: uuid(), version: sel.json.version, count: 300, redraw: true });
    expect([s.status, viewOf(s).count]).toEqual([200, 300]);
    // 想一次補 320 位：人數和伺服器算的不一樣，不抽
    expect((await live(ev.id, 'reveal', { draw: viewOf(s).id, epoch: 0 })).status).toBe(200);
    const rest = await live(ev.id, 'select', { prize, redraw: true });
    expect(viewOf(rest).count).toBe(20);
    const over = await live(ev.id, 'start', { prize, epoch: 0, request: uuid(), version: rest.json.version, count: 80, redraw: true });
    expect([over.status, over.json.code]).toEqual([409, 'draw_changed']);
  }, 60_000);

  it('同一個請求編號配不同的內容或用途：回衝突，不會當成重送成功；也不會變成伺服器錯誤', async () => {
    const ev = await makeEvent(5);
    const prize = await addPrize(ev.id, { quantity: 3 });
    const conflict = (r: { status: number; json: Record<string, unknown> }) => expect([r.status, r.json.code]).toEqual([409, 'request_conflict']);
    // 加碼：數量、名稱、提供者、能不能重複中獎，改任何一個都不是重送
    const b = uuid();
    const bonus = { epoch: 0, request: b, name: '加碼', quantity: 2, provider: '董事長' };
    expect((await live(ev.id, 'bonus', bonus)).status).toBe(200);
    for (const change of [{ quantity: 3 }, { name: '加碼二' }, { provider: '總經理' }, { provider: null }, { repeat: true }]) conflict(await live(ev.id, 'bonus', { ...bonus, ...change }));
    // 前後多了空白不算不同（存進去之前就去掉了）
    expect((await live(ev.id, 'bonus', { ...bonus, name: ' 加碼 ' })).status).toBe(200);
    // 加碼的編號拿去指定頒獎、拿去開始抽獎
    conflict(await post(ev.id, 'award/assign', { epoch: 0, request: b, name: '特別獎', attendee: ev.ids[0] }));
    conflict(await live(ev.id, 'start', { prize, epoch: 0, request: b, version: 1, count: 1 }));
    // 指定頒獎：價值、名稱、提供者、頒給誰，改任何一個都不是重送
    const a = uuid();
    const award = { epoch: 0, request: a, name: '特別獎', provider: '總經理', value: 1000, attendee: ev.ids[0] };
    expect((await post(ev.id, 'award/assign', award)).status).toBe(200);
    for (const change of [{ value: 10000 }, { value: null }, { name: '特別獎二' }, { provider: null }, { attendee: ev.ids[1] }]) conflict(await post(ev.id, 'award/assign', { ...award, ...change }));
    expect((await post(ev.id, 'award/assign', award)).status).toBe(200);
    // 指定頒獎的編號拿去加碼
    conflict(await live(ev.id, 'bonus', { ...bonus, request: a }));
    // 開始抽獎的編號拿去加碼、拿去指定頒獎；一般的一輪和重抽也不能共用編號
    const s = uuid();
    const started = await live(ev.id, 'start', { prize, epoch: 0, request: s, version: 1, count: 1 });
    expect(started.status, started.text).toBe(200);
    conflict(await live(ev.id, 'bonus', { ...bonus, request: s }));
    conflict(await post(ev.id, 'award/assign', { ...award, request: s }));
    conflict(await live(ev.id, 'start', { prize, epoch: 0, request: s, version: 1, count: 1, redraw: true }));
    expect(await count("prizes where event_id = $1 and kind = 'bonus'", [ev.id])).toBe(1);
    expect(await count("draws where event_id = $1 and kind = 'assigned'", [ev.id])).toBe(1);
  });

  it('文字裡夾了資料庫存不進去的字元：回 400，不是伺服器錯誤', async () => {
    const ev = await makeEvent(2);
    const nul = String.fromCharCode(0);
    expect((await live(ev.id, 'bonus', { epoch: 0, request: uuid(), name: `加${nul}碼`, quantity: 1 })).status).toBe(400);
    expect((await live(ev.id, 'bonus', { epoch: 0, request: uuid(), name: '加碼', quantity: 1, provider: `董${nul}` })).status).toBe(400);
    expect((await post(ev.id, 'award/assign', { epoch: 0, request: uuid(), name: `特${nul}`, attendee: ev.ids[0] })).status).toBe(400);
    expect((await post(ev.id, 'award/search', { q: `同${nul}仁` })).status).toBe(400);
  });

  it('作廢之後後台把數量改小：多出來的缺額不存在了（不會一直顯示補不了的缺額）；改回來缺額也回來', async () => {
    const ev = await makeEvent(10);
    const prize = await addPrize(ev.id, { quantity: 5, perDraw: 5 });
    const first = await round(ev.id, prize);
    for (const w of first.winners!.slice(0, 2)) expect((await voidWinner(ev.id, w.id)).status).toBe(200);
    const row = async () => ((await live(ev.id, 'board')).json.prizes as { id: string; left: number; vacant: number; version: number }[]).find((x) => x.id === prize)!;
    expect([(await row()).left, (await row()).vacant]).toEqual([2, 2]);
    // 數量從 5 改成 3：有效的得獎者剛好 3 位，沒有名額可以補了
    const save = async (quantity: number) => api('PUT', `/api/events/${ev.id}/prizes/${prize}`, { name: '頭獎', quantity, perDraw: 1, animation: 'slot', version: (await row()).version });
    const smaller = await save(3);
    expect(smaller.status, smaller.text).toBe(200);
    expect([(await row()).left, (await row()).vacant]).toEqual([0, 0]);
    const sel = await live(ev.id, 'select', { prize, redraw: true });
    expect([sel.status, sel.json.code]).toEqual([409, 'no_vacancy']);
    // 改成 4：只剩一個缺額可以補；改回 5：兩個都回來
    expect((await save(4)).status).toBe(200);
    expect([(await row()).left, (await row()).vacant]).toEqual([1, 1]);
    expect((await save(5)).status).toBe(200);
    expect([(await row()).left, (await row()).vacant]).toEqual([2, 2]);
  });

  it('缺額分兩次補（第一次獎池人數不夠）：第二次重抽記下的是還沒補的那幾位，不會重複記', async () => {
    // 7 個人、獎項 4 個：先抽 4 位，作廢 3 位（不放回），這時能抽的只剩 3 位
    const ev = await makeEvent(7);
    const prize = await addPrize(ev.id, { quantity: 4, perDraw: 4 });
    const first = await round(ev.id, prize);
    const voided = first.winners!.slice(0, 3).map((w) => w.id);
    for (const w of voided) expect((await voidWinner(ev.id, w)).status).toBe(200);
    // 讓其中兩位暫時不能抽：第一次重抽只補得了 1 位
    const left = await admin<{ id: string }>('select a.id from attendees a where a.event_id = $1 and a.id not in (select attendee_id from winners where event_id = $1) order by a.id', [ev.id]);
    expect(left).toHaveLength(3);
    await admin('update attendees set lottery_eligible = false where id = any($1::uuid[])', [left.slice(0, 2).map((r) => r.id)]);
    const one = await round(ev.id, prize, true);
    expect(one.winners).toHaveLength(1);
    await admin('update attendees set lottery_eligible = true where event_id = $1', [ev.id]);
    const two = await round(ev.id, prize, true);
    expect(two.winners).toHaveLength(2);
    const marks = await admin<{ round: number; f: string[] }>("select round, array(select jsonb_array_elements_text(rules->'redrawFor')) as f from draws where event_id = $1 and kind = 'redraw' order by seq", [ev.id]);
    expect(marks.map((m) => m.f)).toEqual([[voided[0]], [voided[1], voided[2]]]);
    // 補完了
    const again = await live(ev.id, 'select', { prize, redraw: true });
    expect(again.json.code).toBe('no_vacancy');
  });

  it('後台的排序與刪除遇到加碼與指定頒獎的獎項：排序只管一般與加碼；抽過或頒過的刪不掉', async () => {
    const ev = await makeEvent(4);
    const normal = await addPrize(ev.id);
    const bonus = (await live(ev.id, 'bonus', { epoch: 0, request: uuid(), name: '加碼', quantity: 1 })).json.view as { prize: { id: string } };
    const award = await post(ev.id, 'award/assign', { epoch: 0, request: uuid(), name: '特別獎', attendee: ev.ids[0] });
    expect(award.status, award.text).toBe(200);
    const assigned = viewOf(award).prize.id;
    // 排序：一般＋加碼就是全部；把指定頒獎的獎項放進來不算數
    const order = await api('PUT', `/api/events/${ev.id}/prizes/order`, { ids: [bonus.prize.id, normal] });
    expect(order.status, order.text).toBe(200);
    expect((order.json.prizes as { id: string }[]).map((x) => x.id)).toEqual([bonus.prize.id, normal]);
    expect((await api('PUT', `/api/events/${ev.id}/prizes/order`, { ids: [bonus.prize.id, normal, assigned] })).status).toBe(404);
    // 指定頒獎的獎項不在後台清單裡、後台刪不掉（它有頒獎紀錄）
    const del = await api('DELETE', `/api/events/${ev.id}/prizes/${assigned}`);
    expect(del.status).not.toBe(200);
    expect(await count('prizes where id = $1', [assigned])).toBe(1);
    // 還沒抽過的加碼獎項可以刪；抽過之後刪不掉
    const b2 = viewOf(await live(ev.id, 'bonus', { epoch: 0, request: uuid(), name: '加碼二', quantity: 1 })).prize.id;
    expect((await api('DELETE', `/api/events/${ev.id}/prizes/${b2}`)).status).toBe(200);
    await round(ev.id, bonus.prize.id);
    expect((await api('DELETE', `/api/events/${ev.id}/prizes/${bonus.prize.id}`)).status).not.toBe(200);
    expect(await count('winners where prize_id = $1', [bonus.prize.id])).toBe(1);
  });

  it('兩台控台同時指定頒獎（不同的編號、不同的人）：兩筆都成立、各自一筆紀錄', async () => {
    const ev = await makeEvent(4);
    const [a, b] = await Promise.all([
      post(ev.id, 'award/assign', { epoch: 0, request: uuid(), name: '特別獎甲', attendee: ev.ids[0] }),
      post(ev.id, 'award/assign', { epoch: 0, request: uuid(), name: '特別獎乙', attendee: ev.ids[1] }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const rows = await admin<{ seq: number; position: number; name: string }>(
      "select d.seq::int as seq, p.position, p.name from draws d join prizes p on p.id = d.prize_id where d.event_id = $1 and d.kind = 'assigned' order by d.seq", [ev.id]);
    expect(rows.map((r) => r.name).sort()).toEqual(['特別獎乙', '特別獎甲']);
    expect(new Set(rows.map((r) => r.seq)).size).toBe(2);
    expect(new Set(rows.map((r) => r.position)).size).toBe(2);
    expect(await count("winners where event_id = $1", [ev.id])).toBe(2);
  });
});
