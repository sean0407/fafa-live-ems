import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { secretFromString, signRoomToken } from '@fafa/core';
import { call, controls, quizzes, room, roomDevices } from './api-client';
import type { RoomDevice } from '../src/watch';
import { asAdmin, asApp, createUser, local, type TestUser } from './local-db';

// T14：主控權（AC-OFF-07）。只有主控的那台裝置能抽獎與控制問答；接手要確認；接手後舊主控一律被擋下。

const SECRET = secretFromString('test-room-secret-test-room-secret');
const A = 'device-aaaaaaaa-0001';
const B = 'device-bbbbbbbb-0002';
let owner: TestUser;
let member: TestUser;
let orgId: string;
let other: TestUser;

/** 用應用程式的資料庫角色（房間用的那一個）執行一句 SQL */
const appQ = (sql: string, params: unknown[] = []) => asApp({}, async (c) => (await c.query(sql, params)).rows as { v: unknown }[]);
const admin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const api = (method: string, path: string, body?: unknown) => call(method, path, { user: owner, org: orgId, body });

beforeAll(async () => {
  owner = await createUser('control');
  orgId = (await asApp({ userId: owner.id }, async (c) => (await c.query('select app.create_org($1) as id', ['主控測試公司'])).rows[0] as { id: string })).id;
  member = await createUser('control-member');
  await admin("insert into org_members (org_id, user_id, role) values ($1, $2, 'member')", [orgId, member.id]);
  other = await createUser('control-other');
  await asApp({ userId: other.id }, (c) => c.query('select app.create_org($1)', ['別家公司']));
}, 60_000);
beforeEach(() => { controls.length = 0; room.down = false; });

async function makeEvent() {
  const res = await api('POST', '/api/events', { name: '主控測試', date: '2027-01-22' });
  const ev = res.json.event as { id: string };
  await admin('update events set activated_at = now(), attendee_limit = 5000 where id = $1', [ev.id]);
  const rows = await admin<{ id: string }>(
    `select app.attendee_insert($1, $2, jsonb_build_object('name', '同仁' || g, 'employee_no', 'C' || g), 'manual', $3, null) as id from generate_series(1, 6) g`, [orgId, ev.id, owner.id]);
  expect((await api('POST', `/api/events/${ev.id}/open-checkin`)).status).toBe(200);
  await admin("select app.checkin_record($1, a, gen_random_uuid(), 'search', null, false) from unnest($2::uuid[]) a", [ev.id, rows.map((r) => r.id)]);
  const prize = await api('POST', `/api/events/${ev.id}/prizes`, { name: '頭獎', quantity: 3, perDraw: 1, animation: 'slot' });
  return { id: ev.id, prize: prize.json.id as string };
}
async function token(eventId: string, device: string | null, user = owner.id, role: 'console' | 'stage' = 'console') {
  const x = Math.floor(Date.now() / 1000) + 600;
  return signRoomToken(SECRET, { e: eventId, r: role, u: user, i: x - 600, x, ...(device ? { d: device } : {}) });
}
const live = async (eventId: string, path: string, device: string | null, body: unknown = {}, user = owner.id) =>
  call('POST', `/api/live/${eventId}/${path}`, { body, headers: { authorization: `Room ${await token(eventId, device, user)}` } });
const start = async (eventId: string, prize: string, device: string | null, epoch: number, request = crypto.randomUUID()) => {
  const sel = await live(eventId, 'draw/select', device, { prize });
  return sel.status !== 200 ? sel : live(eventId, 'draw/start', device, { prize, epoch, request, version: sel.json.version, count: (sel.json.view as { count: number }).count });
};

