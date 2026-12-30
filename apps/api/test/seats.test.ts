import { beforeAll, describe, expect, it } from 'vitest';
import { autoSeats, seatNames, type SeatMap } from '@fafa/core/seats';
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
    expect(mine.json.seats).toEqual(draft);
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
    expect((await api('DELETE', `/api/events/${ev.id}/rehearsal`)).status).toBeLessThan(300);
    const gone = await api('POST', `/api/events/${ev.id}/delete`, { confirmName: '座位測試', whole: false });
    expect(gone.status, gone.text).toBeLessThan(300);
    expect(((await asAdmin((c) => c.query('select seats from events where id = $1', [ev.id]))).rows[0] as { seats: unknown }).seats).toBeNull();
  });
});
