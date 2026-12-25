import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AUTH_TIMEOUT_MS } from '../src/auth.js';
import { clock } from '../src/clock.js';
import { call } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// 送來的資料不對要回 400，登入服務出狀況要回 503：都不能變成「系統忙碌」或「請重新登入」。需要本機 Supabase。

let owner: TestUser;
let orgId: string;
const admin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const api = (method: string, path: string, body?: unknown) => call(method, path, { user: owner, org: orgId, body });
const make = (name: string, date = '2027-01-22') => api('POST', '/api/events', { name, date });
const idOf = (r: { json: Record<string, unknown> }) => (r.json.event as { id: string }).id;

beforeAll(async () => {
  owner = await createUser('input');
  orgId = (await asApp({ userId: owner.id }, async (c) => (await c.query('select app.create_org($1) as id', ['輸入檢查公司'])).rows[0] as { id: string })).id;
}, 60_000);

describe('登入服務暫時出狀況', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { vi.stubGlobal('fetch', realFetch); });
  const answer = (reply: () => Promise<Response>) => vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).endsWith('/auth/v1/user') ? reply() : realFetch(input, init));

  it.each([500, 502, 503, 504, 429])('回 %i：回 503、可以再試，不叫人重新登入', async (status) => {
    answer(async () => new Response('{}', { status }));
    const res = await api('GET', '/api/me');
    expect([res.status, res.json.code]).toEqual([503, 'auth_unavailable']);
    expect(res.headers.get('retry-after')).toBeTruthy();
    expect(res.text).not.toContain('重新登入');
  });

  it('連不上、回的不是 JSON：一樣是 503；請求有帶逾時', async () => {
    answer(async () => { throw new TypeError('fetch failed'); });
    expect((await api('GET', '/api/me')).status).toBe(503);
    answer(async () => new Response('<html>', { status: 200 }));
    expect((await api('GET', '/api/me')).status).toBe(503);
    expect(AUTH_TIMEOUT_MS).toBeLessThanOrEqual(8_000);
    let signal: AbortSignal | null | undefined;
    vi.stubGlobal('fetch', async (_: unknown, init?: RequestInit) => { signal = init?.signal; return new Response('{}', { status: 401 }); });
    expect((await api('GET', '/api/me')).status).toBe(401);
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it('憑證真的無效（401、403）：照樣請他重新登入', async () => {
    for (const status of [401, 403]) {
      answer(async () => new Response('{}', { status }));
      const res = await api('GET', '/api/me');
      expect([res.status, res.json.error]).toEqual([401, '請重新登入。']);
    }
  });
});

describe('存不了的內容', () => {
  it('文字裡有 NUL、整包是 null：回 400，不記成系統錯誤', async () => {
    const id = idOf(await make('壞輸入'));
    const before = (await admin<{ n: string }>('select coalesce(sum(count), 0) as n from error_events where event_id = $1 or event_id is null', [id]))[0]!.n;
    const bad = 'a\u0000b';
    for (const [method, path, body] of [
      ['POST', '/api/events', { name: bad, date: '2027-01-22' }],
      ['PATCH', `/api/events/${id}`, { name: bad, date: '2027-01-22' }],
      ['POST', `/api/events/${id}/staff-links`, { label: bad }],
      ['POST', `/api/events/${id}/support`, null],
      ['POST', `/api/events/${id}/delete`, null],
      ['POST', `/api/events/${id}/delete`, { confirmName: bad, whole: true }],
    ] as const) {
      const res = await api(method, path, body);
      // 支援模式沒帶時數就是預設 24 小時
      expect(res.status, `${method} ${path} ${res.text}`).toBe(path.endsWith('/support') ? 200 : 400);
      expect(res.text).not.toContain('系統忙碌');
    }
    expect((await call('GET', `/api/events/${id}/cards?by=table&key=%00`, { user: owner, org: orgId })).status).toBe(400);
    const after = (await admin<{ n: string }>('select coalesce(sum(count), 0) as n from error_events where event_id = $1 or event_id is null', [id]))[0]!.n;
    expect(after).toBe(before);
  });
});

describe('新活動的日期', () => {
  const day = (plus: number) => new Date(clock.now() + 8 * 3600_000 + plus * 86_400_000).toISOString().slice(0, 10);
  it('建立與複製：不能選過去（名單會馬上到期被刪）；今天可以；最遠兩年', async () => {
    const id = idOf(await make('複製來源'));
    for (const [date, code] of [[day(-1), 'date_past'], ['2020-01-01', 'date_past'], [day(740), 'date_far'], ['2100-12-31', 'date_far']] as const) {
      for (const path of ['/api/events', `/api/events/${id}/copy`]) {
        const res = await api('POST', path, { name: '日期', date });
        expect([res.status, res.json.code], `${path} ${date}`).toEqual([400, code]);
      }
    }
    for (const date of [day(0), day(730)]) expect((await make('日期', date)).status, date).toBe(201);
  });

  it('改日期也最遠兩年', async () => {
    const id = idOf(await make('改日期'));
    const res = await api('PATCH', `/api/events/${id}`, { name: '改日期', date: '2099-12-31' });
    expect([res.status, res.json.code]).toEqual([400, 'date_far']);
  });

  it('定時開放：沒有這一天、沒帶時區都擋下，不會自己換成別天', async () => {
    const id = idOf(await make('定時開放'));
    const put = (opensAt: unknown) => api('PUT', `/api/events/${id}/checkin-options`, { opensAt, walkInLottery: true });
    for (const v of ['2027-02-30T10:00:00+08:00', '2027-01-20T10:00:00', '2027-01-20', '2027-01-20T25:00:00Z', 1]) {
      const res = await put(v);
      expect([res.status, res.json.code], String(v)).toEqual([400, 'bad_open_time']);
    }
    for (const v of ['2027-01-20T10:00:00+08:00', '2027-01-20T02:00:00.000Z', '2027-01-20T10:00+08:00']) expect((await put(v)).status, v).toBe(200);
    expect((await admin<{ t: Date }>('select checkin_opens_at as t from events where id = $1', [id]))[0]!.t.toISOString()).toBe('2027-01-20T02:00:00.000Z');
  });
});
