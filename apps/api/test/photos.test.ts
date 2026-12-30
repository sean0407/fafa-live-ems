import { signRoomToken, secretFromString } from '@fafa/core';
import { beforeAll, describe, expect, it } from 'vitest';
import { call, holdControl, photoed, TEST_DEVICE } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// 照片牆（AC-GAM-14、15）的資料庫規則與入口：誰能傳、張數、先看過再上牆、拿掉、停止上傳、別家公司、清除個資。需要本機 Supabase。

const SECRET = secretFromString('test-room-secret-test-room-secret');
let owner: TestUser, orgId: string, stranger: TestUser;
const org = async (user: TestUser, name: string) => (await asApp({ userId: user.id }, async (c) => (await c.query('select app.create_org($1) as id', [name])).rows[0] as { id: string })).id;
const api = (method: string, path: string, body?: unknown) => call(method, path, { user: owner, org: orgId, body });
const admin = async <T = Record<string, unknown>>(text: string, args: unknown[] = []) => (await asAdmin((c) => c.query(text, args))).rows as T[];
beforeAll(async () => {
  owner = await createUser('photos'); orgId = await org(owner, '照片公司');
  stranger = await createUser('photos-other'); await org(stranger, '別家照片公司');
}, 60_000);

/** 一張合格的照片；n 不同內容就不同 */
const jpeg = (n: number, w = 640) => new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 1, 224, w >> 8, w & 255, 1, 1, 0x11, 0, 0xff, 0xda, 0, 2, n, n >> 8, 0xff, 0xd9]);
type Ev = { id: string; ids: string[] };
type Mine = { open: boolean; per: number; used: number; blocked: boolean; photos: { id: string; hash: string; wait: boolean }[] };
async function makeEvent(names: string[], here = names.length): Promise<Ev> {
  const ev = (await api('POST', '/api/events', { name: '照片測試', date: '2027-01-22' })).json.event as { id: string };
  const ids: string[] = [];
  for (const n of names) {
    await api('POST', `/api/events/${ev.id}/attendees`, { name: n, table: '3' });
    ids.push((await admin<{ id: string }>('select id from attendees where event_id = $1 and name = $2', [ev.id, n]))[0]!.id);
  }
  await admin("update events set status = 'checkin_open' where id = $1", [ev.id]);
  for (const a of ids.slice(0, here)) await admin("insert into checkin_events (id, org_id, event_id, attendee_id, kind, method, source, occurred_at) values (gen_random_uuid(), $1, $2, $3, 'checkin', 'walk_in', 'online', now())", [orgId, ev.id, a]);
  await api('PUT', `/api/events/${ev.id}/party`, { on: true });
  await holdControl(ev.id);
  return { id: ev.id, ids };
}
const token = async (t: object) => { const x = Math.floor(Date.now() / 1000) + 600; return { authorization: `Room ${await signRoomToken(SECRET, { x, i: x - 600, ...t } as Parameters<typeof signRoomToken>[1])}` }; };
const guest = async (ev: Ev, i: number, v?: number) => token({ e: ev.id, r: 'attendee', a: ev.ids[i], s: 0, v: v ?? (await admin<{ v: number }>('select code_version as v from attendees where id = $1', [ev.ids[i]]))[0]!.v });
const desk = async (ev: { id: string }, path: string, body: object = {}, user = owner) => call('POST', `/api/live/${ev.id}/photos/${path}`, { body, headers: await token({ e: ev.id, r: 'console', u: user.id, d: TEST_DEVICE }) });
const set = (ev: { id: string }, o: object = {}, epoch = 0) => desk(ev, 'set', { epoch, setup: { shape: 'heart', words: '', per: 5, review: false, open: true, ...o } });
const send = async (ev: Ev, i: number, raw: Uint8Array) => call('PUT', '/api/a/photos', { raw, headers: await guest(ev, i) });
const mine = async (ev: Ev, i: number) => (await call('POST', '/api/a/photos', { headers: await guest(ev, i) })).json as unknown as Mine;
const wall = async (ev: { id: string }) => (await asApp({}, async (c) => (await c.query('select app.photo_wall($1) as v', [ev.id])).rows[0] as { v: { open: boolean; wait: number; list: [string, string][] } | null })).v;

