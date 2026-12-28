import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app.js';
import { mailSetup, newTicket, peopleBand, readInquiry, readTicket, sendInquiryNotice, type Draft } from '../src/inquiry.js';
import { runRetention } from '../src/scheduled.js';
import { call, env } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// 線上洽詢（INQ-2～INQ-7）：誰都能送、只有平台管理員看得到；結案、刪除、滿一年都清掉個資；通知信不帶個資。需要本機資料庫。
// 洽詢不屬於任何組織，全站的上限也算在一起：每個測試先清空這張表（只有這個檔案會寫）。

const SECRET = 'test-room-secret-test-room-secret';
const NAME = '洽詢測試王小姐', EMAIL = 'someone@example.test', PHONE = '02-1234-5678', NOTE = '想問外縣市\n可以到場嗎？';
const good = { name: NAME, company: '測試股份有限公司', email: EMAIL, phone: PHONE, people: '350', date: '2099-01-20', message: NOTE, agree: 'yes' } satisfies Draft;
let staff: TestUser, owner: TestUser, orgId = '';
let ip = 0;
const admin = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const ticket = (id?: string, age = 5_000) => newTicket(SECRET, Date.now() - age, id);
const from = () => `203.0.113.${(ip += 1)}`;
const send = async (fields: Record<string, string>, source = from()) =>
  call('POST', '/contact', { raw: new TextEncoder().encode(new URLSearchParams(fields).toString()), headers: { 'cf-connecting-ip': source, 'content-type': 'application/x-www-form-urlencoded' } });
const rows = () => admin<Record<string, unknown>>('select * from inquiries order by created_at');
const add = async (id: string = crypto.randomUUID()) => { expect((await send({ ...good, ticket: await ticket(id) })).status).toBe(303); return id; };
const set = (id: string, status: unknown, user = staff) => call('POST', `/api/platform/inquiries/${id}`, { user, body: { status } });

beforeAll(async () => {
  owner = await createUser('inq-owner');
  orgId = await asApp({ userId: owner.id }, async (c) => (await c.query('select app.create_org($1) as id', ['洽詢測試公司'])).rows[0].id as string);
  staff = await createUser('inq-staff');
  await admin('insert into platform_admins (user_id, note) values ($1, $2)', [staff.id, '測試']);
});
beforeEach(() => admin('delete from inquiries'));
afterAll(() => admin('delete from inquiries'));

describe('欄位檢查（不需要資料庫）', () => {
  const today = '2026-12-28';
  const wrong = (d: Draft) => Object.keys(readInquiry({ ...good, ...d }, today).errors);
  it('必填與擇一；全形數字、「350 人」都讀得懂', () => {
    expect(readInquiry(good, today).value).toEqual({ name: NAME, company: good.company, email: EMAIL, phone: PHONE, people: 350, date: '2099-01-20', message: NOTE });
    expect(readInquiry({ name: 'A', phone: '０９１２ 345 678', people: '１,２００ 人', agree: 'yes' }, today).value).toEqual({ name: 'A', company: null, email: null, phone: '0912 345 678', people: 1200, date: null, message: null });
    expect(Object.keys(readInquiry({}, today).errors)).toEqual(['name', 'email', 'people', 'agree']);
    expect([wrong({ email: '' }), wrong({ phone: '' })]).toEqual([[], []]);
  });
  it.each([
    ['name', ['  ', 'a'.repeat(61), '\u0000']], ['company', ['a'.repeat(81)]], ['email', ['x', 'x@y', 'a b@c.tw', '<a@b.tw>', 'a@b.tw,c@d.tw']],
    ['phone', ['12345', '請打分機', '1'.repeat(31)]], ['people', ['', '0', '-5', '1.5', '100000', '很多']], ['date', ['2026-12-27', '2026-02-30', '明天', '2101-01-01']], ['message', ['a'.repeat(1001)]], ['agree', ['', 'no']],
  ] as const)('擋下寫錯的 %s', (field, bad) => { for (const v of bad) expect(wrong({ [field]: v }), v).toEqual([field]); });
  it('人數只給級距', () => {
    expect([1, 100, 101, 300, 301, 3000, 3001].map(peopleBand)).toEqual(['100 人以內', '100 人以內', '101～300 人', '101～300 人', '301～500 人', '1,001～3,000 人', '超過 3,000 人']);
  });
  it('表單的簽章：改過的、別的密鑰簽的、太快的、放太久的都認得出來', async () => {
    const now = Date.now(), t = await newTicket(SECRET, now - 5_000), id = t.split('.')[0];
    expect(await readTicket(SECRET, t, now)).toEqual({ state: 'ok', id });
    expect(await readTicket(SECRET, t, now - 4_500)).toMatchObject({ state: 'wait' });
    expect(await readTicket(SECRET, t, now + 13 * 3_600_000)).toEqual({ state: 'renew', id });
    for (const bad of ['', 'x', t.replace(id!, crypto.randomUUID()), t.replace(/\.\d{13}\./, `.${now}.`), await newTicket('other', now - 5_000)]) expect(await readTicket(SECRET, bad, now), bad).toEqual({ state: 'bad' });
  });
});

