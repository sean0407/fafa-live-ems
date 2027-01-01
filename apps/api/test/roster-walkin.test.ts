import { beforeAll, describe, expect, it } from 'vitest';
import { personalCodeFromScan, secretFromString, signRoomToken } from '@fafa/core';
import { call, holdControl, notified, TEST_DEVICE, openEmpty } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// 現場新增的同名確認、同名的人分得出來、姓名只有看不見的字、重新匯入時標出得獎的人（AC-CHK-01、05）。需要本機 Supabase。

type Ctx = { userId: string; orgId: string };
type Row = { id: string; name: string; employeeNo: string | null; department: string | null; table: string | null; category: string; checkedInAt: string | null; addedAt?: string };
const admin = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const one = async <T>(ctx: Partial<Ctx>, sql: string, params: unknown[] = []): Promise<T> =>
  asApp(ctx, async (c) => (await c.query(sql, params)).rows[0] as T);
const uuid = () => crypto.randomUUID();
const SECRET = secretFromString('test-room-secret-test-room-secret');

let owner: TestUser;
let ctx: Ctx;
const api = (method: string, path: string, body?: unknown) => call(method, path, { user: owner, org: ctx.orgId, body });

beforeAll(async () => {
  owner = await createUser('walkin');
  const { id } = await one<{ id: string }>({ userId: owner.id }, 'select app.create_org($1) as id', ['現場新增測試公司']);
  ctx = { userId: owner.id, orgId: id };
}, 60_000);

async function makeEvent(people: Record<string, unknown>[], source = 'manual') {
  const ev = (await api('POST', '/api/events', { name: '現場新增測試', date: '2027-01-22' })).json.event as { id: string; code: string };
  await admin('update events set activated_at = now(), attendee_limit = 100 where id = $1', [ev.id]);
  const ids: string[] = [];
  for (const p of people) ids.push((await one<{ id: string }>(ctx, "select app.add_attendee($1, $2::jsonb, 'manual') as id", [ev.id, JSON.stringify(p)])).id);
  if (source !== 'manual') await admin('update attendees set source = $2 where event_id = $1', [ev.id, source]);
  if (people.length === 0) await openEmpty(ev.id);
  else expect((await api('POST', `/api/events/${ev.id}/open-checkin`)).status).toBe(200);
  return { ...ev, ids };
}
async function openStation(ev: { id: string; code: string }) {
  const link = (await api('POST', `/api/events/${ev.id}/staff-links`, { label: '入口' })).json.link as { url: string; pin: string };
  const res = await call('POST', `/api/station/${ev.code}/login`, { body: { key: link.url.split('#k=')[1], pin: link.pin, name: '手機 A' } });
  expect(res.status).toBe(200);
  return (method: string, path: string, body?: unknown) => call(method, `/api/station${path}`, { body, headers: { authorization: `Station ${res.json.token as string}` } });
}
const total = async (ev: { id: string }) => Number((await admin<{ n: string }>('select count(*) as n from attendees where event_id = $1', [ev.id]))[0]!.n);

