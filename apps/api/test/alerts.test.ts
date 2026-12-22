import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { alerts, call, env } from './api-client';
import { asAdmin, asApp, createUser, local, type TestUser } from './local-db';
import { TEST_LIMIT, type Snapshot } from '../src/alert-rules';
import { checkAlerts, reportJobs } from '../src/alerts';

// 系統通知：平台後台的入口與資料庫那一側。需要本機 Supabase。門檻、去重、內容在 alert-rules.test.ts。
// 對外請求一律攔住：只有本機 Supabase 放行，webhook 收在 posts，其他主機直接失敗。

const admin = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const MARK = 'not-a-real-hook';
const HOOK = `https://hooks.slack.com/services/${MARK}`;
const posts: string[] = [];
let status = 200;
let owner: TestUser;
let staff: TestUser;
let orgId: string;
/** 排在最前面的活動代碼：整套測試時其他檔案也有很多今天的活動，清單只列 20 個 */
const code = `0000${crypto.randomUUID().slice(0, 8)}`;
let eventId: string;

beforeAll(async () => {
  owner = await createUser('alerts');
  orgId = await asApp({ userId: owner.id }, async (c) => (await c.query('select app.create_org($1) as id', ['通知測試公司'])).rows[0].id as string);
  staff = await createUser('alerts-platform');
  await admin('insert into platform_admins (user_id, note) values ($1, $2)', [staff.id, '測試']);
  eventId = ((await call('POST', '/api/events', { user: owner, org: orgId, body: { name: '王小明的尾牙', date: '2027-01-22' } })).json.event as { id: string }).id;
  await admin("update events set code = $2, status = 'live', event_date = (now() at time zone 'Asia/Taipei')::date where id = $1", [eventId, code]);
}, 60_000);
afterAll(async () => {
  await admin('delete from error_minutes where event_id = $1', [eventId]);
  await admin("update events set status = 'ended' where id = $1", [eventId]);
});
const realFetch = globalThis.fetch;
beforeEach(() => {
  posts.length = 0; status = 200;
  Object.assign(alerts, { webhook: undefined, down: false, state: undefined });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(local.apiUrl)) return realFetch(input, init);
    if (url !== HOOK) throw new Error('測試裡不能連到外面');
    posts.push((JSON.parse(init!.body as string) as { text: string }).text);
    return new Response(null, { status });
  });
});
afterEach(() => { vi.unstubAllGlobals(); alerts.webhook = undefined; });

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
    expect((await test()).status).toBe(409);
    expect(posts).toHaveLength(0);
  });

  it('設定好：送測試、看得到結果、次數有限制；回應裡沒有網址', async () => {
    alerts.webhook = HOOK;
    const before = await view();
    expect(before.json).toEqual({ setup: 'ready', service: 'Slack', reachable: true, last: null, checkedAt: null });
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
    await call('POST', '/api/platform/alerts/test', { user: staff, body: { url: 'https://example.test/x', text: '別的內容' } });
    expect(posts.at(-1)).toContain('這是一則測試');
    expect(posts.at(-1)).not.toContain('別的內容');
  });

  it('通知的紀錄讀不到：頁面照樣打得開', async () => {
    alerts.webhook = HOOK; alerts.down = true;
    const res = await view();
    expect([res.status, res.json]).toEqual([200, { setup: 'ready', service: 'Slack', reachable: false, last: null, checkedAt: null }]);
  });
});

describe('從錯誤紀錄到通知', () => {
  const record = (source: string, path: string, event: string | null = eventId) => asApp({}, (c) => c.query("select app.error_record($1, $2, 'Error', null, 'm', $3)", [source, path, event]));
  const snapshot = async () => (await asApp({}, (c) => c.query('select app.alert_snapshot() as v'))).rows[0].v as Snapshot;
  const mine = async () => Number((await admin<{ n: string }>('select coalesce(sum(count), 0) as n from error_minutes where event_id = $1', [eventId]))[0]!.n);

  it('每一筆錯誤都算進當分鐘的筆數（排程的不算）；只回筆數與活動代碼', async () => {
    for (let i = 0; i < 3; i += 1) await record('api', '/api/alerts-test');
    await record('room', 'room/alerts-test');
    await record('scheduled', 'scheduled/alerts-test');
    expect(await mine()).toBe(4);
    // error_events 那邊照舊：同一種合併計次，排程的也有
    expect((await admin<{ path: string; count: number }>('select path, count from error_events where event_id = $1 order by path', [eventId])))
      .toEqual([{ path: '/api/alerts-test', count: 3 }, { path: 'room/alerts-test', count: 1 }, { path: 'scheduled/alerts-test', count: 1 }]);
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
  });

  it('活動進行中錯誤變多：送一則，寫得出是哪一場，沒有活動與公司名稱；資料庫連得上就不會說連不上', async () => {
    alerts.webhook = HOOK;
    await admin('delete from error_minutes where event_id = $1', [eventId]);
    await admin("insert into error_minutes (minute, event_id, count) values (date_trunc('minute', now()), $1, 5000)", [eventId]);
    await checkAlerts(env());
    await checkAlerts(env());
    // 不在這裡跑整個排程（它會掃全部的活動，影響其他測試檔）：只報它的結果
    await reportJobs(env(), { expire: 'ok', retention: 'ok', wipe: 'ok' });
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain('系統錯誤變多');
    expect(posts[0]).toContain(`${code}（5000 次）`);
    expect(posts[0]).not.toMatch(/王小明|通知測試公司|連不上/);
    expect((await view()).json.last).toMatchObject({ kind: 'alert', result: 'ok' });
  });

  it('應用程式角色讀不到筆數表；一天前的筆數由排程清掉', async () => {
    await expect(asApp({ userId: owner.id, orgId }, (c) => c.query('select * from error_minutes'))).rejects.toThrow(/permission denied/);
    // 只清兩年前的：不動其他測試正在用的錯誤紀錄
    await admin("insert into error_minutes (minute, event_id, count) values (now() - interval '3 years', $1, 7)", [eventId]);
    await admin("select app.error_events_prune(now() - interval '2 years')");
    expect(await admin("select 1 from error_minutes where event_id = $1 and minute < now() - interval '2 years'", [eventId])).toEqual([]);
    expect(await admin("select has_personal_data, purge from data_registry where table_name = 'error_minutes'")).toEqual([{ has_personal_data: false, purge: 'short' }]);
  });
});
