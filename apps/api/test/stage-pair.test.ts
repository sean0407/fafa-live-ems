import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { secretFromString, signRoomToken, verifyRoomToken } from '@fafa/core';
import { call, holdControl, limiter, room, TEST_DEVICE, unpaired } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// T14：舞台配對（AC-LIV-02）。另一台電腦（沒有登入）顯示 6 碼配對碼，控台輸入後換到只能顯示的憑證；可解除。

const SECRET = secretFromString('test-room-secret-test-room-secret');
let owner: TestUser;
let orgId: string;
let other: TestUser;
const admin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const api = (method: string, path: string, body?: unknown) => call(method, path, { user: owner, org: orgId, body });

beforeAll(async () => {
  owner = await createUser('pair');
  orgId = (await asApp({ userId: owner.id }, async (c) => (await c.query('select app.create_org($1) as id', ['配對測試公司'])).rows[0] as { id: string })).id;
  other = await createUser('pair-other');
  await asApp({ userId: other.id }, (c) => c.query('select app.create_org($1)', ['別家公司']));
}, 60_000);
beforeEach(() => { unpaired.length = 0; room.down = false; limiter.allows = true; });

async function makeEvent() {
  const res = await api('POST', '/api/events', { name: '配對測試', date: '2027-01-22' });
  const ev = res.json.event as { id: string; code: string };
  await holdControl(ev.id);
  return ev;
}
const secretOf = (n: number) => `stage-secret-${String(n).padStart(4, '0')}-abcdefghijklmnopqrstuvwxyz`;
let n = 0;
async function begin(eventId: string, ip = '203.0.113.9') {
  const secret = secretOf(++n);
  const res = await call('POST', '/api/stage/pair', { body: { event: eventId, secret }, headers: { 'cf-connecting-ip': ip } });
  return { res, secret, id: res.json.id as string, code: res.json.code as string };
}
const state = (id: string, secret: string) => call('POST', '/api/stage/pair/status', { body: { id, secret } });
async function consoleTk(eventId: string, user = owner.id) {
  const x = Math.floor(Date.now() / 1000) + 600;
  return signRoomToken(SECRET, { e: eventId, r: 'console', u: user, i: x - 600, x, d: TEST_DEVICE });
}
const live = async (eventId: string, path: string, body: unknown = {}, user = owner.id) =>
  call('POST', `/api/live/${eventId}/${path}`, { body, headers: { authorization: `Room ${await consoleTk(eventId, user)}` } });
const wrong = (code: string) => String((Number(code) + 1) % 1000000).padStart(6, '0');

