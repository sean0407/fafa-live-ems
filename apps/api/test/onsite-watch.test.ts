import { createHash } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { secretFromString, signRoomToken } from '@fafa/core';
import { call, room, roomDevices, TEST_DEVICE, holdControl } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// 顧場畫面：誰看得到、現場電腦怎麼回報錯誤、存了什麼。需要本機 Supabase。規則的純計算在 watch.test.ts。

const SECRET = secretFromString('test-room-secret-test-room-secret');
const DEV = createHash('sha256').update(TEST_DEVICE).digest('hex').slice(0, 8);
const admin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
let owner: TestUser; let member: TestUser; let other: TestUser;
let orgId: string; let otherOrg: string;

beforeAll(async () => {
  owner = await createUser('watch'); member = await createUser('watch-member'); other = await createUser('watch-other');
  const org = (u: TestUser, name: string) => asApp({ userId: u.id }, async (c) => (await c.query('select app.create_org($1) as id', [name])).rows[0].id as string);
  orgId = await org(owner, '顧場測試公司'); otherOrg = await org(other, '別家公司');
  await admin("insert into org_members (org_id, user_id, role) values ($1, $2, 'member')", [orgId, member.id]);
}, 60_000);
beforeEach(() => { room.down = false; roomDevices.clear(); });

const makeEvent = async (as = owner, org = orgId) => (await call('POST', '/api/events', { user: as, org, body: { name: '顧場測試', date: '2027-01-22' } })).json.event as { id: string; code: string };
const hostToken = (e: string, o: Record<string, unknown> = {}) => {
  const x = Math.floor(Date.now() / 1000) + 600;
  return signRoomToken(SECRET, { e, r: 'console', u: owner.id, i: x - 600, x, d: TEST_DEVICE, ...o } as Parameters<typeof signRoomToken>[1]);
};
const boom = { errors: [{ name: 'TypeError', place: 'index-abc.js:1:2345', n: 2, message: '王小明 is undefined' }] };
const report = async (e: string, token: string | Promise<string>, body: unknown = boom) =>
  call('POST', `/api/live/${e}/report`, { body, headers: { authorization: `Room ${await token}` } });
const watch = (id: string, user = owner, org = orgId) => call('GET', `/api/events/${id}/watch`, { user, org });
const rows = (id: string) => admin<{ kind: string; device: string; name: string; place: string; count: number }>('select kind, device, name, place, count from device_errors where event_id = $1 order by id', [id]);
async function station(ev: { id: string; code: string }, name = '門口 A') {
  const link = (await call('POST', `/api/events/${ev.id}/staff-links`, { user: owner, org: orgId, body: { label: '入口' } })).json.link as { id: string; url: string; pin: string };
  const res = await call('POST', `/api/station/${ev.code}/login`, { body: { key: link.url.split('#k=')[1], pin: link.pin, name } });
  return { link: link.id, token: res.json.token as string };
}
async function pairing(eventId: string): Promise<string> {
  return (await admin<{ id: string }>(`insert into stage_pairings (org_id, event_id, code_hash, secret_hash, expires_at, paired_at, last_seen_at)
    values ($1, $2, md5(random()::text) || md5(random()::text), md5(random()::text) || md5(random()::text), now() + interval '5 minutes', now(), now()) returning id`, [orgId, eventId]))[0]!.id;
}

