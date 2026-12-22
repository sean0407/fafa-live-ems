import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import { alerts, call, env } from './api-client';
import { asAdmin, asApp, createUser, local, type TestUser } from './local-db';
import { TEST_LIMIT, type Snapshot } from '../src/alert-rules';
import { checkAlerts, jobDone, reportJobs } from '../src/alerts';
import { recordError, resetErrorThrottle } from '../src/errors';
import type { Env } from '../src/env';

// 系統通知：平台後台的入口與資料庫那一側。需要本機 Supabase。門檻、去重、內容在 alert-rules.test.ts。
// 對外請求一律攔住：只有本機 Supabase 放行，webhook 收在 posts，其他主機直接失敗。

const admin = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const MARK = 'not-a-real-hook';
const HOOK = `https://hooks.slack.com/services/${MARK}`;
const posts: string[] = [];
/** 假的 fetch 收到清單以外的網址：記下來，每個測試結束時確認沒有 */
const strangers: string[] = [];
let status = 200;
let owner: TestUser;
let staff: TestUser;
let orgId: string;
/** 排在最前面的活動代碼：整套測試時其他檔案也有很多今天的活動，清單只列 20 個 */
const code = `0000${crypto.randomUUID().slice(0, 8)}`;
let eventId: string;
/** 另一場活動的代碼：把這場當成它的彩排分身 */
let other: string;

beforeAll(async () => {
  owner = await createUser('alerts');
  orgId = await asApp({ userId: owner.id }, async (c) => (await c.query('select app.create_org($1) as id', ['通知測試公司'])).rows[0].id as string);
  staff = await createUser('alerts-platform');
  await admin('insert into platform_admins (user_id, note) values ($1, $2)', [staff.id, '測試']);
  eventId = ((await call('POST', '/api/events', { user: owner, org: orgId, body: { name: '王小明的尾牙', date: '2027-01-22' } })).json.event as { id: string }).id;
  other = ((await call('POST', '/api/events', { user: owner, org: orgId, body: { name: '被彩排的那場', date: '2027-01-22' } })).json.event as { code: string }).code;
  await admin("update events set code = $2, status = 'live', event_date = (now() at time zone 'Asia/Taipei')::date where id = $1", [eventId, code]);
}, 60_000);
afterAll(async () => {
  await admin('delete from error_minutes where event_id = $1', [eventId]);
  await admin("update events set status = 'ended' where id = $1", [eventId]);
});
const realFetch = globalThis.fetch;
beforeEach(() => {
  posts.length = 0; strangers.length = 0; status = 200;
  Object.assign(alerts, { webhook: undefined, down: false, state: undefined });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(local.apiUrl)) return realFetch(input, init);
    if (url !== HOOK) { strangers.push(url); throw new Error('測試裡不能連到外面'); }
    posts.push((JSON.parse(init!.body as string) as { text: string }).text);
    return new Response(null, { status });
  });
});
afterEach(() => { vi.unstubAllGlobals(); alerts.webhook = undefined; expect(strangers).toEqual([]); });

const view = (user = staff) => call('GET', '/api/platform/alerts', { user });
const test = (user = staff) => call('POST', '/api/platform/alerts/test', { user });

