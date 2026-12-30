import { beforeAll, describe, expect, it } from 'vitest';
import { seatNames, type SeatMap } from '@fafa/core/seats';
import { autoSeats } from '@fafa/core/seat-plan';
import { call } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// 座位圖（AC-SEA-01～04、12）：後台排、手機拿；沒給賓客看的不外流，別家公司碰不到。需要本機 Supabase。

let owner: TestUser;
let orgId: string;
let other: { user: TestUser; orgId: string };
const org = async (user: TestUser, name: string) => (await asApp({ userId: user.id }, async (c) => (await c.query('select app.create_org($1) as id', [name])).rows[0] as { id: string })).id;
const api = (method: string, path: string, body?: unknown) => call(method, path, { user: owner, org: orgId, body });
beforeAll(async () => {
  owner = await createUser('seats');
  orgId = await org(owner, '座位公司');
  const user = await createUser('seats-other');
  other = { user, orgId: await org(user, '別家公司') };
}, 60_000);

interface Seats { map: SeatMap | null; locked: boolean; labels: { t: string; n: number }[] }
async function makeEvent(tables: string[]) {
  const ev = (await api('POST', '/api/events', { name: '座位測試', date: '2027-01-22' })).json.event as { id: string; code: string };
  const ids: string[] = [];
  for (const [i, table] of tables.entries()) {
    const r = await api('POST', `/api/events/${ev.id}/attendees`, { name: `賓客${i}`, ...(table ? { table } : {}) });
    expect(r.status, r.text).toBeLessThan(300);
    ids.push(((await asAdmin((c) => c.query('select id from attendees where event_id = $1 and name = $2', [ev.id, `賓客${i}`]))).rows[0] as { id: string }).id);
  }
  return { ...ev, ids };
}
const sqlAdmin = async (text: string, args: unknown[]) => (await asAdmin((c) => c.query(text, args))).rows as Record<string, unknown>[];
const seats = async (id: string) => { const r = await api('GET', `/api/events/${id}/seats`); expect(r.status, r.text).toBe(200); return r.json as unknown as Seats; };
const put = (id: string, map: unknown, was: unknown) => api('PUT', `/api/events/${id}/seats`, { map, was });
const phone = async (ev: { id: string; code: string }, attendee: string) => {
  const code = ((await asAdmin((c) => c.query('select app.personal_code(a.event_id, a.short_id, a.code_version) as code from attendees a where a.id = $1', [attendee]))).rows[0] as { code: string }).code;
  return call('POST', `/api/a/${ev.code}/session`, { body: { code } });
};

