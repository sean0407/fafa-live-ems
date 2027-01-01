import { beforeAll, describe, expect, it } from 'vitest';
import { ADDONS, DEFAULT_RULES, quote, TIERS, type AddonKey, type OrgDiscount, type TierKey } from '@fafa/core';
import { call, env } from './api-client';
import { runScheduled } from '../src/scheduled.js';
import { asAdmin, asApp, createUser, ownsPastEvents, type TestUser } from './local-db';

// T18：價格表、下單、匯款開通、使用期限、平台後台（AC-PLT-03、04、05、12、14）。需要本機 Supabase。
// 級距的開放狀態是整個平台共用的：這個檔案自己開、自己關，其他測試不會下單。

ownsPastEvents();

let owner: TestUser;
let orgId: string;
let other: { user: TestUser; orgId: string };
let staff: TestUser; // 平台管理員
const admin = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const raw = (method: string, path: string, body?: unknown) => call(method, path, { user: owner, org: orgId, body });
/** 下單要帶畫面上看到的合計；測試沒寫時照沒有組織折扣的算。 */
const api = (method: string, path: string, body?: unknown) => {
  const b = body as { tier?: TierKey; addons?: AddonKey[]; expected?: number } | undefined;
  const expected = b && !('expected' in b) && Array.isArray(b.addons) && TIERS.some((t) => t.key === b.tier)
    ? { expected: quote({ tier: b.tier!, addons: b.addons, orgDiscount: 'none', at: Date.now() }).total } : {};
  return raw(method, path, b && { ...b, ...expected });
};
const platform = (method: string, path: string, body?: unknown, user = staff) => call(method, path, { user, body });

async function makeOrgFor(user: TestUser, name: string): Promise<string> {
  return asApp({ userId: user.id }, async (c) => (await c.query('select app.create_org($1) as id', [name])).rows[0].id as string);
}
async function makeEvent(name = '下單測試', date = '2027-01-22'): Promise<string> {
  // 主辦只能選今天到兩年內；要測更早或更晚的活動時，建好再直接改資料庫
  const ok = date >= '2026-12-31' && Date.parse(date) < Date.now() + 700 * 86_400_000;
  const res = await api('POST', '/api/events', { name, date: ok ? date : '2027-01-22' });
  expect(res.status).toBe(201);
  const { id } = res.json.event as { id: string };
  if (!ok) await admin('update events set event_date = $2 where id = $1', [id, date]);
  return id;
}
const openTier = (key: TierKey) => platform('POST', `/api/platform/tiers/${key}`, { open: true, report: 'T21 壓測報告 3,000 人', rehearsalDate: '2026-12-01' });
const closeTier = (key: TierKey) => platform('POST', `/api/platform/tiers/${key}`, { open: false });
// 主辦回報末五碼、平台照畫面上的末五碼確認收款
async function payOrder(ev: string, orderId: string, last5 = '24680') {
  expect((await api('POST', `/api/events/${ev}/order/${orderId}/report`, { last5 })).status).toBe(200);
  const res = await platform('POST', `/api/platform/orders/${orderId}/confirm`, { last5 });
  expect(res.status, JSON.stringify(res.json)).toBe(200);
}
type OrderJson = { id: string; tier: string; total: number; sessionFee: number; addonTotal: number; discount: string | null; status: string; last5: string | null };

beforeAll(async () => {
  owner = await createUser('order');
  orgId = await makeOrgFor(owner, '下單公司');
  const u = await createUser('order-other');
  other = { user: u, orgId: await makeOrgFor(u, '別家公司') };
  staff = await createUser('platform');
  await admin('insert into platform_admins (user_id, note) values ($1, $2)', [staff.id, '測試']);
  for (const t of TIERS) await closeTier(t.key);
}, 60_000);

describe('價格表：資料庫和 core 同一套', () => {
  it('級距的人數與價格一樣', async () => {
    const rows = await admin<{ key: string; max_people: number; price: number }>('select key, max_people, price from price_tiers order by max_people');
    expect(rows.map((r) => [r.key, r.max_people, r.price])).toEqual(TIERS.map((t) => [t.key, t.max, t.price]));
  });

  it('每個級距 × 加購組合 × 組織折扣 × 早鳥截止前後，金額都和 quote 一樣', async () => {
    const subsets: AddonKey[][] = [[], ['setup'], ['remote'], ['onsite'], ['setup', 'remote', 'onsite']];
    const times = ['2027-01-10T12:00:00+08:00', '2027-03-31T23:59:00+08:00', '2027-04-01T00:00:00+08:00', '2027-04-01T00:01:00+08:00'];
    const discounts: OrgDiscount[] = ['none', 'five', 'ten'];
    const cases = TIERS.flatMap((t) => subsets.flatMap((a) => discounts.flatMap((d) => times.map((at) => ({ t: t.key, a, d, at })))));
    const rows = await asAdmin(async (c) => {
      const out = [];
      for (const k of cases) {
        out.push((await c.query('select * from app.order_price($1, $2, $3, $4)', [k.t, k.a, k.d, k.at])).rows[0]);
      }
      return out;
    });
    cases.forEach((k, i) => {
      const want = quote({ tier: k.t, addons: k.a, orgDiscount: k.d, at: Date.parse(k.at) });
      const got = rows[i];
      expect({ base: got.base_price, discount: got.discount, session: got.session_fee, addons: got.addon_total, total: got.total, list: got.addons },
        JSON.stringify(k)).toEqual({ base: want.base, discount: want.discount, session: want.sessionFee, addons: want.addonTotal, total: want.total, list: want.addons });
    });
  });
});

