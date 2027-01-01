import { beforeAll, describe, expect, it } from 'vitest';
import { auditActionLabel, MAX_SHARDS, parsePersonalCode, personalCodeFromScan, shardCount, signPersonalCode } from '@fafa/core';
import { call, openEmpty } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// T06 個人 QR 與報到站（AC-CHK-02、03、05、07）。需要本機 Supabase。

type Ctx = { userId: string; orgId: string };
const admin = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const one = async <T>(ctx: Partial<Ctx>, sql: string, params: unknown[] = []): Promise<T> =>
  asApp(ctx, async (c) => (await c.query(sql, params)).rows[0] as T);

let owner: TestUser;
let ctx: Ctx;
let other: { user: TestUser; orgId: string };
const api = (method: string, path: string, body?: unknown) => call(method, path, { user: owner, org: ctx.orgId, body });
const station = (token: string | null, method: string, path: string, body?: unknown) =>
  call(method, path, { body, headers: token ? { authorization: `Station ${token}` } : {} });
const uuid = () => crypto.randomUUID();

beforeAll(async () => {
  owner = await createUser('checkin');
  const { id } = await one<{ id: string }>({ userId: owner.id }, 'select app.create_org($1) as id', ['報到測試公司']);
  ctx = { userId: owner.id, orgId: id };
  const user = await createUser('checkin-other');
  const o = await one<{ id: string }>({ userId: user.id }, 'select app.create_org($1) as id', ['別家公司']);
  other = { user, orgId: o.id };
}, 60_000);

interface Person { employee_no?: string | null; name: string; department?: string | null; table_label?: string | null; category?: string; diet?: string | null; note?: string | null }
async function makeEvent(people: Person[] = [], opts: { limit?: number; open?: boolean } = {}) {
  const res = await api('POST', '/api/events', { name: '報到測試', date: '2027-01-22' });
  const ev = res.json.event as { id: string; code: string };
  if (opts.limit) await admin('update events set activated_at = now(), attendee_limit = $2 where id = $1', [ev.id, opts.limit]);
  const ids: string[] = [];
  for (const p of people) {
    ids.push((await one<{ id: string }>(ctx, "select app.add_attendee($1, $2::jsonb, 'manual') as id", [ev.id, JSON.stringify(p)])).id);
  }
  if (opts.open !== false && people.length === 0) await openEmpty(ev.id);
  else if (opts.open !== false) expect((await api('POST', `/api/events/${ev.id}/open-checkin`)).status).toBe(200);
  return { ...ev, ids };
}
type Link = { id: string; label: string; url: string; pin: string; key: string };
async function makeLink(eventId: string, label = '一樓入口'): Promise<Link> {
  const res = await api('POST', `/api/events/${eventId}/staff-links`, { label });
  expect(res.status).toBe(201);
  const link = res.json.link as Omit<Link, 'key'>;
  return { ...link, key: link.url.split('#k=')[1]! };
}
const login = (code: string, link: Pick<Link, 'key'>, pin: string, name = '手機 A') =>
  call('POST', `/api/station/${code}/login`, { body: { key: link.key, pin, name } });
async function openStation(ev: { id: string; code: string }, name = '手機 A', link?: Link): Promise<string> {
  const l = link ?? (await makeLink(ev.id));
  const res = await login(ev.code, l, l.pin, name);
  expect(res.status).toBe(200);
  return res.json.token as string;
}
/** 某位參加者目前的個人連結（和後台、座位卡拿到的一樣）。 */
async function linkOf(eventId: string, attendeeId: string): Promise<string> {
  const [row] = await admin<{ code: string; ev: string }>(
    'select app.personal_code(a.event_id, a.short_id, a.code_version) as code, e.code as ev from attendees a join events e on e.id = a.event_id where a.id = $1 and a.event_id = $2',
    [attendeeId, eventId],
  );
  return `http://localhost/a/${row!.ev}?openExternalBrowser=1#t=${row!.code}`;
}
const scan = (token: string, code: string, id = uuid()) => station(token, 'POST', '/api/station/checkin', { id, code });
const events = (eventId: string) =>
  admin<{ id: string; attendee_id: string; kind: string; method: string; source: string }>(
    'select id, attendee_id, kind, method, source from checkin_events where event_id = $1 order by seq', [eventId]);

describe('個人碼（AC-CHK-02）', () => {
  it('資料庫算出來的個人碼和程式算的一樣', async () => {
    const ev = await makeEvent([{ name: '甲' }], { open: false });
    const [sec] = await admin<{ secret: Buffer }>('select secret from event_secrets where event_id = $1', [ev.id]);
    for (const [short, version] of [[1, 1], [35, 1], [36, 2], [1295, 7], [46656, 1], [2147483647, 3]] as const) {
      const [row] = await admin<{ code: string }>('select app.personal_code($1, $2, $3) as code', [ev.id, short, version]);
      expect(row!.code).toBe(await signPersonalCode(new Uint8Array(sec!.secret), short, version));
    }
  });

  it('短編號超過資料庫範圍的碼直接當成看不懂，不會讓伺服器出錯', async () => {
    expect(parsePersonalCode('zzzzzzz-AAAAAAAAAAAA')).toBeNull();
    expect(parsePersonalCode('zik0zj-AAAAAAAAAAAA')).toEqual({ shortId: 2147483647, sig: 'AAAAAAAAAAAA' });
    expect(parsePersonalCode('zik0zk-AAAAAAAAAAAA')).toBeNull();
    const ev = await makeEvent([{ name: '甲' }]);
    const res = await call('POST', `/api/a/${ev.code}/session`, { body: { code: 'zzzzzzz-AAAAAAAAAAAA' } });
    expect(res.status).toBe(400);
  });

  it('從掃到的內容取出個人碼：整個連結、只有碼都可以；其他內容不收', () => {
    expect(personalCodeFromScan('https://x.test/a/abc123?openExternalBrowser=1#t=1z-AbCdEfGhIjKl')).toBe('1z-AbCdEfGhIjKl');
    expect(personalCodeFromScan('  1z-AbCdEfGhIjKl\n')).toBe('1z-AbCdEfGhIjKl');
    expect(personalCodeFromScan('https://x.test/a/abc123#x=1&t=1z-AbCdEfGhIjKl&y=2')).toBe('1z-AbCdEfGhIjKl');
    expect(personalCodeFromScan('https://x.test/a/abc123?t=1z-AbCdEfGhIjKl')).toBeNull();
    expect(personalCodeFromScan('https://example.com/')).toBeNull();
    expect(personalCodeFromScan('')).toBeNull();
    expect(personalCodeFromScan(`1z-AbCdEfGhIjKl${'x'.repeat(600)}`)).toBeNull();
  });

  it('整場重新產生後，舊的 QR 不能換身分也不能報到，新的可以', async () => {
    const ev = await makeEvent([{ name: '甲', table_label: 'A1' }]);
    const token = await openStation(ev);
    const old = await linkOf(ev.id, ev.ids[0]!);
    expect((await call('POST', `/api/a/${ev.code}/session`, { body: { code: personalCodeFromScan(old) } })).status).toBe(200);

    const res = await api('POST', `/api/events/${ev.id}/codes/regenerate`);
    expect(res.json).toEqual({ ok: true, count: 1, closed: true });
    expect((await call('POST', `/api/a/${ev.code}/session`, { body: { code: personalCodeFromScan(old) } })).status).toBe(404);
    expect((await scan(token, old)).json).toEqual({ result: 'not_found' });

    const fresh = await linkOf(ev.id, ev.ids[0]!);
    expect(fresh).not.toBe(old);
    expect((await call('POST', `/api/a/${ev.code}/session`, { body: { code: personalCodeFromScan(fresh) } })).status).toBe(200);
    expect((await scan(token, fresh)).json.result).toBe('ok');
    const [log] = await admin<{ detail: unknown }>("select detail from audit_log where event_id = $1 and action = 'event.regenerate_codes'", [ev.id]);
    expect(log!.detail).toEqual({ attendees: 1 });
  });

  it('別家公司不能重新產生、不能拿座位卡與連結', async () => {
    const ev = await makeEvent([{ name: '甲' }]);
    const as = { user: other.user, org: other.orgId };
    expect((await call('POST', `/api/events/${ev.id}/codes/regenerate`, as)).status).toBe(404);
    expect((await call('GET', `/api/events/${ev.id}/cards?by=table&none=1`, as)).status).toBe(404);
    expect((await call('GET', `/api/events/${ev.id}/links/export`, as)).status).toBe(404);
    expect((await call('GET', `/api/events/${ev.id}/checkins/export`, as)).status).toBe(404);
    expect((await call('GET', `/api/events/${ev.id}/checkin`, as)).status).toBe(404);
    const [a] = await admin<{ code_version: number }>('select code_version from attendees where id = $1', [ev.ids[0]]);
    expect(a!.code_version).toBe(1);
    // 直接叫資料庫函式也一樣（假冒別人的組織編號）
    await expect(one({ userId: other.user.id, orgId: ctx.orgId }, 'select app.regenerate_codes($1)', [ev.id])).rejects.toThrow('fafa:event_not_found');
    expect(await asApp({ userId: other.user.id, orgId: other.orgId }, async (c) => (await c.query("select * from app.event_cards($1, 'all', null, 100, 0)", [ev.id])).rows)).toEqual([]);
  });
});

