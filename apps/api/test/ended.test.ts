import { beforeAll, describe, expect, it } from 'vitest';
import { secretFromString, signRoomToken } from '@fafa/core';
import { call, holdControl, phases, TEST_DEVICE } from './api-client';
import { asAdmin, createUser, type TestUser } from './local-db';

// O07：結束活動、重新打開（AC-ONE-15）。

const SECRET = secretFromString('test-room-secret-test-room-secret');
const uuid = () => crypto.randomUUID();
let owner: TestUser;
let mate: TestUser;
let orgId: string;
const admin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const as = (user: TestUser) => (method: string, path: string, body?: unknown) => call(method, path, { user, org: orgId, body });
const api = (method: string, path: string, body?: unknown) => as(owner)(method, path, body);
const live = async (event: string, path: string, body: unknown = {}) => {
  const x = Math.floor(Date.now() / 1000) + 600;
  const tk = await signRoomToken(SECRET, { e: event, r: 'console', u: owner.id, i: x - 600, x, d: TEST_DEVICE });
  return call('POST', `/api/live/${event}/${path}`, { headers: { authorization: `Room ${tk}` }, body });
};
const status = async (id: string) => (await admin<{ status: string }>('select status from events where id = $1', [id]))[0]!.status;
const TABLES = ['checkin_events', 'draws', 'draw_actions', 'winners', 'prize_claims', 'attendees', 'prizes'];
const dump = async (id: string) => JSON.stringify(await Promise.all(TABLES.map(async (t) => admin(`select to_jsonb(x)::text as v from ${t} x where event_id = $1 order by 1`, [id]))));

async function make(open = true) {
  const e = (await api('POST', '/api/events', { name: '結束測試', date: '2027-01-22' })).json.event as { id: string };
  await admin("update events set activated_at = now(), attendee_limit = 5000, usable_until = now() + interval '30 days' where id = $1", [e.id]);
  const ids = (await admin<{ id: string }>(`select app.attendee_insert($1, $2, jsonb_build_object('name', '同仁' || n, 'employee_no', 'N' || n), 'manual', $3, null) as id from generate_series(1, 5) n`, [orgId, e.id, owner.id])).map((r) => r.id);
  await holdControl(e.id);
  const prize = (await api('POST', `/api/events/${e.id}/prizes`, { name: '頭獎', quantity: 2, perDraw: 1, animation: 'slot' })).json.id as string;
  if (open) {
    expect((await api('POST', `/api/events/${e.id}/open-checkin`)).status).toBe(200);
    await admin("select app.checkin_record($1, a, gen_random_uuid(), 'search', null, false) from unnest($2::uuid[]) a", [e.id, ids]);
  }
  return { id: e.id, ids, prize };
}
const start = async (e: { id: string; prize: string }) => {
  const sel = await live(e.id, 'draw/select', { prize: e.prize });
  return live(e.id, 'draw/start', { prize: e.prize, epoch: 0, request: uuid(), version: sel.json.version, count: 1 });
};

describe('結束活動、重新打開（AC-ONE-15）', () => {
  beforeAll(async () => {
    [owner, mate] = [await createUser('end-owner@fafa.test'), await createUser('end-mate@fafa.test')];
    orgId = (await call('POST', '/api/orgs', { user: owner, body: { name: '結束測試公司' } })).json.org.id as string;
    await admin("insert into org_members (org_id, user_id, role) values ($1, $2, 'member')", [orgId, mate.id]);
  });

  it('結束後不能抽獎、不能報到；重新打開後繼續，紀錄一筆都沒變；兩次都告訴房間、都留下操作紀錄', async () => {
    const e = await make();
    const s = (await start(e)).json.view as { id: string };
    // 還沒揭曉：先收完
    expect((await api('POST', `/api/events/${e.id}/end`)).json).toMatchObject({ code: 'draw_pending' });
    expect((await live(e.id, 'draw/reveal', { draw: s.id, epoch: 0 })).status).toBe(200);
    const was = await dump(e.id);
    const told = phases.length;
    expect((await api('POST', `/api/events/${e.id}/end`)).json).toMatchObject({ ok: true, status: 'ended' });
    expect(await status(e.id)).toBe('ended');
    expect((await start(e)).json).toMatchObject({ code: 'event_closed' });
    expect((await api('POST', `/api/events/${e.id}/attendees`, { name: '晚到的人' })).json).toMatchObject({ code: 'event_closed' });
    // 清冊照樣看得到
    expect((await api('GET', `/api/events/${e.id}/winners`)).status).toBe(200);
    // 再按一次：一樣成功，不重複記
    expect((await api('POST', `/api/events/${e.id}/end`)).status).toBe(200);
    expect(await dump(e.id)).toBe(was);
    expect((await api('POST', `/api/events/${e.id}/reopen`)).json).toMatchObject({ ok: true, status: 'checkin_open' });
    expect((await api('POST', `/api/events/${e.id}/reopen`)).status).toBe(200);
    expect(await dump(e.id)).toBe(was);
    expect((await start(e)).status).toBe(200);
    expect(phases.slice(told)).toEqual([e.id, e.id]);
    expect(await admin("select action from audit_log where event_id = $1 and action in ('event.end', 'event.reopen') order by id", [e.id])).toEqual([{ action: 'event.end' }, { action: 'event.reopen' }]);
  });

  it('還沒開始、遊戲進行中、離線進行中不能結束；過了使用期限不能重新打開', async () => {
    const draft = await make(false);
    for (const p of ['end', 'reopen']) expect((await api('POST', `/api/events/${draft.id}/${p}`)).json, p).toMatchObject({ code: 'end_early' });
    const e = await make();
    await admin("insert into party_games (org_id, event_id, kind, options, request_id, control_epoch, status) values ($1, $2, 'rps', '{}', gen_random_uuid(), 0, 'running')", [orgId, e.id]);
    expect((await api('POST', `/api/events/${e.id}/end`)).json).toMatchObject({ code: 'round_running' });
    await admin("update party_games set status = 'ended' where event_id = $1", [e.id]);
    await admin("update events set offline_since = now(), offline_source = 'synced' where id = $1", [e.id]);
    expect((await api('POST', `/api/events/${e.id}/end`)).json).toMatchObject({ code: 'event_offline' });
    await admin('update events set offline_since = null, offline_source = null where id = $1', [e.id]);
    expect((await api('POST', `/api/events/${e.id}/end`)).status).toBe(200);
    // 期限剛到、排程還沒把它改成只能查看
    await admin("update events set usable_until = now() - interval '1 second' where id = $1", [e.id]);
    expect((await api('POST', `/api/events/${e.id}/reopen`)).json).toMatchObject({ code: 'event_closed' });
    await admin("update events set status = 'readonly', usable_until = now() + interval '1 day' where id = $1", [e.id]);
    for (const p of ['end', 'reopen']) expect((await api('POST', `/api/events/${e.id}/${p}`)).json, p).toMatchObject({ code: 'event_closed' });
  });

  it('彩排不能結束成正式的；不能控制現場的成員不能按', async () => {
    const e = await make(false);
    const clone = (await api('POST', `/api/events/${e.id}/rehearsal`, { allHere: true })).json.rehearsal as string;
    expect((await api('POST', `/api/events/${clone}/end`)).json).toMatchObject({ code: 'is_rehearsal' });
    const on = await make();
    await api('PUT', `/api/members/${mate.id}/rights`, { edit: true, live: false, undo: false });
    const res = await as(mate)('POST', `/api/events/${on.id}/end`);
    expect([res.json.code, await status(on.id)]).toEqual(['no_live', 'checkin_open']);
  });
});
