import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { FONT_FILE_MAX_BYTES, FONT_PART_BYTES, secretFromString, signRoomToken } from '@fafa/core';
import { call, holdControl, TEST_DEVICE } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// 公司字型（AC-CUS-04、05）：上傳、誰讀得到、換掉、移除、彩排、複製、清除個資。需要本機 Supabase。

const SECRET = secretFromString('test-room-secret-test-room-secret');
const WOFF2 = new Uint8Array(readFileSync(new URL('../public/fonts/fafa-sample-poster-1.woff2', import.meta.url)));
const OTHER = new Uint8Array(readFileSync(new URL('../public/fonts/fafa-sample-kai-1.woff2', import.meta.url)));
/** 指定大小的 TTF：目錄合格，後面填會變的內容 */
function ttf(size: number): Uint8Array {
  const tables = ['cmap', 'glyf', 'head', 'hhea', 'hmtx', 'maxp'], b = new Uint8Array(size), v = new DataView(b.buffer);
  for (let i = 108; i < size; i++) b[i] = (i * 31 + (i >> 13)) & 255;
  v.setUint32(0, 0x00010000); v.setUint16(4, tables.length);
  tables.forEach((t, i) => { for (let k = 0; k < 4; k++) b[12 + i * 16 + k] = t.charCodeAt(k); v.setUint32(12 + i * 16 + 8, 108); v.setUint32(12 + i * 16 + 12, 4); });
  return b;
}

let owner: TestUser, other: TestUser;
let orgId: string, otherOrg: string;
const admin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const api = (method: string, path: string, opts: { body?: unknown; raw?: Uint8Array; headers?: Record<string, string> } = {}) => call(method, path, { user: owner, org: orgId, ...opts });
const orgOf = async (u: TestUser, name: string) => (await asApp({ userId: u.id }, async (c) => (await c.query('select app.create_org($1) as id', [name])).rows[0] as { id: string })).id;
beforeAll(async () => {
  owner = await createUser('font-owner'); other = await createUser('font-other');
  orgId = await orgOf(owner, '字型公司'); otherOrg = await orgOf(other, '別家公司');
}, 60_000);

const make = async () => ((await api('POST', '/api/events', { body: { name: '公司字型測試', date: '2027-01-22' } })).json.event as { id: string }).id;
const put = (id: string, raw: Uint8Array = WOFF2, headers: Record<string, string> = {}) => api('PUT', `/api/events/${id}/font`, { raw, headers: { 'x-font-licensed': 'yes', 'x-font-name': encodeURIComponent('公司標準字.woff2'), ...headers } });
type L = { font: string | null; fontHash: string | null; fontName: string | null };
const look = (res: { json: Record<string, unknown> }) => res.json.look as L;
const publicOf = async (id: string) => look(await call('GET', `/api/look/${id}`));
const token = (event: string, claims: Record<string, unknown> = { r: 'console', u: owner.id, d: TEST_DEVICE }) => { const x = Math.floor(Date.now() / 1000) + 600; return signRoomToken(SECRET, { e: event, i: x - 600, x, ...claims } as never); };
const read = async (event: string, hash: unknown, tk?: string) => call('POST', `/api/live/${event}/font`, { body: { hash }, headers: { authorization: `Room ${tk ?? await token(event)}` } });

