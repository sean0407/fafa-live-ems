import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { INTRO_PHOTO_MAX_BYTES, INTRO_LIMIT, INTRO_MAX, secretFromString, signRoomToken } from '@fafa/core';
import type { StageIntro } from '@fafa/protocol';
import { call, holdControl, imaged, room, TEST_DEVICE } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';
import { solidPng } from './png';

// 出場頁（AC-ENT-01、03、08、09）：後台新增、修改、排序、刪除；控台與舞台讀清單；照片；複製、彩排、離線資料包、刪除。需要本機 Supabase。
// 放上大螢幕在房間物件裡，由 room-scene.test.ts 與流程測試負責。

const SECRET = secretFromString('test-room-secret-test-room-secret');
let owner: TestUser;
let member: TestUser;
let orgId: string;
let other: { user: TestUser; orgId: string };
const admin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const api = (method: string, path: string, opts: { body?: unknown; form?: FormData } = {}) => call(method, path, { user: owner, org: orgId, ...opts });
const org = async (user: TestUser, name: string) => (await asApp({ userId: user.id }, async (c) => (await c.query('select app.create_org($1) as id', [name])).rows[0] as { id: string })).id;

beforeAll(async () => {
  owner = await createUser('intros');
  orgId = await org(owner, '出場公司');
  member = await createUser('intros-member');
  await admin("insert into org_members (org_id, user_id, role) values ($1, $2, 'member')", [orgId, member.id]);
  const user = await createUser('intros-other');
  other = { user, orgId: await org(user, '別家公司') };
}, 60_000);
beforeEach(() => { imaged.length = 0; room.down = false; });

const RED = solidPng([200, 0, 0]);
const BLUE = solidPng([0, 0, 200]);
type Fields = Partial<Record<'kind' | 'name' | 'title' | 'line', string>> & { photo?: Uint8Array | 'none' };
const formOf = (v: Fields) => {
  const form = new FormData();
  for (const [k, x] of Object.entries({ kind: 'host', ...v })) form.set(k, typeof x === 'string' ? x : new Blob([x as Uint8Array]), ...(typeof x === 'string' ? [] : ['x.png'] as [string]) as []);
  return form;
};
const makeEvent = async (name = '出場測試') => (await api('POST', '/api/events', { body: { name, date: '2027-01-22' } })).json.event as { id: string };
const add = (eventId: string, v: Fields) => api('POST', `/api/events/${eventId}/intros`, { form: formOf(v) });
const introsOf = (res: { json: Record<string, unknown> }) => res.json.intros as StageIntro[];
const names = (res: { json: Record<string, unknown> }) => introsOf(res).map((i) => i.name);
const stored = (eventId: string) => admin('select kind, name, title, line, position, content_type, hash from intros where event_id = $1 order by position', [eventId]);
async function token(eventId: string, claims: Record<string, unknown> = { r: 'console', u: owner.id, d: TEST_DEVICE }) {
  const x = Math.floor(Date.now() / 1000) + 600;
  return signRoomToken(SECRET, { e: eventId, i: x - 600, x, ...claims } as never);
}
const live = async (eventId: string, path: string, tk?: string, body: unknown = {}) =>
  call('POST', `/api/live/${eventId}/${path}`, { body, headers: { authorization: `Room ${tk ?? (await token(eventId))}` } });