describe('座位卡與連結匯出（AC-CHK-02）', () => {
  it('依桌次、依部門分組；一批最多 300 張，後面的用下一頁', async () => {
    const ev = await makeEvent([], { limit: 1000, open: false });
    await admin(
      `insert into attendees (org_id, event_id, short_id, employee_no, name, department, table_label, source)
       select $1, $2, g, 'E' || lpad(g::text, 4, '0'), '員工' || g, case when g <= 310 then '業務部' when g <= 320 then '研發部' end,
              case when g <= 10 then 'A1' when g <= 15 then 'A2' end, 'import' from generate_series(1, 325) g`,
      [ctx.orgId, ev.id],
    );
    await admin('update events set short_id_seq = 325 where id = $1', [ev.id]);

    const byTable = await api('GET', `/api/events/${ev.id}/cards/groups?by=table`);
    expect(byTable.json).toEqual({ eventName: '報到測試', batch: 300, groups: [{ key: 'A1', count: 10 }, { key: 'A2', count: 5 }, { key: null, count: 310 }] });
    const byDept = await api('GET', `/api/events/${ev.id}/cards/groups?by=department`);
    expect(byDept.json.groups).toEqual([{ key: '業務部', count: 310 }, { key: '研發部', count: 10 }, { key: null, count: 5 }]);
    expect((await api('GET', `/api/events/${ev.id}/cards/groups?by=name`)).status).toBe(400);

    const a1 = await api('GET', `/api/events/${ev.id}/cards?by=table&key=A1`);
    const cards = a1.json.cards as { name: string; employeeNo: string; table: string; department: string; link: string }[];
    expect(cards.map((c) => c.name)).toEqual(Array.from({ length: 10 }, (_, i) => `員工${i + 1}`));
    expect(a1.json.more).toBe(false);
    expect(a1.headers.get('cache-control')).toBe('no-store');
    // 卡片上的連結真的能用
    expect(cards[0]!.link).toBe(await linkOf(ev.id, (await admin<{ id: string }>('select id from attendees where event_id = $1 and short_id = 1', [ev.id]))[0]!.id));
    expect((await call('POST', `/api/a/${ev.code}/session`, { body: { code: personalCodeFromScan(cards[0]!.link) } })).json.you).toEqual({ name: '員工1', table: 'A1' });

    const sales1 = await api('GET', `/api/events/${ev.id}/cards?by=department&key=${encodeURIComponent('業務部')}`);
    expect((sales1.json.cards as unknown[]).length).toBe(300);
    expect(sales1.json.more).toBe(true);
    const sales2 = await api('GET', `/api/events/${ev.id}/cards?by=department&key=${encodeURIComponent('業務部')}&page=1`);
    expect((sales2.json.cards as { name: string }[]).map((c) => c.name)).toEqual(Array.from({ length: 10 }, (_, i) => `員工${301 + i}`));
    expect(sales2.json.more).toBe(false);
    const none = await api('GET', `/api/events/${ev.id}/cards?by=department&none=1`);
    expect((none.json.cards as unknown[]).length).toBe(5);
    expect((await api('GET', `/api/events/${ev.id}/cards?by=table&key=A1&page=-1`)).status).toBe(400);
  });

  it('看座位卡會留下操作紀錄：同一個人 10 分鐘內重看、翻頁不重複記；別人看、空的一批另外算', async () => {
    const ev = await makeEvent([{ name: '王小明', table_label: 'A1' }, { name: '李小華', table_label: 'A2' }], { open: false });
    const logs = () => admin<{ actor_user_id: string; detail: unknown }>("select actor_user_id, detail from audit_log where event_id = $1 and action = 'roster.cards' order by id", [ev.id]);
    // 沒有人的那一批看不到任何 QR，不記
    expect((await api('GET', `/api/events/${ev.id}/cards?by=table&key=Z9`)).json.cards).toEqual([]);
    expect(await logs()).toEqual([]);
    for (const q of ['by=table&key=A1', 'by=table&key=A2', 'by=table&key=A1&page=0']) expect((await api('GET', `/api/events/${ev.id}/cards?${q}`)).status).toBe(200);
    // 內容不帶姓名、桌次
    expect(await logs()).toEqual([{ actor_user_id: owner.id, detail: {} }]);
    const mate = await createUser('checkin-mate');
    await admin("insert into org_members (org_id, user_id, role) values ($1, $2, 'member')", [ctx.orgId, mate.id]);
    expect((await call('GET', `/api/events/${ev.id}/cards?by=table&key=A1`, { user: mate, org: ctx.orgId })).status).toBe(200);
    expect((await logs()).map((l) => l.actor_user_id)).toEqual([owner.id, mate.id]);
    await admin("update audit_log set created_at = now() - interval '11 minutes' where event_id = $1 and action = 'roster.cards'", [ev.id]);
    await api('GET', `/api/events/${ev.id}/cards?by=table&key=A1`);
    expect(await logs()).toHaveLength(3);
    expect(auditActionLabel('roster.cards')).toBe('查看座位卡');
  });

  it('匯出每人連結：一人一列，連結和座位卡上的一樣；會留下操作紀錄', async () => {
    const ev = await makeEvent([{ name: '王小明', employee_no: '0012', department: '業務部', table_label: 'A1' }, { name: '=cmd()', category: 'guest' }], { open: false });
    const res = await api('GET', `/api/events/${ev.id}/links/export`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toContain('personal-links.csv');
    const lines = res.text.replace(/^﻿/, '').trim().split('\r\n');
    expect(lines[0]).toBe('員工編號,姓名,部門,桌次,座位號,暱稱,身分類別,個人連結');
    expect(lines[1]).toBe(`0012,王小明,業務部,A1,,,員工,${await linkOf(ev.id, ev.ids[0]!)}`);
    // 試算表會把 = 開頭當成公式：前面加上單引號
    expect(lines[2]).toBe(`,'=cmd(),,,,,來賓,${await linkOf(ev.id, ev.ids[1]!)}`);
    const [log] = await admin<{ detail: unknown }>("select detail from audit_log where event_id = $1 and action = 'roster.export_links'", [ev.id]);
    expect(log!.detail).toEqual({ rows: 2 });
  });
});

describe('開放報到（AC-CHK-03）', () => {
  it('分片數：資料庫算的和程式算的一樣', async () => {
    for (const [limit, total] of [[0, 0], [400, 0], [401, 0], [3000, 10], [5000, 0], [20, 30]] as const) {
      const ev = await makeEvent([], { open: false });
      if (limit) await admin('update events set activated_at = now(), attendee_limit = $2 where id = $1', [ev.id, limit]);
      if (total) {
        await admin(
          "insert into attendees (org_id, event_id, short_id, name, source) select $1, $2, g, '人' || g, 'walk_in' from generate_series(1, $3::int) g",
          [ctx.orgId, ev.id, total],
        ).catch(() => undefined); // 超過上限的情況只是為了驗算法，寫不進去就用上限算
      }
      // 名單是空的不能開放：至少放一位
      if ((await admin('select 1 from attendees where event_id = $1 limit 1', [ev.id])).length === 0) await admin("insert into attendees (org_id, event_id, short_id, name) values ($1, $2, 1, '第一位')", [ctx.orgId, ev.id]);
      const [n] = await admin<{ n: number }>('select count(*)::int as n from attendees where event_id = $1', [ev.id]);
      const cap = limit || 20;
      const expected = Math.min(MAX_SHARDS, shardCount(Math.max(n!.n, Math.ceil((cap * 11) / 10))));
      const res = await api('POST', `/api/events/${ev.id}/open-checkin`);
      expect(res.json, `limit=${limit}`).toEqual({ ok: true, shards: expected });
    }
  });

  it('開放前：報到站可以登入，但掃碼、搜尋、現場新增都顯示「活動還沒開放報到」', async () => {
    const ev = await makeEvent([{ name: '甲' }], { open: false });
    const token = await openStation(ev);
    const state = await station(token, 'GET', '/api/station/state');
    expect(state.json.event).toMatchObject({ status: 'draft', name: '報到測試' });
    for (const res of [
      await scan(token, await linkOf(ev.id, ev.ids[0]!)),
      await scan(token, '亂掃的內容'),
      await station(token, 'POST', '/api/station/checkin', { id: uuid(), attendee: ev.ids[0] }),
      await station(token, 'POST', '/api/station/search', { q: '甲' }),
      await station(token, 'POST', '/api/station/walk-in', { id: uuid(), name: '來賓' }),
    ]) {
      expect(res.status).toBe(409);
      expect(res.json).toEqual({ error: '活動還沒開放報到，請等主辦開放後再試。', code: 'checkin_not_open' });
    }
    expect(await events(ev.id)).toEqual([]);
  });

  it('設定時間自動開放：時間到了，第一個報到站的請求就會打開', async () => {
    const ev = await makeEvent([{ name: '甲' }], { open: false });
    const token = await openStation(ev);
    const soon = new Date(Date.now() + 3600_000).toISOString();
    expect((await api('PUT', `/api/events/${ev.id}/checkin-options`, { opensAt: soon, walkInLottery: false })).status).toBe(200);
    expect((await api('GET', `/api/events/${ev.id}/checkin`)).json).toMatchObject({ status: 'draft', opensAt: expect.any(String) });
    expect((await scan(token, await linkOf(ev.id, ev.ids[0]!))).json.code).toBe('checkin_not_open');

    // 把時間撥到剛過
    await admin("update events set checkin_opens_at = now() - interval '1 second' where id = $1", [ev.id]);
    const res = await scan(token, await linkOf(ev.id, ev.ids[0]!));
    expect(res.json.result).toBe('ok');
    const [e] = await admin<{ status: string; shard_count: number; checkin_opened_at: Date | null }>('select status, shard_count, checkin_opened_at from events where id = $1', [ev.id]);
    expect(e).toMatchObject({ status: 'checkin_open', shard_count: 1 });
    expect(e!.checkin_opened_at).not.toBeNull();
    const logs = await admin<{ actor_user_id: string | null; detail: unknown }>("select actor_user_id, detail from audit_log where event_id = $1 and action = 'event.open_checkin'", [ev.id]);
    expect(logs).toEqual([{ actor_user_id: null, detail: { shards: 1, auto: true } }]);
  });

  it('後台打開報到面板也會觸發定時開放；時間不能設在過去；開放之後不能再改時間', async () => {
    const ev = await makeEvent([{ name: '來賓' }], { open: false });
    expect((await api('PUT', `/api/events/${ev.id}/checkin-options`, { opensAt: new Date(Date.now() - 3600_000).toISOString(), walkInLottery: false })).json.code).toBe('bad_open_time');
    expect((await api('PUT', `/api/events/${ev.id}/checkin-options`, { opensAt: '不是時間', walkInLottery: false })).status).toBe(400);
    expect((await api('PUT', `/api/events/${ev.id}/checkin-options`, { opensAt: null })).status).toBe(400);
    expect((await api('PUT', `/api/events/${ev.id}/checkin-options`, { opensAt: new Date(Date.now() + 60_000).toISOString(), walkInLottery: true })).status).toBe(200);
    await admin("update events set checkin_opens_at = now() - interval '1 second' where id = $1", [ev.id]);
    const panel = await api('GET', `/api/events/${ev.id}/checkin`);
    expect(panel.json).toMatchObject({ status: 'checkin_open', walkInLottery: true, counts: { checkedIn: 0, total: 1 }, links: [] });
    // 已經開放：改時間被擋；只改「現場新增能不能抽獎」可以（時間照原樣送回）
    expect((await api('PUT', `/api/events/${ev.id}/checkin-options`, { opensAt: new Date(Date.now() + 60_000).toISOString(), walkInLottery: true })).json.code).toBe('already_open');
    expect((await api('PUT', `/api/events/${ev.id}/checkin-options`, { opensAt: panel.json.opensAt, walkInLottery: false })).status).toBe(200);
    expect((await api('GET', `/api/events/${ev.id}/checkin`)).json.walkInLottery).toBe(false);
  });
});

describe('報到站連結與 PIN（AC-CHK-03）', () => {
  it('連結與 PIN 只在建立時出現一次；資料庫只存雜湊；操作紀錄裡沒有', async () => {
    const ev = await makeEvent();
    const link = await makeLink(ev.id, '  一樓 入口 ');
    expect(link.url).toMatch(new RegExp(`^http://localhost/live/station/${ev.code}#k=[A-Za-z0-9_-]{32}$`));
    expect(link.pin).toMatch(/^\d{6}$/);
    expect(link.label).toBe('一樓 入口');
    const [row] = await admin<Record<string, unknown>>('select * from staff_links where id = $1', [link.id]);
    const stored = JSON.stringify(row, (_, v) => (v?.type === 'Buffer' ? Buffer.from(v.data).toString('latin1') : v));
    expect(stored).not.toContain(link.key);
    expect(stored).not.toContain(`"${link.pin}"`);
    expect(row!.pin_hash).toMatch(/^\$2a\$08\$/);
    const panel = await api('GET', `/api/events/${ev.id}/checkin`);
    expect(JSON.stringify(panel.json)).not.toContain(link.key);
    expect(panel.json.links).toEqual([{ id: link.id, label: '一樓 入口', createdAt: expect.any(String), revokedAt: null, locked: false, stations: [] }]);
    const audit = await admin<{ detail: unknown }>("select detail from audit_log where event_id = $1 and action like 'station.%'", [ev.id]);
    expect(audit).toEqual([{ detail: { link: link.id } }]);
    // 應用程式角色不能直接讀這幾張表
    for (const t of ['staff_links', 'stations', 'checkin_events']) {
      await expect(asApp(ctx, (c) => c.query(`select * from ${t}`))).rejects.toThrow(/permission denied/);
    }
  });

  it('站別名稱要填、30 字以內、不能有身分證字號；一場活動最多 20 個有效連結', async () => {
    const ev = await makeEvent();
    expect((await api('POST', `/api/events/${ev.id}/staff-links`, { label: '   ' })).status).toBe(400);
    expect((await api('POST', `/api/events/${ev.id}/staff-links`, { label: 'x'.repeat(31) })).status).toBe(400);
    expect((await api('POST', `/api/events/${ev.id}/staff-links`, { label: 'A123456789 的手機' })).status).toBe(400);
    const links: Link[] = [];
    for (let i = 0; i < 20; i++) links.push(await makeLink(ev.id, `入口 ${i + 1}`));
    expect((await api('POST', `/api/events/${ev.id}/staff-links`, { label: '第 21 個' })).json.code).toBe('too_many_links');
    expect((await api('DELETE', `/api/events/${ev.id}/staff-links/${links[0]!.id}`)).status).toBe(200);
    await makeLink(ev.id, '補一個');
  }, 30_000);

  it('PIN 連續輸錯 5 次鎖 10 分鐘；鎖住時連正確的 PIN 也不收；時間到了可以再登入', async () => {
    const ev = await makeEvent();
    const link = await makeLink(ev.id);
    const wrong = link.pin === '000000' ? '111111' : '000000';
    for (const left of [4, 3, 2, 1]) {
      const res = await login(ev.code, link, wrong);
      expect(res.status).toBe(401);
      expect(res.json).toEqual({ error: `PIN 不正確，還可以再試 ${left} 次。忘記的話請問主辦。`, code: 'bad_pin', attemptsLeft: left });
    }
    const fifth = await login(ev.code, link, wrong);
    expect(fifth.status).toBe(429);
    expect(fifth.json).toEqual({ error: 'PIN 輸錯太多次，請 10 分鐘後再試，或請主辦確認 PIN。', code: 'locked', retryAfter: 600 });
    expect(fifth.headers.get('retry-after')).toBe('600');
    const right = await login(ev.code, link, link.pin);
    expect(right.status).toBe(429);
    expect(right.json.code).toBe('locked');
    expect((await api('GET', `/api/events/${ev.id}/checkin`)).json.links).toMatchObject([{ locked: true }]);
    expect(await admin('select 1 from stations where event_id = $1', [ev.id])).toEqual([]);

    await admin("update staff_links set locked_until = now() - interval '1 second' where id = $1", [link.id]);
    expect((await login(ev.code, link, wrong)).json.attemptsLeft).toBe(4);
    expect((await login(ev.code, link, link.pin)).status).toBe(200);
    // 登入成功後，輸錯的次數重新算
    expect((await login(ev.code, link, wrong)).json.attemptsLeft).toBe(4);
  });

  it('格式不對的 PIN 也算一次；錯的連結、別場活動的連結一律說連結無效，不透露原因', async () => {
    const ev = await makeEvent();
    const ev2 = await makeEvent();
    const link = await makeLink(ev.id);
    expect((await login(ev.code, link, '12345')).json.attemptsLeft).toBe(4);
    expect((await login(ev.code, link, `${link.pin} `)).json.attemptsLeft).toBe(3);
    expect((await call('POST', `/api/station/${ev.code}/login`, { body: { key: link.key } })).json.attemptsLeft).toBe(2);
    const bad = { error: '這個報到站連結無效或已經停用，請向主辦確認。', code: 'bad_link' };
    expect((await login(ev2.code, link, link.pin)).json).toEqual(bad);
    expect((await login(ev.code, { key: 'A'.repeat(32) }, link.pin)).json).toEqual(bad);
    expect((await login(ev.code, { key: 'short' }, link.pin)).json).toEqual(bad);
    expect((await login('NOT-A-CODE', link, link.pin)).status).toBe(404);
    // 別場活動的嘗試不會消耗這個連結的次數
    expect((await login(ev.code, link, link.pin)).status).toBe(200);
  });

  it('5 個人同時猜 PIN：次數不會少算，第 5 次之後就鎖住', async () => {
    const ev = await makeEvent();
    const link = await makeLink(ev.id);
    const wrong = link.pin === '000000' ? '111111' : '000000';
    const results = await Promise.all(Array.from({ length: 8 }, () => login(ev.code, link, wrong)));
    expect(results.filter((r) => r.status === 401)).toHaveLength(4);
    expect(results.filter((r) => r.status === 429)).toHaveLength(4);
  });

  it('停用連結後，已經登入的報到站下一個請求就失效；別的連結不受影響', async () => {
    const ev = await makeEvent([{ name: '甲' }, { name: '乙' }]);
    const linkA = await makeLink(ev.id, 'A 門');
    const linkB = await makeLink(ev.id, 'B 門');
    const a = await openStation(ev, '手機 1', linkA);
    const b = await openStation(ev, '手機 2', linkB);
    expect((await scan(a, await linkOf(ev.id, ev.ids[0]!))).json.result).toBe('ok');

    expect((await api('DELETE', `/api/events/${ev.id}/staff-links/${linkA.id}`)).status).toBe(200);
    const revoked = { error: '這個報到站已經停用或過期，請向主辦索取連結，重新輸入 PIN。', code: 'station_revoked' };
    for (const res of [
      await station(a, 'GET', '/api/station/state'),
      await scan(a, await linkOf(ev.id, ev.ids[1]!)),
      await station(a, 'POST', '/api/station/search', { q: '乙' }),
      await station(a, 'POST', '/api/station/cancel', { id: uuid(), attendee: ev.ids[0] }),
      await station(a, 'POST', '/api/station/walk-in', { id: uuid(), name: '來賓' }),
    ]) {
      expect(res.status).toBe(401);
      expect(res.json).toEqual(revoked);
    }
    expect((await login(ev.code, linkA, linkA.pin)).json.code).toBe('bad_link');
    expect((await api('DELETE', `/api/events/${ev.id}/staff-links/${linkA.id}`)).json.code).toBe('link_not_found');
    expect((await scan(b, await linkOf(ev.id, ev.ids[1]!))).json.result).toBe('ok');
    // 停用前的報到紀錄還在
    expect((await api('GET', `/api/events/${ev.id}/checkin`)).json.counts).toEqual({ checkedIn: 2, total: 2 });
  });

  it('一場活動最多 50 台裝置：兩個連結同時搶最後一個名額只有一台進得來；被停用的連結底下的裝置不占名額', async () => {
    const ev = await makeEvent();
    const [a, b, old] = [await makeLink(ev.id, '入口 A'), await makeLink(ev.id, '入口 B'), await makeLink(ev.id, '彩排用')];
    const fill = (linkId: string, n: number) => admin(
      `insert into stations (org_id, event_id, link_id, name, token_hash, expires_at)
       select $1, $2, $3, '機器' || g, digest(gen_random_uuid()::text, 'sha256'), now() + interval '1 day' from generate_series(1, $4::int) g`,
      [ctx.orgId, ev.id, linkId, n]);
    await fill(old.id, 50);
    expect((await login(ev.code, a, a.pin)).status).toBe(409);
    // 把彩排用的連結停用：它底下的 50 台不再占名額
    expect((await api('DELETE', `/api/events/${ev.id}/staff-links/${old.id}`)).status).toBe(200);
    await fill(a.id, 49);
    const results = await Promise.all([login(ev.code, a, a.pin, '最後一台 A'), login(ev.code, b, b.pin, '最後一台 B')]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409)!.json.code).toBe('too_many');
    const [n] = await admin<{ n: number }>(
      'select count(*)::int as n from stations s join staff_links l on l.id = s.link_id where s.event_id = $1 and l.revoked_at is null', [ev.id]);
    expect(n!.n).toBe(50);
  });

  it('沒有憑證、亂寫的憑證、過期的憑證都不能用', async () => {
    const ev = await makeEvent([{ name: '甲' }]);
    const token = await openStation(ev);
    expect((await station(null, 'GET', '/api/station/state')).status).toBe(401);
    expect((await call('GET', '/api/station/state', { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
    expect((await station('A'.repeat(43), 'GET', '/api/station/state')).status).toBe(401);
    expect((await station(`${token}x`, 'POST', '/api/station/search', { q: '甲' })).status).toBe(401);
    // 主辦的登入不能當報到站憑證用，反過來也不行
    expect((await call('GET', `/api/events/${ev.id}`, { headers: { authorization: `Station ${token}` } })).status).toBe(401);
    await admin("update stations set expires_at = now() - interval '1 second' where event_id = $1", [ev.id]);
    expect((await station(token, 'GET', '/api/station/state')).json.code).toBe('station_expired');
  });

  it('活動結束後：不能登入，已登入的也不能再報到', async () => {
    const ev = await makeEvent([{ name: '甲' }]);
    const link = await makeLink(ev.id);
    const token = await openStation(ev, '手機', link);
    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    expect((await login(ev.code, link, link.pin)).json.code).toBe('bad_link');
    const res = await scan(token, await linkOf(ev.id, ev.ids[0]!));
    expect(res.status).toBe(409);
    expect(res.json.code).toBe('event_closed');
    expect((await api('POST', `/api/events/${ev.id}/staff-links`, { label: '新的' })).json.code).toBe('event_closed');
  });
});

describe('報到（AC-CHK-03）', () => {
  it('掃個人 QR：顯示姓名、桌次、葷素、備註與目前人數', async () => {
    const ev = await makeEvent([{ name: '王小明', employee_no: 'e001', department: '業務部', table_label: 'A1', diet: '素', note: '坐輪椅' }, { name: '乙' }]);
    const token = await openStation(ev, '手機 A', await makeLink(ev.id, '一樓'));
    const res = await scan(token, await linkOf(ev.id, ev.ids[0]!));
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      result: 'ok', at: expect.any(String), station: '一樓／手機 A', counts: { checkedIn: 1, total: 2 },
      attendee: { id: ev.ids[0], eventId: ev.id, name: '王小明', employeeNo: 'E001', department: '業務部', table: 'A1', diet: '素', note: '坐輪椅', category: 'employee', source: 'manual', seat: null },
    });
    expect(await events(ev.id)).toMatchObject([{ attendee_id: ev.ids[0], kind: 'checkin', method: 'qr', source: 'online' }]);
    const state = await station(token, 'GET', '/api/station/state');
    expect(state.json).toMatchObject({ station: { name: '手機 A', label: '一樓／手機 A' }, event: { status: 'checkin_open' }, counts: { checkedIn: 1, total: 2 }, look: { theme: 'roundtable', primary: '#d9232e' } });
  });

  it('重複報到：顯示先前的時間與站別，人數不會多算', async () => {
    const ev = await makeEvent([{ name: '甲' }]);
    const a = await openStation(ev, '手機 A', await makeLink(ev.id, 'A 門'));
    const b = await openStation(ev, '手機 B', await makeLink(ev.id, 'B 門'));
    const first = await scan(a, await linkOf(ev.id, ev.ids[0]!));
    const again = await scan(b, await linkOf(ev.id, ev.ids[0]!));
    expect(again.json).toMatchObject({ result: 'duplicate', at: first.json.at, station: 'A 門／手機 A', counts: { checkedIn: 1, total: 1 } });
    const bySearch = await station(b, 'POST', '/api/station/checkin', { id: uuid(), attendee: ev.ids[0] });
    expect(bySearch.json).toMatchObject({ result: 'duplicate', station: 'A 門／手機 A' });
    expect(await events(ev.id)).toHaveLength(1);
  });

  it('5 台報到站同時作業：同一個人只算一次，每個人都只有一筆', async () => {
    const people = Array.from({ length: 12 }, (_, i) => ({ name: `員工${i + 1}` }));
    const ev = await makeEvent(people);
    const link = await makeLink(ev.id);
    const tokens = await Promise.all([1, 2, 3, 4, 5].map((n) => openStation(ev, `手機 ${n}`, link)));
    const links = await Promise.all(ev.ids.map((id) => linkOf(ev.id, id)));
    // 每一台都把所有人掃一遍，同時送出
    const results = await Promise.all(tokens.flatMap((t) => links.map((l) => scan(t, l))));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => r.json.result === 'ok')).toHaveLength(12);
    expect(results.filter((r) => r.json.result === 'duplicate')).toHaveLength(48);
    const rows = await events(ev.id);
    expect(rows).toHaveLength(12);
    expect(new Set(rows.map((r) => r.attendee_id)).size).toBe(12);
    expect((await station(tokens[0]!, 'GET', '/api/station/state')).json.counts).toEqual({ checkedIn: 12, total: 12 });
  }, 60_000);

  it('同一筆重送（網路不穩按了兩次）：只有一筆，兩次都回成功；編號拿去給別人用會被擋', async () => {
    const ev = await makeEvent([{ name: '甲' }, { name: '乙' }]);
    const token = await openStation(ev);
    const id = uuid();
    const link = await linkOf(ev.id, ev.ids[0]!);
    const [r1, r2] = await Promise.all([scan(token, link, id), scan(token, link, id)]);
    expect([r1.json.result, r2.json.result]).toEqual(['ok', 'ok']);
    expect((await scan(token, link, id)).json).toMatchObject({ result: 'ok', at: r1.json.at });
    expect(await events(ev.id)).toHaveLength(1);
    expect((await scan(token, await linkOf(ev.id, ev.ids[1]!), id)).json.code).toBe('bad_checkin_id');
    expect((await scan(token, link, 'not-a-uuid')).status).toBe(400);
    expect((await station(token, 'POST', '/api/station/cancel', { id, attendee: ev.ids[0] })).json.code).toBe('bad_checkin_id');
  });

  it('別場活動的 QR、亂掃的內容：查無此人；別場活動的人也不能用編號報到', async () => {
    const ev = await makeEvent([{ name: '甲' }]);
    const ev2 = await makeEvent([{ name: '別場的人' }]);
    const token = await openStation(ev);
    expect((await scan(token, await linkOf(ev2.id, ev2.ids[0]!))).json).toEqual({ result: 'not_found' });
    expect((await scan(token, 'https://example.com/')).json).toEqual({ result: 'not_found' });
    expect((await station(token, 'POST', '/api/station/checkin', { id: uuid() })).json).toEqual({ result: 'not_found' });
    // 簽章改一個字
    const good = await linkOf(ev.id, ev.ids[0]!);
    const forged = good.slice(0, -1) + (good.endsWith('A') ? 'B' : 'A');
    expect((await scan(token, forged)).json).toEqual({ result: 'not_found' });
    const res = await station(token, 'POST', '/api/station/checkin', { id: uuid(), attendee: ev2.ids[0] });
    expect(res.status).toBe(404);
    expect((await station(token, 'POST', '/api/station/cancel', { id: uuid(), attendee: ev2.ids[0] })).status).toBe(404);
    expect(await events(ev.id)).toEqual([]);
    expect(await events(ev2.id)).toEqual([]);
  });

  it('取消報到：人數減一，可以再報到；沒報到的人不能取消；紀錄都留著', async () => {
    const ev = await makeEvent([{ name: '甲' }, { name: '乙' }]);
    const token = await openStation(ev);
    const link = await linkOf(ev.id, ev.ids[0]!);
    await scan(token, link);
    expect((await station(token, 'POST', '/api/station/cancel', { id: uuid(), attendee: ev.ids[1] })).json.code).toBe('not_checked_in');
    const cancelId = uuid();
    const cancelled = await station(token, 'POST', '/api/station/cancel', { id: cancelId, attendee: ev.ids[0] });
    expect(cancelled.json).toMatchObject({ result: 'cancelled', counts: { checkedIn: 0, total: 2 }, attendee: { name: '甲' } });
    // 重送同一筆取消：不會變成兩筆，也不會報錯
    expect((await station(token, 'POST', '/api/station/cancel', { id: cancelId, attendee: ev.ids[0] })).json.result).toBe('cancelled');
    expect((await station(token, 'POST', '/api/station/cancel', { id: uuid(), attendee: ev.ids[0] })).json.code).toBe('not_checked_in');
    const again = await scan(token, link);
    expect(again.json).toMatchObject({ result: 'ok', counts: { checkedIn: 1, total: 2 } });
    expect((await events(ev.id)).map((e) => e.kind)).toEqual(['checkin', 'cancel', 'checkin']);
  });

  it('「已經報到過」的那次請求晚一點重送：中間有人取消了，也不會讓他變回已報到；編號不能拿去給別人用', async () => {
    const ev = await makeEvent([{ name: '甲' }, { name: '乙' }]);
    const token = await openStation(ev);
    const link = await linkOf(ev.id, ev.ids[0]!);
    const first = uuid();
    expect((await scan(token, link, first)).json.result).toBe('ok');
    const dup = uuid();
    expect((await scan(token, link, dup)).json.result).toBe('duplicate');
    // 重送「已經報到過」的那一次：還是已經報到過
    expect((await scan(token, link, dup)).json.result).toBe('duplicate');
    const cancelId = uuid();
    expect((await station(token, 'POST', '/api/station/cancel', { id: cancelId, attendee: ev.ids[0] })).json.counts).toEqual({ checkedIn: 0, total: 2 });

    // 取消之後，兩個舊請求（當初成功的、當初重複的）再送來：都不會寫入，照實說他現在沒有報到
    for (const id of [dup, first]) {
      const res = await scan(token, link, id);
      expect(res.json).toMatchObject({ result: 'cancelled', counts: { checkedIn: 0, total: 2 } });
    }
    expect((await events(ev.id)).map((e) => e.kind)).toEqual(['checkin', 'cancel']);
    // 「已經報到過」的編號拿去替別人報到：擋下
    expect((await scan(token, await linkOf(ev.id, ev.ids[1]!), dup)).json.code).toBe('bad_checkin_id');
    expect((await station(token, 'POST', '/api/station/checkin', { id: dup, attendee: ev.ids[1] })).json.code).toBe('bad_checkin_id');

    // 重新報到之後，舊的取消請求再送來：不會再取消一次，照實說他現在是已報到
    const again = await scan(token, link);
    expect(again.json.result).toBe('ok');
    const late = await station(token, 'POST', '/api/station/cancel', { id: cancelId, attendee: ev.ids[0] });
    expect(late.json).toMatchObject({ result: 'duplicate', at: again.json.at, counts: { checkedIn: 1, total: 2 } });
    expect((await events(ev.id)).map((e) => e.kind)).toEqual(['checkin', 'cancel', 'checkin']);
  });

  it('主辦正在結束活動時送來的報到：等活動的狀態確定才決定，結束了就不寫入', async () => {
    const ev = await makeEvent([{ name: '甲' }]);
    const token = await openStation(ev);
    const link = await linkOf(ev.id, ev.ids[0]!);
    let pending!: ReturnType<typeof scan>;
    await asAdmin(async (c) => {
      await c.query('begin');
      await c.query('select 1 from events where id = $1 for update', [ev.id]);
      pending = scan(token, link);
      const early = await Promise.race([pending.then(() => 'answered'), new Promise((r) => setTimeout(() => r('waiting'), 400))]);
      expect(early).toBe('waiting');
      await c.query("update events set status = 'ended' where id = $1", [ev.id]);
      await c.query('commit');
    });
    const res = await pending;
    expect(res.status).toBe(409);
    expect(res.json.code).toBe('event_closed');
    expect(await events(ev.id)).toHaveLength(0);
  });

  it('報到進行中同時整場重新產生個人碼：不會互相卡死，沒有任何請求出錯', async () => {
    const people = Array.from({ length: 12 }, (_, i) => ({ name: `同仁${i}` }));
    const ev = await makeEvent(people);
    const token = await openStation(ev);
    for (let round = 0; round < 3; round++) {
      const links = await Promise.all(ev.ids.slice(round * 4, round * 4 + 4).map((id) => linkOf(ev.id, id)));
      const [regen, ...scans] = await Promise.all([
        api('POST', `/api/events/${ev.id}/codes/regenerate`),
        ...links.map((l) => scan(token, l)),
        ...ev.ids.slice(round * 4, round * 4 + 4).map((id) => station(token, 'POST', '/api/station/checkin', { id: uuid(), attendee: id })),
      ]);
      expect(regen!.status).toBe(200);
      // 掃碼的結果只會是成功、已報到過（另一個請求先到），或查無此人（QR 剛好被換掉）；不會是伺服器錯誤
      for (const r of scans) {
        expect(r.status).toBe(200);
        expect(['ok', 'duplicate', 'not_found']).toContain(r.json.result);
      }
    }
    const rows = await events(ev.id);
    expect(new Set(rows.map((e) => e.attendee_id)).size).toBe(rows.length);
    expect(rows).toHaveLength(12);
  });

  it('報到事件只增不改：應用程式角色不能改、不能刪', async () => {
    const ev = await makeEvent([{ name: '甲' }]);
    const token = await openStation(ev);
    await scan(token, await linkOf(ev.id, ev.ids[0]!));
    await expect(asApp(ctx, (c) => c.query('delete from checkin_events where event_id = $1', [ev.id]))).rejects.toThrow(/permission denied/);
    await expect(asApp(ctx, (c) => c.query("update checkin_events set kind = 'cancel' where event_id = $1", [ev.id]))).rejects.toThrow(/permission denied/);
    await expect(asApp(ctx, (c) => c.query('select app.checkin_record($1, $2, $3, $4, null)', [ev.id, ev.ids[0], uuid(), 'qr']))).rejects.toThrow(/permission denied/);
    await expect(asApp(ctx, (c) => c.query('select app.station_auth($1)', ['x']))).rejects.toThrow(/permission denied/);
    await expect(asApp(ctx, (c) => c.query('select app.personal_code($1, 1, 1)', [ev.id]))).rejects.toThrow(/permission denied/);
    await expect(asApp(ctx, (c) => c.query('select app.auto_open_checkin($1)', [ev.id]))).rejects.toThrow(/permission denied/);
  });
});

