import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ASSET_MAX_BYTES, ASSET_MAX_SIDE, secretFromString, signRoomToken, STAGE_IMAGE_LIMIT, STAGE_IMAGE_NAME_MAX } from '@fafa/core';
import { isStageImageRef, type StageImage } from '@fafa/protocol';
import { call, holdControl, imaged, room, TEST_DEVICE } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';
import { solidPng } from './png';

// 全螢幕圖片（AC-LIV-01）：後台上傳、改名、排序、刪除；控台與舞台讀清單；公開讀圖；複製、彩排、離線資料包、整場刪除。需要本機 Supabase。
// 切換場景在房間物件裡，由流程測試（e2e/t25-stage-images.spec.ts）負責。

const SECRET = secretFromString('test-room-secret-test-room-secret');
let owner: TestUser;
let orgId: string;
let other: { user: TestUser; orgId: string };
const admin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const api = (method: string, path: string, opts: { body?: unknown; form?: FormData } = {}) => call(method, path, { user: owner, org: orgId, ...opts });

beforeAll(async () => {
  owner = await createUser('images');
  orgId = (await asApp({ userId: owner.id }, async (c) => (await c.query('select app.create_org($1) as id', ['全螢幕圖片公司'])).rows[0] as { id: string })).id;
  const user = await createUser('images-other');
  other = { user, orgId: (await asApp({ userId: user.id }, async (c) => (await c.query('select app.create_org($1) as id', ['別家公司'])).rows[0] as { id: string })).id };
}, 60_000);
beforeEach(() => { imaged.length = 0; room.down = false; });

const RED = solidPng([200, 0, 0]);
const BLUE = solidPng([0, 0, 200]);
/** 補到指定大小的 PNG（檔頭仍是一張小圖）。 */
const sized = (n: number) => { const b = new Uint8Array(n); b.set(RED); return b; };
const formOf = (name: string | null, image: Uint8Array | null) => {
  const form = new FormData();
  if (name !== null) form.set('name', name);
  if (image) form.set('image', new Blob([image]), 'image');
  return form;
};
async function makeEvent(name = '全螢幕圖片測試'): Promise<{ id: string }> {
  return (await api('POST', '/api/events', { body: { name, date: '2027-01-22' } })).json.event as { id: string };
}
const add = (eventId: string, name: string, image: Uint8Array = RED) => api('POST', `/api/events/${eventId}/stage-images`, { form: formOf(name, image) });
const imagesOf = (res: { json: Record<string, unknown> }) => res.json.images as StageImage[];
const names = (res: { json: Record<string, unknown> }) => imagesOf(res).map((i) => i.name);
const stored = (eventId: string) => admin<{ name: string; position: number; content_type: string; hash: string }>('select name, position, content_type, hash from stage_images where event_id = $1 order by position', [eventId]);
async function token(eventId: string, claims: Record<string, unknown> = { r: 'console', u: owner.id, d: TEST_DEVICE }) {
  const x = Math.floor(Date.now() / 1000) + 600;
  return signRoomToken(SECRET, { e: eventId, i: x - 600, x, ...claims } as never);
}
const live = async (eventId: string, path: string, tk?: string, body: unknown = {}) =>
  call('POST', `/api/live/${eventId}/${path}`, { body, headers: { authorization: `Room ${tk ?? (await token(eventId))}` } });