describe('級距的開放（AC-PLT-14）', () => {
  it('沒開放的級距下不了單；開放要填驗證依據；開放後價格表與下單頁同時出現', async () => {
    const ev = await makeEvent('級距開放');
    let res = await api('POST', `/api/events/${ev}/order`, { tier: 't100', addons: [] });
    expect([res.status, res.json.code]).toEqual([409, 'tier_closed']);
    expect(((await call('GET', '/api/pricing')).json.tiers as { key: string; open: boolean }[]).find((t) => t.key === 't100')?.open).toBe(false);

    // 超過 3,000 人沒有對應的級距：不能自助下單
    for (const tier of ['t4500', 't3001', '', null]) expect((await api('POST', `/api/events/${ev}/order`, { tier, addons: [] })).json.code, String(tier)).toBe('bad_tier');
    expect(TIERS.at(-1)!.max).toBe(3000);

    // 沒填依據不能開
    res = await platform('POST', '/api/platform/tiers/t100', { open: true });
    expect([res.status, res.json.code]).toEqual([400, 'tier_evidence']);
    res = await platform('POST', '/api/platform/tiers/t100', { open: true, report: '壓測', rehearsalDate: '2027-02-30' });
    expect(res.status).toBe(400);
    // 實機彩排日期不能是未來（審查回歸：還沒彩排就開賣）
    res = await platform('POST', '/api/platform/tiers/t100', { open: true, report: '壓測', rehearsalDate: '2099-01-01' });
    expect([res.status, res.json.code]).toEqual([400, 'tier_evidence']);
    expect((await openTier('t100')).status).toBe(200);

    const pricing = (await call('GET', '/api/pricing')).json.tiers as { key: string; open: boolean }[];
    expect(pricing.find((t) => t.key === 't100')?.open).toBe(true);
    expect(pricing.find((t) => t.key === 't300')?.open).toBe(false);
    const page = await api('GET', `/api/events/${ev}/order`);
    expect((page.json.tiers as { key: string; open: boolean }[]).filter((t) => t.open).map((t) => t.key)).toEqual(['t100']);
    res = await api('POST', `/api/events/${ev}/order`, { tier: 't100', addons: [] });
    expect(res.status).toBe(201);
    res = await api('POST', `/api/events/${ev}/order/${(res.json.order as OrderJson).id}/cancel`);
    expect(res.status).toBe(200);

    // 驗證依據留在平台後台
    const tiers = (await platform('GET', '/api/platform/overview')).json.tiers as { key: string; open: boolean; report: string; rehearsal_date: string }[];
    expect(tiers.find((t) => t.key === 't100')).toMatchObject({ open: true, report: 'T21 壓測報告 3,000 人', rehearsal_date: '2026-12-01' });
    // 關掉不用填依據；之後又下不了單
    expect((await closeTier('t100')).status).toBe(200);
    res = await api('POST', `/api/events/${ev}/order`, { tier: 't100', addons: [] });
    expect(res.json.code).toBe('tier_closed');
    await openTier('t100');
  });
});