describe('現場新增：名單上有同名的人先問', () => {
  it('列出同名的人（部門、桌次、報到了沒），什麼都不寫；選「就是這位」走一般報到，選「不是」用同一個編號新增', async () => {
    const ev = await makeEvent([{ name: '王 小明', employee_no: 'E1', department: '業務部', table_label: 'A1' }, { name: '王小明', department: '研發部' }, { name: '王小明明' }]);
    const st = await openStation(ev);
    await st('POST', '/checkin', { id: uuid(), attendee: ev.ids[1] });
    notified.length = 0;
    const id = uuid();
    const asked = await st('POST', '/walk-in', { id, name: ' 王小明 ', same: 'ask' });
    expect(asked.status, asked.text).toBe(200);
    expect(asked.json).toMatchObject({ result: 'same_name', more: false });
    expect(asked.json.link).toBeUndefined();
    const rows = asked.json.rows as Row[];
    expect(rows.map((r) => [r.id, r.employeeNo, r.department, r.table, r.checkedInAt !== null])).toEqual([[ev.ids[0], 'E1', '業務部', 'A1', false], [ev.ids[1], null, '研發部', null, true]]);
    expect(await total(ev)).toBe(3);
    expect(notified).toEqual([]);
    expect(await admin("select 1 from audit_log where event_id = $1 and detail->>'source' = 'walk_in'", [ev.id])).toEqual([]);

    const added = await st('POST', '/walk-in', { id, name: '王小明', same: 'new' });
    expect(added.status).toBe(201);
    expect(added.json.link).toBeTruthy();
    expect(await total(ev)).toBe(4);
    // 已經新增好的重送（回應沒回來）：回同一位，不會變成又問一次
    const again = await st('POST', '/walk-in', { id, name: '王小明', same: 'ask' });
    expect([again.status, again.json.link]).toEqual([201, added.json.link]);
    expect(await total(ev)).toBe(4);
  });

  it('沒有同名就直接新增；沒帶新參數的舊版報到站照樣直接新增；同名只看自己這場', async () => {
    const other = await makeEvent([{ name: '林來賓' }]);
    const ev = await makeEvent([{ name: '甲' }]);
    const st = await openStation(ev);
    expect(other.ids).toHaveLength(1);
    expect((await st('POST', '/walk-in', { id: uuid(), name: '林來賓', same: 'ask' })).status).toBe(201);
    expect((await st('POST', '/walk-in', { id: uuid(), name: '甲' })).status).toBe(201);
    expect((await st('POST', '/walk-in', { id: uuid(), name: '甲', same: 1 })).status).toBe(201);
    expect(await total(ev)).toBe(4);
  });

  it('同名超過 20 位：列 20 位並說還有更多；名額滿了也先問，選「就是這位」照樣能報到', async () => {
    const ev = await makeEvent(Array.from({ length: 22 }, () => ({ name: '陳來賓' })));
    await admin('update events set attendee_limit = 20 where id = $1', [ev.id]);
    const st = await openStation(ev);
    const asked = await st('POST', '/walk-in', { id: uuid(), name: '陳來賓', same: 'ask' });
    expect(asked.json).toMatchObject({ result: 'same_name', more: true });
    expect(asked.json.rows).toHaveLength(20);
    expect((await st('POST', '/checkin', { id: uuid(), attendee: ev.ids[0] })).json.result).toBe('ok');
  });
});

describe('同名的現場新增分得出來', () => {
  it('搜尋結果與離線名單帶著現場新增的時間；離線補傳的用當時記下的時間；名單上原本的人沒有', async () => {
    const ev = await makeEvent([{ name: '王小明', department: '業務部' }]);
    await admin("update events set created_at = now() - interval '1 day' where id = $1", [ev.id]);
    const st = await openStation(ev);
    for (let i = 0; i < 2; i++) expect((await st('POST', '/walk-in', { id: uuid(), name: '王小明', same: 'new' })).status).toBe(201);
    // 兩筆離線補傳在同一次寫進資料庫：建立時間一樣，靠當時報到的時間分辨
    await admin("update checkin_events set occurred_at = now() - make_interval(mins => 10 * seq::int) from (select id as eid, row_number() over (order by seq) as rn from checkin_events where event_id = $1) x where id = x.eid", [ev.id]);
    const rows = (await st('POST', '/search', { q: '王小明' })).json.rows as Row[];
    expect(rows.map((r) => r.addedAt === undefined)).toEqual([true, false, false]);
    expect(rows[1]!.addedAt).not.toBe(rows[2]!.addedAt);
    expect(rows[1]!.addedAt).toBe(rows[1]!.checkedInAt);
    const pack = (await st('GET', '/pack')).json.roster as { n: string; a?: number }[];
    expect(pack.map((r) => r.a)).toEqual([undefined, ...rows.slice(1).map((r) => Math.floor(Date.parse(r.addedAt!) / 1000))]);
  });
});