describe('座位圖', () => {
  it('讀得到名單的桌次與人數；存、改、拿掉；同一份再送一次算成功；留操作紀錄', async () => {
    const ev = await makeEvent(['1', '1', '第 2 桌', '']);
    const first = await seats(ev.id);
    expect(first).toMatchObject({ map: null, locked: false });
    expect(first.labels.sort((a, b) => a.t.localeCompare(b.t))).toEqual([{ t: '', n: 1 }, { t: '1', n: 2 }, { t: '第 2 桌', n: 1 }].sort((a, b) => a.t.localeCompare(b.t)));
    const map = autoSeats(seatNames(first.labels, 3));
    expect((await put(ev.id, map, null)).json).toMatchObject({ map });
    expect((await put(ev.id, map, null)).status).toBe(200);
    // 看到的是舊的：不蓋掉
    expect(await put(ev.id, autoSeats(['1', '2']), null)).toMatchObject({ status: 409, json: { code: 'seats_changed' } });
    expect((await put(ev.id, null, map)).status).toBe(200);
    expect((await seats(ev.id)).map).toBeNull();
    const log = (await asAdmin((c) => c.query("select detail from audit_log where event_id = $1 and action = 'event.seats' order by created_at", [ev.id]))).rows as { detail: unknown }[];
    expect(log.map((x) => x.detail)).toEqual([{ tables: 3, on: false }, { removed: true }]);
  });

  it('AC-SEA-02、04 沒給賓客看之前手機拿不到；給了之後只有桌名與位置；公開的活動資料裡沒有；名單有桌不在圖上就不能給', async () => {
    const ev = await makeEvent(['1', '2']);
    const draft = autoSeats(['1', '2']);
    await put(ev.id, draft, null);
    expect((await phone(ev, ev.ids[0]!)).json.seats).toBeNull();
    const short = { ...autoSeats(['1']), on: true };
    expect(await put(ev.id, short, draft)).toMatchObject({ status: 409, json: { code: 'seats_missing' } });
    expect((await put(ev.id, { ...draft, on: true }, draft)).status).toBe(200);
    const mine = await phone(ev, ev.ids[1]!);
    const { plan: _plan, ...shown } = draft;
    expect(mine.json.seats, '排桌用的格子不給手機').toEqual(shown);
    expect(mine.text).not.toContain('賓客0');
    const open = await call('GET', `/api/a/${ev.code}`);
    expect(open.text).not.toContain('"tables"');
  });

  it('AC-SEA-04 別家公司看不到也改不了；直接叫資料庫的函式也一樣；不對的內容不收', async () => {
    const ev = await makeEvent(['1']);
    const map = autoSeats(['1']);
    for (const [method, body] of [['GET', undefined], ['PUT', { map, was: null }]] as const) expect((await call(method, `/api/events/${ev.id}/seats`, { user: other.user, org: other.orgId, body })).status).toBe(404);
    await expect(asApp({ userId: other.user.id, orgId: other.orgId }, (c) => c.query('select app.seats_get($1)', [ev.id]))).rejects.toThrow('event_not_found');
    await expect(asApp({ userId: other.user.id, orgId: other.orgId }, (c) => c.query('select app.seats_put($1, $2, null)', [ev.id, JSON.stringify(map)]))).rejects.toThrow('event_not_found');
    for (const bad of [{ ...map, tables: [] }, { ...map, h: 1 }, 'x', undefined]) expect(await put(ev.id, bad, null)).toMatchObject({ status: 400, json: { code: 'bad_seats' } });
    expect((await seats(ev.id)).map).toBeNull();
  });

  it('彩排用正式活動那一份、彩排裡不能改；複製活動不帶走；清除個資時一起清掉', async () => {
    const ev = await makeEvent(['1']);
    const map: SeatMap = { ...autoSeats(['1']), on: true };
    await put(ev.id, map, null);
    const copy = await api('POST', `/api/events/${ev.id}/copy`, { name: '明年', date: '2027-02-01' });
    expect((await seats((copy.json.event as { id: string }).id)).map).toBeNull();
    const reh = await api('POST', `/api/events/${ev.id}/rehearsal`);
    expect(reh.status, reh.text).toBeLessThan(300);
    const clone = ((await asAdmin((c) => c.query('select id from events where rehearsal_of = $1', [ev.id]))).rows[0] as { id: string }).id;
    expect(await seats(clone)).toMatchObject({ map, locked: true });
    expect(await put(clone, null, map)).toMatchObject({ status: 409, json: { code: 'seats_in_rehearsal' } });
    expect((await api('DELETE', `/api/events/${ev.id}/rehearsal?expect=${clone}`)).status).toBeLessThan(300);
    // 開通過的活動才是「只清個資」；沒開通的試用會整場刪掉
    await asAdmin((c) => c.query('update events set activated_at = now(), attendee_limit = 100 where id = $1', [ev.id]));
    const gone = await api('POST', `/api/events/${ev.id}/delete`, { confirmName: '座位測試', whole: false });
    expect(gone.status, gone.text).toBeLessThan(300);
    expect(((await asAdmin((c) => c.query('select seats from events where id = $1', [ev.id]))).rows[0] as { seats: unknown }).seats).toBeNull();
  });

  it('AC-SEA-05、09、11 座位號、暱稱、不上大螢幕：匯入、手機、報到站資料包、改桌、復原、彩排都帶著；清除個資後不留', async () => {
    const ev = (await api('POST', '/api/events', { name: '座位欄位', date: '2027-01-22' })).json.event as { id: string; code: string };
    const sql = <T>(q: string, p: unknown[] = []) => asApp({ userId: owner.id, orgId }, async (c) => (await c.query(q, p)).rows as T[]);
    const load = async (list: object[]) => {
      const [s] = await sql<{ batch: string; roster_version: number }>("select * from app.import_start($1, 'l.csv', $2)", [ev.id, list.length]);
      await sql('select app.import_add_rows($1, $2::jsonb)', [s!.batch, JSON.stringify(list)]);
      const [p] = await sql<{ p: { updated: number; unchanged: number } }>("select app.import_preview($1, '{}'::jsonb) as p", [s!.batch]);
      await sql("select app.import_apply($1, '{}'::jsonb, true, $2)", [s!.batch, s!.roster_version]);
      return { batch: s!.batch, ...p!.p };
    };
    const now = async (event = ev.id) => (await asAdmin((c) => c.query('select id, employee_no as e, table_label as t, seat_no as q, nickname as k, stage_ok as s from attendees where event_id = $1 order by short_id', [event]))).rows as { id: string; e: string; t: string; q: string | null; k: string | null; s: boolean }[];
    const bare = (rows: Awaited<ReturnType<typeof now>>) => rows.map(({ id: _, ...r }) => r);
    // 舊的匯入檔沒有這三欄
    await load([{ row_no: 1, employee_no: 'A1', name: '甲', table_label: '1' }]);
    expect(bare(await now())).toEqual([{ e: 'A1', t: '1', q: null, k: null, s: true }]);
    const second = await load([{ row_no: 1, employee_no: 'A1', name: '甲', table_label: '2', seat_no: '05', nickname: '阿甲', stage_ok: false }]);
    expect(second.updated).toBe(1);
    const changed = [{ e: 'A1', t: '2', q: '05', k: '阿甲', s: false }];
    expect(bare(await now())).toEqual(changed);
    const me = (await now())[0]!.id;
    // 換桌之後手機拿到新的
    expect((await phone(ev, me)).json.you).toEqual({ name: '甲', table: '2', seat: '05' });
    const listed = await api('GET', `/api/events/${ev.id}`);
    expect((listed.json.attendees as object[])[0]).toMatchObject({ seat: '05', nickname: '阿甲', onStage: false });
    expect((await api('POST', `/api/events/${ev.id}/rehearsal`)).status).toBeLessThan(300);
    const clone = ((await asAdmin((c) => c.query('select id from events where rehearsal_of = $1', [ev.id]))).rows[0] as { id: string }).id;
    expect(bare(await now(clone))).toEqual(changed);
    expect((await api('DELETE', `/api/events/${ev.id}/rehearsal?expect=${clone}`)).status).toBeLessThan(300);
    // 內容一樣再匯入一次：不算更新
    expect((await load([{ row_no: 1, employee_no: 'A1', name: '甲', table_label: '2', seat_no: '05', nickname: '阿甲', stage_ok: false }])).unchanged).toBe(1);
    const third = await load([{ row_no: 1, employee_no: 'A1', name: '甲', table_label: '3' }]);
    await sql('select app.import_undo($1, $2)', [ev.id, third.batch]);
    expect(bare(await now())).toEqual(changed);
    await expect(sql('select app.add_attendee($1, $2::jsonb, $3)', [ev.id, JSON.stringify({ name: '乙', nickname: 'A123456789' }), 'manual'])).rejects.toThrow(/attendees_/);
    await asAdmin((c) => c.query('update events set activated_at = now(), attendee_limit = 100 where id = $1', [ev.id]));
    expect((await api('POST', `/api/events/${ev.id}/delete`, { confirmName: '座位欄位', whole: false })).status).toBeLessThan(300);
    expect((await now()).filter((x) => x.q || x.k)).toEqual([]);
  });

  it('AC-SEA-06～09、12 大螢幕歡迎：給賓客看才有剛到的人；暱稱優先；不上大螢幕的不放；改桌次跟著換；不帶編號；不顯示姓名時連房間都拿不到', async () => {
    const ev = await makeEvent(['1', '2', '主桌']);
    await sqlAdmin("update attendees set nickname = '阿德' where id = $1", [ev.ids[0]]);
    await sqlAdmin("update attendees set stage_ok = false where id = $1", [ev.ids[1]]);
    expect((await api('POST', `/api/events/${ev.id}/open-checkin`, {})).status).toBeLessThan(300);
    for (const id of ev.ids) await sqlAdmin("insert into checkin_events (id, org_id, event_id, attendee_id, kind, method, occurred_at) values (gen_random_uuid(), $1, $2, $3, 'checkin', 'self', now())", [orgId, ev.id, id]);
    const feed = async () => (await sqlAdmin("select app.welcome_feed($1, '{}') as v", [ev.id]))[0]!.v as { n: number; mode: string; recent: string[]; nicks: (string | null)[] | null; guests: { k: number; n: string | null; q: string | null; t: string | null; at: number }[] };
    // 新活動預設用暱稱；還沒給賓客看座位圖：沒有剛到的人
    expect(await feed()).toMatchObject({ n: 3, mode: 'nick', recent: ['賓客2', '賓客0'], nicks: [null, '阿德'], guests: [] });
    const map = { ...autoSeats(['主桌', '1', '2']), on: true };
    expect((await put(ev.id, map, null)).status).toBe(200);
    const v = await feed();
    expect(v.guests.map(({ n, q, t }) => ({ n, q, t }))).toEqual([{ n: '賓客0', q: '阿德', t: '1' }, { n: '賓客2', q: null, t: '主桌' }]);
    expect(Math.abs(v.guests[0]!.at - Date.now())).toBeLessThan(60_000);
    expect(JSON.stringify(v), '不帶參加者編號').not.toContain(ev.ids[0]!);
    await sqlAdmin("update attendees set table_label = '2' where id = $1", [ev.ids[0]]);
    expect((await feed()).guests[0]!.t).toBe('2');
    expect((await api('PUT', `/api/events/${ev.id}/live-options`, { selfCheckin: 'off', welcomeNames: 'off' })).status).toBe(200);
    expect(await feed()).toMatchObject({ n: 3, recent: [], nicks: null, guests: [{ n: null, q: null, t: '2' }, { n: null, q: null, t: '主桌' }] });
    // 超過 75 秒的不再給
    await sqlAdmin("update events set welcome_names = 'full' where id = $1", [ev.id]);
    await sqlAdmin("insert into checkin_events (id, org_id, event_id, attendee_id, kind, method, occurred_at) values (gen_random_uuid(), $1, $2, $3, 'cancel', 'search', now())", [orgId, ev.id, ev.ids[0]]);
    expect((await feed()).guests.map((g) => g.n)).toEqual(['賓客2']);
    expect((await api('PUT', `/api/events/${ev.id}/live-options`, { selfCheckin: 'off', welcomeNames: 'nick' })).status).toBe(200);
    expect((await api('PUT', `/api/events/${ev.id}/seats`, { map: { ...map, show: { s: 2, h: 12 } }, was: map })).status).toBe(400);
  });

  it('部署前就開著的頁面匯入（沒帶新欄位）：名單上有填座位號時不收，沒填過的照收', async () => {
    const ev = await makeEvent(['1']);
    const put = async () => {
      const batch = (await api('POST', `/api/events/${ev.id}/imports`, { fileName: 'x.csv', rows: 1 })).json.batch as string;
      return api('PUT', `/api/events/${ev.id}/imports/${batch}/rows`, { rows: [{ row_no: 1, name: '甲', category: 'employee', lottery_eligible: true, tags: [] }] });
    };
    expect((await put()).status).toBe(200);
    await asAdmin((c) => c.query("update attendees set seat_no = '3' where event_id = $1", [ev.id]));
    const r = await put();
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('page_outdated');
  });

  it('上線前匯入的名單（指紋沒有新欄位）照樣可以復原', async () => {
    const ev = await makeEvent(['1']);
    const [row] = (await asAdmin((c) => c.query(`select app.roster_hash(a) as h, md5(jsonb_build_array(a.employee_no, a.name, a.department, a.table_label, a.category, a.lottery_eligible, a.hire_date, a.diet, a.tags, a.note)::text) as old from attendees a where a.event_id = $1`, [ev.id]))).rows as { h: string; old: string }[];
    expect(row!.h).toBe(row!.old);
  });
});
