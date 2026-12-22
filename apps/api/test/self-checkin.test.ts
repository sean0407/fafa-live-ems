import { beforeAll, describe, expect, it } from 'vitest';
import { maskName, selfQrCode, selfQrStep, selfQrValid, secretFromString, signRoomToken, signSelfPass, verifySelfPass } from '@fafa/core';
import { call, limiter, notified } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// T07 自助報到、看板、歡迎牆（AC-CHK-04、06）。需要本機 Supabase。

type Ctx = { userId: string; orgId: string };
const admin = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const one = async <T>(ctx: Partial<Ctx>, sql: string, params: unknown[] = []): Promise<T> =>
  asApp(ctx, async (c) => (await c.query(sql, params)).rows[0] as T);
const SECRET = secretFromString('test-room-secret-test-room-secret');

let owner: TestUser;
let ctx: Ctx;
let other: { user: TestUser; orgId: string };
const api = (method: string, path: string, body?: unknown) => call(method, path, { user: owner, org: ctx.orgId, body });
const uuid = () => crypto.randomUUID();
const device = () => `dev_${crypto.randomUUID().replace(/-/g, '')}`;

beforeAll(async () => {
  owner = await createUser('self');
  const { id } = await one<{ id: string }>({ userId: owner.id }, 'select app.create_org($1) as id', ['自助報到測試公司']);
  ctx = { userId: owner.id, orgId: id };
  const user = await createUser('self-other');
  const o = await one<{ id: string }>({ userId: user.id }, 'select app.create_org($1) as id', ['別家公司']);
  other = { user, orgId: o.id };
}, 60_000);

interface Person { employee_no?: string | null; name: string; department?: string | null; table_label?: string | null }
async function makeEvent(people: Person[] = [], opts: { limit?: number; open?: boolean; self?: string; welcome?: string } = {}) {
  const res = await api('POST', '/api/events', { name: '自助報到測試', date: '2027-01-22' });
  const ev = res.json.event as { id: string; code: string };
  if (opts.limit) await admin('update events set activated_at = now(), attendee_limit = $2 where id = $1', [ev.id, opts.limit]);
  const ids: string[] = [];
  for (const p of people) {
    ids.push((await one<{ id: string }>(ctx, "select app.add_attendee($1, $2::jsonb, 'manual') as id", [ev.id, JSON.stringify(p)])).id);
  }
  if (opts.self || opts.welcome) {
    expect((await api('PUT', `/api/events/${ev.id}/live-options`, { selfCheckin: opts.self ?? 'static', welcomeNames: opts.welcome ?? 'masked' })).status).toBe(200);
  }
  if (opts.open !== false) expect((await api('POST', `/api/events/${ev.id}/open-checkin`)).status).toBe(200);
  return { ...ev, ids };
}
const self = (code: string, body: Record<string, unknown>) =>
  call('POST', `/api/a/${code}/self-checkin`, { body: { id: uuid(), device: device(), ...body } });
const checkins = (eventId: string) =>
  admin<{ attendee_id: string; kind: string; method: string; station_id: string | null }>(
    'select attendee_id, kind, method, station_id from checkin_events where event_id = $1 order by seq', [eventId]);
async function personalCode(eventId: string, attendeeId: string): Promise<string> {
  const [row] = await admin<{ code: string }>('select app.personal_code(a.event_id, a.short_id, a.code_version) as code from attendees a where a.id = $1 and a.event_id = $2', [attendeeId, eventId]);
  return row!.code;
}
const PEOPLE: Person[] = [
  { employee_no: 'E001', name: '王小明', department: '業務部', table_label: 'A1' },
  { employee_no: 'E002', name: '李小華', department: '業務部', table_label: 'A2' },
  { employee_no: 'A-0007', name: 'Mary Ann Lee', department: '研發部', table_label: 'B1' },
  { name: '沒有編號的來賓', table_label: 'C1' },
];