describe('下單到開通（AC-PLT-04、AC-PLT-03）', () => {
  it('主辦下單、回報末五碼，平台確認後開通：試用字樣消失、上限變成級距人數', async () => {
    await openTier('t300');
    const ev = await makeEvent('完整開通');
    // 試用：第 21 位被擋
    for (let i = 0; i < 20; i++) expect((await api('POST', `/api/events/${ev}/attendees`, { name: `試用者${i}` })).status).toBe(201);
    let res = await api('POST', `/api/events/${ev}/attendees`, { name: '第二十一位' });
    expect([res.status, res.json.code]).toEqual([409, 'roster_limit']);

    // 不認得的級距、加購
    expect((await api('POST', `/api/events/${ev}/order`, { tier: 't9', addons: [] })).json.code).toBe('bad_tier');
    expect((await api('POST', `/api/events/${ev}/order`, { tier: 't300', addons: ['vip'] })).json.code).toBe('bad_addon');
    expect((await api('POST', `/api/events/${ev}/order`, { tier: 't300', addons: ['setup', 'setup'] })).json.code).toBe('bad_addon');

    const at = Date.now();
    res = await api('POST', `/api/events/${ev}/order`, { tier: 't300', addons: ['remote', 'setup'], total: 1 });
    expect(res.status).toBe(201);
    const order = res.json.order as OrderJson;
    // 金額由伺服器算，客戶端帶的 total 不算數
    const want = quote({ tier: 't300', addons: ['setup', 'remote'], orgDiscount: 'none', at });
    expect(order).toMatchObject({ tier: 't300', total: want.total, sessionFee: want.sessionFee, addonTotal: 45000, discount: want.discount, status: 'pending' });

    // 同一場不能同時有兩張還沒付款的
    res = await api('POST', `/api/events/${ev}/order`, { tier: 't300', addons: [] });
    expect([res.status, res.json.code]).toEqual([409, 'order_open']);

    // 末五碼
    expect((await api('POST', `/api/events/${ev}/order/${order.id}/report`, { last5: '1234' })).json.code).toBe('bad_last5');
    expect((await api('POST', `/api/events/${ev}/order/${order.id}/report`, { last5: '12a45' })).json.code).toBe('bad_last5');
    expect((await api('POST', `/api/events/${ev}/order/${order.id}/report`, { last5: '１２３４５' })).status).toBe(200); // 全形數字也收
    let page = await api('GET', `/api/events/${ev}/order`);
    expect((page.json.orders as OrderJson[])[0]).toMatchObject({ status: 'reported', last5: '12345' });
    expect(page.json.transfer).toMatchObject({ placeholder: true });

    // 別家公司看不到、改不了
    res = await call('POST', `/api/events/${ev}/order/${order.id}/report`, { user: other.user, org: other.orgId, body: { last5: '99999' } });
    expect(res.status).toBe(404);
    // 一般主辦不能確認收款
    res = await platform('POST', `/api/platform/orders/${order.id}/confirm`, { last5: '12345' }, owner);
    expect([res.status, res.json.code]).toEqual([403, 'not_platform_admin']);
    expect((await platform('GET', '/api/platform/overview', undefined, owner)).status).toBe(403);

    // 平台後台列得到這張訂單，確認收款
    const overview = await platform('GET', '/api/platform/overview');
    expect((overview.json.orders as { id: string; status: string; transfer_last5: string }[]).find((o) => o.id === order.id))
      .toMatchObject({ status: 'reported', transfer_last5: '12345' });
    // 主辦剛好更正末五碼：照舊的末五碼確認會被擋下（審查回歸）
    expect((await api('POST', `/api/events/${ev}/order/${order.id}/report`, { last5: '67890' })).status).toBe(200);
    res = await platform('POST', `/api/platform/orders/${order.id}/confirm`, { last5: '12345' });
    expect([res.status, res.json.code]).toEqual([409, 'order_changed']);
    res = await platform('POST', `/api/platform/orders/${order.id}/confirm`, {});
    expect(res.json.code).toBe('order_changed');
    expect((await platform('POST', `/api/platform/orders/${order.id}/confirm`, { last5: '67890' })).status).toBe(200);
    // 再確認一次不會重複開通
    expect((await platform('POST', `/api/platform/orders/${order.id}/confirm`, { last5: '67890' })).json.code).toBe('order_closed');

    const detail = await api('GET', `/api/events/${ev}`);
    expect(detail.json.event).toMatchObject({ trial: false });
    expect(detail.json.usage).toMatchObject({ trial: false, limit: 300 });
    expect((await call('GET', `/api/look/${ev}`)).json.look).toMatchObject({ trial: false });
    page = await api('GET', `/api/events/${ev}/order`);
    expect(page.json).toMatchObject({ trial: false, limit: 300, usableUntil: expect.any(String) });
    expect((page.json.orders as OrderJson[])[0]!.status).toBe('paid');
    // 第 21 位現在加得進去；開通後不能再下單
    expect((await api('POST', `/api/events/${ev}/attendees`, { name: '第二十一位' })).status).toBe(201);
    expect((await api('POST', `/api/events/${ev}/order`, { tier: 't300', addons: [] })).json.code).toBe('already_paid');
    // 已付款的訂單不能取消
    expect((await api('POST', `/api/events/${ev}/order/${order.id}/cancel`)).json.code).toBe('order_closed');

    // 操作紀錄：下單、回報、平台確認都有
    const actions = (await admin<{ action: string }>('select action from audit_log where event_id = $1 order by id', [ev])).map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['order.create', 'order.report', 'order.paid']));
    const plat = await admin<{ action: string }>("select action from platform_audit where target = $1", [order.id]);
    expect(plat.map((r) => r.action)).toEqual(['order.paid']);
  });

  it('畫面上的金額和伺服器算的不同（舊頁面、剛調價）：不成立訂單，也不留紀錄', async () => {
    await openTier('t300');
    const ev = await makeEvent('舊頁面下單');
    const now = quote({ tier: 't300', addons: [], orgDiscount: 'none', at: Date.now() }).total;
    // 舊版網頁不會帶 expected，也一樣擋下
    for (const expected of [now / 5, now - 1, String(now), null, undefined]) {
      const res = await raw('POST', `/api/events/${ev}/order`, { tier: 't300', addons: [], expected });
      expect([res.status, res.json.code], String(expected)).toEqual([409, 'price_changed']);
    }
    expect(await admin('select 1 from orders where event_id = $1', [ev])).toHaveLength(0);
    expect(await admin("select 1 from audit_log where event_id = $1 and action = 'order.create'", [ev])).toHaveLength(0);
    expect((await raw('POST', `/api/events/${ev}/order`, { tier: 't300', addons: [], expected: now })).status).toBe(201);
  });

  it('超過 300 人：公開的價格表不給金額；談好、開放之後，主辦看得到也下得了單', async () => {
    const ev = await makeEvent('大場次');
    const seen = async () => ({
      site: ((await call('GET', '/api/pricing')).json.tiers as { key: string; price: number | null }[]).map((t) => t.price),
      host: ((await api('GET', `/api/events/${ev}/order`)).json.tiers as { key: string; price: number | null }[]).map((t) => t.price),
    });
    await closeTier('t500');
    const listed = [TIERS[0]!.price, TIERS[1]!.price];
    expect(await seen()).toEqual({ site: [...listed, null, null, null, null], host: [...listed, null, null, null, null] });
    await openTier('t500');
    expect(await seen()).toEqual({ site: [...listed, null, null, null, null], host: [...listed, TIERS[2]!.price, null, null, null] });
    const res = await api('POST', `/api/events/${ev}/order`, { tier: 't500', addons: [] });
    expect([res.status, (res.json.order as OrderJson).tier]).toEqual([201, 't500']);
    await closeTier('t500');
    expect((await seen()).host[2]).toBeNull();
  });

  it('組織折扣由平台設定，和早鳥不疊加、取較優惠的一個', async () => {
    const ev = await makeEvent('組織折扣');
    expect((await platform('POST', `/api/platform/orgs/${orgId}/discount`, { discount: 'half' })).json.code).toBe('bad_discount');
    expect((await platform('POST', `/api/platform/orgs/${orgId}/discount`, { discount: 'toString' })).json.code).toBe('bad_discount');
    expect((await platform('POST', `/api/platform/orgs/${orgId}/discount`, { discount: 'ten' }, owner)).status).toBe(403);
    expect((await platform('POST', `/api/platform/orgs/${orgId}/discount`, { discount: 'ten' })).status).toBe(200);
    const res = await api('POST', `/api/events/${ev}/order`, { tier: 't100', addons: ['onsite'], expected: 98800 });
    expect(res.json.order).toMatchObject({ discount: 'ten', sessionFee: 23800, addonTotal: 75000, total: 98800 });
    expect((await api('GET', `/api/events/${ev}/order`)).json.orgDiscount).toBe('ten');
    // 平台取消訂單
    expect((await platform('POST', `/api/platform/orders/${(res.json.order as OrderJson).id}/cancel`)).status).toBe(200);
    expect((await platform('POST', `/api/platform/orgs/${orgId}/discount`, { discount: 'none' })).status).toBe(200);
    const audit = await admin<{ action: string; detail: unknown }>("select action, detail from audit_log where org_id = $1 and action = 'org.discount' order by id", [orgId]);
    expect(audit.map((a) => a.detail)).toEqual([{ discount: 'ten', by: 'platform' }, { discount: 'none', by: 'platform' }]);
  });

  it('彩排分身不能下單；開通時已經有的彩排分身一起開通', async () => {
    const ev = await makeEvent('彩排也開通');
    const reh = await api('POST', `/api/events/${ev}/rehearsal`, {});
    const clone = reh.json.rehearsal as string;
    expect((await api('POST', `/api/events/${clone}/order`, { tier: 't100', addons: [] })).json.code).toBe('is_rehearsal');
    const order = (await api('POST', `/api/events/${ev}/order`, { tier: 't100', addons: [] })).json.order as OrderJson;
    await payOrder(ev, order.id);
    const rows = await admin<{ id: string; trial: boolean; attendee_limit: number }>('select id, activated_at is null as trial, attendee_limit from events where id = any($1) order by id', [[ev, clone]]);
    expect(rows.every((r) => !r.trial && r.attendee_limit === 100)).toBe(true);
  });
});