describe('平台後台的系統通知', () => {
  it('只有平台管理員看得到、能送測試', async () => {
    alerts.webhook = HOOK;
    for (const res of [await view(owner), await test(owner)]) expect([res.status, res.json.code]).toEqual([403, 'not_platform_admin']);
    for (const method of ['GET', 'POST']) expect((await call(method, method === 'GET' ? '/api/platform/alerts' : '/api/platform/alerts/test')).status).toBe(401);
    expect(posts).toHaveLength(0);
  });

  it('沒設定：看得到「沒設定」，測試不能送；網址不對也一樣', async () => {
    expect((await view()).json).toEqual({ setup: 'none' });
    expect([(await test()).status, (await test()).json.code]).toEqual([409, 'alerts_off']);
    alerts.webhook = 'https://example.test/hook';
    const bad = await view();
    expect(bad.json).toEqual({ setup: 'bad' });
    const refused = await test();
    expect([refused.status, refused.json.code]).toEqual([409, 'alerts_bad']);
    expect(refused.json.error).toContain('網址格式不對');
    expect(posts).toHaveLength(0);
  });

  it('設定好：送測試、看得到結果、次數有限制；回應裡沒有網址', async () => {
    alerts.webhook = HOOK;
    const before = await view();
    expect(before.json).toEqual({ setup: 'ready', service: 'Slack', reachable: true, last: null, checkedAt: null, dbDown: false, jobsAt: null, waiting: [] });
    status = 500;
    expect((await test()).json).toEqual({ result: 'server' });
    status = 200;
    for (let i = 1; i < TEST_LIMIT; i += 1) expect((await test()).json).toEqual({ result: 'ok' });
    const limited = await test();
    expect([limited.status, limited.json.code]).toEqual([429, 'rate_limited']);
    expect(posts).toHaveLength(TEST_LIMIT);
    expect(posts[0]).toContain('【測試環境】');
    const after = await view();
    expect(after.json.last).toMatchObject({ kind: 'test', result: 'ok' });
    expect([before, limited, after].map((r) => r.text).join()).not.toMatch(new RegExp(`${MARK}|hooks\\.`));
    // 送來的內容一律不看：不能從這裡改網址或文字
    alerts.state = undefined;
    const before2 = posts.length;
    const forced = await call('POST', '/api/platform/alerts/test', { user: staff, body: { url: 'https://example.test/x', webhook: 'https://example.test/x', text: '別的內容' } });
    expect([forced.status, forced.json]).toEqual([200, { result: 'ok' }]);
    expect(posts).toHaveLength(before2 + 1);
    expect(posts.at(-1)).toContain('這是一則測試');
    expect(posts.at(-1)).not.toContain('別的內容');
  });

  it('通知的紀錄讀不到：頁面照樣打得開', async () => {
    alerts.webhook = HOOK; alerts.down = true;
    const res = await view();
    expect([res.status, res.json]).toEqual([200, { setup: 'ready', service: 'Slack', reachable: false, last: null, checkedAt: null, dbDown: false, jobsAt: null, waiting: [] }]);
  });
});