describe('顧場畫面', () => {
  it('控台、配對的舞台、報到站都看得到；錯誤掛在那一台；一般成員也看得到；沒有使用者編號與原始訊息', async () => {
    const ev = await makeEvent();
    await holdControl(ev.id);
    const p = await pairing(ev.id);
    const st = await station(ev);
    roomDevices.set(ev.id, [
      { role: 'console', key: `console:${DEV}`, dev: DEV, user: owner.id, os: 'Mac', seen: Date.now() },
      { role: 'stage', key: `stage:${p}`, pairing: p, os: 'Windows', seen: Date.now() - 200_000 },
    ]);
    expect((await report(ev.id, hostToken(ev.id))).status).toBe(204);
    expect((await report(ev.id, hostToken(ev.id))).status).toBe(204);
    expect((await report(ev.id, hostToken(ev.id, { r: 'stage', u: undefined, d: undefined, p }))).status).toBe(204);
    expect((await call('POST', '/api/station/report', { body: boom, headers: { authorization: `Station ${st.token}` } })).status).toBe(204);
    const res = await watch(ev.id, member);
    expect(res.status, res.text).toBe(200);
    const list = res.json.devices as { kind: string; state: string; holder: boolean; name: string | null; errors: { count: number }[] }[];
    expect(list.map((d) => [d.kind, d.state, d.holder, d.name, d.errors.map((x) => x.count)])).toEqual([
      ['stage', 'quiet', false, null, [2]], ['console', 'online', true, null, [4]], ['station', 'online', false, '門口 A', [2]]]);
    expect(res.json).toMatchObject({ room: true, offline: false, others: [], server: [] });
    expect(res.text).not.toMatch(/王小明|undefined|members/);
    expect(res.text).not.toContain(owner.id);
    expect(JSON.stringify(await rows(ev.id))).not.toContain('王小明');
  });

  it('房間沒有回應：照樣回報到站與錯誤，並說明問不到', async () => {
    const ev = await makeEvent();
    await station(ev);
    room.down = true;
    const res = await watch(ev.id);
    expect(res.status).toBe(200);
    expect(res.json.room).toBe(false);
    expect((res.json.devices as { kind: string }[]).map((d) => d.kind)).toEqual(['station']);
  });

  it('別家公司看不到；連結停用、登入過期的報到站不列', async () => {
    const ev = await makeEvent();
    const a = await station(ev, '會停用');
    await station(ev, '會過期');
    expect((await watch(ev.id, other, otherOrg)).status).toBe(404);
    expect((await watch(ev.id, other, orgId)).status).toBe(403);
    await admin('update staff_links set revoked_at = now() where id = $1', [a.link]);
    await admin("update stations set expires_at = now() where event_id = $1 and name = '會過期'", [ev.id]);
    expect((await watch(ev.id)).json.devices).toEqual([]);
    // 繞過 API 直接呼叫資料庫函式，別家公司也拿不到
    expect(await asApp({ userId: other.id, orgId: otherOrg }, async (c) => (await c.query('select app.event_watch($1) as v', [ev.id])).rows)).toEqual([{ v: null }]);
  });
});