describe('後台：出場頁', () => {
  it('新增、修改、排順序、刪除；每一步都通知房間，也都留操作紀錄（紀錄裡沒有姓名）', async () => {
    const ev = await makeEvent();
    expect((await api('GET', `/api/events/${ev.id}/intros`)).json).toEqual({ intros: [] });
    const first = await add(ev.id, { kind: 'guest', name: '  林\n美華 ', title: '總經理', line: '感謝大家這一年', photo: RED });
    expect(first.status, first.text).toBe(200);
    const [a] = introsOf(first);
    // 換行換成空白、前後空白去掉
    expect(a).toEqual({ id: expect.any(String), kind: 'guest', name: '林 美華', title: '總經理', line: '感謝大家這一年', photo: expect.stringMatching(new RegExp(`^/api/look/${ev.id}/intro-${a!.id}-[0-9a-f]{16}$`)) });
    // 只填名稱也可以
    expect(introsOf(await add(ev.id, { kind: 'show', name: '勁舞社' }))[1]).toEqual({ id: expect.any(String), kind: 'show', name: '勁舞社', title: '', line: '', photo: null });
    const three = await add(ev.id, { name: '主持人' });
    const ids = introsOf(three).map((i) => i.id);

    // 改文字不動照片；換照片換網址；拿掉照片
    const put = (v: Fields) => api('PUT', `/api/events/${ev.id}/intros/${ids[0]}`, { form: formOf({ kind: 'guest', name: '林美華', ...v }) });
    expect(introsOf(await put({ title: '董事長' }))[0]).toEqual({ ...a, name: '林美華', title: '董事長', line: '' });
    const swapped = introsOf(await put({ photo: BLUE }))[0]!;
    expect(swapped.photo).not.toBe(a!.photo);
    expect((await call('GET', a!.photo!)).status, '換掉的照片舊網址讀不到').toBe(404);
    expect((await call('GET', swapped.photo!)).status).toBe(200);
    expect(introsOf(await put({ photo: 'none' }))[0]!.photo).toBe(null);
    expect((await call('GET', swapped.photo!)).status, '拿掉之後').toBe(404);

    expect(names(await api('PUT', `/api/events/${ev.id}/intros/order`, { body: { ids: [ids[2], ids[0], ids[1]] } }))).toEqual(['主持人', '林美華', '勁舞社']);
    // 補傳時別人剛換過：不換
    const late = await api('PUT', `/api/events/${ev.id}/intros/order`, { body: { ids, was: ids } });
    expect([late.status, late.json.code]).toEqual([409, 'sort_changed']);
    expect(names(await api('PUT', `/api/events/${ev.id}/intros/order`, { body: { ids: [ids[2], ids[0], ids[1]], was: [ids[2], ids[0], ids[1]] } }))).toEqual(['主持人', '林美華', '勁舞社']);
    expect(names(await api('DELETE', `/api/events/${ev.id}/intros/${ids[0]}`))).toEqual(['主持人', '勁舞社']);
    expect(names(await add(ev.id, { name: '壓軸' }))).toEqual(['主持人', '勁舞社', '壓軸']);

    expect(imaged).toEqual([...Array.from({ length: 8 }, () => ({ eventId: ev.id })), { eventId: ev.id, gone: ids[0] }, { eventId: ev.id }]);
    const log = await admin<{ action: string; detail: Record<string, unknown> }>("select action, detail from audit_log where event_id = $1 and action like 'intro.%' order by id", [ev.id]);
    expect(log.map((r) => r.action)).toEqual(['intro.add', 'intro.add', 'intro.add', 'intro.edit', 'intro.edit', 'intro.edit', 'intro.order', 'intro.order', 'intro.delete', 'intro.add']);
    expect(JSON.stringify(log)).not.toMatch(/林|勁舞/);
    const labels = ((await api('GET', `/api/audit?event=${ev.id}`)).json.entries as { label: string }[]).map((e) => e.label);
    expect(labels).toEqual(expect.arrayContaining(['新增出場頁', '修改出場頁', '調整出場順序', '刪除出場頁']));
  });

  it('一般成員也能新增；房間沒有回應時照樣存得進去', async () => {
    const ev = await makeEvent();
    room.down = true;
    const res = await call('POST', `/api/events/${ev.id}/intros`, { user: member, org: orgId, form: formOf({ name: '主持人' }) });
    expect(res.status, res.text).toBe(200);
  });

  it(`最多 ${INTRO_LIMIT} 頁，同時送也不會超過`, async () => {
    const ev = await makeEvent();
    for (let i = 1; i < INTRO_LIMIT; i++) expect((await add(ev.id, { name: `第 ${i} 位` })).status).toBe(200);
    const race = await Promise.all(['甲', '乙', '丙'].map((name) => add(ev.id, { name })));
    expect(race.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect((await add(ev.id, { name: '再一位' })).json).toMatchObject({ code: 'too_many_intros', error: `一場活動最多 ${INTRO_LIMIT} 頁出場，請先刪除不用的。` });
    expect(await stored(ev.id)).toHaveLength(INTRO_LIMIT);
  });

  it('內容不合格的不收；剛好到上限的可以', async () => {
    const ev = await makeEvent();
    const X = (n: number) => '長'.repeat(n);
    for (const v of [
      { name: '' }, { name: '   ' }, { name: X(INTRO_MAX.name + 1) }, { name: '甲', title: X(INTRO_MAX.title + 1) }, { name: '甲', line: X(INTRO_MAX.line + 1) },
      { name: '甲', kind: 'boss' }, { name: '甲', kind: '' }, { name: '證號 A123456789' }, { name: '甲', line: '我是 A123456789' },
    ]) {
      const res = await add(ev.id, v);
      expect([res.status, res.json.code], JSON.stringify(v)).toEqual([400, 'bad_intro']);
    }
    const text = (s: string) => new TextEncoder().encode(s);
    const big = new Uint8Array(INTRO_PHOTO_MAX_BYTES + 1); big.set(RED);
    for (const [photo, status, code] of [[text('<svg xmlns="http://www.w3.org/2000/svg"/>'), 400, 'bad_asset'], [new Uint8Array(0), 400, 'bad_asset'], [big, 413, 'too_large']] as const) {
      const res = await add(ev.id, { name: '甲', photo });
      expect([res.status, res.json.code]).toEqual([status, code]);
    }
    expect((await api('POST', `/api/events/${ev.id}/intros`, { body: { name: '不是表單' } })).status).toBe(400);
    expect(await stored(ev.id)).toEqual([]);
    expect(imaged).toEqual([]);
    const ok = await add(ev.id, { name: X(INTRO_MAX.name), title: X(INTRO_MAX.title), line: X(INTRO_MAX.line), photo: RED });
    expect(ok.status, ok.text).toBe(200);
    // 罕見字算一個字
    expect((await add(ev.id, { name: '𠮷'.repeat(INTRO_MAX.name) })).status).toBe(200);
  });

  it('排順序要剛好是現在的每一頁；找不到的、別場活動的改不了也刪不掉', async () => {
    const ev = await makeEvent();
    const elsewhere = await makeEvent();
    await add(ev.id, { name: '一' });
    const [a, b] = introsOf(await add(ev.id, { name: '二' })).map((i) => i.id) as [string, string];
    const [far] = introsOf(await add(elsewhere.id, { name: '別場' })).map((i) => i.id) as [string];
    for (const ids of [[a], [a, a], [a, far], [a, b, far], [], 'x', ['不是編號']]) {
      expect((await api('PUT', `/api/events/${ev.id}/intros/order`, { body: { ids } })).json.code, JSON.stringify(ids)).toBe('intro_not_found');
    }
    for (const id of [far, crypto.randomUUID(), 'nope']) {
      expect((await api('PUT', `/api/events/${ev.id}/intros/${id}`, { form: formOf({ name: '改' }) })).status, id).toBe(404);
      expect((await api('DELETE', `/api/events/${ev.id}/intros/${id}`)).status, id).toBe(404);
    }
    expect((await stored(ev.id)).map((r) => r.name)).toEqual(['一', '二']);
    expect((await stored(elsewhere.id)).map((r) => r.name)).toEqual(['別場']);
  });

  it('活動結束或唯讀之後不能改，清單還讀得到', async () => {
    for (const status of ['ended', 'readonly']) {
      const ev = await makeEvent();
      const [i] = introsOf(await add(ev.id, { name: '主持人' }));
      await admin('update events set status = $2 where id = $1', [ev.id, status]);
      const base = `/api/events/${ev.id}/intros`;
      for (const res of [await add(ev.id, { name: '新' }), await api('PUT', `${base}/${i!.id}`, { form: formOf({ name: '改' }) }), await api('PUT', `${base}/order`, { body: { ids: [i!.id] } }), await api('DELETE', `${base}/${i!.id}`)]) {
        expect([res.status, res.json.code], status).toEqual([409, 'event_closed']);
      }
      expect(names(await api('GET', base))).toEqual(['主持人']);
    }
  });

  it('別家公司的人讀不到、改不了；直接叫資料庫函式、直接碰資料表也不行', async () => {
    const ev = await makeEvent();
    const [i] = introsOf(await add(ev.id, { name: '機密總經理', photo: RED }));
    const base = `/api/events/${ev.id}/intros`;
    for (const orgOf of [other.orgId, orgId]) {
      const as = { user: other.user, org: orgOf };
      for (const res of [
        await call('GET', base, as), await call('POST', base, { ...as, form: formOf({ name: '乙' }) }), await call('PUT', `${base}/order`, { ...as, body: { ids: [i!.id] } }),
        await call('PUT', `${base}/${i!.id}`, { ...as, form: formOf({ name: '乙' }) }), await call('DELETE', `${base}/${i!.id}`, as),
      ]) {
        expect([403, 404]).toContain(res.status);
        expect(res.text).not.toContain('機密');
      }
    }
    for (const ctx of [{ userId: other.user.id, orgId }, { userId: other.user.id, orgId: other.orgId }]) {
      for (const [sql, params] of [
        ['select app.intro_list($1)', []], ["select app.intro_save($1, null, 'host', '乙', '', '', 'none', null, null)", []],
        ["select app.intro_save($1, $2, 'host', '乙', '', '', 'keep', null, null)", [i!.id]], ['select app.intro_order($1, $2::uuid[])', [[i!.id]]], ['select app.intro_delete($1, $2)', [i!.id]],
      ] as [string, unknown[]][]) await expect(asApp(ctx, (c) => c.query(sql, [ev.id, ...params])), sql).rejects.toThrow('fafa:event_not_found');
    }
    const mine = { userId: owner.id, orgId };
    for (const sql of ['select * from intros', 'delete from intros', "update intros set name = 'x'", `select app.intros_json('${ev.id}')`, `select app.copy_setup('${ev.id}', '${ev.id}')`, `select app.purge_event('${ev.id}', 'auto', null)`]) {
      await expect(asApp(mine, (c) => c.query(sql)), sql).rejects.toThrow(/permission denied/);
    }
    // 就算繞過 API：不是圖片、類型不符、有照片卻沒有內容，資料表自己擋
    const raw = (type: string | null, bytes: Uint8Array | null) => asApp(mine, (c) => c.query("select app.intro_save($1, null, 'host', '甲', '', '', 'set', $2, $3)", [ev.id, type, bytes && Buffer.from(bytes)]));
    for (const [type, bytes] of [['image/png', new TextEncoder().encode('<svg></svg>')], ['image/jpeg', RED], ['image/svg+xml', RED], [null, RED], ['image/png', null]] as [string | null, Uint8Array | null][]) await expect(raw(type, bytes)).rejects.toThrow(/intros_photo/);
    // 活動和組織對不上的列寫不進去
    await expect(admin("insert into intros (org_id, event_id, kind, name) values ($1, $2, 'host', '甲')", [other.orgId, ev.id])).rejects.toThrow(/foreign key/);
    expect((await stored(ev.id)).map((r) => r.name)).toEqual(['機密總經理']);
  });
});

describe('現場讀出場頁', () => {
  it('照片用網址就能讀，瀏覽器最多留 1 小時；指紋不對、別場活動、刪掉之後都讀不到；公開資料不列出姓名', async () => {
    const ev = await makeEvent();
    const elsewhere = await makeEvent();
    const [i] = introsOf(await add(ev.id, { name: '林美華', photo: BLUE }));
    const got = await call('GET', i!.photo!);
    expect(got.status).toBe(200);
    expect(Buffer.compare(Buffer.from(got.bytes), Buffer.from(BLUE))).toBe(0);
    expect(got.headers.get('cache-control')).toBe('public, max-age=3600');
    expect((await call('GET', i!.photo!.replace(/[0-9a-f]{16}$/, '0000000000000000'))).status).toBe(404);
    expect((await call('GET', i!.photo!.replace(ev.id, elsewhere.id))).status).toBe(404);
    expect((await call('GET', `/api/look/${ev.id}`)).text).not.toContain('林美華');
    await api('DELETE', `/api/events/${ev.id}/intros/${i!.id}`);
    expect((await call('GET', i!.photo!)).status, '剛剛才讀過，刪掉後也讀不到').toBe(404);
  });

  it('清單：控台、登入的舞台、有效配對的舞台讀得到；解除配對、別場活動、別家公司、參加者都不行', async () => {
    const ev = await makeEvent();
    const elsewhere = await makeEvent();
    const all = introsOf(await add(ev.id, { name: '林美華' }));
    const read = (tk: string) => live(ev.id, 'stage/images', tk);
    expect((await read(await token(ev.id))).json).toEqual({ images: [], intros: all, music: { mode: 'auto', spots: {} }, seats: null });
    expect((await read(await token(ev.id, { r: 'stage', u: owner.id }))).json).toEqual({ images: [], intros: all, music: { mode: 'auto', spots: {} }, seats: null });
    await holdControl(ev.id);
    const pair = await call('POST', '/api/stage/pair', { body: { event: ev.id, secret: 'stage-secret-0001-abcdefghijklmnopqrstuvwxyz' } });
    const paired = await token(ev.id, { r: 'stage', p: pair.json.id });
    expect((await read(paired)).status, '還沒在控台輸入配對碼').toBe(401);
    await live(ev.id, 'stage/pair', undefined, { code: pair.json.code });
    expect((await read(paired)).json).toEqual({ images: [], intros: all, music: { mode: 'auto', spots: {} }, seats: null });
    await live(ev.id, 'stage/unpair', undefined, { id: pair.json.id });
    for (const [why, tk] of [
      ['解除配對', paired], ['別場活動', await token(elsewhere.id)], ['別家公司', await token(ev.id, { r: 'console', u: other.user.id, d: TEST_DEVICE })], ['參加者', await token(ev.id, { r: 'attendee', a: crypto.randomUUID(), s: 0 })],
    ] as const) {
      const res = await read(tk);
      expect(res.status, why).toBe(401);
      expect(res.text, why).not.toContain('林美華');
    }
    // 資料庫函式自己也擋
    expect(await asApp({}, async (c) => (await c.query('select app.live_intros($1, $2, null) as v', [ev.id, other.user.id])).rows)).toEqual([{ v: null }]);
  });

  it('房間切換前問的「這一頁還在不在」；離線資料包帶著清單', async () => {
    const ev = await makeEvent();
    const elsewhere = await makeEvent();
    await live(ev.id, 'control/take');
    expect((await live(ev.id, 'offline/pack')).json.intros).toEqual([]);
    const all = introsOf(await add(ev.id, { name: '林美華', photo: RED }));
    const there = async (event: string, id: string) => (await asApp({}, async (c) => (await c.query('select app.intro_exists($1, $2) as v', [event, id])).rows[0] as { v: boolean })).v;
    expect([await there(ev.id, all[0]!.id), await there(elsewhere.id, all[0]!.id), await there(ev.id, crypto.randomUUID())]).toEqual([true, false, false]);
    expect((await live(ev.id, 'offline/pack')).json.intros).toEqual(all);
    await api('DELETE', `/api/events/${ev.id}/intros/${all[0]!.id}`);
    expect(await there(ev.id, all[0]!.id)).toBe(false);
  });
});

describe('跟著活動走', () => {
  it('複製活動與彩排分身都帶走（文字、照片、順序），各自獨立', async () => {
    const ev = await makeEvent();
    await add(ev.id, { name: '林美華', title: '總經理', line: '歡迎', kind: 'guest', photo: RED });
    const ids = introsOf(await add(ev.id, { name: '勁舞社', kind: 'show' })).map((i) => i.id);
    await api('PUT', `/api/events/${ev.id}/intros/order`, { body: { ids: [...ids].reverse() } });
    const before = await stored(ev.id);
    expect(before.map((r) => r.name)).toEqual(['勁舞社', '林美華']);
    const copy = (await api('POST', `/api/events/${ev.id}/copy`, { body: { name: '明年', date: '2028-01-20' } })).json.event as { id: string };
    const clone = (await api('POST', `/api/events/${ev.id}/rehearsal`, { body: { allHere: false } })).json.rehearsal as string;
    for (const to of [copy.id, clone]) {
      expect(await stored(to)).toEqual(before);
      const list = introsOf(await api('GET', `/api/events/${to}/intros`));
      expect(list.some((i) => ids.includes(i.id)), '編號是新的').toBe(false);
      expect((await call('GET', list[1]!.photo!)).status).toBe(200);
      await api('DELETE', `/api/events/${to}/intros/${list[0]!.id}`);
      expect(await stored(ev.id)).toEqual(before);
    }
    expect((await api('DELETE', `/api/events/${ev.id}/rehearsal?expect=${clone}`)).json).toMatchObject({ ended: true });
    expect(await stored(clone)).toEqual([]);
  });

  it('主辦提早刪除個資：姓名與照片一起刪，剛剛才讀過的網址也讀不到，之後不能再新增；整場刪除也一樣', async () => {
    for (const whole of [false, true]) {
      const ev = await makeEvent('要刪除的');
      // 開通過的活動只清個資，活動留著（唯讀）；沒開通的整場刪
      if (!whole) await admin("update events set activated_at = now(), attendee_limit = 100, usable_until = app.usable_until(event_date) where id = $1", [ev.id]);
      const [i] = introsOf(await add(ev.id, { name: '林美華', photo: RED }));
      expect((await call('GET', i!.photo!)).status).toBe(200);
      const res = await api('POST', `/api/events/${ev.id}/delete`, { body: { confirmName: '要刪除的', whole } });
      expect(res.status, res.text).toBe(200);
      expect(await stored(ev.id)).toEqual([]);
      expect((await call('GET', i!.photo!)).status).toBe(404);
      if (whole) continue;
      expect((await add(ev.id, { name: '又來了' })).json.code).toBe('event_closed');
      await expect(admin("insert into intros (org_id, event_id, kind, name) values ($1, $2, 'host', '甲')", [orgId, ev.id])).rejects.toThrow('fafa:event_closed');
    }
  });
});