describe('平台後台的清單（AC-PLT-12）', () => {
  it('列得出組織、活動、訂單，沒有參加者個資', async () => {
    const ev = await makeEvent('清單檢查');
    await api('POST', `/api/events/${ev}/attendees`, { name: '王小明個資', employeeNo: 'E-PII-001', department: '機密部門' });
    const res = await platform('GET', '/api/platform/overview');
    expect(res.status).toBe(200);
    const orgs = res.json.orgs as { id: string; name: string; owner_email: string; events: number }[];
    expect(orgs.find((o) => o.id === orgId)).toMatchObject({ name: '下單公司', owner_email: owner.email });
    const events = res.json.events as { id: string; roster: number; trial: boolean }[];
    expect(events.find((e) => e.id === ev)).toMatchObject({ roster: 1, walk_ins: 0, trial: true });
    expect(res.text).not.toContain('王小明個資');
    expect(res.text).not.toContain('E-PII-001');
    expect(res.text).not.toContain('機密部門');
  });

  it('/api/me 告訴畫面是不是平台管理員', async () => {
    expect((await call('GET', '/api/me', { user: staff })).json.platformAdmin).toBe(true);
    expect((await call('GET', '/api/me', { user: owner })).json.platformAdmin).toBe(false);
  });
});

describe('開通與唯讀只能經由函式改', () => {
  it('應用程式角色直接改開通時間、級距上限、唯讀狀態沒有權限', async () => {
    const ev = await makeEvent('直接改');
    for (const sql of [
      'update events set activated_at = now() where id = $1',
      'update events set attendee_limit = 3000 where id = $1',
      "update events set status = 'readonly' where id = $1",
    ]) {
      await expect(asApp({ userId: owner.id, orgId }, (c) => c.query(sql, [ev]))).rejects.toThrow(/permission denied/);
    }
    await expect(asApp({ userId: owner.id, orgId }, (c) =>
      c.query("insert into events (org_id, code, name, event_date, activated_at) values ($1, 'zz' || substr(md5(random()::text), 1, 8), 'x', '2027-01-01', now())", [orgId])))
      .rejects.toThrow(/permission denied/);
    // 應用程式角色不能直接寫訂單、讀平台的表
    await expect(asApp({ userId: owner.id, orgId }, (c) =>
      c.query("insert into orders (org_id, event_id, tier, people, base_price, rate, session_fee, addon_total, total, created_by) values ($1, $2, 't100', 100, 1, 1, 1, 0, 1, $3)", [orgId, ev, owner.id])))
      .rejects.toThrow(/permission denied/);
    await expect(asApp({ userId: owner.id, orgId }, (c) => c.query('select * from platform_admins'))).rejects.toThrow(/permission denied/);
    await expect(asApp({ userId: owner.id, orgId }, (c) => c.query("update price_tiers set open = true"))).rejects.toThrow(/permission denied/);
    // 排程用的那個只能拿現在的時間跑；可調時鐘的版本應用程式角色叫不到
    await expect(asApp({}, (c) => c.query("select app.expire_events('2100-01-01')"))).rejects.toThrow(/permission denied/);
  });
});

