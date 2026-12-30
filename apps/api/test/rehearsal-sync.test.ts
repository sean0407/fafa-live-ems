import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { call, imaged, masks, room } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';
import { solidPng } from './png';

// 彩排開著時，後來改的外觀與素材自動帶到分身（AC-CUS-13）。需要本機 Supabase。

let owner: TestUser;
let orgId: string;
const admin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const api = (method: string, path: string, opts: { body?: unknown; form?: FormData; raw?: Uint8Array } = {}) => call(method, path, { user: owner, org: orgId, ...opts });

beforeAll(async () => {
  owner = await createUser('rehearsal-sync');
  orgId = (await asApp({ userId: owner.id }, async (c) => (await c.query('select app.create_org($1) as id', ['彩排同步公司'])).rows[0] as { id: string })).id;
}, 60_000);
beforeEach(() => { imaged.length = 0; masks.length = 0; room.down = false; });

const RED = solidPng([200, 0, 0]);
const BLUE = solidPng([0, 0, 200]);
const formOf = (fields: Record<string, string | Uint8Array>) => {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, typeof v === 'string' ? v : new Blob([v]), ...(typeof v === 'string' ? [] : ['image'] as [string]));
  return form;
};
const image = (name: string, png = RED) => formOf({ name, image: png });
const intro = (name: string, more: Record<string, string | Uint8Array> = {}) => formOf({ kind: 'guest', name, title: '', line: '', ...more });
const ids = (rows: unknown) => (rows as { id: string }[]).map((r) => r.id);

async function setup() {
  const ev = (await api('POST', '/api/events', { body: { name: '同步測試尾牙', date: '2027-01-22' } })).json.event as { id: string };
  await admin("update events set activated_at = now(), attendee_limit = 100 where id = $1", [ev.id]);
  await admin(`select app.attendee_insert($1, $2, jsonb_build_object('name', '同仁' || g, 'employee_no', 'S' || g), 'manual', $3, null) from generate_series(1, 3) g`, [orgId, ev.id, owner.id]);
  await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'ticket' } });
  await api('PUT', `/api/events/${ev.id}/assets/logo`, { raw: RED });
  const images = ids((await api('POST', `/api/events/${ev.id}/stage-images`, { form: image('贊助商') })).json.images);
  const intros = ids((await api('POST', `/api/events/${ev.id}/intros`, { form: intro('主持人', { photo: RED }) })).json.intros);
  const started = await api('POST', `/api/events/${ev.id}/rehearsal`, { body: { allHere: true } });
  expect(started.status, started.text).toBe(201);
  imaged.length = 0;
  return { id: ev.id, clone: started.json.rehearsal as string, image: images[0]!, intro: intros[0]! };
}
/** 一場活動的外觀與素材（不含各自的編號） */
const lookOf = async (id: string) => (await admin<{ v: Record<string, unknown> }>(`select jsonb_build_object(
    'theme', e.theme, 'primary', e.primary_color, 'music', e.music,
    'texts', e.settings->'texts', 'layout', e.settings->'layout', 'font', e.settings->'font', 'shade', e.settings->'shade', 'winner', e.settings->'winner', 'claim', e.settings->'claim_note',
    'assets', (select jsonb_object_agg(a.kind, a.hash) from event_assets a where a.event_id = e.id),
    'images', (select jsonb_agg(jsonb_build_array(s.name, s.hash) order by s.position, s.created_at) from stage_images s where s.event_id = e.id),
    'intros', (select jsonb_agg(jsonb_build_array(i.kind, i.name, i.title, i.line, i.hash, i.music) order by i.position, i.created_at) from intros i where i.event_id = e.id)) as v
  from events e where e.id = $1`, [id]))[0]!.v;
/** 彩排的現場紀錄：不能因為同步而改變 */
const records = async (id: string) => (await admin(`select
    (select jsonb_agg(to_jsonb(c) order by c.id) from checkin_events c where c.event_id = $1) as checkins,
    (select jsonb_agg(to_jsonb(d) order by d.id) from draws d where d.event_id = $1) as draws,
    (select jsonb_agg(to_jsonb(p) order by p.id) from prizes p where p.event_id = $1) as prizes,
    (select jsonb_agg(to_jsonb(a) order by a.id) from attendees a where a.event_id = $1) as attendees`, [id]))[0];