describe('搜尋（AC-CHK-03）', () => {
  it('用員工編號、姓名、部門找人；全形半形、大小寫、空白都不影響；% 和 _ 當成一般字', async () => {
    const ev = await makeEvent([
      { name: '王小明', employee_no: 'A0012', department: '業務部', table_label: 'A1', diet: '素' },
      { name: '王大明', employee_no: 'B0012', department: '研發部' },
      { name: 'Mary Wang', department: '業務部' },
      { name: '100%_先生' },
    ]);
    const token = await openStation(ev);
    const find = async (q: string) => ((await station(token, 'POST', '/api/station/search', { q })).json.rows as { name: string }[]).map((r) => r.name);
    expect(await find('王')).toEqual(['王小明', '王大明']);
    expect(await find('ａ００１２')).toEqual(['王小明']);
    expect(await find('0012')).toEqual(['王小明', '王大明']);
    expect(await find('業務')).toEqual(['王小明', 'Mary Wang']);
    expect(await find('mary  wang')).toEqual(['Mary Wang']);
    expect(await find('%')).toEqual(['100%_先生']);
    expect(await find('_')).toEqual(['100%_先生']);
    expect(await find('   ')).toEqual([]);
    expect(await find('查無此人')).toEqual([]);

    await scan(token, await linkOf(ev.id, ev.ids[0]!));
    const res = await station(token, 'POST', '/api/station/search', { q: 'A0012' });
    expect(res.json).toEqual({
      more: false,
      rows: [{ id: ev.ids[0], eventId: ev.id, name: '王小明', employeeNo: 'A0012', department: '業務部', table: 'A1', diet: '素', note: null, category: 'employee', source: 'manual', seat: null, checkedInAt: expect.any(String) }],
    });
    expect(((await station(token, 'POST', '/api/station/search', { q: 'B0012' })).json.rows as { checkedInAt: unknown }[])[0]!.checkedInAt).toBeNull();
  });

  it('符合的人很多時只回 20 位並註明還有更多；員工編號完全一樣的排最前面', async () => {
    const ev = await makeEvent([], { limit: 100, open: false });
    await admin(
      "insert into attendees (org_id, event_id, short_id, employee_no, name, source) select $1, $2, g, 'E' || g, '同仁' || g, 'import' from generate_series(1, 30) g",
      [ctx.orgId, ev.id],
    );
    await api('POST', `/api/events/${ev.id}/open-checkin`);
    const token = await openStation(ev);
    const many = await station(token, 'POST', '/api/station/search', { q: '同仁' });
    expect((many.json.rows as unknown[]).length).toBe(20);
    expect(many.json.more).toBe(true);
    const exact = await station(token, 'POST', '/api/station/search', { q: 'e2' });
    expect((exact.json.rows as { employeeNo: string }[])[0]!.employeeNo).toBe('E2');
    expect((exact.json.rows as unknown[]).length).toBe(11);
    expect(exact.json.more).toBe(false);
  });

  it('只找得到自己這場活動的人', async () => {
    const ev = await makeEvent([{ name: '甲公司的人' }]);
    const ev2 = await makeEvent([{ name: '乙公司的人' }]);
    const token = await openStation(ev);
    expect((await station(token, 'POST', '/api/station/search', { q: '公司的人' })).json.rows).toMatchObject([{ name: '甲公司的人' }]);
    expect(ev2.ids).toHaveLength(1);
  });
});

