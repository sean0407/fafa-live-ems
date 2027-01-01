import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { secretFromString, signRoomToken } from '@fafa/core';
import { app, needs } from '../src/app.js';
import { call, controls, room } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// O05：擁有者給每位成員的三個開關（AC-ONE-14、D10）：改設定、控制現場、退回並清除。伺服器把關，適用公司所有活動。

const SECRET = secretFromString('test-room-secret-test-room-secret');
const DEVICE = 'device-rights-0000001';
const OTHER = 'device-rights-0000002';
let owner: TestUser;
let mate: TestUser;
let outsider: TestUser;
let orgId: string;
const admin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const as = (user: TestUser) => (method: string, path: string, body?: unknown) => call(method, path, { user, org: orgId, body });
const live = async (user: TestUser, event: string, path: string, body: unknown = {}, device = DEVICE) => {
  const x = Math.floor(Date.now() / 1000) + 600;
  const tk = await signRoomToken(SECRET, { e: event, r: 'console', u: user.id, i: x - 600, x, d: device });
  return call('POST', `/api/live/${event}/${path}`, { headers: { authorization: `Room ${tk}` }, body });
};
const set = (edit: boolean, lv: boolean, undo = false, by = owner) => as(by)('PUT', `/api/members/${mate.id}/rights`, { edit, live: lv, undo });
const may = async (event: string, user: TestUser) => (await asApp({}, async (c) => (await c.query('select app.room_live($1, $2) as v', [event, user.id])).rows[0] as { v: { may: boolean } })).v.may;
const make = async () => {
  const ev = (await as(owner)('POST', '/api/events', { name: '權限測試', date: '2027-01-22' })).json.event as { id: string };
  expect((await as(owner)('POST', `/api/events/${ev.id}/attendees`, { name: '同仁' })).status).toBeLessThan(300);
  return ev.id;
};

beforeAll(async () => {
  [owner, mate, outsider] = await Promise.all([createUser('rights-owner'), createUser('rights-mate'), createUser('rights-out')]);
  orgId = (await asApp({ userId: owner.id }, async (c) => (await c.query('select app.create_org($1) as id', ['權限測試公司'])).rows[0] as { id: string })).id;
  await admin("insert into org_members (org_id, user_id, role) values ($1, $2, 'member')", [orgId, mate.id]);
  await asApp({ userId: outsider.id }, (c) => c.query('select app.create_org($1)', ['別家公司']));
}, 60_000);
beforeEach(async () => {
  controls.length = 0; room.down = false;
  await admin("update org_members set role = 'member' where org_id = $1 and user_id = $2", [orgId, mate.id]);
  await admin('update events set control_device_hash = null, control_user = null, offline_since = null, offline_source = null where org_id = $1', [orgId]);
  await admin('update org_members set can_edit = true, can_live = true, can_undo = false where org_id = $1 and user_id = $2', [orgId, mate.id]);
});