describe('官網表單', () => {
  it('打開的每一張都不同、不留快取；帶來的人數先填好，亂寫的不理', async () => {
    const open = async (q = '') => { const r = await call('GET', `/contact${q}`); expect([r.status, r.headers.get('cache-control')]).toEqual([200, 'no-store']); return r.text; };
    const t = (page: string) => /name="ticket" value="([^"]+)"/.exec(page)![1]!;
    const [a, b] = [await open('?people=350'), await open('?people=%22%3E%3Cscript%3E')];
    expect(t(a)).not.toBe(t(b));
    expect(a).toContain('name="people" value="350"');
    expect(b).toContain('name="people" value=""');
    expect((await readTicket(SECRET, t(a), Date.now() + 3_000)).state).toBe('ok');
  });

  it('送出：存下來、轉到「收到了」；同一張重送只有一筆；來源只存雜湊', async () => {
    const fields = { ...good, ticket: await ticket() };
    for (let i = 0; i < 2; i += 1) {
      const r = await send(fields, '198.51.100.7');
      expect([r.status, r.headers.get('location')]).toEqual([303, '/contact?sent=1']);
    }
    const [row, more] = await rows();
    expect(more).toBeUndefined();
    expect(row).toMatchObject({ id: fields.ticket.split('.')[0], status: 'new', name: NAME, email: EMAIL, phone: PHONE, people: 350, message: NOTE });
    expect(JSON.stringify(row)).not.toContain('198.51.100.7');
    const done = await call('GET', '/contact?sent=1');
    expect(done.text).toContain('我們會盡快聯絡你');
    expect(done.text).not.toContain('<form');
  });

  it('有錯：說得出哪裡錯，填過的都還在（而且跳脫過），沒有存', async () => {
    const evil = '"><script>alert(1)</script>';
    const r = await send({ ...good, name: evil, message: `</textarea>${evil}`, people: '很多', agree: '', ticket: await ticket() });
    expect(r.status).toBe(400);
    expect(r.text).toContain('還有 2 個地方要改，還沒送出');
    expect(r.text).toContain('&quot;&gt;&lt;script&gt;alert(1)');
    expect(r.text).not.toContain('<script>alert');
    expect(r.text.match(/<\/textarea>/g)).toHaveLength(1);
    expect(r.text).toContain(`value="${EMAIL}"`);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(await rows()).toEqual([]);
  });

  it('機器人：沒開過表單、太快、填了看不見的格子都不收；真人碰到時再按一次就送得出去', async () => {
    const slow = await ticket();
    for (const x of [{}, { ticket: 'x' }, { ticket: await ticket(undefined, 0) }, { ticket: slow, more: 'http://spam.example' }]) {
      const r = await send({ ...good, ...x });
      expect(r.status).toBe(400);
      expect(r.text).toContain('請再按一次「送出」');
      expect(r.text).toContain(`value="${NAME}"`);
    }
    expect(await rows()).toEqual([]);
    // 回來的表單：看不見的格子清空了，用裡面那一張再送
    const again = /name="ticket" value="([^"]+)"/.exec((await send({ ...good, ticket: slow, more: 'x' })).text)![1]!;
    expect((await send({ ...good, ticket: again })).status).toBe(303);
    // 放了一整天的頁：換新的一張，編號不變
    const old = await ticket(undefined, 24 * 3_600_000);
    const renewed = /name="ticket" value="([^"]+)"/.exec((await send({ ...good, ticket: old })).text)![1]!;
    expect(renewed.split('.')[0]).toBe(old.split('.')[0]);
    expect(renewed).not.toBe(old);
  });

  it('大量送出：同一個來源每小時 5 筆，全站每小時 200 筆；擋下時填過的還在；同時送也守得住', async () => {
    const same = await Promise.all(Array.from({ length: 8 }, async () => (await send({ ...good, ticket: await ticket() }, '198.51.100.9')).status));
    expect(same.filter((s) => s === 303)).toHaveLength(5);
    expect(same.filter((s) => s === 429)).toHaveLength(3);
    await add();
    await admin("insert into inquiries (id, name, email, people) select gen_random_uuid(), 'x', 'x@example.test', 1 from generate_series(1, 194)");
    const r = await send({ ...good, ticket: await ticket() });
    expect(r.status).toBe(429);
    expect(r.text).toContain('請過一小時再送一次');
    expect(r.text).toContain(`value="${NAME}"`);
    expect(await rows()).toHaveLength(200);
  });

  it('資料庫連不上：說還沒送出，填過的還在；錯誤裡沒有個資', async () => {
    const down = { ...env(), HYPERDRIVE: { connectionString: 'postgresql://x:x@127.0.0.1:1/x' } as Hyperdrive };
    const r = await app.request('/contact', { method: 'POST', body: new URLSearchParams({ ...good, ticket: await ticket() }), headers: { 'cf-connecting-ip': from() } }, down);
    expect(r.status).toBe(503);
    const text = await r.text();
    expect(text).toContain('還沒送出');
    expect(text).toContain(`value="${NAME}"`);
  });
});