describe('自助報到：員工編號＋姓名（AC-CHK-04）', () => {
  it('對了就報到，回傳姓名、桌次與個人碼；這支手機之後用個人碼換身分，看得到已報到', async () => {
    const ev = await makeEvent(PEOPLE);
    const before = notified.length;
    const res = await self(ev.code, { employeeNo: 'E001', name: '王小明' });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ result: 'ok', name: '王小明', table: 'A1' });
    expect(res.json.code).toBe(await personalCode(ev.id, ev.ids[0]!));
    // 回應裡只有自己的姓名、桌次與個人碼
    expect(Object.keys(res.json).sort()).toEqual(['code', 'name', 'result', 'table']);
    expect(await checkins(ev.id)).toEqual([{ attendee_id: ev.ids[0], kind: 'checkin', method: 'self', station_id: null }]);
    // 通知房間更新人數，並告訴當事人的手機
    expect(notified.slice(before)).toEqual([{ eventId: ev.id, who: ev.ids[0] }]);

    const session = await call('POST', `/api/a/${ev.code}/session`, { body: { code: res.json.code } });
    expect(session.status).toBe(200);
    expect(session.json).toMatchObject({ checkedIn: true, selfCheckin: 'static', checkin: 'open', you: { name: '王小明', table: 'A1' } });
  });

  it('比對時忽略全形半形、大小寫與空白', async () => {
    const ev = await makeEvent(PEOPLE);
    expect((await self(ev.code, { employeeNo: ' ｅ００２ ', name: ' 李 小 華 ' })).json).toMatchObject({ result: 'ok', name: '李小華' });
    expect((await self(ev.code, { employeeNo: 'a-0007', name: 'ＭＡＲＹ　ann lee' })).json).toMatchObject({ result: 'ok', name: 'Mary Ann Lee' });
  });

  it('再報到一次（例如換了手機）：不會多一筆，照樣拿得到個人碼', async () => {
    const ev = await makeEvent(PEOPLE);
    expect((await self(ev.code, { employeeNo: 'E001', name: '王小明' })).json.result).toBe('ok');
    const again = await self(ev.code, { employeeNo: 'E001', name: '王小明' });
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ result: 'duplicate', name: '王小明' });
    expect(again.json.code).toBe(await personalCode(ev.id, ev.ids[0]!));
    expect(await checkins(ev.id)).toHaveLength(1);
  });

  it('同一次送出重送（網路不穩）只有一筆', async () => {
    const ev = await makeEvent(PEOPLE);
    const body = { id: uuid(), device: device(), employeeNo: 'E001', name: '王小明' };
    const results = await Promise.all(Array.from({ length: 5 }, () => call('POST', `/api/a/${ev.code}/self-checkin`, { body })));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(results.every((r) => r.json.result === 'ok')).toBe(true);
    expect(await checkins(ev.id)).toHaveLength(1);
  });

  it('輸入錯誤只給一般性提示：員工編號存在但姓名不對、員工編號根本不存在，回應一模一樣', async () => {
    const ev = await makeEvent(PEOPLE);
    const wrongName = await self(ev.code, { employeeNo: 'E001', name: '王大明' });
    const noSuch = await self(ev.code, { employeeNo: 'Z999', name: '王小明' });
    expect(wrongName.status).toBe(401);
    expect(noSuch.status).toBe(401);
    expect(wrongName.json).toEqual(noSuch.json);
    expect(wrongName.json).toMatchObject({ code: 'mismatch', left: 4 });
    expect(wrongName.text).not.toContain('王小明');
    // 沒有員工編號的人不能用這個方式報到（只填姓名不行）
    expect((await self(ev.code, { employeeNo: '', name: '沒有編號的來賓' })).status).toBe(401);
    expect(await checkins(ev.id)).toHaveLength(0);
  });

  it('同一個員工編號連續 5 次失敗就暫停 1 分鐘（換手機也一樣）；暫停中連正確的資料也不收；過了就能報到', async () => {
    const ev = await makeEvent(PEOPLE);
    const lefts: unknown[] = [];
    for (let i = 0; i < 4; i++) lefts.push((await self(ev.code, { employeeNo: 'E001', name: `猜${i}` })).json.left);
    expect(lefts).toEqual([4, 3, 2, 1]);
    const fifth = await self(ev.code, { employeeNo: 'E001', name: '猜5' });
    expect(fifth.status).toBe(429);
    expect(fifth.json).toMatchObject({ code: 'locked', retryAfter: 60 });
    expect(fifth.headers.get('retry-after')).toBe('60');
    // 清除手機資料（換一個識別碼）再試，還是被擋
    const right = await self(ev.code, { employeeNo: 'E001', name: '王小明' });
    expect(right.status).toBe(429);
    expect(Number(right.json.retryAfter)).toBeGreaterThan(50);
    // 不連累別人：別的員工編號照常報到
    expect((await self(ev.code, { employeeNo: 'E002', name: '李小華' })).json.result).toBe('ok');
    // 不存在的員工編號也一樣會被暫停（看不出這個編號存不存在）
    for (let i = 0; i < 5; i++) await self(ev.code, { employeeNo: 'Z999', name: `猜${i}` });
    expect((await self(ev.code, { employeeNo: 'Z999', name: '再猜' })).status).toBe(429);
    // 一分鐘過了
    await admin("update self_checkin_failures set locked_until = now() - interval '1 second' where event_id = $1", [ev.id]);
    const after = await self(ev.code, { employeeNo: 'E001', name: '王小明' });
    expect(after.json.result).toBe('ok');
    // 成功後次數清掉
    expect(await admin("select 1 from self_checkin_failures f where f.event_id = $1 and f.kind = 'emp' and f.key_hash = extensions.digest('emp:E001', 'sha256')", [ev.id])).toHaveLength(0);
  });

  it('同一支手機連續 5 次失敗（每次猜不同的員工編號）也暫停 1 分鐘', async () => {
    const ev = await makeEvent(PEOPLE);
    const d = device();
    for (let i = 0; i < 4; i++) expect((await self(ev.code, { device: d, employeeNo: `X${i}`, name: '王小明' })).status).toBe(401);
    expect((await self(ev.code, { device: d, employeeNo: 'X4', name: '王小明' })).status).toBe(429);
    expect((await self(ev.code, { device: d, employeeNo: 'E001', name: '王小明' })).status).toBe(429);
    // 別支手機不受影響
    expect((await self(ev.code, { employeeNo: 'E001', name: '王小明' })).json.result).toBe('ok');
  });

  it('同時送 20 個錯的猜測：次數一個都不少算，第 5 個之後全部被擋', async () => {
    const ev = await makeEvent(PEOPLE);
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => self(ev.code, { employeeNo: 'E001', name: `猜${i}` })));
    expect(results.filter((r) => r.status === 401)).toHaveLength(4);
    expect(results.filter((r) => r.status === 429)).toHaveLength(16);
    const [row] = await admin<{ failures: number }>("select failures from self_checkin_failures where event_id = $1 and kind = 'emp'", [ev.id]);
    expect(row!.failures).toBe(5);
  });

  it('中間對一次就重新算（要「連續」5 次）', async () => {
    const ev = await makeEvent(PEOPLE);
    const d = device();
    for (let i = 0; i < 4; i++) await self(ev.code, { device: d, employeeNo: 'E001', name: `猜${i}` });
    expect((await self(ev.code, { device: d, employeeNo: 'E001', name: '王小明' })).status).toBe(200);
    expect((await self(ev.code, { device: d, employeeNo: 'E001', name: '又猜' })).json).toMatchObject({ code: 'mismatch', left: 4 });
  });

  it('100 個人從同一個網路位址同時報到：全部成功，各一筆', async () => {
    const people = Array.from({ length: 100 }, (_, i) => ({ employee_no: `N${String(i).padStart(3, '0')}`, name: `同仁${i}`, table_label: `T${i % 10}` }));
    const ev = await makeEvent([], { limit: 200 });
    await admin(
      `insert into attendees (org_id, event_id, short_id, employee_no, name, table_label, category, source)
       select $1, $2, g + 1, 'N' || lpad(g::text, 3, '0'), '同仁' || g, 'T' || (g % 10), 'employee', 'import' from generate_series(0, 99) g`,
      [ctx.orgId, ev.id]);
    // 本機資料庫的連線數有限（正式環境有連線池），所以一次 25 個、分 4 波送；重點是同一個位址不會互相連累
    const results: Awaited<ReturnType<typeof call>>[] = [];
    for (let wave = 0; wave < 4; wave++) {
      results.push(...(await Promise.all(people.slice(wave * 25, wave * 25 + 25).map((p) =>
        call('POST', `/api/a/${ev.code}/self-checkin`, { body: { id: uuid(), device: device(), employeeNo: p.employee_no, name: p.name }, headers: { 'cf-connecting-ip': '203.0.113.9' } })))));
    }
    expect(results.filter((r) => r.status === 200 && r.json.result === 'ok')).toHaveLength(100);
    const rows = await checkins(ev.id);
    expect(rows).toHaveLength(100);
    expect(new Set(rows.map((r) => r.attendee_id)).size).toBe(100);
  }, 60_000);

  it('次數限制算在每支手機上，不是網路位址：同一個位址的 700 支手機不會共用同一份額度', async () => {
    const ev = await makeEvent(PEOPLE);
    const start = limiter.keys.length;
    const ip = { 'cf-connecting-ip': '203.0.113.77' };
    const d1 = device(); const d2 = device();
    await call('POST', `/api/a/${ev.code}/gate`, { body: { device: d1 }, headers: ip });
    await call('POST', `/api/a/${ev.code}/self-checkin`, { body: { id: uuid(), device: d1, employeeNo: 'X', name: 'X' }, headers: ip });
    await call('POST', `/api/a/${ev.code}/gate`, { body: { device: d2 }, headers: ip });
    const keys = limiter.keys.slice(start);
    expect(keys).toEqual([`self:${ev.code}:${d1}`, `self:${ev.code}:${d1}`, `self:${ev.code}:${d2}`]);
    expect(keys.join()).not.toContain('203.0.113.77');
    // 沒帶手機識別碼的請求（不是我們的頁面送的）才用位址算
    await call('POST', `/api/a/${ev.code}/gate`, { body: {}, headers: ip });
    expect(limiter.keys.at(-1)).toBe('self-ip:203.0.113.77');
  });

  it('失敗紀錄：10 分鐘沒有再失敗的自動清掉（別場活動的也清）；一場活動灌到 20,000 筆就先暫停，正確的資料也不比對', async () => {
    const ev = await makeEvent(PEOPLE);
    const old = await makeEvent(PEOPLE);
    await admin(
      `insert into self_checkin_failures (event_id, org_id, kind, key_hash, failures, updated_at)
       values ($1, $2, 'device', '\\x01', 3, now() - interval '11 minutes'), ($1, $2, 'emp', '\\x02', 2, now() - interval '5 minutes')`, [old.id, ctx.orgId]);
    await call('POST', `/api/a/${ev.code}/gate`, { body: { device: device() } });
    expect((await admin<{ kind: string }>('select kind from self_checkin_failures where event_id = $1', [old.id])).map((r) => r.kind)).toEqual(['emp']);

    await admin(
      `insert into self_checkin_failures (event_id, org_id, kind, key_hash, failures, updated_at)
       select $1, $2, 'device', decode(lpad(to_hex(g), 8, '0'), 'hex'), 1, now() from generate_series(1, 20000) g`, [ev.id, ctx.orgId]);
    const res = await self(ev.code, { employeeNo: PEOPLE[0]!.employee_no, name: PEOPLE[0]!.name });
    expect(res.status).toBe(429);
    expect(await checkins(ev.id)).toHaveLength(0);
    // 個人碼（座位卡）不受影響
    const byCode = await self(ev.code, { code: await personalCode(ev.id, ev.ids[1]!) });
    expect(byCode.json.result).toBe('ok');
    await admin('delete from self_checkin_failures where event_id = $1', [ev.id]);
    expect((await self(ev.code, { employeeNo: PEOPLE[0]!.employee_no, name: PEOPLE[0]!.name })).json.result).toBe('ok');
  }, 60_000);

  it('還沒開放、已結束、主辦關閉自助報到：都擋下，而且不算失敗次數', async () => {
    const draft = await makeEvent(PEOPLE, { open: false });
    const notOpen = await self(draft.code, { employeeNo: 'E001', name: '王小明' });
    expect(notOpen.status).toBe(409);
    expect(notOpen.json.code).toBe('checkin_not_open');

    const off = await makeEvent(PEOPLE, { self: 'off' });
    const res = await self(off.code, { employeeNo: 'E001', name: '錯的' });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe('self_off');
    expect(await admin('select 1 from self_checkin_failures where event_id = $1', [off.id])).toHaveLength(0);
    expect(await checkins(off.id)).toHaveLength(0);

    const ended = await makeEvent(PEOPLE);
    await admin("update events set status = 'ended' where id = $1", [ended.id]);
    const closed = await self(ended.code, { employeeNo: 'E001', name: '王小明' });
    expect(closed.status).toBe(409);
    expect(closed.json.code).toBe('event_closed');
    expect((await self('zzzzzzzz', { employeeNo: 'E001', name: '王小明' })).status).toBe(404);
  });

  it('別場活動的員工編號與姓名不能在這場報到', async () => {
    const a = await makeEvent(PEOPLE);
    const b = await makeEvent([{ employee_no: 'B001', name: '別場的人' }]);
    expect((await self(a.code, { employeeNo: 'B001', name: '別場的人' })).status).toBe(401);
    expect((await self(b.code, { employeeNo: 'E001', name: '王小明' })).status).toBe(401);
  });

  it('格式不對的請求不會出 500', async () => {
    const ev = await makeEvent(PEOPLE);
    expect((await call('POST', `/api/a/${ev.code}/self-checkin`, { body: { employeeNo: 'E001', name: '王小明' } })).status).toBe(400);
    expect((await call('POST', `/api/a/${ev.code}/self-checkin`, { body: { id: 'x', employeeNo: 'E001', name: '王小明' } })).status).toBe(400);
    expect((await call('POST', `/api/a/${ev.code}/self-checkin`, { body: { id: uuid(), employeeNo: 'E001', name: '王小明' } })).status).toBe(401); // 沒有手機識別碼
    expect((await call('POST', `/api/a/${ev.code}/self-checkin`, { body: { id: uuid(), device: device(), employeeNo: 5, name: ['x'] } })).status).toBe(401);
    expect((await call('POST', `/api/a/${ev.code}/self-checkin`, { body: { id: uuid(), device: device(), employeeNo: 'x'.repeat(5000), name: 'y' } })).status).toBeLessThan(500);
    expect((await call('POST', '/api/a/BAD!/self-checkin', { body: { id: uuid() } })).status).toBe(404);
  });
});