describe('現場新增（AC-CHK-05）', () => {
  it('新增後直接報到、名單標示現場新增、預設不能抽獎；回傳的個人連結可以換身分', async () => {
    const ev = await makeEvent([{ name: '甲' }]);
    const token = await openStation(ev);
    const res = await station(token, 'POST', '/api/station/walk-in', { id: uuid(), name: '  陳來賓 ', category: 'vendor', table: 'B3' });
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({
      result: 'ok', counts: { checkedIn: 1, total: 2 },
      attendee: { name: '陳來賓', category: 'vendor', table: 'B3', source: 'walk_in', employeeNo: null },
    });
    expect(res.json.code).toBeUndefined();
    const link = res.json.link as string;
    expect(link).toMatch(new RegExp(`^http://localhost/a/${ev.code}\\?openExternalBrowser=1#t=`));
    const session = await call('POST', `/api/a/${ev.code}/session`, { body: { code: personalCodeFromScan(link) } });
    expect(session.json.you).toEqual({ name: '陳來賓', table: 'B3' });

    const [row] = await admin<{ source: string; lottery_eligible: boolean; category: string }>('select source, lottery_eligible, category from attendees where event_id = $1 and name = $2', [ev.id, '陳來賓']);
    expect(row).toEqual({ source: 'walk_in', lottery_eligible: false, category: 'vendor' });
    expect(await events(ev.id)).toMatchObject([{ kind: 'checkin', method: 'walk_in' }]);
    // 後台名單看得到「現場新增」
    const detail = await api('GET', `/api/events/${ev.id}`);
    expect((detail.json.attendees as { name: string; source: string }[]).find((a) => a.name === '陳來賓')!.source).toBe('walk_in');
    // 操作紀錄只有站別，沒有姓名
    const [log] = await admin<{ actor_user_id: string | null; detail: Record<string, unknown> }>(
      "select actor_user_id, detail from audit_log where event_id = $1 and action = 'attendee.add' and detail->>'source' = 'walk_in'", [ev.id]);
    expect(log!.actor_user_id).toBeNull();
    expect(Object.keys(log!.detail).sort()).toEqual(['source', 'station']);
  });

  it('活動設定成「現場新增可以抽獎」之後新增的人才能抽獎；沒填類別當成來賓', async () => {
    const ev = await makeEvent();
    const token = await openStation(ev);
    await station(token, 'POST', '/api/station/walk-in', { id: uuid(), name: '先來的' });
    expect((await api('PUT', `/api/events/${ev.id}/checkin-options`, { opensAt: null, walkInLottery: true })).status).toBe(200);
    await station(token, 'POST', '/api/station/walk-in', { id: uuid(), name: '後來的', lotteryEligible: false });
    expect(await admin('select name, lottery_eligible, category from attendees where event_id = $1 order by short_id', [ev.id])).toEqual([
      { name: '先來的', lottery_eligible: false, category: 'guest' },
      { name: '後來的', lottery_eligible: true, category: 'guest' },
    ]);
  });

  it('同一筆重送不會多一個人；姓名沒填、類別亂填、含身分證字號都擋下', async () => {
    const ev = await makeEvent();
    const token = await openStation(ev);
    const id = uuid();
    const [r1, r2] = await Promise.all([
      station(token, 'POST', '/api/station/walk-in', { id, name: '林來賓' }),
      station(token, 'POST', '/api/station/walk-in', { id, name: '林來賓' }),
    ]);
    expect([r1.status, r2.status]).toEqual([201, 201]);
    expect(r1.json.link).toBe(r2.json.link);
    expect(await admin('select 1 from attendees where event_id = $1', [ev.id])).toHaveLength(1);
    expect(await events(ev.id)).toHaveLength(1);

    // 同一個編號換一個名字、或從別台報到站送來：不會拿到林來賓的個人 QR
    const stolen = await station(token, 'POST', '/api/station/walk-in', { id, name: '王來賓' });
    expect(stolen.json.code).toBe('bad_checkin_id');
    expect(stolen.json.link).toBeUndefined();
    const otherStation = await openStation(ev, '手機 B');
    expect((await station(otherStation, 'POST', '/api/station/walk-in', { id, name: '林來賓' })).json.code).toBe('bad_checkin_id');
    expect((await station(token, 'POST', '/api/station/walk-in', { id, name: ' 林來賓 ' })).json.link).toBe(r1.json.link);
    expect(await admin('select 1 from attendees where event_id = $1', [ev.id])).toHaveLength(1);

    expect((await station(token, 'POST', '/api/station/walk-in', { id: uuid(), name: '  ' })).status).toBe(400);
    expect((await station(token, 'POST', '/api/station/walk-in', { id: uuid(), name: '甲', category: 'vip' })).status).toBe(400);
    expect((await station(token, 'POST', '/api/station/walk-in', { id: uuid(), name: 'A123456789' })).status).toBe(400);
    expect((await station(token, 'POST', '/api/station/walk-in', { id: uuid(), name: '甲', table: 'x'.repeat(21) })).status).toBe(400);
    expect((await station(token, 'POST', '/api/station/walk-in', { name: '沒有編號' })).status).toBe(400);
    expect(await admin('select 1 from attendees where event_id = $1', [ev.id])).toHaveLength(1);
  });

  it('名額滿了就不能再新增，報到站看到的是請聯絡主辦', async () => {
    const ev = await makeEvent(Array.from({ length: 20 }, (_, i) => ({ name: `員工${i + 1}` })));
    const token = await openStation(ev);
    const res = await station(token, 'POST', '/api/station/walk-in', { id: uuid(), name: '第 21 位' });
    expect(res.status).toBe(409);
    expect(res.json).toEqual({ error: '這場活動的名額已經滿了，不能再現場新增。請聯絡主辦。', code: 'roster_limit' });
    expect(await events(ev.id)).toEqual([]);
  });
});