describe('彩排開著時自動帶過去（AC-CUS-13）', () => {
  it('文字、位置、字體、主題、背景、全螢幕圖片、出場頁：改了分身就一樣，報到與獎項沒動；房間也收到通知', async () => {
    const ev = await setup();
    const before = await records(ev.clone);
    expect(await lookOf(ev.clone)).toEqual(await lookOf(ev.id));

    for (const body of [{ theme: 'broadcast', primary: '#2244cc' }, { font: 'kai' }, { shade: 80 }, { claim: '請到服務台領獎' }, { texts: { title: '歡迎回家' } }]) {
      const res = await api('PUT', `/api/events/${ev.id}/look`, { body });
      expect(res.status, res.text).toBe(200);
      expect(await lookOf(ev.clone), JSON.stringify(body)).toEqual(await lookOf(ev.id));
    }
    expect(await lookOf(ev.clone)).toMatchObject({ theme: 'broadcast', font: 'kai', texts: { title: '歡迎回家' } });

    await api('PUT', `/api/events/${ev.id}/assets/logo`, { raw: BLUE });
    expect((await lookOf(ev.clone)).assets).toEqual((await lookOf(ev.id)).assets);
    expect((await api('DELETE', `/api/events/${ev.id}/assets/logo`)).status).toBe(200);
    expect((await lookOf(ev.clone)).assets).toBeNull();

    const two = ids((await api('POST', `/api/events/${ev.id}/stage-images`, { form: image('菜單', BLUE) })).json.images);
    await expect.poll(() => imaged.map((i) => i.eventId).sort()).toEqual([ev.id, ev.clone].sort());
    await api('PUT', `/api/events/${ev.id}/stage-images/order`, { body: { ids: [...two].reverse() } });
    await api('PUT', `/api/events/${ev.id}/stage-images/${ev.image}`, { body: { name: '感謝贊助' } });
    expect((await lookOf(ev.clone)).images).toEqual((await lookOf(ev.id)).images);

    const more = await api('POST', `/api/events/${ev.id}/intros`, { form: intro('總經理', { photo: BLUE }) });
    await api('PUT', `/api/events/${ev.id}/intros/${ev.intro}`, { form: intro('主持人', { title: '司儀', photo: 'none' }) });
    await api('PUT', `/api/events/${ev.id}/intros/order`, { body: { ids: ids(more.json.intros).reverse() } });
    expect((await lookOf(ev.clone)).intros).toEqual((await lookOf(ev.id)).intros);

    expect(await records(ev.clone)).toEqual(before);
  });

  it('刪掉正在用的那一張：分身對應的那一張也刪掉，舞台收到的是分身自己的編號', async () => {
    const ev = await setup();
    const [twinImage] = await admin<{ id: string }>('select id from stage_images where event_id = $1', [ev.clone]);
    const [twinIntro] = await admin<{ id: string }>('select id from intros where event_id = $1', [ev.clone]);
    expect(twinImage!.id).not.toBe(ev.image);
    await api('DELETE', `/api/events/${ev.id}/stage-images/${ev.image}`);
    await expect.poll(() => imaged).toEqual(expect.arrayContaining([{ eventId: ev.id, gone: ev.image }, { eventId: ev.clone, gone: twinImage!.id }]));
    await api('DELETE', `/api/events/${ev.id}/intros/${ev.intro}`);
    await expect.poll(() => imaged).toEqual(expect.arrayContaining([{ eventId: ev.id, gone: ev.intro }, { eventId: ev.clone, gone: twinIntro!.id }]));
    expect(await lookOf(ev.clone)).toMatchObject({ images: null, intros: null });
  });

  it('只有正式 → 分身：在分身改不影響正式活動；分身自己加的留著；名單、獎項的修改不帶過去', async () => {
    const ev = await setup();
    const real = await lookOf(ev.id);
    await api('PUT', `/api/events/${ev.clone}/look`, { body: { theme: 'newspaper' } });
    await admin(`insert into stage_images (org_id, event_id, name, content_type, bytes, hash) values ($1, $2, '彩排加的', 'image/png', $3, 'x')`, [orgId, ev.clone, Buffer.from(BLUE)]);
    expect(await lookOf(ev.id)).toEqual(real);
    await api('DELETE', `/api/events/${ev.id}/stage-images/${ev.image}`);
    expect((await lookOf(ev.clone)).images).toEqual([['彩排加的', 'x']]);
    const before = await records(ev.clone);
    await admin("update attendees set name = '改過名' where event_id = $1", [ev.id]);
    await admin("update events set settings = settings || '{\"unrelated\": 1}'::jsonb where id = $1", [ev.id]);
    expect(await records(ev.clone)).toEqual(before);
    expect(await admin("select 1 from events where id = $1 and settings ? 'unrelated'", [ev.clone])).toEqual([]);
  });

  it('審查回歸：只帶真的有改的那一項；彩排自己的遮名、試排的位置、改過的圖名都不被別的修改蓋掉', async () => {
    const ev = await setup();
    const winner = (id: string, mask: boolean) => api('PUT', `/api/events/${id}/look`, { body: { winner: { show: 'name_dept', mask } } });
    expect((await winner(ev.id, true)).status).toBe(200);
    await winner(ev.clone, false);
    await api('PUT', `/api/events/${ev.clone}/look`, { body: { texts: { title: '彩排試的字' } } });
    await admin("update stage_images set name = '彩排改名' where event_id = $1", [ev.clone]);
    masks.length = 0;
    await api('PUT', `/api/events/${ev.id}/look`, { body: { font: 'round' } });
    await api('PUT', `/api/events/${ev.id}/stage-images/order`, { body: { ids: [ev.image] } });
    expect(await lookOf(ev.clone)).toMatchObject({ font: 'round', winner: { mask: false }, texts: { title: '彩排試的字' }, images: [['彩排改名', expect.any(String)]] });
    expect(masks).toEqual([]);
    // 正式活動存了一樣的遮名（沒有改變）：通知分身的是它自己現在的設定
    await winner(ev.id, true);
    await expect.poll(() => masks).toEqual(expect.arrayContaining([{ eventId: ev.id, mask: true }, { eventId: ev.clone, mask: false }]));
    await winner(ev.id, false);
    await winner(ev.id, true);
    expect(await lookOf(ev.clone)).toMatchObject({ winner: { mask: true } });
  });

  it('審查回歸：結束了的彩排不再改、也不再收到通知；座位圖不帶；彩排自己換的背景不會被正式活動的移除刪掉', async () => {
    const ev = await setup();
    expect((await api('PUT', `/api/events/${ev.id}/assets/seatmap`, { raw: BLUE })).status).toBe(200);
    expect(Object.keys((await lookOf(ev.clone)).assets as object)).toEqual(['logo']);
    expect((await api('PUT', `/api/events/${ev.clone}/assets/logo`, { raw: BLUE })).status).toBe(200);
    const own = (await lookOf(ev.clone)).assets;
    await api('DELETE', `/api/events/${ev.id}/assets/logo`);
    expect((await lookOf(ev.clone)).assets).toEqual(own);

    await admin("update events set status = 'ended' where id = $1", [ev.clone]);
    const before = await lookOf(ev.clone);
    imaged.length = 0; masks.length = 0;
    await api('PUT', `/api/events/${ev.id}/look`, { body: { winner: { show: 'name_dept', mask: false }, theme: 'newspaper' } });
    await api('DELETE', `/api/events/${ev.id}/stage-images/${ev.image}`);
    await expect.poll(() => imaged.length).toBeGreaterThan(0);
    expect(await lookOf(ev.clone)).toEqual(before);
    expect([...imaged, ...masks].filter((x) => x.eventId === ev.clone)).toEqual([]);
  });

  it('沒有彩排、彩排結束後照常能改；重新開始彩排又對得上；整場刪掉不會卡住', async () => {
    const ev = await setup();
    expect((await api('DELETE', `/api/events/${ev.id}/rehearsal?expect=${ev.clone}`)).status).toBe(200);
    imaged.length = 0;
    expect((await api('POST', `/api/events/${ev.id}/stage-images`, { form: image('菜單', BLUE) })).status).toBe(200);
    expect(imaged.map((i) => i.eventId)).toEqual([ev.id]);
    const again = (await api('POST', `/api/events/${ev.id}/rehearsal`, { body: { allHere: false } })).json.rehearsal as string;
    await api('PUT', `/api/events/${ev.id}/stage-images/${ev.image}`, { body: { name: '第二次' } });
    expect((await lookOf(again)).images).toEqual((await lookOf(ev.id)).images);
    await admin('delete from events where id = $1', [ev.id]);
    expect(await admin('select id from events where id = any($1)', [[ev.id, again]])).toEqual([]);
  });

  it('複製成新的活動：和原本的各走各的', async () => {
    const ev = await setup();
    const copy = ((await api('POST', `/api/events/${ev.id}/copy`, { body: { name: '明年', date: '2028-01-21' } })).json.event as { id: string }).id;
    await api('PUT', `/api/events/${ev.id}/stage-images/${ev.image}`, { body: { name: '今年改的' } });
    await api('PUT', `/api/events/${ev.id}/look`, { body: { font: 'hand' } });
    expect((await lookOf(copy)).images).toEqual([['贊助商', expect.any(String)]]);
    expect((await lookOf(copy)).font ?? null).toBeNull();
    expect(await admin('select 1 from stage_images where event_id = $1 and source_id is not null', [copy])).toEqual([]);
  });
});