describe('成員的三個開關（AC-ONE-14）', () => {
  it('原本的成員：改設定、控制現場開著，退回並清除關著；擁有者三個都有；成員頁與身分都看得到', async () => {
    const list = (await as(mate)('GET', '/api/members')).json.members as { userId: string; rights: unknown }[];
    expect(list.find((m) => m.userId === mate.id)!.rights).toEqual({ edit: true, live: true, undo: false });
    expect(list.find((m) => m.userId === owner.id)!.rights).toEqual({ edit: true, live: true, undo: true });
    expect((await as(mate)('GET', '/api/me')).json.org).toMatchObject({ id: orgId, rights: { edit: true, live: true, undo: false } });
  });

  it('只有擁有者能改；成員不能改自己；擁有者的關不掉；別家公司的人改不到', async () => {
    expect((await set(true, true, true, mate)).json).toMatchObject({ code: 'not_owner' });
    expect((await as(owner)('PUT', `/api/members/${owner.id}/rights`, { edit: false, live: false, undo: false })).json).toMatchObject({ code: 'owner_rights' });
    expect((await call('PUT', `/api/members/${mate.id}/rights`, { user: outsider, body: { edit: false, live: false, undo: false } })).json).toMatchObject({ code: 'member_not_found' });
    expect((await as(owner)('PUT', `/api/members/${mate.id}/rights`, { edit: false, live: true })).status).toBe(400);
    expect((await as(mate)('GET', '/api/me')).json.org).toMatchObject({ rights: { edit: true, live: true, undo: false } });
  });

  it('每一個會改東西的路徑都擋：沒有改設定、沒有控制現場時，不是 403 就是登記過不用的；看的都照常', async () => {
    const ev = await make();
    expect((await set(false, false)).status).toBe(200);
    const routes = [...new Map(app.routes.filter((r) => r.path.startsWith('/api/events') && r.method !== 'ALL' && !r.path.includes('*')).map((r) => [`${r.method} ${r.path}`, r])).values()];
    expect(routes.length).toBeGreaterThan(60);
    for (const r of routes.filter((x) => x.method !== 'GET')) {
      const path = r.path.replace(':id', ev).replace(/:\w+/g, crypto.randomUUID());
      const need = needs(r.method, path.slice('/api'.length));
      const res = await as(mate)(r.method, path, {});
      if (need) expect(res.json, `${r.method} ${r.path}`).toMatchObject({ code: `no_${need}` });
      else expect(r.path, `${r.method} ${r.path}`).toMatch(/\/(search|eligible|board|room-token)$/);
    }
    // 寫死的清單：規則打錯字時，上面用同一條規則算的看不出來
    for (const [m, p] of [['POST', 'open-checkin'], ['POST', 'end'], ['POST', 'reopen'], ['POST', 'retreat'], ['POST', 'cleared/x/restore'], ['POST', 'rehearsal'], ['POST', 'rehearsal/restart'], ['DELETE', 'rehearsal'], ['POST', 'demo/restart'], ['POST', 'control-import'], ['POST', 'reconcile/x']] as const) expect(needs(m, `/events/${ev}/${p}`), p).toBe('live');
    for (const p of ['', '/flow', '/prizes', '/checkin', '/ready']) expect((await as(mate)('GET', `/api/events/${ev}${p}`)).status, p).toBe(200);
    // 網址換一種寫法繞不過去
    expect((await as(mate)('POST', `/api/events/${ev}/%6Fpen-checkin`, {})).status).not.toBe(200);
    expect(await admin('select status from events where id = $1', [ev])).toEqual([{ status: 'draft' }]);
  });

  it('只關改設定：不能改名單，照樣能正式開始與主控；只關控制現場：反過來', async () => {
    const ev = await make();
    await set(false, true);
    expect((await as(mate)('POST', `/api/events/${ev}/attendees`, { name: '新的人' })).json).toMatchObject({ code: 'no_edit' });
    expect((await live(mate, ev, 'control/take')).status).toBe(200);
    expect((await as(mate)('POST', `/api/events/${ev}/open-checkin`)).status).toBe(200);
    const next = await make();
    await set(true, false);
    expect((await as(mate)('POST', `/api/events/${next}/attendees`, { name: '新的人' })).status).toBeLessThan(300);
    expect((await as(mate)('POST', `/api/events/${next}/open-checkin`)).json).toMatchObject({ code: 'no_live' });
    expect((await as(mate)('POST', `/api/events/${next}/rehearsal`, { allHere: true })).json).toMatchObject({ code: 'no_live' });
    expect((await live(mate, next, 'control/take')).json).toMatchObject({ code: 'no_live' });
    expect((await live(mate, next, 'photos/act', { act: 'off', ids: [crypto.randomUUID()] })).json).toMatchObject({ code: 'no_live' });
    expect((await live(mate, next, 'control')).json).toMatchObject({ can: { edit: true, live: false, undo: false } });
  });

  it('定時開始也算控制現場：不能改時間，其他報到設定照樣能存', async () => {
    const ev = await make();
    await set(true, false);
    const at = new Date(Date.now() + 86_400_000).toISOString();
    expect((await as(mate)('PUT', `/api/events/${ev}/checkin-options`, { opensAt: at, walkInLottery: true })).json).toMatchObject({ code: 'no_live' });
    expect((await as(owner)('PUT', `/api/events/${ev}/checkin-options`, { opensAt: at, walkInLottery: true })).status).toBe(200);
    expect((await as(mate)('PUT', `/api/events/${ev}/checkin-options`, { opensAt: at, walkInLottery: false })).status).toBe(200);
    expect((await as(mate)('PUT', `/api/events/${ev}/checkin-options`, { opensAt: null, walkInLottery: false })).json).toMatchObject({ code: 'no_live' });
  });

  it('主控到一半被關掉控制現場：馬上收回、告訴房間；舊的那台不能再動；其他人不用確認就能接手；留操作紀錄', async () => {
    const ev = await make();
    const mine = (await live(mate, ev, 'control/take')).json as { epoch: number };
    controls.length = 0;
    expect((await set(true, false)).json).toMatchObject({ freed: 1, offline: 0, notTold: 0 });
    expect(controls).toHaveLength(1);
    expect(controls[0]).toMatchObject({ eventId: ev, epoch: mine.epoch + 1 });
    expect((await live(mate, ev, 'draw/select', { prize: crypto.randomUUID() })).json).toMatchObject({ code: 'no_live' });
    expect((await live(owner, ev, 'control', {}, OTHER)).json).toMatchObject({ holder: 'none' });
    expect((await live(owner, ev, 'control/take', {}, OTHER)).status).toBe(200);
    const [log] = await admin<{ detail: unknown }>("select detail from audit_log where org_id = $1 and action = 'member.rights' order by id desc limit 1", [orgId]);
    expect(log!.detail).toMatchObject({ user_id: mate.id, edit: true, live: false, undo: false });
  });

  it('同一台電腦換成沒有權限的人登入：主控權還掛在這台，他也不能操作', async () => {
    const ev = await make();
    expect((await live(owner, ev, 'control/take')).status).toBe(200);
    await set(true, false);
    expect((await live(mate, ev, 'draw/select', { prize: crypto.randomUUID() })).json).toMatchObject({ code: 'no_live' });
    expect((await live(owner, ev, 'control')).json).toMatchObject({ holder: 'me' });
  });

  it('離線進行中的不收回：那台要能回到線上；回來之後才擋', async () => {
    const ev = await make();
    const { epoch } = (await live(mate, ev, 'control/take')).json as { epoch: number };
    await admin("update events set offline_since = now(), offline_source = 'all' where id = $1", [ev]);
    expect((await set(true, false)).json).toMatchObject({ freed: 0, offline: 1 });
    const back = await live(mate, ev, 'offline/set', { on: false, epoch });
    expect(back.status, back.text).toBe(200);
    expect((await live(mate, ev, 'draw/select', { prize: crypto.randomUUID() })).json).toMatchObject({ code: 'no_live' });
    // 審查回歸：房間換畫面、音樂也看這個人；控台顯示只能看；不能再切成離線
    expect(await may(ev, mate)).toBe(false);
    expect((await live(mate, ev, 'control')).json).toMatchObject({ holder: 'other', can: { live: false } });
    expect((await live(mate, ev, 'offline/set', { on: true, epoch, source: 'all' })).json).toMatchObject({ code: 'no_live' });
  });

  it('審查回歸：擁有者的電腦換成沒有權限的人登入，不能切離線、不能下載名單；擁有者自己照常', async () => {
    const ev = await make();
    const { epoch } = (await live(owner, ev, 'control/take')).json as { epoch: number };
    await set(true, false);
    expect((await live(mate, ev, 'offline/set', { on: true, epoch, source: 'all' })).json).toMatchObject({ code: 'no_live' });
    expect([await may(ev, mate), await may(ev, owner)]).toEqual([false, true]);
    await admin("update events set offline_since = now(), offline_source = 'all' where id = $1", [ev]);
    expect((await live(mate, ev, 'offline/pack')).json).toMatchObject({ code: 'no_live' });
    expect(await may(ev, mate)).toBe(false);
    expect((await live(owner, ev, 'offline/pack')).status).toBe(200);
  });

  it('審查回歸：同一瞬間他按接手、擁有者關開關：不會兩邊都成功', async () => {
    const ev = await make();
    await asAdmin(async (c) => {
      // 接手寫到一半：這時候關開關要等它，等完要收得回來
      await c.query('begin');
      await c.query("update events set control_epoch = control_epoch + 1, control_device_hash = app.device_hash($2), control_user = $3 where id = $1", [ev, DEVICE, mate.id]);
      const closing = set(true, false);
      await new Promise((r) => setTimeout(r, 500));
      await c.query('commit');
      expect((await closing).json).toMatchObject({ freed: 1 });
    });
    expect((await live(owner, ev, 'control', {}, OTHER)).json).toMatchObject({ holder: 'none' });
  });

  it('房間沒回應：設定還是存了，回報有幾場沒通知到', async () => {
    const ev = await make();
    expect((await live(mate, ev, 'control/take')).status).toBe(200);
    room.down = true;
    expect((await set(true, false)).json).toMatchObject({ freed: 1, notTold: 1 });
    expect((await live(mate, ev, 'control')).json).toMatchObject({ holder: 'none' });
  });

  it('設為擁有者再改回成員：開關回到預設，不會帶著以前關掉的', async () => {
    await set(false, false, true);
    await as(owner)('PATCH', `/api/members/${mate.id}`, { role: 'owner' });
    expect((await as(mate)('GET', '/api/me')).json.org).toMatchObject({ rights: { edit: true, live: true, undo: true } });
    expect((await as(owner)('PATCH', `/api/members/${mate.id}`, { role: 'member' })).status).toBe(200);
    expect((await as(mate)('GET', '/api/me')).json.org).toMatchObject({ rights: { edit: true, live: true, undo: false } });
  });
});