describe('主控權（AC-OFF-07）', () => {
  it('後台總覽看得出控台使用中（AC-CON-26）：正式與彩排各看各的；裝置代號不送出來；彩排的控台知道原本是哪一場', async () => {
    const ev = await makeEvent();
    const clone = (await api('POST', `/api/events/${ev.id}/rehearsal`, { allHere: false })).json.rehearsal as string;
    const ready = async () => (await api('GET', `/api/events/${ev.id}/ready`)).json;
    expect(await ready()).toMatchObject({ console: 'off', rehearsalConsole: 'off' });
    expect((await live(ev.id, 'control', A)).json).toMatchObject({ rehearsal: false, of: null });
    expect((await live(clone, 'control', B)).json).toMatchObject({ rehearsal: true, of: ev.id });
    expect((await live(clone, 'control/take', B)).status).toBe(200);
    const dev = controls.at(-1)!.key.slice(0, 8);
    const at = (seen: number) => [{ role: 'console', key: `console:${dev}`, dev, seen }];
    roomDevices.set(clone, at(Date.now()) as RoomDevice[]);
    const seen = await call('GET', `/api/events/${ev.id}/ready`, { user: owner, org: orgId });
    expect(seen.json).toMatchObject({ console: 'off', rehearsalConsole: 'on' });
    expect(seen.text).not.toContain(dev);
    expect(seen.json).not.toHaveProperty('holder');
    expect(seen.json).not.toHaveProperty('clone');
    roomDevices.set(clone, at(Date.now() - 10 * 60_000) as RoomDevice[]);
    expect(await ready()).toMatchObject({ rehearsalConsole: 'away' });
    // 房間問不到：總覽照樣讀得到，只是不說有沒有人在用
    room.down = true;
    expect(await ready()).toMatchObject({ console: 'off', rehearsalConsole: 'unknown' });
    room.down = false;
    roomDevices.delete(clone);
  });

  it('還沒有人開場：每一台都只能看，抽獎、問答都被擋下；開場後這台是主控，世代編號加一並通知房間', async () => {
    const ev = await makeEvent();
    expect((await live(ev.id, 'control', A)).json).toMatchObject({ epoch: 0, holder: 'none' });
    // 看得到面板，但不能操作
    expect((await live(ev.id, 'draw/board', A)).status).toBe(200);
    for (const [path, body] of [
      ['draw/select', { prize: ev.prize }], ['draw/start', { prize: ev.prize, epoch: 0, request: crypto.randomUUID(), version: 1, count: 1 }],
      ['draw/bonus', { epoch: 0, request: crypto.randomUUID(), name: '加碼', quantity: 1 }],
      ['quiz/start', { quiz: crypto.randomUUID(), epoch: 0, request: crypto.randomUUID() }],
      ['quiz/command', { game: crypto.randomUUID(), cmd: 'next', step: 0, epoch: 0 }],
      ['team/command', { game: crypto.randomUUID(), cmd: 'next', step: 0, epoch: 0 }],
    ] as const) {
      const r = await live(ev.id, path, A, body);
      expect([r.status, r.json.code], path).toEqual([409, 'not_holder']);
    }
    expect(await admin('select count(*)::int as n from draws where event_id = $1', [ev.id])).toEqual([{ n: 0 }]);

    const took = await live(ev.id, 'control/take', A);
    expect(took.status, took.text).toBe(200);
    expect(took.json).toMatchObject({ epoch: 1, holder: 'me', changed: true });
    expect(controls).toMatchObject([{ eventId: ev.id, epoch: 1 }]);
    expect(controls[0]!.key).toMatch(/^[0-9a-f]{64}$/);
    // 資料庫只存裝置編號的雜湊
    const [row] = await admin<{ control_device_hash: string; control_user: string }>('select control_device_hash, control_user from events where id = $1', [ev.id]);
    expect(row).toEqual({ control_device_hash: controls[0]!.key, control_user: owner.id });
    expect(JSON.stringify(row)).not.toContain(A);
    expect((await start(ev.id, ev.prize, A, 1)).status).toBe(200);
    expect(await admin("select action, detail from audit_log where event_id = $1 and action = 'control.take'", [ev.id])).toEqual([{ action: 'control.take', detail: { epoch: 1, takeover: false } }]);
  });

  it('目前連線人數（AC-LIV-04）：控台問得到；房間沒回應是 503；別家公司、舞台的憑證都擋下', async () => {
    const ev = await makeEvent();
    expect((await live(ev.id, 'connections', A)).json).toEqual({ attendees: 12, partial: false });
    // 不是主控的控台也看得到
    expect((await live(ev.id, 'connections', B, {}, member.id)).status).toBe(200);
    expect((await live(ev.id, 'connections', A, {}, other.id)).status).toBe(401);
    expect((await call('POST', `/api/live/${ev.id}/connections`, { body: {}, headers: { authorization: `Room ${await token(ev.id, A, owner.id, 'stage')}` } })).status).toBe(403);
    room.down = true;
    expect((await live(ev.id, 'connections', A)).status).toBe(503);
    room.down = false;
  });

  it('重新整理後主控權還在：同一台再取得一次，世代編號不變；房間沒回應時回 503，再按一次就好', async () => {
    const ev = await makeEvent();
    expect((await live(ev.id, 'control/take', A)).json.epoch).toBe(1);
    room.down = true;
    expect((await live(ev.id, 'control/take', A)).status).toBe(503);
    room.down = false;
    const again = await live(ev.id, 'control/take', A);
    expect(again.json).toMatchObject({ epoch: 1, holder: 'me', changed: false });
    expect((await live(ev.id, 'control', A)).json).toMatchObject({ epoch: 1, holder: 'me' });
    expect(await admin("select count(*)::int as n from audit_log where event_id = $1 and action = 'control.take'", [ev.id])).toEqual([{ n: 1 }]);
  });

  it('第二台只能看；接手要帶確認時看到的世代編號；接手後舊主控的抽獎與揭曉一律被擋下', async () => {
    const ev = await makeEvent();
    await live(ev.id, 'control/take', A);
    const first = await start(ev.id, ev.prize, A, 1);
    expect(first.status).toBe(200);
    const draw = (first.json.view as { id: string }).id;

    // 第二台（另一位成員的另一台電腦）：看得到狀態，不能操作，也不能不經確認就拿走
    expect((await live(ev.id, 'control', B, {}, member.id)).json).toMatchObject({ epoch: 1, holder: 'other' });
    expect((await live(ev.id, 'draw/reveal', B, { draw, epoch: 1 }, member.id)).json.code).toBe('not_holder');
    const blind = await live(ev.id, 'control/take', B, {}, member.id);
    expect([blind.status, blind.json.code]).toEqual([409, 'control_held']);
    // 確認框上看到的是舊的世代編號（這段時間又換過人）：不接手
    expect((await live(ev.id, 'control/take', B, { expect: 0 }, member.id)).json.code).toBe('control_held');

    const took = await live(ev.id, 'control/take', B, { expect: 1 }, member.id);
    expect(took.json).toMatchObject({ epoch: 2, holder: 'me', changed: true });
    expect((await admin("select detail from audit_log where event_id = $1 and action = 'control.take' order by id", [ev.id])).map((r) => r.detail)).toEqual([{ epoch: 1, takeover: false }, { epoch: 2, takeover: true }]);

    // 舊主控：揭曉、再抽一輪、問答都被擋下（就算它猜到新的世代編號）
    expect((await live(ev.id, 'control', A)).json).toMatchObject({ epoch: 2, holder: 'other' });
    for (const epoch of [1, 2]) {
      expect((await live(ev.id, 'draw/reveal', A, { draw, epoch })).json.code, `epoch ${epoch}`).toBe('not_holder');
      expect((await live(ev.id, 'draw/start', A, { prize: ev.prize, epoch, request: crypto.randomUUID(), version: 1, count: 1 })).json.code).toBe('not_holder');
    }
    // 新主控接著揭曉：帶舊的世代編號不行，帶新的可以
    expect((await live(ev.id, 'draw/reveal', B, { draw, epoch: 1 }, member.id)).json.code).toBe('control_lost');
    expect((await live(ev.id, 'draw/reveal', B, { draw, epoch: 2 }, member.id)).status).toBe(200);
  });

  it('舊主控在被接手的同一瞬間送出抽獎：不是在接手前完成，就是被擋下，不會有世代編號比主控還新的抽獎', async () => {
    const ev = await makeEvent();
    await live(ev.id, 'control/take', A);
    const sel = await live(ev.id, 'draw/select', A, { prize: ev.prize });
    const body = { prize: ev.prize, epoch: 1, request: crypto.randomUUID(), version: sel.json.version, count: 1 };
    const [drawn, took] = await Promise.all([live(ev.id, 'draw/start', A, body), live(ev.id, 'control/take', B, { expect: 1 }, member.id)]);
    expect(took.status, took.text).toBe(200);
    const rows = await admin<{ control_epoch: number }>('select control_epoch from draws where event_id = $1', [ev.id]);
    if (drawn.status === 200) expect(rows).toEqual([{ control_epoch: 1 }]);
    else {
      expect(['not_holder', 'control_lost']).toContain(drawn.json.code);
      expect(rows).toEqual([]);
    }
    // 之後舊主控重送同一個請求也不會再抽
    const again = await live(ev.id, 'draw/start', A, body);
    expect(again.json.code).toBe('not_holder');
    expect(await admin('select count(*)::int as n from draws where event_id = $1', [ev.id])).toEqual([{ n: rows.length }]);
  });

  it('資料庫層：就算繞過 API 的裝置檢查，舊的世代編號也開始不了抽獎', async () => {
    const ev = await makeEvent();
    await live(ev.id, 'control/take', A);
    await live(ev.id, 'control/take', B, { expect: 1 });
    await expect(asApp({}, (c) => c.query('select app.draw_start($1, $2, $3, 1, gen_random_uuid(), 1, 1, false)', [ev.id, owner.id, ev.prize]))).rejects.toThrow(/control_lost/);
  });

  it('審查回歸：舊主控帶「下一個世代編號」搶在接手的同一瞬間送出也沒用——裝置、世代編號、抽獎在同一筆交易裡確認', async () => {
    const ev = await makeEvent();
    await live(ev.id, 'control/take', A);
    const sel = await live(ev.id, 'draw/select', A, { prize: ev.prize });
    const body = (epoch: number) => ({ prize: ev.prize, epoch, request: crypto.randomUUID(), version: sel.json.version, count: 1 });
    // 接手之前：帶下一個編號被擋下（世代對不上）
    expect((await live(ev.id, 'draw/start', A, body(2))).json.code).toBe('control_lost');
    // 資料庫這一層，把「確認」和「接手」的先後排出來：
    const { default: pg } = await import('pg');
    const a = new pg.Client({ connectionString: local.dbUrl }); const b = new pg.Client({ connectionString: local.dbUrl });
    await a.connect(); await b.connect();
    try {
      // 1. 舊主控的確認先進交易（還沒結束）：接手只能排在後面等
      await a.query('begin');
      expect((await a.query('select app.live_gate($1, $2, $3, 1) as v', [ev.id, owner.id, A])).rows[0].v).toBe(1);
      // 同一筆交易裡帶下一個編號：擋下
      await a.query('savepoint s');
      await expect(a.query('select app.live_gate($1, $2, $3, 2)', [ev.id, owner.id, A])).rejects.toThrow(/fafa:control_lost/);
      await a.query('rollback to savepoint s');
      let took = false;
      const taking = b.query('select app.live_control_take($1, $2, $3, 1)', [ev.id, member.id, B]).then(() => { took = true; });
      await new Promise((r) => setTimeout(r, 300));
      expect(took).toBe(false);
      await a.query('commit');
      await taking;
      // 2. 接手完成之後：舊主控的裝置不管帶哪個編號都不是主控
      for (const epoch of [1, 2, 3]) await expect(a.query('select app.live_gate($1, $2, $3, $4)', [ev.id, owner.id, A, epoch])).rejects.toThrow(/fafa:not_holder/);
      // 沒有裝置編號也不是
      await expect(a.query('select app.live_gate($1, $2, null, 2)', [ev.id, member.id])).rejects.toThrow(/fafa:not_holder/);
      expect((await a.query('select app.live_gate($1, $2, $3, 2) as v', [ev.id, member.id, B])).rows[0].v).toBe(2);
    } finally { await a.end(); await b.end(); }
    // API：接手之後舊主控帶新的世代編號，每一種操作都被擋下，沒有任何抽獎寫進去
    for (const [path, b2] of [
      ['draw/start', body(2)], ['draw/select', { prize: ev.prize }], ['draw/select', { prize: null }],
      ['draw/bonus', { epoch: 2, request: crypto.randomUUID(), name: '加碼', quantity: 1 }],
      ['quiz/start', { quiz: crypto.randomUUID(), epoch: 2, request: crypto.randomUUID() }],
      ['quiz/command', { game: crypto.randomUUID(), cmd: 'next', step: 0, epoch: 2 }],
      ['team/command', { game: crypto.randomUUID(), cmd: 'next', step: 0, epoch: 2 }],
    ] as const) {
      expect([path, (await live(ev.id, path, A, b2)).json.code]).toEqual([path, 'not_holder']);
    }
    expect(await admin('select count(*)::int as n from draws where event_id = $1', [ev.id])).toEqual([{ n: 0 }]);
  });

  it('審查回歸：房間在佇列裡執行問答指令、放行場景切換前問資料庫——世代換了、切到離線、活動不見了都擋下；room_live 回現在的實際狀態', async () => {
    const ev = await makeEvent();
    const gate = (epoch: number | null) => appQ('select app.room_gate($1, $2) as v', [ev.id, epoch]);
    // 還沒有人開場
    await expect(gate(0)).rejects.toThrow(/fafa:control_lost/);
    expect((await appQ('select app.room_live($1) as v', [ev.id]))[0]!.v).toEqual({ control: null, offline: null });
    await live(ev.id, 'control/take', A);
    expect((await gate(1))[0]!.v).toBe(1);
    await expect(gate(null)).rejects.toThrow(/fafa:control_lost/);
    await expect(gate(2)).rejects.toThrow(/fafa:control_lost/);
    const now = (await appQ('select app.room_live($1) as v', [ev.id]))[0]!.v as { control: { epoch: number; key: string }; offline: unknown };
    expect(now.control.epoch).toBe(1);
    expect(now.control.key).toMatch(/^[0-9a-f]{64}$/);
    // 換主控：舊的世代編號過不了，作廢題目的那一步也不會執行（先確認再作廢，同一筆交易）
    expect((await live(ev.id, 'control/take', B, { expect: 1 }, member.id)).status).toBe(200);
    await expect(gate(1)).rejects.toThrow(/fafa:control_lost/);
    await expect(appQ('select app.quiz_void_held($1, $2, 0, 1)', [ev.id, crypto.randomUUID()])).rejects.toThrow(/fafa:control_lost/);
    expect((await gate(2))[0]!.v).toBe(2);
    // 切到離線：擋下；room_live 看得到離線
    expect((await live(ev.id, 'offline/set', B, { on: true, source: 'synced', epoch: 2 }, member.id)).status).toBe(200);
    await expect(gate(2)).rejects.toThrow(/fafa:event_offline/);
    expect(((await appQ('select app.room_live($1) as v', [ev.id]))[0]!.v as { offline: { source: string } }).offline.source).toBe('synced');
    // 活動不存在（彩排分身刪掉了）
    await expect(appQ('select app.room_gate($1, 1)', [crypto.randomUUID()])).rejects.toThrow(/fafa:control_lost/);
    expect((await appQ('select app.room_live($1) as v', [crypto.randomUUID()]))).toEqual([{ v: null }]);
  });

  it('審查回歸：問答的世代編號要和剛確認過裝置的那一個一樣；帶別的編號（包含下一個）不會交給房間', async () => {
    const ev = await makeEvent();
    await live(ev.id, 'control/take', A);
    const quiz = (await api('POST', `/api/events/${ev.id}/quizzes`, { name: '第一輪' })).json.id as string;
    quizzes.started.length = 0; quizzes.commands.length = 0; quizzes.teamCommands.length = 0;
    for (const epoch of [0, 2]) {
      expect((await live(ev.id, 'quiz/start', A, { quiz, epoch, request: crypto.randomUUID() })).json.code).toBe('control_lost');
      expect((await live(ev.id, 'quiz/command', A, { game: crypto.randomUUID(), cmd: 'next', step: 0, epoch })).json.code).toBe('control_lost');
      expect((await live(ev.id, 'team/command', A, { game: crypto.randomUUID(), cmd: 'next', step: 0, epoch })).json.code).toBe('control_lost');
    }
    expect([quizzes.started.length, quizzes.commands.length, quizzes.teamCommands.length]).toEqual([0, 0, 0]);
  });

  it('憑證沒有裝置編號、舞台的憑證、別家公司的人、過了使用期限的活動：都不能取得主控權', async () => {
    const ev = await makeEvent();
    expect((await live(ev.id, 'control/take', null)).status).toBe(400);
    expect((await live(ev.id, 'control', null)).json).toMatchObject({ holder: 'none' });
    const x = Math.floor(Date.now() / 1000) + 600;
    const stage = await signRoomToken(SECRET, { e: ev.id, r: 'stage', u: owner.id, i: x - 600, x, d: A });
    expect((await call('POST', `/api/live/${ev.id}/control/take`, { body: {}, headers: { authorization: `Room ${stage}` } })).status).toBe(403);
    expect((await live(ev.id, 'control/take', A, {}, other.id)).status).toBe(401);
    expect((await live(ev.id, 'control', A, {}, other.id)).status).toBe(401);
    expect((await call('POST', `/api/live/${ev.id}/control/take`, { body: {} })).status).toBe(401);
    // 結束了還能接手（換散場的畫面），見 ended.test.ts；只能查看之後才不行
    await admin("update events set status = 'readonly' where id = $1", [ev.id]);
    const closed = await live(ev.id, 'control/take', A);
    expect([closed.status, closed.json.code]).toEqual([409, 'event_closed']);
    expect(await admin('select control_epoch, control_device_hash from events where id = $1', [ev.id])).toEqual([{ control_epoch: 0, control_device_hash: null }]);
    expect(controls).toEqual([]);
  });

  it('換連線憑證時帶上裝置編號：格式不對的不放進憑證（那台只能看）', async () => {
    const ev = await makeEvent();
    const ok = await api('POST', `/api/events/${ev.id}/room-token`, { role: 'console', device: A });
    expect(JSON.parse(atob((ok.json.token as string).split('.')[0]!.replace(/-/g, '+').replace(/_/g, '/')))).toMatchObject({ r: 'console', d: A, u: owner.id });
    for (const device of ['short', 'has space in the id!!', 'x'.repeat(65), 123]) {
      const r = await api('POST', `/api/events/${ev.id}/room-token`, { role: 'console', device });
      expect(JSON.parse(atob((r.json.token as string).split('.')[0]!.replace(/-/g, '+').replace(/_/g, '/'))).d, String(device)).toBeUndefined();
    }
    // 舞台的憑證也帶裝置編號（顧場畫面分辨是哪一台），但就算和主控同一台，也不能拿來操作
    expect((await live(ev.id, 'control/take', A)).status).toBe(200);
    const st = await api('POST', `/api/events/${ev.id}/room-token`, { role: 'stage', device: A });
    expect(JSON.parse(atob((st.json.token as string).split('.')[0]!.replace(/-/g, '+').replace(/_/g, '/')))).toMatchObject({ r: 'stage', d: A });
    for (const path of ['control', 'control/take', 'draw/start']) {
      const r = await call('POST', `/api/live/${ev.id}/${path}`, { body: {}, headers: { authorization: `Room ${st.json.token as string}` } });
      expect(r.status, path).toBe(403);
    }
  });
});