describe('現場電腦回報錯誤', () => {
  it('憑證不對都不收：別場活動、參加者、已移除的成員、解除的配對、停用的報到站', async () => {
    const ev = await makeEvent(); const ev2 = await makeEvent();
    const p = await pairing(ev.id);
    const asStage = { r: 'stage', u: undefined, d: undefined, p };
    for (const [why, token] of Object.entries({
      別場活動: await hostToken(ev2.id), 參加者: await hostToken(ev.id, { r: 'attendee', a: owner.id }), 別家公司的人: await hostToken(ev.id, { u: other.id }),
      兩種身分都帶: await hostToken(ev.id, { r: 'stage', p }), 亂寫的: 'x'.repeat(40),
    })) expect((await report(ev.id, token)).status, why).toBe(401);
    expect((await report(ev.id, hostToken(ev.id, asStage))).status).toBe(204);
    await admin('update stage_pairings set revoked_at = now() where id = $1', [p]);
    expect((await report(ev.id, hostToken(ev.id, asStage))).status).toBe(401);
    const st = await station(ev);
    await admin('update staff_links set revoked_at = now() where id = $1', [st.link]);
    expect((await call('POST', '/api/station/report', { body: boom, headers: { authorization: `Station ${st.token}` } })).status).toBe(401);
    expect((await call('POST', '/api/station/report', { body: boom })).status).toBe(401);
    expect(await rows(ev.id)).toHaveLength(1);
    expect(await rows(ev2.id)).toEqual([]);
  });

  it('只存形狀對的；同一種合成一列；每場最多 200 種，留最近的', async () => {
    const ev = await makeEvent();
    const token = await hostToken(ev.id);
    await report(ev.id, token, { errors: [{ name: '王小明', place: 'a.js:1:1' }, { name: 'Error', place: '/api/王小明' }, { name: 'Error', place: '' }] });
    expect(await rows(ev.id)).toEqual([{ kind: 'console', device: DEV, name: 'Error', place: '', count: 2 }]);
    // 資料庫自己也擋（不只靠 API 整理過）
    await admin('select app.device_errors_add($1, $2, $3, $4::jsonb)', [ev.id, 'console', DEV, JSON.stringify([{ name: '王小明' }, { name: 'Error', place: '王小明' }, { name: 'Error', n: '9e9' }])]);
    expect(await rows(ev.id)).toEqual([{ kind: 'console', device: DEV, name: 'Error', place: '', count: 3 }]);
    for (let i = 0; i < 11; i += 1) await report(ev.id, token, { errors: Array.from({ length: 20 }, (_, k) => ({ name: 'Error', place: `a.js:${i}:${k}` })) });
    const all = await rows(ev.id);
    expect(all).toHaveLength(200);
    expect(all.some((r) => r.place === '')).toBe(false);
    expect(all.at(-1)!.place).toBe('a.js:10:19');
  }, 30_000);

  it('兩台同時寫：上限守得住；錯誤回報不更新報到站的最後回應，也不會讓活動自動開放報到', async () => {
    const ev = await makeEvent();
    const batch = (f: string) => JSON.stringify(Array.from({ length: 20 }, (_, i) => ({ name: 'Error', place: `${f}.js:${i}:1` })));
    for (let i = 0; i < 10; i += 1) await admin('select app.device_errors_add($1, $2, $3, $4::jsonb)', [ev.id, 'console', DEV, batch(`a${i}`)]);
    await Promise.all(['x', 'y', 'z', 'w'].map((f) => admin('select app.device_errors_add($1, $2, $3, $4::jsonb)', [ev.id, 'console', DEV, batch(f)])));
    expect(await rows(ev.id)).toHaveLength(200);

    const ev2 = await makeEvent();
    const st = await station(ev2);
    await admin("update stations set last_seen_at = now() - interval '10 minutes' where event_id = $1", [ev2.id]);
    await admin("update events set checkin_opens_at = now() - interval '1 minute' where id = $1", [ev2.id]);
    expect((await call('POST', '/api/station/report', { body: boom, headers: { authorization: `Station ${st.token}` } })).status).toBe(204);
    expect((await watch(ev2.id)).json.devices).toMatchObject([{ state: 'quiet', errors: [{ count: 2 }] }]);
    expect((await admin<{ status: string }>('select status from events where id = $1', [ev2.id]))[0]!.status).toBe('draft');
  }, 30_000);

  it('報到站登出：憑證馬上失效、不再列；登出別人的不行', async () => {
    const ev = await makeEvent();
    const a = await station(ev, '甲'); const b = await station(ev, '乙');
    const as = (token: string, method: string, path: string) => call(method, path, { headers: { authorization: `Station ${token}` } });
    expect((await as(a.token, 'POST', '/api/station/logout')).status).toBe(204);
    expect((await as(a.token, 'POST', '/api/station/logout')).status).toBe(204);
    expect((await call('POST', '/api/station/logout', {})).status).toBe(401);
    expect((await as(a.token, 'GET', '/api/station/state')).status).toBe(401);
    expect((await as(b.token, 'GET', '/api/station/state')).status).toBe(200);
    expect((await watch(ev.id)).json.devices).toMatchObject([{ name: '乙' }]);
  });

  it('同一個瀏覽器重新登入只列一台；另一個瀏覽器用同名登入是另一台', async () => {
    const ev = await makeEvent();
    const link = (await call('POST', `/api/events/${ev.id}/staff-links`, { user: owner, org: orgId, body: { label: '入口' } })).json.link as { url: string; pin: string };
    for (const device of ['browser-one-000001', 'browser-one-000001', 'browser-two-000002', '格式不對']) {
      expect((await call('POST', `/api/station/${ev.code}/login`, { body: { key: link.url.split('#k=')[1], pin: link.pin, name: '門口', device } })).status).toBe(200);
    }
    expect(await admin('select count(*)::int as n from stations where event_id = $1', [ev.id])).toEqual([{ n: 4 }]);
    const res = await watch(ev.id);
    expect(res.json.devices).toHaveLength(3);
    expect(res.text).not.toContain('browser-one');
  });

  it('應用程式角色讀不到表、不能繞過憑證寫；30 天後清掉；活動刪掉時一起刪；不會算進平台的錯誤', async () => {
    const ev = await makeEvent();
    await report(ev.id, hostToken(ev.id));
    await expect(asApp({ userId: owner.id, orgId }, (c) => c.query('select * from device_errors'))).rejects.toThrow(/permission denied/);
    await expect(asApp({ userId: owner.id, orgId }, (c) => c.query("select app.device_errors_add($1, 'console', 'aaaaaaaa', '[]'::jsonb)", [ev.id]))).rejects.toThrow(/permission denied/);
    expect(await admin('select 1 from error_events where event_id = $1', [ev.id])).toEqual([]);
    await admin("update device_errors set last_at = now() - interval '31 days' where event_id = $1", [ev.id]);
    expect((await watch(ev.id)).json.others).toEqual([]);
    // 只跑這一段：整套自動刪除會刪到同時在跑的其他測試的活動。排程跑的 retention_run_now 會呼叫它
    expect((await admin<{ n: number }>('select app.device_errors_prune(now()) as n'))[0]!.n).toBeGreaterThanOrEqual(1);
    expect((await admin<{ d: string }>("select pg_get_functiondef('app.retention_run_now()'::regprocedure) as d"))[0]!.d).toContain('d := app.device_errors_prune(now());');
    expect(await rows(ev.id)).toEqual([]);
    await report(ev.id, hostToken(ev.id));
    await admin('delete from events where id = $1', [ev.id]);
    expect(await rows(ev.id)).toEqual([]);
  });
});