describe('姓名只有看不見的字', () => {
  it('後台新增、現場新增都回「請輸入姓名」；匯入送來的那一列不收', async () => {
    const ev = await makeEvent([]);
    const st = await openStation(ev);
    const need = '請輸入姓名（100 字以內）。';
    for (const name of ['\u200b', '\u3164', '\u2800']) {
      const walk = await st('POST', '/walk-in', { id: uuid(), name });
      expect([walk.status, walk.json.error], JSON.stringify(name)).toEqual([400, need]);
      const manual = await api('POST', `/api/events/${ev.id}/attendees`, { name });
      expect([manual.status, manual.json.error], JSON.stringify(name)).toEqual([400, need]);
      const batch = (await api('POST', `/api/events/${ev.id}/imports`, { fileName: 'x.csv', rows: 1 })).json.batch as string;
      const put = await api('PUT', `/api/events/${ev.id}/imports/${batch}/rows`, { rows: [{ row_no: 1, name, category: 'guest', lottery_eligible: true, tags: [] }] });
      expect([put.status, put.json.code], JSON.stringify(name)).toEqual([400, 'import_bad_rows']);
    }
    expect(await total(ev)).toBe(0);
  });
});

describe('重新匯入要移除的人裡有得獎者', () => {
  const room = async (eventId: string, path: string, body: unknown) => {
    const x = Math.floor(Date.now() / 1000) + 600;
    const t = await signRoomToken(SECRET, { e: eventId, r: 'console', u: owner.id, i: x - 600, x, d: TEST_DEVICE });
    return call('POST', `/api/live/${eventId}/draw/${path}`, { body, headers: { authorization: `Room ${t}` } });
  };
  const viewOf = (r: { json: Record<string, unknown> }) => r.json.view as { id: string; count: number; winners?: { id: string; n: string }[] };
  const previewWithout = async (eventId: string) => {
    const batch = (await api('POST', `/api/events/${eventId}/imports`, { fileName: 'x.csv', rows: 1 })).json.batch as string;
    expect((await api('PUT', `/api/events/${eventId}/imports/${batch}/rows`, { rows: [{ row_no: 1, name: '新來的', category: 'employee', lottery_eligible: true, tags: [] }] })).status).toBe(200);
    const res = await api('POST', `/api/events/${eventId}/imports/${batch}/preview`, { choices: {} });
    expect(res.status, res.text).toBe(200);
    return res.json.preview as { removable: number; removableSample: string[]; removableWinners: number };
  };

  it('抽出但還沒揭曉時，預覽和沒抽過一模一樣；揭曉後標出來並排在最前面；作廢的不算', async () => {
    const ev = await makeEvent(Array.from({ length: 40 }, (_, i) => ({ name: `同仁${i + 1}`, employee_no: `E${i + 1}` })), 'import');
    await holdControl(ev.id);
    // 只有名單最後面的兩位有報到，得獎的一定是他們
    await admin("select app.checkin_record($1, a, gen_random_uuid(), 'search', null, false) from unnest($2::uuid[]) a", [ev.id, ev.ids.slice(38)]);
    const prize = (await api('POST', `/api/events/${ev.id}/prizes`, { name: '頭獎', quantity: 2, perDraw: 2, animation: 'slot' })).json.id as string;
    const before = await previewWithout(ev.id);
    expect(before).toMatchObject({ removable: 40, removableWinners: 0 });
    expect(before.removableSample.slice(0, 2)).toEqual(['同仁1', '同仁2']);

    const sel = await room(ev.id, 'select', { prize, redraw: false });
    const started = await room(ev.id, 'start', { prize, epoch: 0, request: uuid(), version: sel.json.version, count: viewOf(sel).count, redraw: false });
    expect(started.status, started.text).toBe(200);
    expect(await previewWithout(ev.id)).toEqual(before);

    const shown = await room(ev.id, 'reveal', { draw: viewOf(started).id, epoch: 0 });
    expect(shown.status, shown.text).toBe(200);
    const after = await previewWithout(ev.id);
    expect(after).toMatchObject({ removable: 40, removableWinners: 2 });
    expect(after.removableSample.slice(0, 3)).toEqual(['同仁39', '同仁40', '同仁1']);

    const target = viewOf(shown).winners!.find((w) => w.n === '同仁39')!;
    expect((await room(ev.id, 'void', { winner: target.id, epoch: 0, reason: 'absent', returnToPool: false })).status).toBe(200);
    const voided = await previewWithout(ev.id);
    expect(voided.removableWinners).toBe(1);
    expect(voided.removableSample.slice(0, 2)).toEqual(['同仁40', '同仁1']);
  });

  it('得獎者被移出名單、之後同編號同姓名再匯入：要再移除時一樣標得出來', async () => {
    const ev = await makeEvent([{ name: '同仁甲', employee_no: 'E1' }], 'import');
    await holdControl(ev.id);
    const rules = { requireEligible: true, categories: [], departments: [], tags: [], hiredOnOrBefore: null, requireCheckedIn: false, excludeWinners: true };
    const prize = (await api('POST', `/api/events/${ev.id}/prizes`, { name: '頭獎', quantity: 1, perDraw: 1, animation: 'slot', rules })).json.id as string;
    const sel = await room(ev.id, 'select', { prize, redraw: false });
    const started = await room(ev.id, 'start', { prize, epoch: 0, request: uuid(), version: sel.json.version, count: 1, redraw: false });
    expect(started.status, started.text).toBe(200);
    expect((await room(ev.id, 'reveal', { draw: viewOf(started).id, epoch: 0 })).status).toBe(200);
    const load = async (name: string, no: string) => {
      const batch = (await api('POST', `/api/events/${ev.id}/imports`, { fileName: 'x.csv', rows: 1 })).json.batch as string;
      await api('PUT', `/api/events/${ev.id}/imports/${batch}/rows`, { rows: [{ row_no: 1, name, employee_no: no, category: 'employee', lottery_eligible: true, tags: [] }] });
      const pre = (await api('POST', `/api/events/${ev.id}/imports/${batch}/preview`, { choices: {} })).json.preview as { rosterVersion: number };
      const res = await api('POST', `/api/events/${ev.id}/imports/${batch}/apply`, { remove: true, rosterVersion: pre.rosterVersion, choices: {} });
      expect(res.status, res.text).toBe(200);
    };
    await load('同仁乙', 'E2');
    await load('同仁甲', 'E1');
    expect(await previewWithout(ev.id)).toMatchObject({ removable: 1, removableWinners: 1 });
    // 編號換了人用：不是同一位
    await load('同仁丙', 'E1');
    expect(await previewWithout(ev.id)).toMatchObject({ removable: 1, removableWinners: 0 });
  });
});