describe('舞台配對（AC-LIV-02）', () => {
  it('舞台拿到 6 碼配對碼 → 控台輸入 → 舞台換到只能當舞台的憑證；配對碼只能用一次；資料庫不存配對碼與通行碼', async () => {
    const ev = await makeEvent();
    const a = await begin(ev.id);
    expect(a.res.status, a.res.text).toBe(200);
    expect(a.code).toMatch(/^[0-9]{6}$/);
    expect(new Date(a.res.json.until as string).getTime() - Date.now()).toBeGreaterThan(4 * 60_000);
    expect(new Date(a.res.json.until as string).getTime() - Date.now()).toBeLessThanOrEqual(5 * 60_000 + 5_000);
    expect((await state(a.id, a.secret)).json).toMatchObject({ state: 'pending' });
    // 還沒配對：拿不到憑證
    expect((await state(a.id, a.secret)).json.token).toBeUndefined();

    const ok = await live(ev.id, 'stage/pair', { code: `${a.code.slice(0, 3)} ${a.code.slice(3)}` });
    expect(ok.status, ok.text).toBe(200);
    const paired = await state(a.id, a.secret);
    expect(paired.json).toMatchObject({ state: 'paired' });
    const token = await verifyRoomToken(SECRET, paired.json.token as string, Math.floor(Date.now() / 1000));
    expect(token).toMatchObject({ e: ev.id, r: 'stage', p: a.id });
    expect(token!.u).toBeUndefined();
    expect(token!.d).toBeUndefined();
    expect(token!.x - token!.i!).toBeLessThanOrEqual(600);

    // 同一組配對碼再輸入一次：已經用掉了
    const again = await live(ev.id, 'stage/pair', { code: a.code });
    expect([again.status, again.json.code]).toEqual([409, 'pair_mismatch']);
    // 資料庫裡沒有配對碼與通行碼的原文
    const [row] = await admin('select * from stage_pairings where id = $1', [a.id]);
    expect(JSON.stringify(row)).not.toContain(a.code);
    expect(JSON.stringify(row)).not.toContain(a.secret);
    expect(JSON.stringify(row)).not.toContain('203.0.113.9');
    expect(await admin("select action, detail from audit_log where event_id = $1 and action like 'stage.%'", [ev.id])).toEqual([{ action: 'stage.pair', detail: { pairing: a.id } }]);
    expect((await live(ev.id, 'stage/list')).json.stages).toMatchObject([{ id: a.id }]);
  });

  it('配對的舞台只能顯示：它的憑證不能抽獎、不能看名單與面板、不能取得主控權，只拿得到活動 QR', async () => {
    const ev = await makeEvent();
    const a = await begin(ev.id);
    await live(ev.id, 'stage/pair', { code: a.code });
    const tk = (await state(a.id, a.secret)).json.token as string;
    const as = (path: string, body: unknown = {}) => call('POST', `/api/live/${ev.id}/${path}`, { body, headers: { authorization: `Room ${tk}` } });
    for (const path of ['draw/board', 'draw/winners', 'draw/start', 'draw/reveal', 'draw/bonus', 'award/search', 'award/assign', 'award/ranks', 'award/quiz', 'award/party-winners', 'award/party', 'quiz/board', 'quiz/start', 'quiz/command', 'quiz/show', 'team/command',
      'control', 'control/take', 'stage/pair', 'stage/list', 'stage/unpair']) {
      expect((await as(path)).status, path).toBe(401);
    }
    // 換不到後台的連線憑證
    expect((await call('POST', `/api/events/${ev.id}/room-token`, { body: { role: 'console' }, headers: { authorization: `Room ${tk}` } })).status).toBe(401);
    expect((await as('self-qr')).status).toBe(200);
    // 別場活動的 QR 拿不到
    const elsewhere = await makeEvent();
    expect((await call('POST', `/api/live/${elsewhere.id}/self-qr`, { headers: { authorization: `Room ${tk}` } })).status).toBe(401);
  });

  it('解除配對：通知房間切斷連線；那台電腦再問就是 revoked、換不到憑證、拿不到 QR；解除兩次不會出錯', async () => {
    const ev = await makeEvent();
    const a = await begin(ev.id);
    await live(ev.id, 'stage/pair', { code: a.code });
    const tk = (await state(a.id, a.secret)).json.token as string;
    const boardOf = (t: string) => call('POST', `/api/live/${ev.id}/stage/board`, { headers: { authorization: `Room ${t}` } });
    // 配對好的舞台讀得到抽獎規則與得獎者總覽（T11c）
    expect((await boardOf(tk)).status).toBe(200);
    const off = await live(ev.id, 'stage/unpair', { id: a.id });
    expect(off.json).toEqual({ ok: true, closed: true });
    expect((await boardOf(tk)).status).toBe(401);
    expect(unpaired).toEqual([{ eventId: ev.id, pairing: a.id }]);
    const after = await state(a.id, a.secret);
    expect(after.json).toEqual({ state: 'revoked' });
    expect((await call('POST', `/api/live/${ev.id}/self-qr`, { headers: { authorization: `Room ${tk}` } })).status).toBe(401);
    expect(await asApp({}, async (c) => (await c.query('select app.stage_pairs_valid($1, $2::uuid[]) as id', [ev.id, [a.id]])).rows)).toEqual([]);
    expect((await live(ev.id, 'stage/list')).json.stages).toEqual([]);
    // 房間沒回應也算解除成功（房間定期確認會切斷），而且再通知一次
    room.down = true;
    expect((await live(ev.id, 'stage/unpair', { id: a.id })).json).toEqual({ ok: true, closed: false });
    expect(await admin("select count(*)::int as n from audit_log where event_id = $1 and action = 'stage.unpair'", [ev.id])).toEqual([{ n: 1 }]);
  });

  it('按下配對的同時主控被別台接手：等接手完成再確認，不會配對成功', async () => {
    const ev = await makeEvent();
    const a = await begin(ev.id);
    await asAdmin(async (c) => {
      await c.query('begin');
      await c.query("update events set control_device_hash = app.device_hash('another-device-00000002') where id = $1", [ev.id]);
      const late = live(ev.id, 'stage/pair', { code: a.code });
      await new Promise((r) => setTimeout(r, 400));
      await c.query('commit');
      expect((await late).json).toMatchObject({ code: 'not_holder' });
    });
    expect((await state(a.id, a.secret)).json).toMatchObject({ state: 'pending' });
  });

  it('不是主控的控台只能看配對清單：不能配對、不能解除；主控不受影響；離線進行時主控照樣可以', async () => {
    const ev = await makeEvent();
    const a = await begin(ev.id);
    await live(ev.id, 'stage/pair', { code: a.code });
    const b = await begin(ev.id);
    // 換另一台主控，這台的憑證照樣有效
    await holdControl(ev.id, 'another-device-00000001');
    for (const [path, body] of [['stage/unpair', { id: a.id }], ['stage/pair', { code: b.code }]] as const) {
      const res = await live(ev.id, path, body);
      expect([res.status, res.json.code], path).toEqual([409, 'not_holder']);
    }
    expect(unpaired).toEqual([]);
    expect((await state(a.id, a.secret)).json).toMatchObject({ state: 'paired' });
    expect((await state(b.id, b.secret)).json).toMatchObject({ state: 'pending' });
    expect((await live(ev.id, 'stage/list')).json.stages).toMatchObject([{ id: a.id }]);
    await holdControl(ev.id);
    await admin("update events set offline_since = now(), offline_source = 'synced' where id = $1", [ev.id]);
    expect((await live(ev.id, 'stage/pair', { code: b.code })).status).toBe(200);
    expect((await live(ev.id, 'stage/unpair', { id: a.id })).status).toBe(200);
  });

  it('輸錯 5 次：這場活動等待中的配對碼都作廢，舞台要換一組；之前配對好的不受影響', async () => {
    const ev = await makeEvent();
    const done = await begin(ev.id);
    await live(ev.id, 'stage/pair', { code: done.code });
    const a = await begin(ev.id);
    const b = await begin(ev.id);
    const bad = [a.code, b.code, done.code].includes('000000') ? '999999' : '000000';
    for (let i = 0; i < 4; i++) expect((await live(ev.id, 'stage/pair', { code: bad })).json.code).toBe('pair_mismatch');
    expect((await state(a.id, a.secret)).json).toMatchObject({ state: 'pending' });
    expect((await live(ev.id, 'stage/pair', { code: bad })).json.code).toBe('pair_mismatch');
    expect((await state(a.id, a.secret)).json).toMatchObject({ state: 'void' });
    expect((await state(b.id, b.secret)).json).toMatchObject({ state: 'void' });
    // 作廢後就算輸入正確的碼也不行
    expect((await live(ev.id, 'stage/pair', { code: a.code })).json.code).toBe('pair_mismatch');
    expect((await state(done.id, done.secret)).json).toMatchObject({ state: 'paired' });
    // 換一組新的照常配對
    const c = await begin(ev.id);
    expect((await live(ev.id, 'stage/pair', { code: c.code })).status).toBe(200);
  });

  it('配對碼 5 分鐘過期；過期的碼輸入也不行', async () => {
    const ev = await makeEvent();
    const a = await begin(ev.id);
    await admin("update stage_pairings set expires_at = now() - interval '1 second' where id = $1", [a.id]);
    expect((await state(a.id, a.secret)).json).toMatchObject({ state: 'void' });
    expect((await live(ev.id, 'stage/pair', { code: a.code })).json.code).toBe('pair_mismatch');
    expect(await admin('select attempts from stage_pairings where id = $1', [a.id])).toEqual([{ attempts: 0 }]);
  });

  it('別人拿不到：通行碼不對、別場活動的控台、別家公司的人、舞台的憑證、沒帶憑證', async () => {
    const ev = await makeEvent();
    const a = await begin(ev.id);
    expect((await state(a.id, secretOf(9999))).json).toEqual({ state: 'void' });
    expect((await state(a.id, 'short')).json).toEqual({ state: 'void' });
    expect((await state('not-a-uuid', a.secret)).json).toEqual({ state: 'void' });
    // 別場活動的控台輸入這組碼：配不到，也不會記到這場的錯誤次數
    const mine = await makeEvent();
    expect((await live(mine.id, 'stage/pair', { code: a.code })).json.code).toBe('pair_mismatch');
    expect(await admin('select attempts, paired_at from stage_pairings where id = $1', [a.id])).toEqual([{ attempts: 0, paired_at: null }]);
    expect((await live(ev.id, 'stage/pair', { code: a.code }, other.id)).status).toBe(401);
    expect((await live(ev.id, 'stage/list', {}, other.id)).status).toBe(401);
    expect((await live(ev.id, 'stage/unpair', { id: a.id }, other.id)).status).toBe(401);
    const x = Math.floor(Date.now() / 1000) + 600;
    const stage = await signRoomToken(SECRET, { e: ev.id, r: 'stage', u: owner.id, i: x - 600, x });
    expect((await call('POST', `/api/live/${ev.id}/stage/pair`, { body: { code: a.code }, headers: { authorization: `Room ${stage}` } })).status).toBe(403);
    expect((await call('POST', `/api/live/${ev.id}/stage/pair`, { body: { code: a.code } })).status).toBe(401);
    expect((await live(ev.id, 'stage/pair', { code: '12345' })).status).toBe(400);
    // 別場活動的控台解除不了這場的配對
    await live(ev.id, 'stage/pair', { code: a.code });
    await live(mine.id, 'stage/unpair', { id: a.id });
    expect((await state(a.id, a.secret)).json).toMatchObject({ state: 'paired' });
  });

  it('等待中的配對碼滿了換掉最舊的，後面的舞台一定要得到；不存在或已結束的活動拿不到；被限流時回 429', async () => {
    const ev = await makeEvent();
    const waiting = async () => (await admin<{ source: string; n: number }>(
      `select source_hash as source, count(*)::int as n from stage_pairings
        where event_id = $1 and paired_at is null and revoked_at is null and expires_at > now() group by 1`, [ev.id])).map((r) => r.n).sort((a, b) => a - b);
    // 同一個來源：第 11 組換掉它最舊的，新的這組能用
    const first = await begin(ev.id, '198.51.100.1');
    for (let i = 0; i < 9; i++) expect((await begin(ev.id, '198.51.100.1')).res.status).toBe(200);
    expect(await waiting()).toEqual([10]);
    const newest = await begin(ev.id, '198.51.100.1');
    expect(newest.res.status).toBe(200);
    expect(await waiting()).toEqual([10]);
    expect((await live(ev.id, 'stage/pair', { code: first.code })).json.code).toBe('pair_mismatch');
    // 整場滿 30 組：換掉佔最多的來源，只有一組的來源不受影響
    const lone = await begin(ev.id, '198.51.100.50');
    for (const ip of ['198.51.100.2', '198.51.100.3']) for (let i = 0; i < 10; i++) expect((await begin(ev.id, ip)).res.status).toBe(200);
    const late = await begin(ev.id, '198.51.100.99');
    expect(late.res.status).toBe(200);
    expect((await waiting()).reduce((a, b) => a + b, 0)).toBe(30);
    expect((await live(ev.id, 'stage/pair', { code: lone.code })).status).toBe(200);
    expect((await live(ev.id, 'stage/pair', { code: late.code })).status).toBe(200);
    // 配對碼都不一樣
    expect(await admin('select count(*) - count(distinct code_hash) as n from stage_pairings where event_id = $1', [ev.id])).toEqual([{ n: '0' }]);

    expect((await begin('00000000-0000-4000-8000-000000000000')).res.status).toBe(404);
    expect((await call('POST', '/api/stage/pair', { body: { event: ev.id, secret: 'short' } })).status).toBe(400);
    const ended = await makeEvent();
    const live1 = await begin(ended.id);
    await live(ended.id, 'stage/pair', { code: live1.code });
    await admin("update events set status = 'ended' where id = $1", [ended.id]);
    // 審查回歸：沒登入的人分不出「不存在」和「已結束」（同一個回應）
    const closed = (await begin(ended.id)).res;
    const missing = (await begin('00000000-0000-4000-8000-000000000000')).res;
    expect([closed.status, closed.json]).toEqual([missing.status, missing.json]);
    // 按了結束：散場的畫面還在；過了使用期限才停止顯示
    expect((await state(live1.id, live1.secret)).json).toMatchObject({ state: 'paired' });
    await admin("update events set status = 'readonly' where id = $1", [ended.id]);
    expect((await state(live1.id, live1.secret)).json).toEqual({ state: 'revoked' });

    limiter.allows = false;
    expect((await begin(ev.id)).res.status).toBe(429);
    expect((await state(live1.id, live1.secret)).status).toBe(429);
  });
});
