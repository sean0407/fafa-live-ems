import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NO_MUSIC, secretFromString, signRoomToken } from '@fafa/core';
import type { StageIntro } from '@fafa/protocol';
import { call, imaged, room, TEST_DEVICE } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// 背景音樂的設定（AC-BGM-02、03）：後台改、控台與舞台讀、離線資料包、複製與彩排、權限。需要本機 Supabase。

const SECRET = secretFromString('test-room-secret-test-room-secret');
let owner: TestUser;
let member: TestUser;
let orgId: string;
let other: { user: TestUser; orgId: string };
const admin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const api = (method: string, path: string, body?: unknown) => call(method, path, { user: owner, org: orgId, ...(body === undefined ? {} : { body }) });
const org = async (user: TestUser, name: string) => (await asApp({ userId: user.id }, async (c) => (await c.query('select app.create_org($1) as id', [name])).rows[0] as { id: string })).id;

beforeAll(async () => {
  owner = await createUser('music');
  orgId = await org(owner, '音樂公司');
  member = await createUser('music-member');
  await admin("insert into org_members (org_id, user_id, role) values ($1, $2, 'member')", [orgId, member.id]);
  const user = await createUser('music-other');
  other = { user, orgId: await org(user, '別家公司') };
}, 60_000);
beforeEach(() => { imaged.length = 0; room.down = false; });

const makeEvent = async () => ((await api('POST', '/api/events', { name: '音樂測試', date: '2027-01-22' })).json.event as { id: string }).id;
const addIntro = async (id: string, name: string) => {
  const form = new FormData();
  form.set('kind', 'guest');
  form.set('name', name);
  return ((await call('POST', `/api/events/${id}/intros`, { user: owner, org: orgId, form })).json.intros as StageIntro[]).at(-1)!.id;
};
const put = (id: string, body: unknown) => api('PUT', `/api/events/${id}/music`, body);
const EMPTY = { mode: 'auto', spots: {} };
const live = async (id: string, path: string, claims: Record<string, unknown> = { r: 'console', u: owner.id, d: TEST_DEVICE }) => {
  const x = Math.floor(Date.now() / 1000) + 600;
  return call('POST', `/api/live/${id}/${path}`, { body: {}, headers: { authorization: `Room ${await signRoomToken(SECRET, { e: id, i: x - 600, x, ...claims } as never)}` } });
};