describe('後台從名單刪除一位', () => {
  /** 帶畫面上看到的姓名與員工編號；沒給就用資料庫現在的 */
  const remove = async (ev: { id: string }, who: string, seen?: { name: string; employeeNo: string | null }) => {
    const [now] = seen ? [seen] : await admin<{ name: string; employeeNo: string | null }>('select name, employee_no as "employeeNo" from attendees where id::text = $1', [who]);
    return api('DELETE', `/api/events/${ev.id}/attendees/${who}`, now ?? { name: '不在了', employeeNo: null });
  };
  const version = async (ev: { id: string }) => (await admin<{ v: number }>('select roster_version as v from events where id = $1', [ev.id]))[0]!.v;
  const live = async (ev: { id: string }) => {
    await holdControl(ev.id);
    const x = Math.floor(Date.now() / 1000) + 600;
    const token = await signRoomToken(SECRET, { e: ev.id, r: 'console', u: owner.id, i: x - 600, x, d: TEST_DEVICE });
    return (path: string, body: unknown) => call('POST', `/api/live/${ev.id}/${path}`, { headers: { authorization: `Room ${token}` }, body });
  };

  it('刪掉那一位、名單版本加一、個人連結與驗證碼失效，操作紀錄不寫姓名；再刪一次說找不到', async () => {
    const ev = await makeEvent([{ name: '甲', employee_no: 'E1', verify_code: 'AB1234' }, { name: '乙' }]);
    const list = (await api('GET', `/api/events/${ev.id}`)).json.attendees as { id: string; link: string }[];
    const code = personalCodeFromScan(list.find((a) => a.id === ev.ids[0])!.link);
    const enter = () => call('POST', `/api/a/${ev.code}/session`, { body: { code } });
    expect((await enter()).status).toBe(200);
    const before = await version(ev);
    notified.length = 0;
    const res = await remove(ev, ev.ids[0]!);
    expect(res.status, res.text).toBe(200);
    expect(notified.length).toBeGreaterThan(0);
    expect((await enter()).status).toBe(404);
    expect(await admin('select 1 from attendee_verify_codes where event_id = $1', [ev.id])).toEqual([]);
    expect(await admin<{ name: string }>('select name from attendees where event_id = $1', [ev.id])).toEqual([{ name: '乙' }]);
    expect(await version(ev)).toBe(before + 1);
    const [log] = await admin<{ detail: unknown }>("select detail from audit_log where event_id = $1 and action = 'attendee.remove'", [ev.id]);
    expect(log!.detail).toEqual({ shortId: expect.any(Number) });
    expect((await remove(ev, ev.ids[0]!)).json.code).toBe('attendee_not_found');
    expect((await remove(ev, 'x')).status).toBe(404);
    // 同一個員工編號可以再加回來，但舊連結不會復活
    expect((await api('POST', `/api/events/${ev.id}/attendees`, { name: '甲', employeeNo: 'E1' })).status).toBe(201);
    expect((await enter()).status).toBe(404);
  });

  it('最近一次匯入更新過他：刪掉後，匯入的復原資料裡也沒有他；其他人照樣能復原', async () => {
    const ev = await makeEvent([{ name: '甲', employee_no: 'E1' }, { name: '乙', employee_no: 'E2' }], 'import');
    const batch = (await api('POST', `/api/events/${ev.id}/imports`, { fileName: 'x.csv', rows: 2 })).json.batch as string;
    const row = (n: number, name: string) => ({ row_no: n, employee_no: `E${n}`, name, department: '新部門', table_label: null, category: 'employee', lottery_eligible: true, hire_date: null, diet: null, tags: [], note: null });
    expect((await api('PUT', `/api/events/${ev.id}/imports/${batch}/rows`, { rows: [row(1, '甲'), row(2, '乙')] })).status).toBe(200);
    const seen = await api('POST', `/api/events/${ev.id}/imports/${batch}/preview`, { choices: {} });
    const { rosterVersion } = seen.json.preview as { rosterVersion: number };
    const done = await api('POST', `/api/events/${ev.id}/imports/${batch}/apply`, { choices: {}, remove: false, rosterVersion });
    expect(done.status, done.text).toBe(200);
    const kept = async () => (await admin<{ names: string[] }>("select array(select x->>'name' from jsonb_array_elements(before->'updated') x order by 1) as names from import_batches where id = $1", [batch]))[0]!.names;
    expect((await kept()).length).toBe(2);
    expect((await remove(ev, ev.ids[0]!)).status).toBe(200);
    expect(await kept()).toEqual(['乙']);
    expect((await api('POST', `/api/events/${ev.id}/imports/undo`, { batch })).status).toBe(200);
    expect(await admin('select name, department from attendees where event_id = $1', [ev.id])).toEqual([{ name: '乙', department: null }]);
  });

  it('確認到一半，那一位的資料被改成別人：不刪', async () => {
    const ev = await makeEvent([{ name: '甲', employee_no: 'E1' }]);
    await admin("update attendees set name = '丙' where id = $1", [ev.ids[0]]);
    const res = await remove(ev, ev.ids[0]!, { name: '甲', employeeNo: 'E1' });
    expect([res.status, res.json.code]).toEqual([409, 'attendee_changed']);
    expect((await api('DELETE', `/api/events/${ev.id}/attendees/${ev.ids[0]}`)).json.code).toBe('attendee_changed');
    expect(await total(ev)).toBe(1);
  });

  it('報到過的（取消了也算）、別場活動的人、活動結束後都不能刪；示範預設的報到可以', async () => {
    const other = await makeEvent([{ name: '別場的人' }]);
    const ev = await makeEvent([{ name: '甲' }, { name: '乙' }, { name: '示範' }]);
    const st = await openStation(ev);
    await st('POST', '/checkin', { id: uuid(), attendee: ev.ids[0] });
    const blocked = await remove(ev, ev.ids[0]!);
    expect([blocked.status, blocked.json]).toEqual([409, { error: '他已經報到過了，不能從名單刪除，請保留這一位。', code: 'attendee_checked_in' }]);
    expect((await st('POST', '/cancel', { id: uuid(), attendee: ev.ids[0] })).status).toBe(200);
    expect((await remove(ev, ev.ids[0]!)).status).toBe(409);
    expect((await remove(ev, other.ids[0]!)).status).toBe(404);
    const demo = (who: string) => admin("insert into checkin_events (id, org_id, event_id, attendee_id, kind, method, source, occurred_at) select gen_random_uuid(), org_id, event_id, id, 'checkin', 'self', 'demo', now() from attendees where id = $1", [who]);
    await demo(ev.ids[2]!);
    expect((await remove(ev, ev.ids[2]!)).status).toBe(200);
    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    expect((await remove(ev, ev.ids[1]!)).json.code).toBe('event_closed');
    expect([await total(ev), await total(other)]).toEqual([2, 1]);
  });

  it('抽獎還沒揭曉時，刪誰都回一樣的話，看不出誰中獎；揭曉後先說已報到，不叫人白白作廢', async () => {
    const ev = await makeEvent([{ name: '甲' }, { name: '乙' }, { name: '丙' }]);
    const st = await openStation(ev);
    for (const who of ev.ids.slice(0, 2)) await st('POST', '/checkin', { id: uuid(), attendee: who });
    const post = await live(ev);
    const prize = (await api('POST', `/api/events/${ev.id}/prizes`, { name: '頭獎', quantity: 1, perDraw: 1, animation: 'slot' })).json.id as string;
    const sel = await post('draw/select', { prize, redraw: false });
    const started = await post('draw/start', { prize, epoch: 0, request: uuid(), version: sel.json.version, count: 1, redraw: false });
    expect(started.status, started.text).toBe(200);
    const said = [];
    for (const who of ev.ids) said.push((await remove(ev, who)).json);
    expect(said[0]).toMatchObject({ code: 'draw_pending' });
    expect(said).toEqual([said[0], said[0], said[0]]);
    expect((await post('draw/reveal', { draw: (started.json.view as { id: string }).id, epoch: 0 })).status).toBe(200);
    for (const who of ev.ids.slice(0, 2)) expect((await remove(ev, who)).json.code).toBe('attendee_checked_in');
    expect((await remove(ev, ev.ids[2]!)).status).toBe(200);
  });

  it('沒報到但被指定頒獎的人不能刪，作廢之後才可以', async () => {
    const ev = await makeEvent([{ name: '甲' }]);
    const post = await live(ev);
    const given = await post('award/assign', { epoch: 0, request: uuid(), name: '特別獎', attendee: ev.ids[0] });
    expect(given.status, given.text).toBe(200);
    const blocked = await remove(ev, ev.ids[0]!);
    expect([blocked.status, blocked.json.code]).toEqual([409, 'attendee_has_prize']);
    const [w] = await admin<{ id: string }>('select id from winners where event_id = $1', [ev.id]);
    expect((await post('draw/void', { winner: w!.id, epoch: 0, reason: 'absent', returnToPool: false })).status).toBe(200);
    expect((await remove(ev, ev.ids[0]!)).status).toBe(200);
  });
});