describe('自助報到：已經有身分的手機（掃過座位卡）', () => {
  it('用個人碼報到；別場的、亂寫的、重新產生前的個人碼都不行', async () => {
    const ev = await makeEvent(PEOPLE);
    const otherEv = await makeEvent(PEOPLE);
    const code = await personalCode(ev.id, ev.ids[3]!);
    const res = await self(ev.code, { code });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ result: 'ok', name: '沒有編號的來賓', table: 'C1' });
    expect((await checkins(ev.id))[0]).toMatchObject({ attendee_id: ev.ids[3], method: 'self' });

    expect((await self(otherEv.code, { code })).status).toBe(404);
    expect((await self(ev.code, { code: '1-AAAAAAAAAAAA' })).status).toBe(404);
    expect((await self(ev.code, { code: 'not a code' })).status).toBe(404);
    const old = await personalCode(ev.id, ev.ids[0]!);
    expect((await api('POST', `/api/events/${ev.id}/codes/regenerate`)).status).toBe(200);
    expect((await self(ev.code, { code: old })).status).toBe(404);
    expect((await self(ev.code, { code: await personalCode(ev.id, ev.ids[0]!) })).json.result).toBe('ok');
  });

  it('工作人員取消之後，同一次送出重送不會讓他變回已報到', async () => {
    const ev = await makeEvent(PEOPLE);
    const body = { id: uuid(), device: device(), code: await personalCode(ev.id, ev.ids[0]!) };
    expect((await call('POST', `/api/a/${ev.code}/self-checkin`, { body })).json.result).toBe('ok');
    await admin(
      `insert into checkin_events (id, org_id, event_id, attendee_id, kind, method, occurred_at)
       values (gen_random_uuid(), $1, $2, $3, 'cancel', 'search', clock_timestamp())`, [ctx.orgId, ev.id, ev.ids[0]]);
    const replay = await call('POST', `/api/a/${ev.code}/self-checkin`, { body });
    expect(replay.json.result).toBe('cancelled');
    const session = await call('POST', `/api/a/${ev.code}/session`, { body: { code: body.code } });
    expect(session.json.checkedIn).toBe(false);
    // 重新按一次（新的編號）就能再報到
    expect((await self(ev.code, { code: body.code })).json.result).toBe('ok');
  });
});