describe('後台：背景音樂', () => {
  it('沒設定過是自動；每種場景、某一頁出場各自改，不會蓋掉別的；通知房間、留操作紀錄', async () => {
    const id = await makeEvent();
    expect((await api('GET', `/api/events/${id}/music`)).json).toEqual({ music: EMPTY, intros: [] });
    const intro = await addIntro(id, '林美華');
    imaged.length = 0;
    // 兩個人同時改不同的場景：兩個都留著
    const both = await Promise.all([put(id, { spot: 'draw', track: 'quickfire' }), put(id, { spot: 'quiz', track: NO_MUSIC })]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect((await put(id, { mode: 'manual' })).json.music).toEqual({ mode: 'manual', spots: { draw: 'quickfire', quiz: NO_MUSIC } });
    expect(((await put(id, { intro, track: 'starlight' })).json.intros as StageIntro[])[0]!.music).toBe('starlight');
    expect(((await put(id, { intro, track: null })).json.intros as StageIntro[])[0]).not.toHaveProperty('music');
    await put(id, { intro, track: 'starlight' });
    expect(imaged).toEqual(Array.from({ length: 6 }, () => ({ eventId: id })));
    // 改出場頁的文字，不會把指定的曲子弄丟
    const form = new FormData();
    form.set('kind', 'guest');
    form.set('name', '林大華');
    expect(((await call('PUT', `/api/events/${id}/intros/${intro}`, { user: owner, org: orgId, form })).json.intros as StageIntro[])[0]).toMatchObject({ name: '林大華', music: 'starlight' });
    const log = await admin<{ n: number }>("select count(*)::int as n from audit_log where event_id = $1 and action = 'music.save'", [id]);
    expect(log[0]!.n).toBe(6);
  });

  it('看不懂的不收，也不動原本的；一般成員可以改，房間沒回應也存得進去', async () => {
    const id = await makeEvent();
    const intro = await addIntro(id, '林美華');
    for (const body of [{}, { mode: 'x' }, { spot: 'draw' }, { spot: 'draw', track: 'nope' }, { spot: 'draw', track: null }, { spot: 'image', track: 'starlight' }, { spot: '__proto__', track: 'starlight' }, { spot: 'draw', track: 7 }, { intro, track: 'nope' }, { intro }]) {
      const res = await put(id, body);
      expect([res.status, res.json.code], JSON.stringify(body)).toEqual([400, 'bad_music']);
    }
    for (const x of ['nope', crypto.randomUUID()]) expect((await put(id, { intro: x, track: 'starlight' })).status).toBe(404);
    expect((await api('GET', `/api/events/${id}/music`)).json.music).toEqual(EMPTY);
    room.down = true;
    expect((await call('PUT', `/api/events/${id}/music`, { user: member, org: orgId, body: { mode: 'manual' } })).status).toBe(200);
  });

  it('活動結束後不能改，還讀得到', async () => {
    const id = await makeEvent();
    const intro = await addIntro(id, '林美華');
    await admin("update events set status = 'ended' where id = $1", [id]);
    for (const body of [{ mode: 'manual' }, { intro, track: 'starlight' }]) expect([(await put(id, body)).status, (await put(id, body)).json.code]).toEqual([409, 'event_closed']);
    expect((await api('GET', `/api/events/${id}/music`)).status).toBe(200);
  });

  it('別家公司的人讀不到、改不了；直接叫資料庫函式也不行，奇怪的內容資料庫自己擋', async () => {
    const id = await makeEvent();
    const intro = await addIntro(id, '機密總經理');
    for (const orgOf of [other.orgId, orgId]) {
      for (const res of [await call('GET', `/api/events/${id}/music`, { user: other.user, org: orgOf }), await call('PUT', `/api/events/${id}/music`, { user: other.user, org: orgOf, body: { mode: 'manual' } }), await call('PUT', `/api/events/${id}/music`, { user: other.user, org: orgOf, body: { intro, track: 'starlight' } })]) {
        expect([403, 404]).toContain(res.status);
        expect(res.text).not.toContain('機密');
      }
    }
    for (const ctx of [{ userId: other.user.id, orgId }, { userId: other.user.id, orgId: other.orgId }]) {
      for (const [sql, params] of [['select app.music_get($1)', []], ["select app.music_save($1, '{}')", []], ['select app.intro_music($1, $2, null)', [intro]]] as [string, unknown[]][]) {
        await expect(asApp(ctx, (c) => c.query(sql, [id, ...params])), sql).rejects.toThrow('fafa:event_not_found');
      }
    }
    const mine = { userId: owner.id, orgId };
    for (const v of ['[]', 'null', '{"x":1}', '{"mode":"x"}', '{"mode":null}', '{"spots":[]}', '{"spots":{"x":"a"}}', '{"spots":{"draw":1}}', '{"spots":{"draw":"A B"}}', '{"spots":{"draw":null}}']) {
      await expect(asApp(mine, (c) => c.query('select app.music_save($1, $2::jsonb)', [id, v])), v).rejects.toThrow('fafa:bad_music');
    }
    await expect(asApp(mine, (c) => c.query('select app.intro_music($1, $2, $3)', [id, intro, '../x']))).rejects.toThrow('fafa:bad_music');
    expect((await api('GET', `/api/events/${id}/music`)).json.music).toEqual(EMPTY);
  });
});

describe('現場讀設定、跟著活動走', () => {
  it('控台與舞台的清單、離線資料包都帶著；別家公司的人讀不到', async () => {
    const id = await makeEvent();
    const intro = await addIntro(id, '林美華');
    await put(id, { spot: 'draw', track: 'quickfire' });
    await put(id, { intro, track: 'starlight' });
    const music = { mode: 'auto', spots: { draw: 'quickfire' } };
    for (const claims of [undefined, { r: 'stage', u: owner.id }]) {
      const list = (await live(id, 'stage/images', claims)).json;
      expect(list.music).toEqual(music);
      expect((list.intros as StageIntro[])[0]!.music).toBe('starlight');
    }
    await live(id, 'control/take');
    expect((await live(id, 'offline/pack')).json.music).toEqual(music);
    expect((await live(id, 'stage/images', { r: 'console', u: other.user.id, d: TEST_DEVICE })).status).toBe(401);
    expect(await asApp({}, async (c) => (await c.query('select app.live_music($1, $2, null) as v', [id, other.user.id])).rows)).toEqual([{ v: null }]);
  });

  it('複製活動與彩排分身都帶走，各自獨立', async () => {
    const id = await makeEvent();
    const intro = await addIntro(id, '林美華');
    await put(id, { spot: 'draw', track: 'quickfire' });
    await put(id, { intro, track: 'starlight' });
    const before = (await api('GET', `/api/events/${id}/music`)).json;
    const copy = ((await api('POST', `/api/events/${id}/copy`, { name: '明年', date: '2028-01-20' })).json.event as { id: string }).id;
    const clone = (await api('POST', `/api/events/${id}/rehearsal`, { allHere: false })).json.rehearsal as string;
    for (const to of [copy, clone]) {
      const got = (await api('GET', `/api/events/${to}/music`)).json;
      expect(got.music).toEqual(before.music);
      expect((got.intros as StageIntro[])[0]!.music).toBe('starlight');
      await put(to, { mode: 'manual' });
      expect((await api('GET', `/api/events/${id}/music`)).json).toEqual(before);
    }
  });
});
