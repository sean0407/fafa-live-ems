import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { call, env, room } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';
import { allowRecord, isConnectionTrouble, recordError, resetErrorThrottle, safeError } from '../src/errors';

// T23：平台的今日活動與錯誤紀錄（AC-OPS-04）。需要本機 Supabase。

const admin = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
let owner: TestUser;
let staff: TestUser;
let orgId: string;
const today = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
// 整套測試時其他檔案會建很多今天的活動（可能超過清單上限 200 場）：這裡的活動設成進行中，排在最前面
const newEvent = async (name: string) => {
  const ev = (await call('POST', '/api/events', { user: owner, org: orgId, body: { name, date: today() } })).json.event as { id: string };
  await admin("update events set status = 'live' where id = $1", [ev.id]);
  return ev;
};

beforeAll(async () => {
  owner = await createUser('ops');
  orgId = await asApp({ userId: owner.id }, async (c) => (await c.query('select app.create_org($1) as id', ['維運測試公司'])).rows[0].id as string);
  staff = await createUser('ops-platform');
  await admin('insert into platform_admins (user_id, note) values ($1, $2)', [staff.id, '測試']);
}, 60_000);
beforeEach(() => resetErrorThrottle());

describe('錯誤紀錄不存原始訊息（審查回歸）', () => {
  it('JSON 解析錯誤、沒加引號的姓名、Email、地址都不會留下；種類不是英數就換成 Error', () => {
    let jsonErr: unknown;
    try { JSON.parse('{"name":"陳怡君","x":'); } catch (e) { jsonErr = e; }
    const samples = [
      jsonErr,
      new Error('insert failed for 王小明 at 台北市信義路五段7號 a.b@example.test E12'),
      Object.assign(new Error('duplicate key (employee_no)=(E12345)'), { code: '23505' }),
      Object.assign(new Error('x'), { name: '王小明' }),
    ];
    for (const e of samples) {
      const s = JSON.stringify(safeError(e));
      expect(s).not.toMatch(/陳怡君|王小明|信義路|example|E12/);
    }
    expect(safeError(samples[2])).toEqual({ name: 'Error', code: '23505', message: '資料重複' });
    expect(safeError(samples[3]).name).toBe('Error');
  });

  it('節流：同一種錯誤 60 秒只寫一次、每分鐘最多 30 筆；資料庫連線類錯誤不寫資料庫', () => {
    expect(allowRecord('a', 1000)).toBe(true);
    expect(allowRecord('a', 30_000)).toBe(false);
    for (let i = 0; i < 29; i += 1) expect(allowRecord(`k${i}`, 2000)).toBe(true);
    expect(allowRecord('over', 3000)).toBe(false);
    expect(allowRecord('a', 62_000)).toBe(true);
    expect(isConnectionTrouble('Error', '08006')).toBe(true);
    expect(isConnectionTrouble('Error', '53300')).toBe(true);
    expect(isConnectionTrouble('ConnectionError', null)).toBe(true);
    expect(isConnectionTrouble('Error', '23505')).toBe(false);
  });
});