describe('平台後台', () => {
  it('只有平台管理員看得到、改得到；直接叫函式、直接讀表也一樣擋', async () => {
    const id = await add();
    for (const [user, status] of [[owner, 403], [undefined, 401]] as const) {
      const list = await call('GET', '/api/platform/inquiries', { ...(user ? { user, org: orgId } : {}) });
      expect(list.status).toBe(status);
      expect(list.text).not.toContain(NAME);
      expect((await call('POST', `/api/platform/inquiries/${id}`, { ...(user ? { user } : {}), body: { status: 'deleted' } })).status).toBe(status);
      expect((await call('GET', '/api/platform/alerts/inquiry-mail', { ...(user ? { user } : {}) })).status).toBe(status);
    }
    for (const sql of ['select * from app.platform_inquiries()', `select app.platform_inquiry_set('${id}', 'deleted')`]) await expect(asApp({ userId: owner.id }, (c) => c.query(sql))).rejects.toThrow(/fafa:not_platform_admin/);
    for (const sql of ['select * from inquiries', `select app.inquiry_wipe('${id}', 'deleted')`, 'select app.inquiries_prune(now())']) await expect(asApp({ userId: staff.id }, (c) => c.query(sql))).rejects.toThrow(/permission denied/);
    const list = await call('GET', '/api/platform/inquiries', { user: staff });
    expect(list.headers.get('cache-control')).toBe('no-store');
    expect(list.json.inquiries).toMatchObject([{ id, status: 'new', name: NAME, email: EMAIL, phone: PHONE, event_date: '2099-01-20', message: NOTE, notified: false }]);
    expect(JSON.stringify(list.json)).not.toContain('source');
  });

  it('已聯絡可以改回來；結案馬上清掉個資，留人數與日期，不能再改回；刪除只留編號', async () => {
    const id = await add();
    for (const s of ['contacted', 'new', 'contacted']) expect((await set(id, s)).status).toBe(200);
    expect((await rows())[0]).toMatchObject({ status: 'contacted', name: NAME });
    expect((await set(id, 'closed')).status).toBe(200);
    const empty = { name: null, company: null, email: null, phone: null, message: null, source: null };
    expect((await rows())[0]).toMatchObject({ ...empty, status: 'closed', people: 350 });
    expect((await set(id, 'closed')).status).toBe(200);
    const back = await set(id, 'new');
    expect([back.status, back.json.code]).toEqual([409, 'inquiry_closed']);
    expect((await set(id, 'deleted')).status).toBe(200);
    expect((await rows())[0]).toMatchObject({ ...empty, status: 'deleted', people: null, event_date: null });
    expect((await call('GET', '/api/platform/inquiries', { user: staff })).json.inquiries).toEqual([]);
    for (const x of [id, crypto.randomUUID(), 'x']) expect((await set(x, 'deleted')).status, x).toBe(404);
    for (const s of ['x', null, undefined, 3]) expect((await set(id, s)).status).toBe(400);
    // 刪掉的那一張再重送：不會活過來
    expect((await send({ ...good, ticket: await ticket(id) })).status).toBe(303);
    expect((await rows())[0]).toMatchObject({ ...empty, status: 'deleted' });
    const log = await admin<{ action: string }>('select action, detail from platform_audit where target = $1 order by id', [id]);
    expect(log.map((l) => l.action)).toEqual(['inquiry.contacted', 'inquiry.new', 'inquiry.contacted', 'inquiry.closed', 'inquiry.deleted']);
    expect(JSON.stringify(log)).not.toMatch(/王小姐|example\.test|1234/);
  });

  it('滿一年自動刪除，沒滿的留著；來源的雜湊一天後清掉', async () => {
    const [old, recent] = [await add(), await add()];
    await admin("update inquiries set created_at = now() - interval '1 year 1 minute' where id = $1", [old]);
    await admin("update inquiries set created_at = now() - interval '364 days' where id = $1", [recent]);
    const fresh = await add();
    const r = await runRetention(env());
    expect(r.short.inquiries).toBe(1);
    const left = await rows();
    expect(left.map((x) => x.id)).toEqual([recent, fresh]);
    expect(left.map((x) => x.source === null)).toEqual([true, false]);
    expect(left[0]).toMatchObject({ name: NAME });
  });
});