describe('後台：全螢幕圖片', () => {
  it('上傳、改名、排順序、刪除；每一步都通知房間，也都留操作紀錄', async () => {
    const ev = await makeEvent();
    expect((await api('GET', `/api/events/${ev.id}/stage-images`)).json).toEqual({ images: [] });
    const first = await add(ev.id, '  贊助商\n名單 ', RED);
    expect(first.status, first.text).toBe(200);
    const [a] = imagesOf(first);
    // 換行換成空白、前後空白去掉
    expect(a).toEqual({ id: expect.any(String), name: '贊助商 名單', ref: expect.any(String), image: `/api/look/${ev.id}/stage-${a!.ref}` });
    expect(isStageImageRef(a!.ref)).toBe(true);
    expect(a!.ref.startsWith(`${a!.id}-`)).toBe(true);
    await add(ev.id, '菜單', BLUE);
    const three = await add(ev.id, '節目表', RED);
    expect(names(three)).toEqual(['贊助商 名單', '菜單', '節目表']);

    const ids = imagesOf(three).map((i) => i.id);
    const renamed = await api('PUT', `/api/events/${ev.id}/stage-images/${ids[1]}`, { body: { name: '今晚菜單' } });
    expect(renamed.status, renamed.text).toBe(200);
    // 改名不換網址：舞台正在顯示的不受影響
    expect(imagesOf(renamed)[1]).toEqual({ ...imagesOf(three)[1], name: '今晚菜單' });
    const moved = await api('PUT', `/api/events/${ev.id}/stage-images/order`, { body: { ids: [ids[2], ids[0], ids[1]] } });
    expect(names(moved)).toEqual(['節目表', '贊助商 名單', '今晚菜單']);
    const gone = await api('DELETE', `/api/events/${ev.id}/stage-images/${ids[0]}`);
    expect(names(gone)).toEqual(['節目表', '今晚菜單']);
    // 刪掉一張之後再加：排在最後面
    expect(names(await add(ev.id, '合照牆'))).toEqual(['節目表', '今晚菜單', '合照牆']);

    // 刪除要告訴房間是哪一張（舞台正在顯示它就回到待機）
    expect(imaged).toEqual([
      ...Array.from({ length: 5 }, () => ({ eventId: ev.id })), { eventId: ev.id, gone: ids[0] }, { eventId: ev.id },
    ]);
    const log = await admin<{ action: string; detail: Record<string, unknown> }>("select action, detail from audit_log where event_id = $1 and action like 'stage_image.%' order by id", [ev.id]);
    expect(log.map((r) => r.action)).toEqual(['stage_image.add', 'stage_image.add', 'stage_image.add', 'stage_image.rename', 'stage_image.order', 'stage_image.delete', 'stage_image.add']);
    expect(log[5]!.detail).toEqual({ image: ids[0] });
    const labels = ((await api('GET', `/api/audit?event=${ev.id}`)).json.entries as { label: string }[]).map((e) => e.label);
    expect(labels).toEqual(expect.arrayContaining(['新增全螢幕圖片', '修改全螢幕圖片名稱', '調整全螢幕圖片順序', '刪除全螢幕圖片']));
  });

  it('房間沒有回應時照樣存得進去、刪得掉', async () => {
    const ev = await makeEvent();
    room.down = true;
    const res = await add(ev.id, '菜單');
    expect(res.status).toBe(200);
    expect((await api('DELETE', `/api/events/${ev.id}/stage-images/${imagesOf(res)[0]!.id}`)).json).toEqual({ images: [] });
  });

  it(`最多 ${STAGE_IMAGE_LIMIT} 張：第 11 張不收，同時送也不會超過`, async () => {
    const ev = await makeEvent();
    for (let i = 1; i < STAGE_IMAGE_LIMIT; i++) expect((await add(ev.id, `圖 ${i}`)).status).toBe(200);
    // 剩一個位置，三個人同時上傳：只有一張進得去
    const race = await Promise.all(['甲', '乙', '丙'].map((n) => add(ev.id, n)));
    expect(race.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    const over = await add(ev.id, '第十一張');
    expect(over.status).toBe(409);
    expect(over.json).toMatchObject({ code: 'too_many_stage_images', error: '一場活動最多 10 張全螢幕圖片，請先刪除不用的。' });
    expect(await stored(ev.id)).toHaveLength(STAGE_IMAGE_LIMIT);
  });

  it('只收 PNG、JPEG、WebP；壞檔、空檔、太大、尺寸太大、名稱不合格都不收', async () => {
    const ev = await makeEvent();
    const text = (s: string) => new TextEncoder().encode(s);
    const wide = (side: number) => { const b = new Uint8Array(RED); new DataView(b.buffer).setUint32(16, side); return b; };
    for (const [why, image, status, code] of [
      ['SVG', text('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), 400, 'bad_asset'],
      ['網頁', text('<!doctype html><script>alert(1)</script>'), 400, 'bad_asset'],
      ['只有檔頭的 JPEG', new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1]), 400, 'bad_asset'],
      ['空檔', new Uint8Array(0), 400, 'bad_asset'],
      ['沒有圖片', null, 400, 'bad_asset'],
      ['多 1 個位元組', sized(ASSET_MAX_BYTES.bg + 1), 413, 'too_large'],
      ['大很多', sized(ASSET_MAX_BYTES.bg + 100 * 1024), 413, 'too_large'],
      ['尺寸太大', wide(ASSET_MAX_SIDE.bg + 1), 400, 'bad_asset'],
    ] as const) {
      const res = await api('POST', `/api/events/${ev.id}/stage-images`, { form: formOf('圖', image) });
      expect([res.status, res.json.code], why).toEqual([status, code]);
    }
    for (const name of [null, '', '   ', '長'.repeat(STAGE_IMAGE_NAME_MAX + 1), '證號 A123456789']) {
      const res = await api('POST', `/api/events/${ev.id}/stage-images`, { form: formOf(name, RED) });
      expect([res.status, res.json.code], String(name)).toEqual([400, 'bad_stage_image_name']);
    }
    // 不是表單
    expect((await api('POST', `/api/events/${ev.id}/stage-images`, { body: { name: '圖' } })).status).toBe(400);
    expect(await stored(ev.id)).toEqual([]);
    expect(imaged).toEqual([]);
    // 剛好到上限的可以：大小與名稱
    const ok = await add(ev.id, '長'.repeat(STAGE_IMAGE_NAME_MAX), sized(ASSET_MAX_BYTES.bg));
    expect(ok.status, ok.text).toBe(200);
    const id = imagesOf(ok)[0]!.id;
    for (const name of ['', '長'.repeat(STAGE_IMAGE_NAME_MAX + 1), null, 3]) {
      expect((await api('PUT', `/api/events/${ev.id}/stage-images/${id}`, { body: { name } })).json.code, String(name)).toBe('bad_stage_image_name');
    }
  });

  it('排順序要剛好是現在的每一張：少一張、重複、別場活動的都不收；找不到的圖改不了也刪不掉', async () => {
    const ev = await makeEvent();
    const elsewhere = await makeEvent();
    await add(ev.id, '一');
    const [a, b] = imagesOf(await add(ev.id, '二')).map((i) => i.id) as [string, string];
    const [far] = imagesOf(await add(elsewhere.id, '別場')).map((i) => i.id) as [string];
    for (const ids of [[a], [a, a], [a, far], [a, b, far], [], 'x', ['不是編號']]) {
      expect((await api('PUT', `/api/events/${ev.id}/stage-images/order`, { body: { ids } })).json.code, JSON.stringify(ids)).toBe('stage_image_not_found');
    }
    for (const id of [far, crypto.randomUUID(), 'nope']) {
      expect((await api('PUT', `/api/events/${ev.id}/stage-images/${id}`, { body: { name: '改' } })).status, id).toBe(404);
      expect((await api('DELETE', `/api/events/${ev.id}/stage-images/${id}`)).status, id).toBe(404);
    }
    expect((await stored(ev.id)).map((r) => r.name)).toEqual(['一', '二']);
    expect((await stored(elsewhere.id)).map((r) => r.name)).toEqual(['別場']);
  });

  it('活動結束或唯讀之後不能改，但清單與圖片還讀得到', async () => {
    for (const status of ['ended', 'readonly']) {
      const ev = await makeEvent();
      const [i] = imagesOf(await add(ev.id, '菜單'));
      await admin('update events set status = $2 where id = $1', [ev.id, status]);
      const base = `/api/events/${ev.id}/stage-images`;
      for (const res of [await add(ev.id, '新的'), await api('PUT', `${base}/${i!.id}`, { body: { name: '改' } }), await api('PUT', `${base}/order`, { body: { ids: [i!.id] } }), await api('DELETE', `${base}/${i!.id}`)]) {
        expect([res.status, res.json.code], status).toEqual([409, 'event_closed']);
      }
      expect(names(await api('GET', base))).toEqual(['菜單']);
      expect((await call('GET', i!.image)).status).toBe(200);
    }
  });

  it('別家公司的人讀不到、改不了；直接叫資料庫函式、直接碰資料表也不行', async () => {
    const ev = await makeEvent();
    const [i] = imagesOf(await add(ev.id, '機密菜單'));
    const base = `/api/events/${ev.id}/stage-images`;
    for (const org of [other.orgId, orgId]) {
      const as = { user: other.user, org };
      for (const res of [
        await call('GET', base, as), await call('POST', base, { ...as, form: formOf('乙', BLUE) }), await call('PUT', `${base}/order`, { ...as, body: { ids: [i!.id] } }),
        await call('PUT', `${base}/${i!.id}`, { ...as, body: { name: '乙' } }), await call('DELETE', `${base}/${i!.id}`, as),
      ]) {
        expect([403, 404]).toContain(res.status);
        expect(res.text).not.toContain('機密菜單');
      }
    }
    const png = Buffer.from(BLUE);
    for (const ctx of [{ userId: other.user.id, orgId }, { userId: other.user.id, orgId: other.orgId }]) {
      for (const [sql, params] of [
        ['select app.stage_image_list($1)', []], ['select app.stage_image_add($1, $2, $3, $4)', ['乙', 'image/png', png]],
        ['select app.stage_image_rename($1, $2, $3)', [i!.id, '乙']], ['select app.stage_image_order($1, $2::uuid[])', [[i!.id]]], ['select app.stage_image_delete($1, $2)', [i!.id]],
      ] as [string, unknown[]][]) await expect(asApp(ctx, (c) => c.query(sql, [ev.id, ...params])), sql).rejects.toThrow('fafa:event_not_found');
    }
    const mine = { userId: owner.id, orgId };
    for (const sql of ['select * from stage_images', 'delete from stage_images', "update stage_images set name = 'x'", `select app.stage_images_json('${ev.id}')`]) {
      await expect(asApp(mine, (c) => c.query(sql)), sql).rejects.toThrow(/permission denied/);
    }
    // 就算繞過 API：不是圖片、類型不符、太大，資料表自己擋
    const raw = (type: string, bytes: Uint8Array) => asApp(mine, (c) => c.query('select app.stage_image_add($1, $2, $3, $4)', [ev.id, '圖', type, Buffer.from(bytes)]));
    await expect(raw('image/png', new TextEncoder().encode('<svg></svg>'))).rejects.toThrow(/stage_images_is_image/);
    await expect(raw('image/jpeg', RED)).rejects.toThrow(/stage_images_is_image/);
    await expect(raw('image/svg+xml', RED)).rejects.toThrow(/check constraint/);
    await expect(raw('image/png', sized(ASSET_MAX_BYTES.bg + 1))).rejects.toThrow(/stage_images_size/);
    // 活動和組織對不上的列寫不進去
    await expect(admin(`insert into stage_images (org_id, event_id, name, content_type, bytes, hash) values ($1, $2, '圖', 'image/png', '\\x89504e470d0a1a0a00'::bytea, 'x')`, [other.orgId, ev.id])).rejects.toThrow(/foreign key/);
    expect((await stored(ev.id)).map((r) => r.name)).toEqual(['機密菜單']);
  });
});

describe('現場讀全螢幕圖片', () => {
  it('圖片用網址就能讀；可能有人像，瀏覽器最多留 1 小時（和座位圖一樣）；指紋不對、別場活動、刪掉之後都讀不到', async () => {
    const ev = await makeEvent();
    const elsewhere = await makeEvent();
    const [i] = imagesOf(await add(ev.id, '菜單', BLUE));
    const got = await call('GET', i!.image);
    expect(got.status).toBe(200);
    expect(Buffer.compare(Buffer.from(got.bytes), Buffer.from(BLUE))).toBe(0);
    expect(got.headers.get('content-type')).toBe('image/png');
    expect(got.headers.get('cache-control')).toBe('public, max-age=3600');
    expect((await call('GET', i!.image.replace(/[0-9a-f]{16}$/, '0000000000000000'))).status).toBe(404);
    expect((await call('GET', i!.image.replace(ev.id, elsewhere.id))).status).toBe(404);
    // 主視覺的公開資料不列出全螢幕圖片（名稱只給控台與舞台）
    expect((await call('GET', `/api/look/${ev.id}`)).text).not.toContain('菜單');
    await api('DELETE', `/api/events/${ev.id}/stage-images/${i!.id}`);
    expect((await call('GET', i!.image)).status, '剛剛才讀過，刪掉後也讀不到').toBe(404);
  });

  it('清單：控台、登入的舞台、有效配對的舞台讀得到；解除配對、別場活動、別家公司、參加者、沒憑證都不行', async () => {
    const ev = await makeEvent();
    const elsewhere = await makeEvent();
    const all = imagesOf(await add(ev.id, '菜單'));
    const read = (tk: string) => live(ev.id, 'stage/images', tk);
    const console = await read(await token(ev.id));
    expect(console.json).toEqual({ images: all, intros: [], music: { mode: 'auto', spots: {} }, seats: null });
    expect(console.headers.get('cache-control')).toContain('no-store');
    expect((await read(await token(ev.id, { r: 'stage', u: owner.id }))).json).toEqual({ images: all, intros: [], music: { mode: 'auto', spots: {} }, seats: null });

    // 用配對碼接上的舞台
    const secret = 'stage-secret-0001-abcdefghijklmnopqrstuvwxyz';
    await holdControl(ev.id);
    const pair = await call('POST', '/api/stage/pair', { body: { event: ev.id, secret } });
    const paired = await token(ev.id, { r: 'stage', p: pair.json.id });
    expect((await read(paired)).status, '還沒在控台輸入配對碼').toBe(401);
    expect((await live(ev.id, 'stage/pair', undefined, { code: pair.json.code })).status).toBe(200);
    expect((await read(paired)).json).toEqual({ images: all, intros: [], music: { mode: 'auto', spots: {} }, seats: null });
    await live(ev.id, 'stage/unpair', undefined, { id: pair.json.id });
    expect((await read(paired)).status, '解除配對之後').toBe(401);

    for (const [why, tk] of [
      ['別場活動', await token(elsewhere.id)], ['別家公司', await token(ev.id, { r: 'console', u: other.user.id, d: TEST_DEVICE })],
      ['參加者', await token(ev.id, { r: 'attendee', a: crypto.randomUUID(), s: 0 })], ['同時帶成員與配對', await token(ev.id, { r: 'stage', u: owner.id, p: pair.json.id })],
    ] as const) {
      const res = await read(tk);
      expect(res.status, why).toBe(401);
      expect(res.text, why).not.toContain('菜單');
    }
    expect((await call('POST', `/api/live/${ev.id}/stage/images`)).status).toBe(401);
    // 舞台的憑證只能看：不能拿來改
    expect((await call('DELETE', `/api/events/${ev.id}/stage-images/${all[0]!.id}`, { headers: { authorization: `Room ${paired}` } })).status).toBe(401);
    // 資料庫函式自己也擋
    expect(await asApp({}, async (c) => (await c.query('select app.live_stage_images($1, $2, null) as v', [ev.id, other.user.id])).rows)).toEqual([{ v: null }]);
  });

  it('房間切換前問的「這張還在不在」：編號、指紋、活動都要對', async () => {
    const ev = await makeEvent();
    const elsewhere = await makeEvent();
    const [i] = imagesOf(await add(ev.id, '菜單'));
    const hash = i!.ref.slice(37);
    const there = async (event: string, id: string, h: string) => (await asApp({}, async (c) => (await c.query('select app.stage_image_exists($1, $2, $3) as v', [event, id, h])).rows[0] as { v: boolean })).v;
    expect(await there(ev.id, i!.id, hash)).toBe(true);
    expect(await there(elsewhere.id, i!.id, hash)).toBe(false);
    expect(await there(ev.id, crypto.randomUUID(), hash)).toBe(false);
    expect(await there(ev.id, i!.id, '0000000000000000')).toBe(false);
    await api('DELETE', `/api/events/${ev.id}/stage-images/${i!.id}`);
    expect(await there(ev.id, i!.id, hash)).toBe(false);
  });

  it('離線資料包帶著清單（照順序）；沒有圖片就是空的；不是主控拿不到', async () => {
    const ev = await makeEvent();
    await live(ev.id, 'control/take');
    expect((await live(ev.id, 'offline/pack')).json.images).toEqual([]);
    await add(ev.id, '菜單');
    const all = imagesOf(await add(ev.id, '節目表', BLUE));
    const pack = await live(ev.id, 'offline/pack');
    expect(pack.status, pack.text).toBe(200);
    expect(pack.json.images).toEqual(all);
    const viewer = await live(ev.id, 'offline/pack', await token(ev.id, { r: 'console', u: owner.id, d: 'another-device-0000001' }));
    expect(viewer.status).toBe(409);
    expect(viewer.text).not.toContain('菜單');
  });
});

describe('跟著活動走', () => {
  it('複製活動與彩排分身都帶走（名稱、順序、圖片），各自獨立；分身結束時一起刪掉', async () => {
    const ev = await makeEvent();
    await add(ev.id, '菜單', RED);
    const ids = imagesOf(await add(ev.id, '節目表', BLUE)).map((i) => i.id);
    await api('PUT', `/api/events/${ev.id}/stage-images/order`, { body: { ids: [...ids].reverse() } });
    const before = await stored(ev.id);
    expect(before.map((r) => r.name)).toEqual(['節目表', '菜單']);

    const copy = (await api('POST', `/api/events/${ev.id}/copy`, { body: { name: '明年', date: '2028-01-20' } })).json.event as { id: string };
    const clone = (await api('POST', `/api/events/${ev.id}/rehearsal`, { body: { allHere: false } })).json.rehearsal as string;
    for (const to of [copy.id, clone]) {
      expect(await stored(to)).toEqual(before);
      const list = imagesOf(await api('GET', `/api/events/${to}/stage-images`));
      expect(list.some((i) => ids.includes(i.id)), '編號是新的').toBe(false);
      expect((await call('GET', list[0]!.image)).status).toBe(200);
      // 改新的不影響舊的
      await api('DELETE', `/api/events/${to}/stage-images/${list[0]!.id}`);
      expect(await stored(ev.id)).toEqual(before);
    }
    expect((await api('DELETE', `/api/events/${ev.id}/rehearsal?expect=${clone}`)).json).toMatchObject({ ended: true });
    expect(await stored(clone)).toEqual([]);
    expect(await stored(ev.id)).toEqual(before);
  });

  it('資料分類表登記成跟著活動刪；整場活動刪除時圖片一起刪，網址也讀不到', async () => {
    expect(await admin("select has_personal_data, purge from data_registry where table_name = 'stage_images'")).toEqual([{ has_personal_data: false, purge: 'with_event' }]);
    const ev = await makeEvent('整場刪除');
    const [i] = imagesOf(await add(ev.id, '菜單'));
    const res = await api('POST', `/api/events/${ev.id}/delete`, { body: { confirmName: '整場刪除', whole: true } });
    expect(res.status, res.text).toBe(200);
    expect(await admin('select 1 from events where id = $1', [ev.id])).toEqual([]);
    expect(await stored(ev.id)).toEqual([]);
    expect((await call('GET', i!.image)).status).toBe(404);
  });
});