describe('報到明細匯出（AC-CHK-07）', () => {
  it('每一筆報到與取消都在：時間、方式、站別、來源', async () => {
    const ev = await makeEvent([{ name: '王小明', employee_no: 'E1', department: '業務部', table_label: 'A1' }, { name: '乙' }]);
    const token = await openStation(ev, '手機 A', await makeLink(ev.id, '一樓'));
    await scan(token, await linkOf(ev.id, ev.ids[0]!));
    await station(token, 'POST', '/api/station/cancel', { id: uuid(), attendee: ev.ids[0] });
    await station(token, 'POST', '/api/station/checkin', { id: uuid(), attendee: ev.ids[0] });
    await station(token, 'POST', '/api/station/walk-in', { id: uuid(), name: '陳來賓' });
    // 離線補上傳的紀錄（T15 才會產生），這裡直接放一筆確認欄位有帶出來
    await admin(
      "insert into checkin_events (id, org_id, event_id, attendee_id, kind, method, source, occurred_at) values ($1, $2, $3, $4, 'checkin', 'qr', 'offline', now())",
      [uuid(), ctx.orgId, ev.id, ev.ids[1]],
    );
    const res = await api('GET', `/api/events/${ev.id}/checkins/export`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    const lines = res.text.replace(/^﻿/, '').trim().split('\r\n').map((l) => l.split(','));
    expect(lines[0]).toEqual(['時間（台北）', '動作', '目前狀態', '員工編號', '姓名', '部門', '桌次', '身分類別', '方式', '站別', '來源']);
    expect(lines.slice(1).map((l) => l.slice(1))).toEqual([
      ['報到', '已取消', 'E1', '王小明', '業務部', 'A1', '員工', '掃個人 QR', '一樓／手機 A', '線上'],
      ['取消報到', '', 'E1', '王小明', '業務部', 'A1', '員工', '', '一樓／手機 A', '線上'],
      ['報到', '有效', 'E1', '王小明', '業務部', 'A1', '員工', '搜尋', '一樓／手機 A', '線上'],
      ['報到', '有效', '', '陳來賓', '', '', '來賓', '現場新增', '一樓／手機 A', '線上'],
      ['報到', '有效', '', '乙', '', '', '員工', '掃個人 QR', '', '離線'],
    ]);
    expect(lines[1]![0]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    const [log] = await admin<{ detail: unknown }>("select detail from audit_log where event_id = $1 and action = 'checkin.export'", [ev.id]);
    expect(log!.detail).toEqual({ rows: 5 });
  });

  it('有效報到＝最後一次取消之後最早的一筆（離線補傳的較早紀錄也照時間算）', async () => {
    const ev = await makeEvent([{ name: '甲' }]);
    const at = (min: number) => new Date(Date.UTC(2027, 0, 22, 10, min)).toISOString();
    const put = (kind: string, min: number) => admin(
      "insert into checkin_events (id, org_id, event_id, attendee_id, kind, method, source, occurred_at) values ($1, $2, $3, $4, $5, 'qr', 'offline', $6)",
      [uuid(), ctx.orgId, ev.id, ev.ids[0], kind, at(min)],
    );
    const effective = async () => (await admin<{ at: Date | null }>('select (app.attendee_checkin($1)).occurred_at as at', [ev.ids[0]]))[0]!.at?.toISOString() ?? null;
    await put('checkin', 30);
    expect(await effective()).toBe(at(30));
    await put('checkin', 10); // 另一台離線的報到站更早掃過
    expect(await effective()).toBe(at(10));
    await put('cancel', 20);
    expect(await effective()).toBe(at(30));
    await put('cancel', 40);
    expect(await effective()).toBeNull();
    expect((await api('GET', `/api/events/${ev.id}/checkin`)).json.counts).toEqual({ checkedIn: 0, total: 1 });
    await put('checkin', 50);
    expect(await effective()).toBe(at(50));
    expect((await api('GET', `/api/events/${ev.id}/checkin`)).json.counts).toEqual({ checkedIn: 1, total: 1 });
  });
});

describe('已報到的人不會被名單匯入移除', () => {
  interface Row { row_no: number; employee_no: string; name: string }
  async function importVia(eventId: string, list: Row[], remove: boolean) {
    const start = await api('POST', `/api/events/${eventId}/imports`, { filename: 'list.csv', rows: list.length });
    const batch = (start.json as { batch: string }).batch;
    const full = list.map((r) => ({ department: null, table_label: null, category: 'employee', lottery_eligible: true, hire_date: null, diet: null, tags: [], note: null, ...r }));
    expect((await api('PUT', `/api/events/${eventId}/imports/${batch}/rows`, { rows: full })).status).toBe(200);
    expect((await api('POST', `/api/events/${eventId}/imports/${batch}/preview`, { choices: {} })).status).toBe(200);
    return api('POST', `/api/events/${eventId}/imports/${batch}/apply`, { choices: {}, remove, rosterVersion: (start.json as { rosterVersion: number }).rosterVersion });
  }
  const names = async (eventId: string) => (await admin<{ name: string }>('select name from attendees where event_id = $1 order by short_id', [eventId])).map((r) => r.name);

  it('重新匯入要移除的人裡有人報到過：整次匯入取消，名單不變', async () => {
    const ev = await makeEvent([], { open: false });
    expect((await importVia(ev.id, [{ row_no: 1, employee_no: 'E1', name: '甲' }, { row_no: 2, employee_no: 'E2', name: '乙' }], false)).status).toBe(200);
    await api('POST', `/api/events/${ev.id}/open-checkin`);
    const token = await openStation(ev);
    const [jia] = await admin<{ id: string }>("select id from attendees where event_id = $1 and name = '甲'", [ev.id]);
    await scan(token, await linkOf(ev.id, jia!.id));

    const res = await importVia(ev.id, [{ row_no: 1, employee_no: 'E2', name: '乙' }, { row_no: 2, employee_no: 'E3', name: '丙' }], true);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe('checked_in');
    expect(await names(ev.id)).toEqual(['甲', '乙']);
    // 不勾移除就可以
    expect((await importVia(ev.id, [{ row_no: 1, employee_no: 'E2', name: '乙' }, { row_no: 2, employee_no: 'E3', name: '丙' }], false)).status).toBe(200);
    expect(await names(ev.id)).toEqual(['甲', '乙', '丙']);
  });

  it('匯入新增的人已經報到：這次匯入不能復原', async () => {
    const ev = await makeEvent([], { open: false });
    await importVia(ev.id, [{ row_no: 1, employee_no: 'E1', name: '甲' }], false);
    await api('POST', `/api/events/${ev.id}/open-checkin`);
    const token = await openStation(ev);
    const [jia] = await admin<{ id: string }>("select id from attendees where event_id = $1 and name = '甲'", [ev.id]);
    await scan(token, await linkOf(ev.id, jia!.id));
    const detail = await api('GET', `/api/events/${ev.id}`);
    const res = await api('POST', `/api/events/${ev.id}/imports/undo`, { batch: (detail.json.lastImport as { batch: string }).batch });
    expect(res.status).toBe(409);
    expect(res.json).toEqual({ error: '這次匯入新增的人當中，已經有人報到了，所以不能復原。', code: 'checked_in' });
    expect(await names(ev.id)).toEqual(['甲']);
  });

  it('被匯入移除的人，在整場重新產生個人碼之後才復原回來：他的舊 QR 一樣失效', async () => {
    const ev = await makeEvent([], { open: false });
    await importVia(ev.id, [{ row_no: 1, employee_no: 'E1', name: '甲' }, { row_no: 2, employee_no: 'E2', name: '乙' }], false);
    const [jia] = await admin<{ id: string }>("select id from attendees where event_id = $1 and name = '甲'", [ev.id]);
    const leaked = await linkOf(ev.id, jia!.id);
    expect((await importVia(ev.id, [{ row_no: 1, employee_no: 'E2', name: '乙' }], true)).status).toBe(200);
    expect(await names(ev.id)).toEqual(['乙']);
    expect((await api('POST', `/api/events/${ev.id}/codes/regenerate`)).status).toBe(200);
    const detail = await api('GET', `/api/events/${ev.id}`);
    expect((await api('POST', `/api/events/${ev.id}/imports/undo`, { batch: (detail.json.lastImport as { batch: string }).batch })).status).toBe(200);
    expect(await names(ev.id)).toEqual(['甲', '乙']);

    await api('POST', `/api/events/${ev.id}/open-checkin`);
    const token = await openStation(ev);
    expect((await call('POST', `/api/a/${ev.code}/session`, { body: { code: personalCodeFromScan(leaked) } })).status).toBe(404);
    expect((await scan(token, leaked)).json).toEqual({ result: 'not_found' });
    // 他現在的 QR（重新產生之後的版本）可以用；之後新增的人也是新版本
    expect((await scan(token, await linkOf(ev.id, jia!.id))).json.result).toBe('ok');
    const versions = await admin<{ code_version: number }>('select code_version from attendees where event_id = $1', [ev.id]);
    expect(versions.map((v) => v.code_version)).toEqual([2, 2]);
    const added = await one<{ id: string }>(ctx, "select app.add_attendee($1, '{\"name\": \"丙\"}'::jsonb, 'manual') as id", [ev.id]);
    expect((await admin<{ code_version: number }>('select code_version from attendees where id = $1', [added.id]))[0]!.code_version).toBe(2);
  });

  it('整場活動刪除時，報到站、連結、報到紀錄跟著一起刪，不會互相卡住', async () => {
    const ev = await makeEvent([{ name: '甲' }]);
    const token = await openStation(ev);
    await scan(token, await linkOf(ev.id, ev.ids[0]!));
    await admin('delete from events where id = $1', [ev.id]);
    for (const t of ['attendees', 'staff_links', 'stations', 'checkin_events']) {
      expect(await admin(`select 1 from ${t} where event_id = $1`, [ev.id]), t).toEqual([]);
    }
  });
});
