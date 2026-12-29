import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_RULES, secretFromString, signRoomToken } from '@fafa/core';
import { flowRows, type FlowItem, type FlowSource } from '@fafa/core/flow';
import { call, holdControl, imaged, room, TEST_DEVICE } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';
import { solidPng } from './png';

// 節目流程（AC-CON-19）：後台排、控台讀、離線資料包帶著、複製活動與彩排分身指到新的那一份。需要本機 Supabase。

const SECRET = secretFromString('test-room-secret-test-room-secret');
type Reply = FlowSource & { items: FlowItem[] | null };
let owner: TestUser;
let orgId: string;
let other: { user: TestUser; orgId: string };
const org = async (user: TestUser, name: string) => (await asApp({ userId: user.id }, async (c) => (await c.query('select app.create_org($1) as id', [name])).rows[0] as { id: string })).id;
const api = (method: string, path: string, opts: { body?: unknown; form?: FormData } = {}) => call(method, path, { user: owner, org: orgId, ...opts });
beforeAll(async () => {
  owner = await createUser('flow');
  orgId = await org(owner, '流程公司');
  const user = await createUser('flow-other');
  other = { user, orgId: await org(user, '別家公司') };
}, 60_000);
beforeEach(() => { imaged.length = 0; room.down = false; });

const makeEvent = async () => (await api('POST', '/api/events', { body: { name: '流程測試', date: '2027-01-22' } })).json.event as { id: string };
const flow = async (id: string) => { const r = await api('GET', `/api/events/${id}/flow`); expect(r.status, r.text).toBe(200); return r.json as unknown as Reply; };
const put = (id: string, items: unknown, was: unknown) => api('PUT', `/api/events/${id}/flow`, { body: { items, was } });
const names = (r: Reply) => flowRows(r.items, r).map((x) => x.name);

/** 一場有出場、獎項、題庫、圖片的活動 */
async function full() {
  const ev = await makeEvent();
  const form = new FormData(); form.set('kind', 'host'); form.set('name', '王小明');
  expect((await api('POST', `/api/events/${ev.id}/intros`, { form })).status).toBe(200);
  const image = new FormData(); image.set('name', '用餐'); image.set('image', new Blob([solidPng([1, 2, 3])]), 'x.png');
  expect((await api('POST', `/api/events/${ev.id}/stage-images`, { form: image })).status).toBeLessThan(300);
  await asAdmin((c) => c.query("insert into prizes (org_id, event_id, name, quantity, per_draw, position, rules) values ($1, $2, '三獎', 3, 1, 0, $3::jsonb), ($1, $2, '頭獎', 1, 1, 1, $3::jsonb)", [orgId, ev.id, JSON.stringify(DEFAULT_RULES)]));
  const quiz = (await api('POST', `/api/events/${ev.id}/quizzes`, { body: { name: '小學堂' } })).json.id as string;
  const asked = await api('PUT', `/api/events/${ev.id}/quizzes/${quiz}/questions`, { body: { version: 1, questions: [{ kind: 'single', text: '題目', options: ['1', '2'], answer: 0, limit: 10, points: 'standard' }] } });
  expect(asked.status, asked.text).toBe(200);
  return ev;
}