describe('照片牆', () => {
  it('AC-GAM-15 沒開始收、沒報到都不能傳；傳了馬上在牆上；再送同一張不會變兩張；超過張數擋下，刪掉自己的可以再傳', async () => {
    const ev = await makeEvent(['林志強', '還沒到的人'], 1);
    expect(await wall(ev)).toBeNull();
    expect(await mine(ev, 0)).toEqual({ open: false, per: 5, used: 0, blocked: false, photos: [] });
    expect(await send(ev, 0, jpeg(1))).toMatchObject({ status: 409, json: { code: 'photo_closed' } });
    expect((await set(ev, { per: 2 })).status).toBe(200);
    expect(photoed).toContain(ev.id);
    expect(await send(ev, 1, jpeg(1))).toMatchObject({ status: 409, json: { code: 'photo_checkin' } });
    const one = await send(ev, 0, jpeg(1));
    expect(one.status, one.text).toBe(200);
    expect((await send(ev, 0, jpeg(1))).json).toMatchObject({ used: 1 });
    expect((await send(ev, 0, jpeg(2))).json).toMatchObject({ used: 2 });
    expect(await send(ev, 0, jpeg(3))).toMatchObject({ status: 409, json: { code: 'photo_limit' } });
    const [newest] = (await mine(ev, 0)).photos;
    expect((await wall(ev))!.list).toHaveLength(2);
    const url = `/api/look/${ev.id}/photo-${newest!.id}-${newest!.hash}`;
    const got = await call('GET', url);
    expect([got.status, got.headers.get('content-type'), got.headers.get('cache-control')]).toEqual([200, 'image/jpeg', 'private, max-age=3600']);
    expect([...got.bytes]).toEqual([...jpeg(2)]);
    expect((await call('GET', url.replace(newest!.hash, '0'.repeat(16)))).status).toBe(404);
    expect((await call('POST', '/api/a/photos/drop', { headers: await guest(ev, 0), body: { id: newest!.id } })).json).toMatchObject({ used: 1 });
    expect((await wall(ev))!.list).toHaveLength(1);
    expect((await send(ev, 0, jpeg(3))).status).toBe(200);
  });
  it('AC-GAM-15 不是照片、太大、展開太大都不收', async () => {
    const ev = await makeEvent(['林志強']);
    await set(ev);
    expect(await send(ev, 0, new TextEncoder().encode('<svg/>'))).toMatchObject({ status: 400, json: { code: 'photo_type' } });
    expect((await send(ev, 0, new Uint8Array(81_921))).status).toBe(413);
    expect(await send(ev, 0, jpeg(1, 5000))).toMatchObject({ status: 413, json: { code: 'photo_size' } });
    expect((await mine(ev, 0)).used).toBe(0);
  });
  it('AC-GAM-15 先看過再上牆：沒通過的不會給舞台；拿掉的不會回來、也不能刪掉重傳；停止上傳的人傳過的一起拿掉', async () => {
    const ev = await makeEvent(['林志強', '陳美惠']);
    await set(ev, { review: true, per: 1 });
    await send(ev, 0, jpeg(1)); await send(ev, 1, jpeg(2));
    expect(await wall(ev)).toMatchObject({ wait: 2, list: [] });
    // 「全部放上牆」只算操作的人看到的那幾張
    await desk(ev, 'act', { act: 'ok', ids: [crypto.randomUUID()] });
    expect(await wall(ev)).toMatchObject({ wait: 2, list: [] });
    expect((await desk(ev, 'act', { act: 'ok', ids: [] })).status).toBe(400);
    const board = (await desk(ev, 'board')).json as { photos: { id: string; hash: string; who: string; name: string; wait: boolean }[] };
    expect(board.photos.map((p) => [p.name, p.wait])).toEqual([['陳美惠', true], ['林志強', true]]);
    const [b, a] = board.photos;
    expect((await desk(ev, 'act', { act: 'ok', ids: [a!.id] })).status).toBe(200);
    expect(await wall(ev)).toMatchObject({ wait: 1, list: [[a!.id, a!.hash]] });
    await desk(ev, 'act', { act: 'off', ids: [a!.id] });
    expect((await wall(ev))!.list).toEqual([]);
    expect((await call('GET', `/api/look/${ev.id}/photo-${a!.id}-${a!.hash}`)).status).toBe(404);
    expect(await admin('select status, bytes from wall_photos where id = $1', [a!.id])).toEqual([{ status: 'off', bytes: null }]);
    expect((await call('POST', '/api/a/photos/drop', { headers: await guest(ev, 0), body: { id: a!.id } })).json).toMatchObject({ used: 1, photos: [] });
    expect(await send(ev, 0, jpeg(1))).toMatchObject({ status: 409, json: { code: 'photo_removed' } });
    expect(await send(ev, 0, jpeg(9))).toMatchObject({ status: 409, json: { code: 'photo_limit' } });
    await desk(ev, 'act', { act: 'ok', ids: board.photos.map((p) => p.id) });
    expect((await wall(ev))!.list).toEqual([[b!.id, b!.hash]]);
    await desk(ev, 'act', { act: 'block', ids: [b!.who] });
    expect((await wall(ev))!.list).toEqual([]);
    expect(await send(ev, 1, jpeg(3))).toMatchObject({ status: 409, json: { code: 'photo_blocked' } });
    expect((await desk(ev, 'board')).json).toMatchObject({ photos: [], blocked: [{ who: b!.who, name: '陳美惠' }] });
    await desk(ev, 'act', { act: 'unblock', ids: [b!.who] });
    expect(await mine(ev, 1)).toMatchObject({ blocked: false });
    expect((await admin<{ action: string }>("select action from audit_log where event_id = $1 and action like 'photo.%' order by id", [ev.id])).map((x) => x.action).sort()).toEqual(['photo.block', 'photo.off', 'photo.open', 'photo.unblock']);
  });
  it('AC-GAM-15 整場最多 500 張；活動結束、關掉團康遊戲就不收', async () => {
    const ev = await makeEvent(['林志強']);
    await set(ev, { per: 10 });
    await admin(`insert into wall_photos (org_id, event_id, attendee_id, status, bytes, hash)
      select $1, $2, a.id, 'on', '\\xffd8ff00'::bytea, lpad(to_hex(n), 16, '0') from generate_series(1, 500) n, lateral (select id from attendees where event_id = $2 limit 1) a`, [orgId, ev.id]);
    await admin("update photo_walls set per = 10 where event_id = $1", [ev.id]);
    expect((await wall(ev))!.list).toHaveLength(500);
    // 這個人已經滿了；換一個人來才看得到「整面滿了」
    await api('POST', `/api/events/${ev.id}/attendees`, { name: '晚到的人', table: '4' });
    const late = (await admin<{ id: string }>("select id from attendees where event_id = $1 and name = '晚到的人'", [ev.id]))[0]!.id;
    await admin("insert into checkin_events (id, org_id, event_id, attendee_id, kind, method, source, occurred_at) values (gen_random_uuid(), $1, $2, $3, 'checkin', 'walk_in', 'online', now())", [orgId, ev.id, late]);
    const two = { ...ev, ids: [...ev.ids, late] };
    expect(await send(two, 1, jpeg(1))).toMatchObject({ status: 409, json: { code: 'photo_full' } });
    await admin("delete from wall_photos where event_id = $1", [ev.id]);
    expect((await api('PUT', `/api/events/${ev.id}/party`, { on: false })).status).toBe(200);
    expect((await wall(ev))!.open).toBe(false);
    expect(await send(two, 1, jpeg(1))).toMatchObject({ json: { code: 'photo_closed' } });
    expect(await set(ev)).toMatchObject({ status: 409, json: { code: 'party_off' } });
    await api('PUT', `/api/events/${ev.id}/party`, { on: true });
    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    expect(await send(two, 1, jpeg(1))).toMatchObject({ json: { code: 'photo_closed' } });
  });
  it('AC-GAM-15 別家公司、舞台、沒有憑證、舊的個人碼、別人的照片都碰不到；主控權過期不能改設定', async () => {
    const ev = await makeEvent(['林志強', '陳美惠']);
    const far = await makeEvent(['別場的人']);
    await set(ev); await set(far);
    await send(ev, 0, jpeg(1)); await send(far, 0, jpeg(2));
    const his = (await mine(ev, 0)).photos[0]!, away = (await mine(far, 0)).photos[0]!;
    expect((await desk(ev, 'board', {}, stranger)).status).toBe(401);
    expect((await desk(ev, 'act', { act: 'off', ids: [his.id] }, stranger)).status).toBe(401);
    await desk(ev, 'act', { act: 'off', ids: [away.id] });
    expect((await wall(far))!.list).toHaveLength(1);
    expect(await desk(ev, 'act', { act: 'block', ids: [far.ids[0]] })).toMatchObject({ status: 404, json: { code: 'photo_gone' } });
    await call('POST', '/api/a/photos/drop', { headers: await guest(ev, 1), body: { id: his.id } });
    expect((await wall(ev))!.list).toHaveLength(1);
    expect((await call('GET', `/api/look/${far.id}/photo-${his.id}-${his.hash}`)).status).toBe(404);
    for (const p of ['board', 'set', 'act']) {
      expect((await call('POST', `/api/live/${ev.id}/photos/${p}`, { body: {} })).status, p).toBe(401);
      expect((await call('POST', `/api/live/${ev.id}/photos/${p}`, { body: {}, headers: await guest(ev, 0) })).status, p).toBeGreaterThanOrEqual(400);
      expect((await call('POST', `/api/live/${ev.id}/photos/${p}`, { body: {}, headers: await token({ e: ev.id, r: 'stage', u: owner.id }) })).status, p).toBeGreaterThanOrEqual(400);
    }
    for (const [m, p] of [['POST', ''], ['PUT', ''], ['POST', '/drop']] as const) {
      expect((await call(m, `/api/a/photos${p}`, { body: { id: his.id } })).status).toBe(401);
      expect((await call(m, `/api/a/photos${p}`, { ...(m === 'PUT' ? { raw: jpeg(5) } : { body: { id: his.id } }), headers: await guest(ev, 0, 99) })).status).toBe(401);
    }
    expect((await set(ev, {}, 7)).status).toBe(409);
    await expect(asApp({}, (c) => c.query('select * from wall_photos'))).rejects.toThrow();
  });
  it('同時上傳、改設定、拿掉照片：不會互相卡住，張數也不會超過', async () => {
    const ev = await makeEvent(['林志強', '陳美惠', '王大明']);
    await set(ev, { per: 3 });
    const all = await Promise.all(Array.from({ length: 30 }, (_, i) => i % 5 === 4 ? set(ev, { per: 3, review: i % 2 === 0 }) : i % 5 === 3 ? desk(ev, 'act', { act: 'unblock', ids: [ev.ids[0]!] }) : send(ev, i % 3, jpeg(100 + i))));
    expect(all.filter((r) => r.status >= 500).map((r) => r.text)).toEqual([]);
    expect((await admin<{ n: number }>('select max(n)::int as n from (select count(*) as n from wall_photos where event_id = $1 group by attendee_id) x', [ev.id]))[0]!.n).toBeLessThanOrEqual(3);
  }, 30_000);
  it('控台發現大螢幕對不上：請房間重讀一次；一般重讀不會', async () => {
    const ev = await makeEvent(['林志強']);
    await set(ev);
    const before = photoed.length;
    await desk(ev, 'board');
    expect(photoed).toHaveLength(before);
    expect((await desk(ev, 'board', { again: true })).status).toBe(200);
    expect(photoed.slice(before)).toEqual([ev.id]);
  });
  it('AC-GAM-11 清除個資時照片與設定一起刪', async () => {
    const ev = await makeEvent(['林志強', '陳美惠']);
    await set(ev); await send(ev, 0, jpeg(1)); await send(ev, 1, jpeg(2));
    await admin("update events set purged_at = now() where id = $1", [ev.id]);
    expect(await admin('select (select count(*) from wall_photos where event_id = $1)::int as p, (select count(*) from photo_walls where event_id = $1)::int as w', [ev.id])).toEqual([{ p: 0, w: 0 }]);
  });
});