describe('錯誤紀錄與今日活動（AC-OPS-04）', () => {
  it('寫進一筆：路徑是樣板、編號換成 :id；同一小時同一種錯誤合併計次；平台看得到錯誤數與連線人數', async () => {
    const ev = await newEvent('今天的尾牙');
    const err = Object.assign(new Error('boom (secret)=(王小明)'), { code: '23505' });
    await recordError(env(), 'api', '/api/events/:id/attendees', err, ev.id);
    resetErrorThrottle();
    await recordError(env(), 'api', '/api/events/:id/attendees', err, ev.id);
    const rows = await admin<{ path: string; code: string; message: string; count: number }>('select path, code, message, count from error_events where event_id = $1', [ev.id]);
    expect(rows).toEqual([{ path: '/api/events/:id/attendees', code: '23505', message: '資料重複', count: 2 }]);
    // 不是編號的「活動」不存
    await recordError(env(), 'api', '/api/x', new Error('y'), 'not-a-uuid');
    expect((await admin<{ event_id: string | null }>("select event_id from error_events where path = '/api/x'"))[0]!.event_id).toBeNull();

    const res = await call('GET', '/api/platform/today', { user: staff });
    expect(res.status).toBe(200);
    const mine = (res.json.events as { id: string; errors_24h: number; connections: unknown }[]).find((e) => e.id === ev.id);
    expect(mine).toMatchObject({ errors_24h: 2, connections: { hosts: 1, attendees: 3, missing: 0 } });
    // 日期直接顯示在畫面上：要是「年-月-日」，不能是帶時區的時間
    expect((mine as unknown as { event_date: string }).event_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(res.json.total).toBeGreaterThanOrEqual(1);
    expect((res.json.errors as { path: string; count: number }[]).find((x) => x.path === '/api/events/:id/attendees')!.count).toBe(2);
    room.down = true;
    try {
      const down = await call('GET', '/api/platform/today', { user: staff });
      expect((down.json.events as { id: string; connections: unknown }[]).find((e) => e.id === ev.id)!.connections).toBeNull();
    } finally { room.down = false; }
    expect((await call('GET', '/api/platform/today', { user: owner, org: orgId })).status).toBe(403);
  });

  it('房間一直不回：5 秒左右回傳，連線顯示沒回應（審查回歸）', async () => {
    const ev = await newEvent('不回的房間');
    room.hang = true;
    const t0 = Date.now();
    try {
      const res = await call('GET', '/api/platform/today', { user: staff });
      expect(res.status).toBe(200);
      expect((res.json.events as { id: string; connections: unknown }[]).find((e) => e.id === ev.id)!.connections).toBeNull();
    } finally { room.hang = false; }
    expect(Date.now() - t0).toBeLessThan(9000);
  }, 20_000);

  it('進行中的活動排在今天還沒開始的前面；最近錯誤時間只算 24 小時內（審查回歸）', async () => {
    const old = await newEvent('兩天前出過錯');
    await admin("insert into error_events (source, path, name, message, event_id, at) values ('api', '/old', 'Error', 'm', $1, now() - interval '2 days')", [old.id]);
    const res = await call('GET', '/api/platform/today', { user: staff });
    const events = res.json.events as { id: string; status: string; errors_24h: number; last_error_at: string | null }[];
    const statuses = events.map((e) => e.status);
    const firstOther = statuses.findIndex((x) => x !== 'live');
    if (firstOther >= 0) expect(statuses.slice(firstOther)).not.toContain('live');
    expect(events.find((e) => e.id === old.id)).toMatchObject({ errors_24h: 0, last_error_at: null });
  });

  it('新的一列每小時最多 500 列，同時寫也不會超過；30 天前的由排程清掉；應用程式角色讀不到錯誤表', async () => {
    await admin('delete from error_events');
    await admin("insert into error_events (source, path, name, message, at) select 'api', '/x' || n, 'Error', 'm', now() from generate_series(1, 495) n");
    await Promise.all(Array.from({ length: 20 }, (_, i) => admin("select app.error_record('api', $1, 'Error', null, 'm', null)", [`/burst${i}`])));
    expect(Number((await admin<{ n: string }>("select count(*) as n from error_events where at > now() - interval '1 hour'"))[0]!.n)).toBe(500);
    expect((await admin<{ v: boolean }>("select app.error_record('api', '/y', 'Error', null, 'm', null) as v"))[0]!.v).toBe(false);
    // 已有的那一種還是可以累加
    expect((await admin<{ v: boolean }>("select app.error_record('api', '/x1', 'Error', null, 'm', null) as v"))[0]!.v).toBe(true);
    await admin("update error_events set at = now() - interval '31 days' where path like '/x%'");
    expect((await admin<{ v: number }>('select app.error_events_prune(now()) as v'))[0]!.v).toBe(495);
    // 排程（retention_run_now）會呼叫清理；清理失敗不影響個資刪除（各自的子交易）
    expect((await admin<{ d: string }>("select pg_get_functiondef('app.retention_run_now()'::regprocedure) as d"))[0]!.d).toMatch(/exception when others/);
    await expect(asApp({ userId: owner.id, orgId }, (c) => c.query('select * from error_events'))).rejects.toThrow(/permission denied/);
  });
});

describe('擋部署的活動（app.deploy_window_events）', () => {
  it('只算真的要辦的：試用、示範、彩排分身不擋；開通了才擋', async () => {
    // 用別的測試不會用到的開始時間認出這一場
    const start = new Date(Date.now() + 3600_000 + Math.floor(Math.random() * 3600_000));
    const listed = async () => (await asApp({}, async (c) => (await c.query('select starts_at from app.deploy_window_events()')).rows as { starts_at: Date | null }[]))
      .filter((r) => r.starts_at?.getTime() === start.getTime()).length;
    const ev = await newEvent('擋部署測試');
    await admin('update events set starts_at = $2 where id = $1', [ev.id, start]);
    expect(await listed(), '還沒開通的試用').toBe(0);
    await admin('update events set activated_at = now(), attendee_limit = 100 where id = $1', [ev.id]);
    expect(await listed(), '已開通').toBe(1);
    // 彩排分身會帶著原本活動的開通時間
    const real = await newEvent('彩排的本尊');
    await admin('update events set rehearsal_of = $2 where id = $1', [ev.id, real.id]);
    expect(await listed(), '彩排分身').toBe(0);
  });
});