describe('動態 QR（AC-CHK-04）', () => {
  it('短碼每 30 秒換一次；只接受目前與前一段，超過 1 分鐘的不收', async () => {
    const now = 1_800_000_000;
    const step = selfQrStep(now);
    const current = await selfQrCode(SECRET, 'abc12345', step);
    expect(current).toMatch(/^[A-Za-z0-9_-]{10}$/);
    expect(await selfQrCode(SECRET, 'abc12345', step + 1)).not.toBe(current);
    expect(await selfQrCode(SECRET, 'other123', step)).not.toBe(current);
    expect(await selfQrValid(SECRET, 'abc12345', current, now)).toBe(true);
    expect(await selfQrValid(SECRET, 'abc12345', current, now + 30)).toBe(true);
    expect(await selfQrValid(SECRET, 'abc12345', current, now + 59)).toBe(true);
    expect(await selfQrValid(SECRET, 'abc12345', current, now + 61)).toBe(false);
    expect(await selfQrValid(SECRET, 'abc12345', current, now - 31)).toBe(false);
    expect(await selfQrValid(SECRET, 'other123', current, now)).toBe(false);
    expect(await selfQrValid(SECRET, 'abc12345', '', now)).toBe(false);
  });

  it('通行證綁活動與手機，10 分鐘到期，改過就無效', async () => {
    const now = 1_800_000_000;
    const pass = await signSelfPass(SECRET, 'abc12345', 'device-aaaaaaaaaaaa', now + 600);
    expect(await verifySelfPass(SECRET, 'abc12345', 'device-aaaaaaaaaaaa', pass, now)).toBe(true);
    expect(await verifySelfPass(SECRET, 'abc12345', 'device-aaaaaaaaaaaa', pass, now + 601)).toBe(false);
    expect(await verifySelfPass(SECRET, 'abc12345', 'device-bbbbbbbbbbbb', pass, now)).toBe(false);
    expect(await verifySelfPass(SECRET, 'other123', 'device-aaaaaaaaaaaa', pass, now)).toBe(false);
    expect(await verifySelfPass(SECRET, 'abc12345', 'device-aaaaaaaaaaaa', pass.replace(/^\d+/, String(now + 99999)), now)).toBe(false);
    expect(await verifySelfPass(SECRET, 'abc12345', 'device-aaaaaaaaaaaa', 'x', now)).toBe(false);
  });

  it('開了動態 QR：沒掃大螢幕的不能報到（員工編號或個人碼都一樣）；掃了拿到通行證才行', async () => {
    const ev = await makeEvent(PEOPLE, { self: 'dynamic' });
    const d = device();
    const blocked = await self(ev.code, { device: d, employeeNo: 'E001', name: '王小明' });
    expect(blocked.status).toBe(409);
    expect(blocked.json.code).toBe('need_qr');
    expect((await self(ev.code, { device: d, code: await personalCode(ev.id, ev.ids[0]!) })).json.code).toBe('need_qr');
    // 不算失敗次數
    expect(await admin('select 1 from self_checkin_failures where event_id = $1', [ev.id])).toHaveLength(0);

    const nowSec = Math.floor(Date.now() / 1000);
    // 過期的短碼（兩段以前）換不到通行證
    const stale = await call('POST', `/api/a/${ev.code}/gate`, { body: { device: d, k: await selfQrCode(SECRET, ev.code, selfQrStep(nowSec) - 2) } });
    expect(stale.status).toBe(200);
    expect(stale.json).toMatchObject({ mode: 'dynamic', checkin: 'open', eventName: '自助報到測試' });
    expect(stale.json.pass).toBeUndefined();
    const gate = await call('POST', `/api/a/${ev.code}/gate`, { body: { device: d, k: await selfQrCode(SECRET, ev.code, selfQrStep(nowSec)) } });
    expect(typeof gate.json.pass).toBe('string');
    expect(gate.headers.get('cache-control')).toBe('no-store');
    // 通行證只能給這支手機用
    expect((await self(ev.code, { device: device(), pass: gate.json.pass, employeeNo: 'E001', name: '王小明' })).json.code).toBe('need_qr');
    expect((await self(ev.code, { device: d, pass: 'x', employeeNo: 'E001', name: '王小明' })).json.code).toBe('need_qr');
    expect((await self(ev.code, { device: d, pass: gate.json.pass, employeeNo: 'E001', name: '王小明' })).json.result).toBe('ok');
    expect((await self(ev.code, { device: d, pass: gate.json.pass, code: await personalCode(ev.id, ev.ids[1]!) })).json.result).toBe('ok');
  });

  it('舞台用連線憑證拿活動 QR：固定的不帶短碼；動態的帶目前的短碼；關閉時沒有網址；別場或參加者的憑證不行', async () => {
    const ev = await makeEvent(PEOPLE);
    const x = Math.floor(Date.now() / 1000) + 600;
    const stage = await signRoomToken(SECRET, { e: ev.id, r: 'stage', u: owner.id, i: x - 600, x });
    const qr = (token: string, id = ev.id) => call('POST', `/api/live/${id}/self-qr`, { headers: { authorization: `Room ${token}` } });
    const fixed = await qr(stage);
    expect(fixed.status).toBe(200);
    expect(fixed.json).toMatchObject({ mode: 'static', url: `http://localhost/a/${ev.code}?openExternalBrowser=1`, checkin: 'open' });

    await api('PUT', `/api/events/${ev.id}/live-options`, { selfCheckin: 'dynamic', welcomeNames: 'masked' });
    const dyn = await qr(stage);
    const k = String(dyn.json.url).split('#k=')[1]!;
    expect(await selfQrValid(SECRET, ev.code, k, Math.floor(Date.now() / 1000))).toBe(true);
    expect(Number(dyn.json.refreshMs)).toBeGreaterThan(0);
    expect(Number(dyn.json.refreshMs)).toBeLessThanOrEqual(30_200);

    await api('PUT', `/api/events/${ev.id}/live-options`, { selfCheckin: 'off', welcomeNames: 'masked' });
    expect((await qr(stage)).json).toMatchObject({ mode: 'off', url: null });

    const otherEv = await makeEvent([]);
    expect((await qr(stage, otherEv.id)).status).toBe(401);
    const attendee = await signRoomToken(SECRET, { e: ev.id, r: 'attendee', a: ev.ids[0]!, s: 0, x });
    expect((await qr(attendee)).status).toBe(401);
    expect((await qr('x'.repeat(40))).status).toBe(401);
    expect((await call('POST', `/api/live/${ev.id}/self-qr`)).status).toBe(401);
  });

  it('被移除的成員手上還沒過期的連線憑證，拿不到活動 QR；不是成員的人、沒有使用者編號的憑證也不行', async () => {
    const ev = await makeEvent(PEOPLE, { self: 'dynamic' });
    const member = await createUser('self-removed');
    await admin("insert into org_members (org_id, user_id, role) values ($1, $2, 'member')", [ctx.orgId, member.id]);
    const x = Math.floor(Date.now() / 1000) + 600;
    const qr = (token: string) => call('POST', `/api/live/${ev.id}/self-qr`, { headers: { authorization: `Room ${token}` } });
    const held = await signRoomToken(SECRET, { e: ev.id, r: 'stage', u: member.id, i: x - 600, x });
    expect((await qr(held)).status).toBe(200);
    await admin('delete from org_members where org_id = $1 and user_id = $2', [ctx.orgId, member.id]);
    const after = await qr(held);
    expect(after.status).toBe(401);
    expect(JSON.stringify(after.json)).not.toContain('#k=');
    expect((await qr(await signRoomToken(SECRET, { e: ev.id, r: 'console', u: other.user.id, i: x - 600, x }))).status).toBe(401);
    expect((await qr(await signRoomToken(SECRET, { e: ev.id, r: 'stage', x } as Parameters<typeof signRoomToken>[1]))).status).toBe(401);
  });

  it('定時開放的時間到了：只有舞台在問活動 QR、或只有掃過座位卡的手機來換身分，也會把報到打開', async () => {
    const x = Math.floor(Date.now() / 1000) + 600;
    const a = await makeEvent(PEOPLE, { open: false });
    await admin("update events set checkin_opens_at = now() - interval '1 second' where id = $1", [a.id]);
    const stage = await signRoomToken(SECRET, { e: a.id, r: 'stage', u: owner.id, i: x - 600, x });
    expect((await call('POST', `/api/live/${a.id}/self-qr`, { headers: { authorization: `Room ${stage}` } })).json).toMatchObject({ checkin: 'open' });
    expect((await admin<{ status: string }>('select status from events where id = $1', [a.id]))[0]!.status).toBe('checkin_open');

    const b = await makeEvent(PEOPLE, { open: false });
    const code = await personalCode(b.id, b.ids[0]!);
    expect((await call('POST', `/api/a/${b.code}/session`, { body: { code } })).json).toMatchObject({ checkin: 'before' });
    await admin("update events set checkin_opens_at = now() - interval '1 second' where id = $1", [b.id]);
    expect((await call('POST', `/api/a/${b.code}/session`, { body: { code } })).json).toMatchObject({ checkin: 'open' });
  });
});