describe('從錯誤紀錄到通知', () => {
  const count = (n: number, event: string | null = eventId) => asApp({}, (c) => c.query('select app.error_count($1, $2)', [event, n]));
  const snapshot = async () => (await asApp({}, (c) => c.query('select app.alert_snapshot() as v'))).rows[0].v as Snapshot;
  const mine = async () => Number((await admin<{ n: string }>('select coalesce(sum(count), 0) as n from error_minutes where event_id = $1', [eventId]))[0]!.n);

  const clear = () => admin('delete from error_minutes where event_id = $1', [eventId]);
  beforeEach(async () => { resetErrorThrottle(); await clear(); });

  it('同一分鐘的筆數累加；只回筆數與活動代碼', async () => {
    await Promise.all([count(1), count(2), count(0)]);
    expect(await mine()).toBe(4);
    await admin("insert into error_minutes (minute, event_id, count) values (date_trunc('minute', now()) - interval '20 minutes', $1, 500)", [eventId]);
    const s = await snapshot();
    expect(Object.keys(s).sort()).toEqual(['events', 'hour', 'last10', 'last5', 'live', 'liveTotal', 'prev30']);
    expect(s.live).toContain(code);
    expect(s.liveTotal).toBeGreaterThanOrEqual(1);
    expect(s.last5).toBeGreaterThanOrEqual(4);
    expect(s.last5).toBeLessThan(500);
    expect(s.prev30).toBeGreaterThanOrEqual(500);
    expect(s.hour).toBeGreaterThanOrEqual(s.last5 + 500);
    expect(JSON.stringify(s)).not.toMatch(/王小明|通知測試公司/);
  });

  it('還沒開放報到、已經結束、昨天以前、彩排分身都不算進行中', async () => {
    const live = async (set: string) => asAdmin(async (c) => {
      await c.query('begin');
      try {
        await c.query(`update events set ${set} where id = $1`, [eventId]);
        return ((await c.query('select app.alert_snapshot() as v')).rows[0].v as Snapshot).live.includes(code);
      } finally { await c.query('rollback'); }
    });
    expect(await live("status = 'checkin_open'")).toBe(true);
    expect(await live("status = 'draft'")).toBe(false);
    expect(await live("status = 'ended'")).toBe(false);
    expect(await live('event_date = event_date - 2')).toBe(false);
    expect(await live('event_date = event_date + 1')).toBe(false);
    // 彩排分身：一樣是今天、一樣開放報到，只差它是另一場的分身
    expect(await live("status = 'checkin_open', rehearsal_of = (select id from events where code = '" + other + "')")).toBe(false);
  });

  it('活動進行中錯誤變多：送一則，寫得出是哪一場，沒有活動與公司名稱；資料庫連得上就不會說連不上', async () => {
    alerts.webhook = HOOK;
    await admin("insert into error_minutes (minute, event_id, count) values (date_trunc('minute', now()), $1, 5000)", [eventId]);
    await checkAlerts(env());
    await checkAlerts(env());
    // 不在這裡跑整個排程（它會掃全部的活動，影響其他測試檔）：只報它的結果
    await reportJobs(env(), { expire: jobDone(true), retention: jobDone(true), wipe: jobDone(true) });
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain('系統錯誤變多');
    expect(posts[0]).toContain(`${code}（5000 次）`);
    expect(posts[0]).not.toMatch(/王小明|通知測試公司|連不上/);
    const v = (await view()).json;
    expect(v).toMatchObject({ last: { kind: 'alert', result: 'ok' }, dbDown: false, waiting: [] });
    expect([typeof v.checkedAt, typeof v.jobsAt]).toEqual(['number', 'number']);
  });

  it('只有一條路由一直出錯：節流時略過的也算進去，判得出「錯誤變多」（審查回歸）', async () => {
    alerts.webhook = HOOK;
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const boom = (n: number) => Promise.all(Array.from({ length: n }, () => recordError(env(), 'api', '/api/live/:eventId/quiz/board', new TypeError('x'), eventId)));
    try {
      await boom(3000);
      expect(await mine()).toBe(1);
      vi.setSystemTime(Date.now() + 61_000);
      await boom(1);
      expect(await mine()).toBe(3001);
      await checkAlerts(env());
    } finally { vi.useRealTimers(); }
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain(`${code}（3001 次）`);
  });

  it('控台、舞台的路徑（:eventId）出錯：算在那一場（審查回歸）', async () => {
    const broken: Env = { ...env(), SESSION_LIMITER: { limit: () => { throw new Error('壞了'); } } as unknown as RateLimit };
    expect((await app.request(`/api/look/${eventId}`, {}, broken)).status).toBe(500);
    await vi.waitFor(async () => expect(await mine()).toBe(1), { timeout: 5000 });
  });

  it('使用者自己造成的一般拒絕不進錯誤紀錄，也不算筆數', async () => {
    const logged: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((x: unknown) => { logged.push(String(x)); });
    try {
      const none = crypto.randomUUID();
      const device = `dev_${none.replace(/-/g, '')}`;
      const got = [
        await call('POST', `/api/a/${code}/session`, { body: { code: '亂打的' } }),
        await call('POST', `/api/a/${code}/session`, { body: { code: `1-${'A'.repeat(12)}` } }),
        await call('POST', '/api/a/nosuch99/gate', { body: { device } }),
        await call('POST', `/api/a/${code}/self-checkin`, { body: { id: crypto.randomUUID(), device, employeeNo: 'E1', name: '沒有這個人' } }),
        await call('POST', `/api/a/${code}/self-checkin`, { body: { id: crypto.randomUUID(), device, employeeNo: 'E\0', name: '\0' } }),
        await call('POST', '/api/a/prizes', { headers: { authorization: `Room ${'x'.repeat(40)}` } }),
        await call('GET', `/api/look/${none}`),
        await call('GET', `/api/look/${eventId}/logo-${'0'.repeat(16)}`),
        await call('POST', `/api/station/${code}/login`, { body: { key: 'k'.repeat(24), pin: '000000' } }),
        await call('POST', '/api/station/checkin', { headers: { authorization: `Station ${'x'.repeat(40)}` }, body: { id: crypto.randomUUID(), attendee: none } }),
        await call('POST', `/api/live/${eventId}/quiz/board`, { headers: { authorization: `Room ${'x'.repeat(40)}` } }),
        await call('GET', '/api/events', {}),
        await call('GET', `/api/events/${none}`, { user: owner, org: orgId }),
        await call('GET', '/api/platform/today', { user: owner, org: orgId }),
        await call('POST', `/api/events/${eventId}/delete`, { user: owner, org: orgId, body: { confirmName: '不對的名稱', whole: true } }),
      ];
      for (const [i, r] of got.entries()) { expect(r.status, `第 ${i + 1} 個 ${r.text}`).toBeGreaterThanOrEqual(400); expect(r.status, `第 ${i + 1} 個 ${r.text}`).toBeLessThan(500); }
    } finally { spy.mockRestore(); }
    expect(logged.filter((x) => x.includes('"at":"error"'))).toEqual([]);
    expect(await mine()).toBe(0);
  });

  it('錯誤紀錄的鎖被占住時，筆數照樣馬上寫得進去（審查回歸）', async () => {
    await asAdmin(async (c) => {
      await c.query('begin');
      try {
        await c.query("select pg_advisory_xact_lock(hashtextextended('error_events', 0))");
        await recordError(env(), 'api', '/api/alerts-lock', new TypeError('x'), eventId);
        expect(await mine()).toBe(1);
      } finally { await c.query('rollback'); }
    });
  }, 15_000);

  it('讀錯誤筆數卡住：資料庫自己中止那一句，算「讀不到錯誤紀錄」，不說資料庫連不上（審查回歸）', async () => {
    alerts.webhook = HOOK;
    await asAdmin(async (c) => {
      await c.query('begin');
      try {
        await c.query('lock table error_minutes in access exclusive mode');
        await checkAlerts(env(), { snapshotMs: 300, retryMs: 1 });
        const { rows } = await c.query("select count(*)::int as n from pg_stat_activity where query like 'select app.alert_snapshot%' and state = 'active' and pid <> pg_backend_pid()");
        expect(rows[0].n).toBe(0);
      } finally { await c.query('rollback'); }
    });
    expect(alerts.state!.streaks.check).toMatchObject({ n: 1 });
    expect(alerts.state!.streaks.db).toBeUndefined();
    expect(posts).toHaveLength(0);
  }, 15_000);

  it('應用程式角色讀不到筆數表；一天前的筆數由排程分批清掉，積很多也清得完', async () => {
    await expect(asApp({ userId: owner.id, orgId }, (c) => c.query('select * from error_minutes'))).rejects.toThrow(/permission denied/);
    // 舊版 API 的呼叫方式（六個參數）照樣能用，而且只有一支，不會分不出要用哪一支
    expect(await admin("select pronargs::int as n from pg_proc where proname = 'error_record'")).toEqual([{ n: 6 }]);
    // 只清兩年前的：不動其他測試正在用的錯誤紀錄
    await admin("insert into error_minutes (minute, event_id) select date_trunc('minute', now()) - interval '3 years' - n * interval '1 minute', $1 from generate_series(1, 100050) n", [eventId]);
    const old = async () => (await admin<{ n: number }>("select count(*)::int as n from error_minutes where event_id = $1 and minute < now() - interval '2 years'", [eventId]))[0]!.n;
    await admin("select app.error_events_prune(now() - interval '2 years')");
    expect(await old()).toBe(50);
    await admin("select app.error_events_prune(now() - interval '2 years')");
    expect(await old()).toBe(0);
    expect(await admin("select has_personal_data, purge from data_registry where table_name = 'error_minutes'")).toEqual([{ has_personal_data: false, purge: 'short' }]);
  }, 30_000);
});