describe('使用期限（AC-PLT-05）', () => {
  // 把這場的期限搬到很早的日期，排程用可調的時鐘跑也碰不到其他測試的活動
  const backdate = (ev: string, date: string) =>
    admin("update events set event_date = $2, usable_until = app.usable_until($2::date) where id = $1 or rehearsal_of = $1", [ev, date]);
  const expire = (at: string) => admin<{ n: number }>('select app.expire_events($1) as n', [at]).then((r) => r[0]!.n);

  it('開通的活動可用到活動日後第 7 天結束（台北時間），之後只能看與匯出', async () => {
    const ev = await makeEvent('期限測試', '2027-01-22');
    const trialEv = await makeEvent('試用不過期', '2027-01-22');
    const order = (await api('POST', `/api/events/${ev}/order`, { tier: 't100', addons: [] })).json.order as OrderJson;
    await payOrder(ev, order.id);
    expect((await api('GET', `/api/events/${ev}/order`)).json.usableUntil).toBe(new Date('2027-01-30T00:00:00+08:00').toISOString());
    await backdate(ev, '2001-03-10');
    await admin("update events set event_date = '2001-03-10' where id = $1", [trialEv]);

    // 第 7 天的最後一分鐘還能用
    expect(await expire('2001-03-17T23:59:00+08:00')).toBe(0);
    expect((await api('POST', `/api/events/${ev}/attendees`, { name: '期限內' })).status).toBe(201);
    // 第 8 天 00:00 起只能看
    expect(await expire('2001-03-18T00:00:00+08:00')).toBe(1);
    expect(await expire('2001-03-18T00:01:00+08:00')).toBe(0); // 已經是唯讀的不會再算
    const status = await admin<{ id: string; status: string }>('select id, status from events where id = any($1)', [[ev, trialEv]]);
    expect(Object.fromEntries(status.map((s) => [s.id, s.status]))).toEqual({ [ev]: 'readonly', [trialEv]: 'draft' });

    let res = await api('POST', `/api/events/${ev}/attendees`, { name: '期限後' });
    expect([res.status, res.json.code]).toEqual([409, 'event_closed']);
    res = await api('PATCH', `/api/events/${ev}`, { name: '改名', date: '2001-03-10' });
    expect([res.status, res.json.code]).toEqual([409, 'event_closed']);
    // 還看得到、匯得出
    expect((await api('GET', `/api/events/${ev}`)).status).toBe(200);
    expect((await api('GET', `/api/events/${ev}/winners/export`)).status).toBe(200);
    const audit = await admin<{ action: string }>("select action from audit_log where event_id = $1 and action = 'event.expire'", [ev]);
    expect(audit).toHaveLength(1);
  });

  const paidEvent = async (name: string, date: string) => {
    const ev = await makeEvent(name, date);
    const order = (await api('POST', `/api/events/${ev}/order`, { tier: 't100', addons: [] })).json.order as OrderJson;
    await payOrder(ev, order.id);
    return ev;
  };
  const move = (ev: string, date: string, confirmReschedule = true) => api('PATCH', `/api/events/${ev}`, { name: '改期', date, confirmReschedule });
  const until = async (ev: string) => (await api('GET', `/api/events/${ev}/order`)).json.usableUntil;
  const seen = async (ev: string) => {
    const e = (await api('GET', `/api/events/${ev}`)).json.event as { can_reschedule: boolean; paid_date: string | null; event_date: string };
    return { ...e, event_date: e.event_date.slice(0, 10) };
  };
  // 全部從同一個「今天」算：測試跑到一半過了午夜也不會差一天
  const TODAY = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const day = (n: number) => new Date(Date.parse(`${TODAY}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);
  const end = (date: string) => new Date(Date.parse(`${date}T00:00:00+08:00`) + 8 * 86400_000).toISOString();
  const yearAfter = (date: string) => `${Number(date.slice(0, 4)) + 1}${date.slice(4)}`.replace(/-02-29$/, '-02-28');

  it('開通後、活動日前、還沒開放報到：確認過才能往後改期一次，使用期限一起延長（彩排分身也是），留操作紀錄；第二次擋下', async () => {
    const [first, second] = [day(30), day(90)];
    const ev = await paidEvent('改期', first);
    const clone = (await api('POST', `/api/events/${ev}/rehearsal`, {})).json.rehearsal as string;
    expect(await seen(ev)).toMatchObject({ can_reschedule: true, paid_date: first });
    // 沒有在畫面上確認過（例如開通之前就打開的舊畫面）：不會默默用掉
    let res = await move(ev, second, false);
    expect([res.status, res.json.code]).toEqual([409, 'reschedule_confirm']);
    // 只改名稱、往前改：不算改期，期限不變，機會還在
    expect((await move(ev, first, false)).json).toMatchObject({ extended: false });
    expect((await move(ev, day(10), false)).json).toMatchObject({ extended: false });
    // 提前之後改回來、或改到付款時的活動日以內：也不算，期限不會縮短（審查回歸）
    expect((await move(ev, day(20), false)).json).toMatchObject({ extended: false });
    expect([await until(ev), (await seen(ev)).can_reschedule]).toEqual([end(first), true]);
    // 一年的上限從付款時的活動日算，不是現在的日期
    res = await move(ev, day(30 + 367));
    expect([res.status, res.json.code]).toEqual([400, 'reschedule_range']);
    expect(await until(ev)).toBe(end(first));

    expect((await move(ev, second)).json).toMatchObject({ ok: true, extended: true });
    expect([await until(ev), (await seen(ev)).can_reschedule]).toEqual([end(second), false]);
    expect((await admin<{ u: Date }>('select usable_until as u from events where id = $1', [clone]))[0]!.u.toISOString()).toBe(end(second));
    expect(await admin("select detail from audit_log where event_id = $1 and action = 'event.reschedule'", [ev])).toEqual([{ detail: { from: first, to: second } }]);

    // 第二次：超出使用期限的擋下；期限內的小調整可以，但期限不變
    res = await move(ev, day(98));
    expect([res.status, res.json.code]).toEqual([409, 'reschedule_refused']);
    expect((await move(ev, day(97), false)).json).toMatchObject({ extended: false });
    expect(await until(ev)).toBe(end(second));
  });

  it('兩位管理員先後確認不同的日期：後按的人會被擋下，不會蓋掉剛改好的（審查回歸）', async () => {
    const ev = await paidEvent('兩人改期', day(30));
    expect((await move(ev, day(90))).json).toMatchObject({ extended: true });
    const res = await move(ev, day(60));
    expect([res.status, res.json.code]).toEqual([409, 'reschedule_changed']);
    expect([(await seen(ev)).event_date, await until(ev)]).toEqual([day(90), end(day(90))]);
  });

  it('剛好一年可以，多一天不行', async () => {
    const ev = await paidEvent('一年', day(30));
    expect((await move(ev, new Date(Date.parse(`${yearAfter(day(30))}T00:00:00Z`) + 86400_000).toISOString().slice(0, 10))).json.code).toBe('reschedule_range');
    expect((await move(ev, yearAfter(day(30)))).json).toMatchObject({ extended: true });
  });

  it('閏日：付款時的活動日是 2 月 29 日，最晚到隔年 2 月 28 日', async () => {
    // 下一個還沒到的閏日
    let year = Number(TODAY.slice(0, 4));
    while (year % 4 !== 0 || (year % 100 === 0 && year % 400 !== 0) || `${year}-02-29` <= TODAY) year += 1;
    const ev = await paidEvent('閏日', day(30));
    await admin('update events set event_date = $2, usable_until = app.usable_until($2::date) where id = $1', [ev, `${year}-02-29`]);
    expect((await seen(ev)).paid_date).toBe(`${year}-02-29`);
    expect((await move(ev, `${year + 1}-03-01`)).json.code).toBe('reschedule_range');
    expect((await move(ev, `${year + 1}-02-28`)).json).toMatchObject({ extended: true });
  });

  it('付款時的活動日到了以後：先小改再大改也繞不過去（審查回歸）', async () => {
    const ev = await paidEvent('繞過', day(30));
    // 付款時的活動日是昨天，還在使用期限內
    await admin('update events set event_date = $2, usable_until = app.usable_until($2::date) where id = $1', [ev, day(-1)]);
    expect((await seen(ev)).can_reschedule).toBe(false);
    // 以為可以改期而按了確認，但資格已經沒了：擋下，不會默默只改日期
    expect((await move(ev, day(5))).json.code).toBe('reschedule_changed');
    expect((await seen(ev)).event_date).toBe(day(-1));
    expect((await move(ev, day(5), false)).json).toMatchObject({ extended: false });
    expect((await seen(ev)).can_reschedule).toBe(false);
    expect((await move(ev, day(200))).json.code).toBe('reschedule_refused');
  });

  it('開放過報到、或有任何使用紀錄：不能再延長（不能用一次付費辦兩場）', async () => {
    const opened = await paidEvent('已開放', day(30));
    await admin("insert into attendees (org_id, event_id, short_id, name) select org_id, id, 1, '賓客' from events where id = $1", [opened]);
    expect((await api('POST', `/api/events/${opened}/open-checkin`)).status).toBe(200);
    expect((await seen(opened)).can_reschedule).toBe(false);
    const res = await move(opened, day(60));
    expect([res.status, res.json.code]).toEqual([409, 'reschedule_refused']);
    expect(await until(opened)).toBe(end(day(30)));

    // 沒開放報到，但控台補傳過離線紀錄（例如離線辦完舞台問答）
    const used = await paidEvent('離線用過', day(30));
    await admin(`insert into control_records (event_id, org_id, device, seq, id, kind, epoch, at, since, prev, hash, hash_ok, linked, data, result)
      values ($1, $2, 'c-' || repeat('a', 40), 1, gen_random_uuid(), 'team_start', 1, now(), 0, repeat('0', 64), repeat('1', 64), true, true, '{}', 'ok')`, [used, orgId]);
    expect((await seen(used)).can_reschedule).toBe(false);
    expect((await move(used, day(60))).json.code).toBe('reschedule_refused');

    // 每一種使用紀錄各自都擋得住（活動狀態仍是 draft）
    const only = async (name: string, add: (ev: string) => Promise<unknown>) => {
      const one = await paidEvent(name, day(30));
      expect((await seen(one)).can_reschedule, name).toBe(true);
      await add(one);
      expect((await seen(one)).can_reschedule, name).toBe(false);
      expect((await move(one, day(60))).json.code, name).toBe('reschedule_refused');
    };
    await only('問答', (e) => admin("insert into quiz_games (org_id, event_id, quiz_name, questions, request_id, control_epoch) values ($1, $2, '問答', '[{}]', gen_random_uuid(), 0)", [orgId, e]));
    await only('抽獎', (e) => admin(`with p as (insert into prizes (org_id, event_id, name, quantity, per_draw, rules) values ($1, $2, '獎', 1, 1, $3::jsonb) returning id)
      insert into draws (org_id, event_id, prize_id, round, request_id, count, pool_size, pool_hash, rules, rng, control_epoch)
        select $1, $2, p.id, 1, gen_random_uuid(), 1, 1, repeat('0', 64), '{}', 'test', 0 from p`, [orgId, e, JSON.stringify(DEFAULT_RULES)]));
    await only('報到', (e) => admin(`with a as (insert into attendees (org_id, event_id, short_id, employee_no, name, source) values ($1, $2, 1, 'E1', '甲', 'manual') returning id)
      insert into checkin_events (id, org_id, event_id, attendee_id, kind, method, occurred_at) select gen_random_uuid(), $1, $2, a.id, 'checkin', 'qr', now() from a`, [orgId, e]));
    await only('報到站離線', (e) => admin(`insert into offline_records (event_id, org_id, device, seq, id, kind, prev, hash, hash_ok, result, occurred_at)
      values ($2, $1, repeat('a', 16), 1, gen_random_uuid(), 'checkin', repeat('0', 64), repeat('1', 64), true, 'ok', now())`, [orgId, e]));
    await only('離線進行中', (e) => admin("update events set offline_since = now(), offline_source = 'synced' where id = $1 and org_id = $2", [e, orgId]));

    const today = await paidEvent('當天', day(0));
    expect((await move(today, day(30))).json.code).toBe('reschedule_refused');
  });

  it('日期不能改到過去（到期刪除只看活動日，年份打錯會提早刪名單）；自動開放報到的時間跟著順延（審查回歸）', async () => {
    for (const ev of [await paidEvent('過去', day(30)), await makeEvent('試用過去', day(30))]) {
      const res = await move(ev, day(-400));
      expect([res.status, res.json.code]).toEqual([400, 'date_past']);
      expect((await seen(ev)).event_date).toBe(day(30));
    }
    const ev = await paidEvent('自動開放', day(30));
    const at = (n: number) => new Date(`${day(n)}T17:00:00+08:00`).toISOString();
    await admin('update events set checkin_opens_at = $2 where id = $1', [ev, at(30)]);
    const opens = async () => (await admin<{ t: Date | null }>('select checkin_opens_at as t from events where id = $1', [ev]))[0]!.t?.toISOString() ?? null;
    expect((await move(ev, day(80))).json).toMatchObject({ extended: true, opens: 'moved' });
    expect(await opens()).toBe(at(80));
    // 只改名稱：不動
    expect((await move(ev, day(80))).json).toMatchObject({ opens: null });
    // 提前之後那個時間已經過了：取消自動開放，不會一改就馬上開放
    await admin('update events set checkin_opens_at = $2 where id = $1', [ev, at(20)]);
    expect((await move(ev, day(10), false)).json).toMatchObject({ opens: 'cancelled' });
    expect(await opens()).toBeNull();
    expect((await admin<{ s: string }>('select status as s from events where id = $1', [ev]))[0]!.s).toBe('draft');
  });

  it('改期只能經由函式：應用程式角色不能自己改使用期限或改期紀錄；別家公司改不到；試用活動往後改日期不受付款後的一年限制', async () => {
    const ev = await paidEvent('權限', day(30));
    await expect(asApp({ userId: owner.id, orgId }, (c) => c.query('update events set rescheduled_at = null where id = $1', [ev]))).rejects.toThrow(/permission denied/);
    await expect(asApp({ userId: owner.id, orgId }, (c) => c.query('update events set usable_until = now() where id = $1', [ev]))).rejects.toThrow(/permission denied/);
    await expect(asApp({ userId: owner.id, orgId }, (c) => c.query("update events set event_date = '2001-01-01' where id = $1", [ev]))).rejects.toThrow(/permission denied/);
    await expect(asApp({ userId: other.user.id, orgId: other.orgId }, (c) => c.query('select app.event_reschedule($1, $2, true)', [ev, day(60)]))).rejects.toThrow(/fafa:event_not_found/);
    expect(await asApp({ userId: other.user.id, orgId: other.orgId }, async (c) => (await c.query('select app.event_can_reschedule($1) as v', [ev])).rows[0].v)).toBe(false);
    const trial = await makeEvent('試用改日期', day(30));
    expect((await seen(trial)).can_reschedule).toBe(false);
    for (const n of [60, 400, 700]) expect((await move(trial, day(n), false)).json).toMatchObject({ extended: false });
  });

  it('彩排分身跟著正式活動的期限一起轉成唯讀；唯讀後主控與結束彩排都擋下（審查回歸）', async () => {
    const ev = await makeEvent('分身同期限', '2027-01-22');
    const clone = (await api('POST', `/api/events/${ev}/rehearsal`, {})).json.rehearsal as string;
    const order = (await api('POST', `/api/events/${ev}/order`, { tier: 't100', addons: [] })).json.order as OrderJson;
    await payOrder(ev, order.id);
    await backdate(ev, '2001-04-10');
    // 分身的日期和正式活動不同（例如分身建立後正式活動改過日期）：照正式活動的期限
    await admin("update events set event_date = '2099-01-01', usable_until = null where id = $1", [clone]);
    // 主控那台：先佔住主控（裝置 dev-x）
    await admin("update events set control_device_hash = app.device_hash('dev-x') where id = any($1)", [[ev, clone]]);
    expect(await expire('2001-04-18T00:00:00+08:00')).toBe(2);
    const rows = await admin<{ status: string }>('select status from events where id = any($1)', [[ev, clone]]);
    expect(rows.map((r) => r.status)).toEqual(['readonly', 'readonly']);
    await expect(admin('select app.live_gate($1, $2, $3, null)', [ev, owner.id, 'dev-x'])).rejects.toThrow(/fafa:event_closed/);
    const [{ epoch }] = await admin<{ epoch: number }>('select control_epoch as epoch from events where id = $1', [ev]);
    await expect(admin('select app.room_gate($1, $2)', [ev, epoch])).rejects.toThrow(/fafa:event_closed/);
    const res = await api('DELETE', `/api/events/${ev}/rehearsal?expect=${clone}`);
    expect(res.json.code).toBe('event_closed');
    expect(await admin('select 1 from events where id = $1', [clone])).toHaveLength(1);
  });

  it('活動日已經過了使用期限：不能下單、也不能確認收款（審查回歸）', async () => {
    const ev = await makeEvent('過期才下單', '2001-05-01');
    expect((await api('POST', `/api/events/${ev}/order`, { tier: 't100', addons: [] })).json.code).toBe('event_expired');
    // 下單後日期才過去（主辦自己不能改到過去，這裡直接改資料庫）
    const ev2 = await makeEvent('下單後改到過去', '2027-01-22');
    const order = (await api('POST', `/api/events/${ev2}/order`, { tier: 't100', addons: [] })).json.order as OrderJson;
    await api('POST', `/api/events/${ev2}/order/${order.id}/report`, { last5: '11111' });
    expect((await api('PATCH', `/api/events/${ev2}`, { name: '下單後改到過去', date: '2001-05-01' })).json.code).toBe('date_past');
    await admin("update events set event_date = '2001-05-01' where id = $1", [ev2]);
    const res = await platform('POST', `/api/platform/orders/${order.id}/confirm`, { last5: '11111' });
    expect([res.status, res.json.code]).toEqual([409, 'event_expired']);
  });

  it('排程用現在的時間跑：今天以後的活動不受影響', async () => {
    const ev = await makeEvent('排程不動未來的活動', '2099-01-01');
    const order = (await api('POST', `/api/events/${ev}/order`, { tier: 't100', addons: [] })).json.order as OrderJson;
    await payOrder(ev, order.id);
    // 不在第 23 分跑：只跑使用期限，不會用現在的時間刪到其他測試用很早日期的活動
    const r = await runScheduled(env(), Date.parse('2027-01-01T00:05:00Z'));
    expect(r.retention).toBeNull();
    expect(r.expired).toBeGreaterThanOrEqual(0);
    expect((await admin<{ status: string }>('select status from events where id = $1', [ev]))[0]!.status).toBe('draft');
  });
});

describe('訂單的取消與確認（審查回歸）', () => {
  it('還沒回報匯款的不能確認；已回報的主辦不能自己取消，只能由平台取消', async () => {
    const ev = await makeEvent('取消與確認');
    const order = (await api('POST', `/api/events/${ev}/order`, { tier: 't100', addons: [] })).json.order as OrderJson;
    let res = await platform('POST', `/api/platform/orders/${order.id}/confirm`, { last5: '00000' });
    expect([res.status, res.json.code]).toEqual([409, 'order_not_reported']);
    await api('POST', `/api/events/${ev}/order/${order.id}/report`, { last5: '13579' });
    res = await api('POST', `/api/events/${ev}/order/${order.id}/cancel`);
    expect([res.status, res.json.code]).toEqual([409, 'order_reported']);
    expect((await platform('POST', `/api/platform/orders/${order.id}/cancel`)).status).toBe(200);
  });
});

it('加購項目的清單和 core 一樣', async () => {
  expect((await call('GET', '/api/pricing')).json.addons).toEqual(ADDONS);
});

describe('試用時先開放報到，之後才開通；取消已回報匯款的訂單', () => {
  it('開通後照新的人數重算分片數，不會全部擠在一片；只加不減', async () => {
    await openTier('t3000');
    const early = await makeEvent('先開放');
    await admin("insert into attendees (org_id, event_id, short_id, name) select org_id, id, 1, '賓客' from events where id = $1", [early]);
    expect((await api('POST', `/api/events/${early}/open-checkin`)).status).toBe(200);
    const shards = async (id: string) => (await admin<{ n: number }>('select shard_count as n from events where id = $1', [id]))[0]!.n;
    expect(await shards(early)).toBe(1);
    const o = await api('POST', `/api/events/${early}/order`, { tier: 't3000', addons: [] });
    const order = (await admin<{ id: string }>('select id from orders where event_id = $1', [early]))[0];
    expect(order, o.text).toBeTruthy();
    await payOrder(early, order!.id);
    const late = await makeEvent('後開放');
    await admin("insert into attendees (org_id, event_id, short_id, name) select org_id, id, 1, '賓客' from events where id = $1", [late]);
    await admin("update events set activated_at = now(), attendee_limit = 3000 where id = $1", [late]);
    expect((await api('POST', `/api/events/${late}/open-checkin`)).status).toBe(200);
    expect(await shards(early)).toBe(await shards(late));
    expect(await shards(early)).toBeGreaterThan(1);
    await closeTier('t3000');
  });

  it('試用已滿 30 天：平台取消已回報的訂單後，至少再留 7 天，主辦看得到刪除日期；還沒滿的不變', async () => {
    await openTier('t100');
    const made = async (days: number) => {
      const ev = await makeEvent(`試用 ${days} 天`);
      await admin(`insert into orders (org_id, event_id, tier, people, base_price, rate, session_fee, addon_total, total, status, transfer_last5, created_by)
        values ($1, $2, 't100', 100, 6800, 1, 6800, 0, 6800, 'reported', '12345', $3)`, [orgId, ev, owner.id]);
      await admin("update events set created_at = now() - make_interval(days => $2) where id = $1", [ev, days]);
      const id = (await admin<{ id: string }>('select id from orders where event_id = $1', [ev]))[0]!.id;
      expect((await platform('POST', `/api/platform/orders/${id}/cancel`)).status).toBe(200);
      const list = (await api('GET', '/api/events')).json.events as { id: string; trial_delete_at: string }[];
      return (new Date(list.find((e) => e.id === ev)!.trial_delete_at).getTime() - Date.now()) / 86_400_000;
    };
    expect(await made(45)).toBeCloseTo(7, 1);
    expect(await made(28)).toBeCloseTo(7, 1);
    expect(await made(5)).toBeCloseTo(25, 1);
    await closeTier('t100');
  });

  it('級距的開關要明確：沒給或給錯型別就擋下，原本的狀態不變', async () => {
    await openTier('t100');
    const open = async () => (await admin<{ open: boolean }>("select open from price_tiers where key = 't100'"))[0]!.open;
    for (const body of [{}, { open: 'true' }, { open: 1 }, null]) {
      expect((await platform('POST', '/api/platform/tiers/t100', body)).status, JSON.stringify(body)).toBe(400);
      expect(await open()).toBe(true);
    }
    await closeTier('t100');
    expect(await open()).toBe(false);
  });
});