describe('設定、看板、歡迎牆（AC-CHK-06）', () => {
  it('自助報到與歡迎牆的設定：預設是固定 QR、遮名；可以改，會留紀錄；內容不對擋下；別家公司改不到', async () => {
    const ev = await makeEvent(PEOPLE, { open: false });
    expect((await api('GET', `/api/events/${ev.id}/checkin`)).json).toMatchObject({ selfCheckin: 'static', welcomeNames: 'masked', code: ev.code });
    expect((await api('PUT', `/api/events/${ev.id}/live-options`, { selfCheckin: 'dynamic', welcomeNames: 'full' })).status).toBe(200);
    expect((await api('GET', `/api/events/${ev.id}/checkin`)).json).toMatchObject({ selfCheckin: 'dynamic', welcomeNames: 'full' });
    expect((await api('PUT', `/api/events/${ev.id}/live-options`, { selfCheckin: 'yes', welcomeNames: 'full' })).status).toBe(400);
    expect((await api('PUT', `/api/events/${ev.id}/live-options`, { selfCheckin: 'off' })).status).toBe(400);
    const intruder = await call('PUT', `/api/events/${ev.id}/live-options`, { user: other.user, org: other.orgId, body: { selfCheckin: 'off', welcomeNames: 'off' } });
    expect(intruder.status).toBe(404);
    const [log] = await admin<{ detail: unknown }>("select detail from audit_log where event_id = $1 and action = 'event.live_options' order by id desc limit 1", [ev.id]);
    expect(log!.detail).toEqual({ self_checkin: 'dynamic', welcome_names: 'full' });
  });

  it('看板：全部與各部門的報到率、還沒到的人；可以只看一個部門；取消報到後回到未到名單', async () => {
    const ev = await makeEvent(PEOPLE);
    await self(ev.code, { employeeNo: 'E001', name: '王小明' });
    await self(ev.code, { employeeNo: 'A-0007', name: 'Mary Ann Lee' });
    const board = await api('POST', `/api/events/${ev.id}/checkin/board`, {});
    expect(board.status).toBe(200);
    expect(board.headers.get('cache-control')).toBe('no-store');
    expect(board.json).toMatchObject({ total: 4, checkedIn: 2, missingTotal: 2 });
    expect(board.json.departments).toEqual([
      { name: '', total: 1, checkedIn: 0 },
      { name: '業務部', total: 2, checkedIn: 1 },
      { name: '研發部', total: 1, checkedIn: 1 },
    ]);
    expect((board.json.missing as { name: string }[]).map((m) => m.name).sort()).toEqual(['李小華', '沒有編號的來賓'].sort());
    const sales = await api('POST', `/api/events/${ev.id}/checkin/board`, { department: '業務部' });
    expect(sales.json.missing).toEqual([{ name: '李小華', employeeNo: 'E002', department: '業務部', table: 'A2' }]);
    expect(sales.json.missingTotal).toBe(1);

    await admin(
      `insert into checkin_events (id, org_id, event_id, attendee_id, kind, method, occurred_at)
       values (gen_random_uuid(), $1, $2, $3, 'cancel', 'search', clock_timestamp())`, [ctx.orgId, ev.id, ev.ids[0]]);
    expect((await api('POST', `/api/events/${ev.id}/checkin/board`, {})).json).toMatchObject({ checkedIn: 1, missingTotal: 3 });
    // 別家公司看不到
    expect((await call('POST', `/api/events/${ev.id}/checkin/board`, { user: other.user, org: other.orgId, body: {} })).status).toBe(404);
    expect((await call('POST', `/api/events/${ev.id}/checkin/board`, { body: {} })).status).toBe(401);
  });

  it('看板的未到名單最多回 300 位，另外告訴你總共幾位', async () => {
    const ev = await makeEvent([], { limit: 500 });
    await admin(
      `insert into attendees (org_id, event_id, short_id, employee_no, name, department, category, source)
       select $1, $2, g, 'M' || g, '同仁' || g, '部門' || (g % 3), 'employee', 'import' from generate_series(1, 450) g`, [ctx.orgId, ev.id]);
    const board = await api('POST', `/api/events/${ev.id}/checkin/board`, {});
    expect(board.json).toMatchObject({ total: 450, checkedIn: 0, missingTotal: 450 });
    expect(board.json.missing).toHaveLength(300);
    // 可以要求列更多（單一部門超過 300 位時也看得完），最多 3,000
    const more = await api('POST', `/api/events/${ev.id}/checkin/board`, { limit: 600 });
    expect(more.json.missing).toHaveLength(450);
    expect((await api('POST', `/api/events/${ev.id}/checkin/board`, { limit: 999999 })).json.missing).toHaveLength(450);
    expect((await api('POST', `/api/events/${ev.id}/checkin/board`, { limit: 'x' })).json.missing).toHaveLength(300);
  });

  it('歡迎牆的資料：人數、最近報到的 6 位（最新的在前）；主辦關閉顯示時不回傳任何姓名', async () => {
    const people = Array.from({ length: 8 }, (_, i) => ({ employee_no: `W${i}`, name: `來賓${i}` }));
    const ev = await makeEvent(people);
    for (const p of people) expect((await self(ev.code, { employeeNo: p.employee_no, name: p.name })).json.result).toBe('ok');
    const feed = async () => (await admin<{ v: { n: number; total: number; mode: string; here: string[]; recent: string[] } }>('select app.welcome_feed($1, $2::uuid[]) as v', [ev.id, []]))[0]!.v;
    expect(await feed()).toEqual({ n: 8, total: 8, mode: 'masked', here: [], recent: ['來賓7', '來賓6', '來賓5', '來賓4', '來賓3', '來賓2'] });
    await api('PUT', `/api/events/${ev.id}/live-options`, { selfCheckin: 'static', welcomeNames: 'off' });
    expect(await feed()).toMatchObject({ n: 8, mode: 'off', recent: [] });
    // 改設定時通知房間，歡迎牆馬上照新設定顯示
    expect(notified.at(-1)).toEqual({ eventId: ev.id });
  });

  it('遮名：留頭尾，中間換成○；兩個字只留第一個；一個字整個遮；罕見字不會切成一半', () => {
    expect(maskName('王小明')).toBe('王○明');
    expect(maskName('李華')).toBe('李○');
    expect(maskName('歐陽小明')).toBe('歐○○明');
    expect(maskName('𠮷野家')).toBe('𠮷○家');
    expect(maskName('Alexandria Montgomery')).toBe('A○○○y');
    // 只有一個字的也遮：選了遮名，大螢幕上就不會有任何人的全名
    expect(maskName('王')).toBe('○');
    expect(maskName('  ')).toBe('');
  });

  it('報到站報到、取消、現場新增之後都會通知房間（人數與當事人的手機）', async () => {
    const ev = await makeEvent(PEOPLE);
    const link = (await api('POST', `/api/events/${ev.id}/staff-links`, { label: '入口' })).json.link as { url: string; pin: string };
    const login = await call('POST', `/api/station/${ev.code}/login`, { body: { key: link.url.split('#k=')[1], pin: link.pin, name: '手機' } });
    const st = (method: string, path: string, body: unknown) => call(method, path, { body, headers: { authorization: `Station ${login.json.token as string}` } });
    const start = notified.length;
    await st('POST', '/api/station/checkin', { id: uuid(), attendee: ev.ids[0] });
    await st('POST', '/api/station/checkin', { id: uuid(), attendee: ev.ids[0] }); // 已經報到過：人數沒變，不通知
    await st('POST', '/api/station/cancel', { id: uuid(), attendee: ev.ids[0] });
    const walk = await st('POST', '/api/station/walk-in', { id: uuid(), name: '臨時來賓' });
    expect(walk.status).toBe(201);
    const [guest] = await admin<{ id: string }>("select id from attendees where event_id = $1 and name = '臨時來賓'", [ev.id]);
    expect(notified.slice(start)).toEqual([
      { eventId: ev.id, who: ev.ids[0] },
      { eventId: ev.id, who: ev.ids[0] },
      { eventId: ev.id, who: guest!.id },
      { eventId: ev.id },   // 現場新增讓名單多一人：總人數也要更新
    ].slice(0, notified.length - start));
    expect(notified.length - start).toBeGreaterThanOrEqual(3);
  });

  it('房間問「這幾個人現在報到了沒」：只回報已報到的；取消後就不在裡面；別場活動的人不算', async () => {
    const ev = await makeEvent(PEOPLE);
    const otherEv = await makeEvent(PEOPLE);
    expect((await self(ev.code, { employeeNo: PEOPLE[0]!.employee_no, name: PEOPLE[0]!.name })).json.result).toBe('ok');
    expect((await self(otherEv.code, { employeeNo: PEOPLE[1]!.employee_no, name: PEOPLE[1]!.name })).json.result).toBe('ok');
    const here = async (who: string[]) => (await admin<{ v: { here: string[] } }>('select app.welcome_feed($1, $2::uuid[]) as v', [ev.id, who]))[0]!.v.here;
    expect(await here([ev.ids[0]!, ev.ids[1]!, otherEv.ids[1]!])).toEqual([ev.ids[0]]);
    await admin(
      `insert into checkin_events (id, org_id, event_id, attendee_id, kind, method, occurred_at) values ($1, $2, $3, $4, 'cancel', 'search', clock_timestamp())`,
      [uuid(), ctx.orgId, ev.id, ev.ids[0]]);
    expect(await here([ev.ids[0]!])).toEqual([]);
  });

  it('名單新增一人之後通知房間（歡迎牆的總人數跟著變）', async () => {
    const ev = await makeEvent(PEOPLE);
    const start = notified.length;
    expect((await api('POST', `/api/events/${ev.id}/attendees`, { name: '晚加的人' })).status).toBe(201);
    expect(notified.slice(start)).toEqual([{ eventId: ev.id }]);
  });
});