describe('通知信', () => {
  const MAIL = { key: 're_test_123', to: 'boss@example.test', site: 'https://fafa.example' };
  const setup = (v: unknown = MAIL) => ({ ...env(), INQUIRY_MAIL: JSON.stringify(v) });
  const post = (status = 200) => { const sent: { url: string; init: RequestInit }[] = []; return { sent, fetch: (async (url: string, init: RequestInit) => { sent.push({ url, init }); return new Response('{}', { status }); }) as unknown as typeof fetch }; };

  it('只寫幾筆、人數級距與後台連結，沒有姓名、聯絡方式、公司、內容；寄過的不再寄', async () => {
    const m = post();
    expect(await sendInquiryNotice(setup(), m.fetch)).toBe(0);
    expect(m.sent).toEqual([]);
    await add(); await add();
    expect(await sendInquiryNotice(setup(), m.fetch)).toBe(2);
    expect(m.sent).toHaveLength(1);
    const { url, init } = m.sent[0]!;
    expect(url).toBe('https://api.resend.com/emails');
    const body = JSON.parse(String(init.body)) as { to: string[]; subject: string; text: string };
    expect(body.to).toEqual([MAIL.to]);
    expect(body.text).toContain('・301～500 人');
    expect(body.text).toContain('https://fafa.example/app/platform');
    expect(String(init.body)).not.toMatch(/王小姐|someone@|1234|股份|外縣市|350/);
    expect(await sendInquiryNotice(setup(), m.fetch)).toBe(0);
    // 15 分鐘內又來一筆：先不寄，之後一起說
    await add();
    expect(await sendInquiryNotice(setup(), m.fetch)).toBe(0);
    await admin("update inquiries set notified_at = now() - interval '16 minutes' where notified_at is not null");
    expect(await sendInquiryNotice(setup(), m.fetch)).toBe(1);
    expect(m.sent).toHaveLength(2);
  });

  it('寄不到：晚一點再試，用同一個防重複代碼；錯誤裡沒有金鑰和信箱', async () => {
    await add();
    const bad = post(500);
    const e = await sendInquiryNotice(setup(), bad.fetch).then(() => null, (x: Error) => x);
    expect(String(e)).toBe('InquiryMailError: status 500');
    expect(await sendInquiryNotice(setup(), bad.fetch), '還沒到再試的時間').toBe(0);
    await admin("update inquiries set notice_after = now()");
    const ok = post();
    expect(await sendInquiryNotice(setup(), ok.fetch)).toBe(1);
    const code = (x: { init: RequestInit }) => (x.init.headers as Record<string, string>)['idempotency-key'];
    expect(code(ok.sent[0]!)).toBe(code(bad.sent[0]!));
    // 斷線也一樣
    await admin('update inquiries set notified_at = null, notice_after = now()');
    await expect(sendInquiryNotice(setup(), (async () => { throw new Error(MAIL.key); }) as unknown as typeof fetch)).rejects.toThrow(/^network$/);
  });

  it('結案、刪除、超過一天的不寄；同時跑兩次也只寄一封', async () => {
    const [a, b, c] = [await add(), await add(), await add()];
    await set(a, 'closed'); await set(b, 'deleted');
    await admin("update inquiries set created_at = now() - interval '25 hours' where id = $1", [c]);
    const m = post();
    expect(await sendInquiryNotice(setup(), m.fetch)).toBe(0);
    await add();
    const two = await Promise.all([sendInquiryNotice(setup(), m.fetch), sendInquiryNotice(setup(), m.fetch)]);
    expect(two.sort()).toEqual([0, 1]);
  });

  it('沒設定就不寄；設定寫錯會說；後台只看得到有沒有設定，看不到寄到哪裡', async () => {
    await add();
    const m = post();
    expect(await sendInquiryNotice(env(), m.fetch)).toBe(0);
    for (const x of [{ ...MAIL, key: 'x' }, { ...MAIL, to: 'x' }, { ...MAIL, to: 'a@b.tw, c@d.tw' }, { ...MAIL, site: 'http://x.example' }, { ...MAIL, from: 'x' }, {}, null, 'x']) expect(mailSetup(JSON.stringify(x)), JSON.stringify(x)).toBe('bad');
    expect(mailSetup('{')).toBe('bad');
    await expect(sendInquiryNotice(setup({}), m.fetch)).rejects.toThrow('setup');
    expect(m.sent).toEqual([]);
    expect((await rows())[0]!.notice_tries).toBe(0);
    for (const [e, want] of [[env(), 'none'], [setup({}), 'bad'], [setup(), 'ready']] as const) {
      const r = await app.request('/api/platform/alerts/inquiry-mail', { headers: { authorization: `Bearer ${staff.token}` } }, e);
      expect(await r.text()).toBe(JSON.stringify({ setup: want }));
    }
  });
});