describe('公司字型', () => {
  it('上傳後大字就用它，後台與控台讀到一模一樣的檔；換一套，舊的讀不到；移除就照主題', async () => {
    const id = await make();
    const up = await put(id);
    expect(up.status, up.text).toBe(200);
    expect(look(up)).toMatchObject({ font: 'own', fontHash: expect.stringMatching(/^[0-9a-f]{16}$/), fontName: '公司標準字' });
    const hash = look(up).fontHash!;
    for (const res of [await api('GET', `/api/events/${id}/font/${hash}`), await read(id, hash)]) {
      expect(res.status, res.text.slice(0, 200)).toBe(200);
      expect(res.headers.get('content-type')).toBe('font/woff2');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(Buffer.from(res.bytes).equals(Buffer.from(WOFF2))).toBe(true);
    }
    // 公開的外觀只有指紋，沒有名稱，也沒有網址可以直接拿
    const open = await call('GET', `/api/look/${id}`);
    expect(look(open)).toMatchObject({ font: 'own', fontHash: hash });
    expect(open.text).not.toContain('公司標準字');
    expect((await call('GET', `/api/look/${id}/font-${hash}`)).status).toBe(404);
    // 選別的字體，檔案還在，可以再選回來
    await api('PUT', `/api/events/${id}/look`, { body: { font: 'kai' } });
    expect(await publicOf(id)).toMatchObject({ font: 'kai', fontHash: hash });
    expect((await api('PUT', `/api/events/${id}/look`, { body: { font: 'own' } })).status).toBe(200);

    const next = look(await put(id, OTHER)).fontHash!;
    expect(next).not.toBe(hash);
    expect((await read(id, hash)).status).toBe(404);
    expect((await read(id, next)).status).toBe(200);
    expect(look(await api('DELETE', `/api/events/${id}/font`))).toMatchObject({ font: null, fontHash: null });
    expect((await read(id, next)).status).toBe(404);
    expect((await api('PUT', `/api/events/${id}/look`, { body: { font: 'own' } })).json.code).toBe('no_company_font');
    const log = await admin<{ d: Record<string, unknown> }>("select detail as d from audit_log where event_id = $1 and detail->>'item' = 'company_font' order by id", [id]);
    expect(log.map((r) => r.d.licensed ?? null)).toEqual([true, true, null]);
  });

  it('大檔一段一段讀，拼起來和原檔一樣；剛好整段的大小也對；上限 10 MB', async () => {
    const id = await make();
    for (const size of [FONT_PART_BYTES, FONT_PART_BYTES * 2 + 7, FONT_FILE_MAX_BYTES]) {
      const file = ttf(size), up = await put(id, file);
      expect(up.status, up.text).toBe(200);
      const got = await read(id, look(up).fontHash);
      expect(got.headers.get('content-type')).toBe('font/ttf');
      expect(Buffer.from(got.bytes).equals(Buffer.from(file)), `${size}`).toBe(true);
    }
  }, 120_000);

  it('沒確認授權、不是字型、壞掉、太大：說明原因，原本的設定不動', async () => {
    const id = await make();
    const kept = look(await put(id)).fontHash;
    for (const [res, status, text] of [
      [await put(id, OTHER, { 'x-font-licensed': 'no' }), 400, '勾選'], [await put(id, new Uint8Array(500).fill(65)), 400, '只能上傳 WOFF2、TTF 或 OTF'],
      [await put(id, WOFF2.slice(0, 900)), 400, '壞掉'], [await put(id, ttf(FONT_FILE_MAX_BYTES + 1)), 413, '10 MB'],
    ] as const) { expect(res.status, text).toBe(status); expect(res.json.error).toContain(text); }
    expect(await publicOf(id)).toMatchObject({ font: 'own', fontHash: kept });
    // 資料庫自己也要求確認授權
    await expect(asApp({ userId: owner.id, orgId } as never, (c) => c.query("select app.set_company_font($1, 'x', 'font/woff2', $2, false)", [id, Buffer.from(WOFF2)]))).rejects.toThrow(/font_license/);
  });

  it('只有這場活動讀得到：別家公司、別場活動、參加者、解除配對的舞台、沒憑證都不行', async () => {
    const id = await make(), elsewhere = await make();
    const hash = look(await put(id)).fontHash!;
    const secret = 'stage-secret-font-abcdefghijklmnopqrstuvwxyz';
    await holdControl(id);
    const pair = await call('POST', '/api/stage/pair', { body: { event: id, secret } });
    const paired = await token(id, { r: 'stage', p: pair.json.id });
    expect((await read(id, hash, paired)).status, '還沒輸入配對碼').toBe(401);
    const room = async (path: string, body: unknown) => call('POST', `/api/live/${id}/stage/${path}`, { body, headers: { authorization: `Room ${await token(id)}` } });
    await room('pair', { code: pair.json.code });
    expect((await read(id, hash, paired)).status).toBe(200);
    await room('unpair', { id: pair.json.id });
    for (const [why, tk] of [['解除配對', paired], ['別場活動', await token(elsewhere)], ['別家公司', await token(id, { r: 'console', u: other.id, d: TEST_DEVICE })], ['參加者', await token(id, { r: 'attendee', a: crypto.randomUUID(), s: 0 })]] as const) {
      const res = await read(id, hash, tk);
      expect(res.status, why).toBe(401);
      expect(res.headers.get('content-type'), why).toContain('json');
    }
    expect((await call('POST', `/api/live/${id}/font`, { body: { hash } })).status).toBe(401);
    expect((await read(elsewhere, hash)).status, '別場活動用同一個指紋').toBe(404);
    for (const bad of [null, 5, '../x', 'A'.repeat(16)]) expect((await read(id, bad)).status).toBe(404);
    for (const [m, p] of [['GET', `font/${hash}`], ['DELETE', 'font']] as const) expect((await call(m, `/api/events/${id}/${p}`, { user: other, org: otherOrg })).status).toBe(404);
    expect((await call('PUT', `/api/events/${id}/font`, { user: other, org: otherOrg, raw: OTHER, headers: { 'x-font-licensed': 'yes' } })).status).toBe(404);
    expect(await publicOf(id)).toMatchObject({ fontHash: hash });
  });

  it('彩排直接用正式活動的，彩排裡不能換；複製成新活動不帶過去；清除個資、刪除活動時一起刪', async () => {
    const id = await make();
    await admin('update events set activated_at = now(), attendee_limit = 100 where id = $1', [id]);
    await admin(`select app.attendee_insert($1, $2, jsonb_build_object('name', '同仁'), 'manual', $3, null)`, [orgId, id, owner.id]);
    const hash = look(await put(id)).fontHash!;
    const started = await api('POST', `/api/events/${id}/rehearsal`, { body: { allHere: true } });
    expect(started.status, started.text).toBe(201);
    const clone = started.json.rehearsal as string;
    expect(await publicOf(clone)).toMatchObject({ font: 'own', fontHash: hash });
    expect((await read(clone, hash)).status).toBe(200);
    for (const res of [await put(clone, OTHER), await api('DELETE', `/api/events/${clone}/font`)]) expect(res.json.code).toBe('font_in_rehearsal');
    const next = look(await put(id, OTHER)).fontHash!;
    expect(await publicOf(clone)).toMatchObject({ font: 'own', fontHash: next });

    const copy = await api('POST', `/api/events/${id}/copy`, { body: { name: '明年', date: '2027-12-22' } });
    expect(copy.status, copy.text).toBeLessThan(300);
    const copied = (copy.json.event as { id: string }).id;
    expect(await publicOf(copied)).toMatchObject({ font: null, fontHash: null });
    expect((await read(copied, next)).status).toBe(404);

    const left = async () => (await admin<{ n: number }>('select count(*)::int as n from event_fonts where event_id = $1', [id]))[0]!.n;
    await admin("select app.purge_event($1, 'event_data', null)", [id]);
    expect(await left()).toBe(0);
    expect(await publicOf(id).catch(() => ({ fontHash: null }))).toMatchObject({ fontHash: null });
  });

  it('同一個組織最多 10 場同時有自己的字型；結束的不算', async () => {
    const boss = await createUser('font-cap'), org = await orgOf(boss, '很多場');
    const mine = (m: string, p: string, o: object = {}) => call(m, p, { user: boss, org, ...o });
    const ids: string[] = [];
    for (let i = 0; i < 11; i++) ids.push(((await mine('POST', '/api/events', { body: { name: `第 ${i} 場`, date: '2027-01-22' } })).json.event as { id: string }).id);
    const give = (id: string) => mine('PUT', `/api/events/${id}/font`, { raw: WOFF2, headers: { 'x-font-licensed': 'yes' } });
    for (const id of ids.slice(0, 10)) expect((await give(id)).status).toBe(200);
    expect((await give(ids[10]!)).json.code).toBe('too_many_fonts');
    expect((await give(ids[0]!)).status, '換掉自己那一套不算多一場').toBe(200);
    await admin("update events set status = 'ended' where id = $1", [ids[0]]);
    expect((await give(ids[10]!)).status).toBe(200);
  }, 60_000);
});