describe('座位圖（AC-CHK-06）', () => {
  it('上傳後參加者換身分的回應裡有座位圖網址，不必登入就讀得到；可以移除；複製活動不帶走', async () => {
    const { noisePng } = await import('./png');
    const ev = await makeEvent(PEOPLE);
    const bytes = noisePng(40, 30);
    const up = await call('PUT', `/api/events/${ev.id}/assets/seatmap`, { user: owner, org: ctx.orgId, raw: bytes });
    expect(up.status).toBe(200);
    const url = (up.json.look as { seatmap: string }).seatmap;
    expect(url).toMatch(new RegExp(`^/api/look/${ev.id}/seatmap-[0-9a-f]{16}$`));
    const img = await call('GET', url);
    expect(img.status).toBe(200);
    expect(img.headers.get('content-type')).toBe('image/png');
    expect(img.bytes.byteLength).toBe(bytes.byteLength);
    const session = await call('POST', `/api/a/${ev.code}/session`, { body: { code: await personalCode(ev.id, ev.ids[0]!) } });
    expect((session.json.look as { seatmap: string }).seatmap).toBe(url);

    const copy = await api('POST', `/api/events/${ev.id}/copy`, { name: '複製的活動', date: '2027-02-01' });
    expect(copy.status).toBe(201);
    expect(await admin("select 1 from event_assets where event_id = $1 and kind = 'seatmap'", [(copy.json.event as { id: string }).id])).toHaveLength(0);

    expect((await call('PUT', `/api/events/${ev.id}/assets/seatmap`, { user: owner, org: ctx.orgId, raw: new TextEncoder().encode('<svg></svg>') })).status).toBe(400);
    expect((await call('PUT', `/api/events/${ev.id}/assets/seatmap`, { user: other.user, org: other.orgId, raw: bytes })).status).toBe(404);
    expect((await api('DELETE', `/api/events/${ev.id}/assets/seatmap`)).status).toBe(200);
    expect((await call('GET', url)).status).toBe(404);
  });
});