describe('節目流程', () => {
  it('沒排過是 null、照常見順序；存好之後讀得回來，通知開著的控台，留操作紀錄', async () => {
    const ev = await full();
    const first = await flow(ev.id);
    expect(first.items).toBeNull();
    // 剩幾個名額也給：抽完的獎，下一步不會停在那裡
    expect(first.prizes.map((p) => [p.quantity, p.left])).toEqual([[3, 3], [1, 1]]);
    expect(names(first)).toEqual(['歡迎牆', '王小明', '三獎', '頭獎', '小學堂', '得獎者總覽']);
    const items = [{ id: 'welcome', k: 'welcome' }, { id: 'a', k: 'prize', ref: first.prizes[1]!.id }, { id: 'b', k: 'image', ref: first.images[0]!.id }, { id: 'c', k: 'standby' }];
    imaged.length = 0;
    const saved = await put(ev.id, items, null);
    expect(saved.status, saved.text).toBe(200);
    expect(imaged.length).toBeGreaterThan(0);
    expect(names(await flow(ev.id))).toEqual(['歡迎牆', '頭獎', '用餐', '待機畫面']);
    // 同一份再送一次（上次沒等到回應）：當作存好了
    expect((await put(ev.id, items, null)).status).toBe(200);
    const log = await asAdmin(async (c) => (await c.query("select detail from audit_log where event_id = $1 and action = 'event.flow'", [ev.id])).rows as { detail: unknown }[]);
    expect(log.map((x) => x.detail)).toEqual([{ count: 4 }]);
  });

  it('別人剛改過就不蓋掉；指到別場活動的東西、格式不對都不收；別家公司看不到也改不了；結束的活動不能改', async () => {
    const ev = await full(), another = await full();
    const mine = await flow(ev.id), theirs = await flow(another.id);
    const one = [{ id: 'welcome', k: 'welcome' }];
    expect((await put(ev.id, one, null)).status).toBe(200);
    expect(await put(ev.id, [{ id: 'rules', k: 'rules' }], null)).toMatchObject({ status: 409, json: { code: 'flow_changed' } });
    expect(await put(ev.id, [{ id: 'x', k: 'prize', ref: theirs.prizes[0]!.id }], one)).toMatchObject({ status: 409, json: { code: 'flow_changed' } });
    expect(await put(ev.id, [{ id: 'x', k: 'hold' }], one)).toMatchObject({ status: 400, json: { code: 'bad_flow' } });
    expect((await flow(ev.id)).items).toEqual(one);
    for (const [method, body] of [['GET', undefined], ['PUT', { items: [], was: one }]] as const) expect((await call(method, `/api/events/${ev.id}/flow`, { user: other.user, org: other.orgId, body })).status).toBe(404);
    // 直接呼叫資料庫的函式也擋：k 亂寫、畫面帶了 ref
    for (const bad of [[{ id: 'x', k: 'hold' }], [{ id: 'x' }], [{ id: 'x', k: 'welcome', ref: mine.prizes[0]!.id }], [{ id: 'x', k: 'quiz' }]]) {
      await expect(asApp({ userId: owner.id, orgId }, (c) => c.query('select app.flow_put($1, $2::jsonb, $3::jsonb)', [ev.id, JSON.stringify(bad), JSON.stringify(one)])), JSON.stringify(bad)).rejects.toThrow('fafa:flow_changed');
    }
    await asAdmin((c) => c.query("update events set status = 'ended' where id = $1", [ev.id]));
    expect((await put(ev.id, [], one)).json.code).toBe('event_closed');
  });

  it('複製活動與彩排分身：順序帶走，指到複製出來的那一份；原本的不受影響；沒排過的也不會變成排過', async () => {
    const ev = await full();
    const plain = (await api('POST', `/api/events/${ev.id}/copy`, { body: { name: '沒排過', date: '2028-01-20' } })).json.event as { id: string };
    expect((await flow(plain.id)).items).toBeNull();
    const src = await flow(ev.id);
    const items = [{ id: 'q', k: 'quiz', ref: src.quizzes[0]!.id }, { id: 'p', k: 'prize', ref: src.prizes[0]!.id }, { id: 'i', k: 'intro', ref: src.intros[0]!.id }, { id: 'm', k: 'image', ref: src.images[0]!.id }, { id: 'winners', k: 'winners' }];
    expect((await put(ev.id, items, null)).status).toBe(200);
    const copy = (await api('POST', `/api/events/${ev.id}/copy`, { body: { name: '明年', date: '2028-01-20' } })).json.event as { id: string };
    const clone = (await api('POST', `/api/events/${ev.id}/rehearsal`, { body: { allHere: false } })).json.rehearsal as string;
    for (const to of [copy.id, clone]) {
      const got = await flow(to);
      expect(names(got)).toEqual(['小學堂', '三獎', '王小明', '用餐', '得獎者總覽']);
      expect(got.items!.some((x) => items.some((y) => 'ref' in y && y.ref === x.ref)), '編號是新的').toBe(false);
    }
    expect((await flow(ev.id)).items).toEqual(items);
  });

  it('離線資料包帶著流程', async () => {
    const ev = await full();
    const items = [{ id: 'winners', k: 'winners' }];
    expect((await put(ev.id, items, null)).status).toBe(200);
    await holdControl(ev.id);
    const x = Math.floor(Date.now() / 1000) + 600;
    const tk = await signRoomToken(SECRET, { e: ev.id, i: x - 600, x, r: 'console', u: owner.id, d: TEST_DEVICE } as never);
    const pack = await call('POST', `/api/live/${ev.id}/offline/pack`, { body: {}, headers: { authorization: `Room ${tk}` } });
    expect(pack.status, pack.text).toBe(200);
    expect(pack.json.flow).toEqual(items);
  });
});
