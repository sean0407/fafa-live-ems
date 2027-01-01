import { LAYOUT_START } from '@fafa/core';
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { ASSET_MAX_BYTES, ASSET_MAX_SIDE, BG_VIEWS, signPersonalCode } from '@fafa/core';
import { solidPng } from './png';
import { call, limiter, masks } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// T05 主視覺（AC-PLT-09、AC-PLT-13）：主色、logo、背景圖的設定、公開讀取、複製。需要本機 Supabase。

let owner: TestUser;
let orgId: string;
let other: { user: TestUser; orgId: string };
const admin = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const api = (method: string, path: string, opts: { body?: unknown; raw?: Uint8Array; form?: FormData; headers?: Record<string, string> } = {}) => call(method, path, { user: owner, org: orgId, ...opts });

async function makeOrgFor(user: TestUser, name: string): Promise<string> {
  return asApp({ userId: user.id }, async (c) => (await c.query('select app.create_org($1) as id', [name])).rows[0].id as string);
}
async function makeEvent(name = '主視覺測試'): Promise<{ id: string; code: string }> {
  const res = await api('POST', '/api/events', { body: { name, date: '2027-01-22' } });
  return res.json.event as { id: string; code: string };
}
type LookJson = { theme: string; scene: string | null; primary: string; onPrimary: string; custom?: boolean; trial: boolean; logo: string | null; bg: string | null; bgSmall: string | null; bgs?: Record<string, string>; seatmap: string | null };
const GREEN = solidPng([0, 200, 0]);
/** 一次送大圖和手機用的小圖（和後台的做法一樣）。 */
const putBackground = (eventId: string, bg: Uint8Array | null, small: Uint8Array | null, as: Record<string, unknown> = {}) => {
  const form = new FormData();
  if (bg) form.set('bg', new Blob([bg]), 'bg');
  if (small) form.set('small', new Blob([small]), 'small');
  return call('PUT', `/api/events/${eventId}/background`, { user: owner, org: orgId, ...as, form });
};
/** 補到指定大小的 PNG（檔頭仍是一張 1×1 的圖）。 */
const sized = (n: number) => { const b = new Uint8Array(n); b.set(RED); return b; };
const stored = (eventId: string) => admin<{ kind: string; hash: string }>('select kind, hash from event_assets where event_id = $1 order by kind', [eventId]);
const lookOf = async (eventId: string) => (await call('GET', `/api/look/${eventId}`)).json as { name: string; look: LookJson };
const RED = solidPng([200, 0, 0]);
const BLUE = solidPng([0, 0, 200]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1]);

beforeAll(async () => {
  owner = await createUser('look');
  orgId = await makeOrgFor(owner, '主視覺公司');
  const user = await createUser('look-other');
  other = { user, orgId: await makeOrgFor(user, '別家公司') };
}, 60_000);

describe('主色', () => {
  it('沒設定時用預設色；設定後文字顏色自動選黑或白；可以改回預設', async () => {
    const ev = await makeEvent('有顏色的尾牙');
    expect(await lookOf(ev.id)).toEqual({ name: '有顏色的尾牙', look: { theme: 'roundtable', scene: 'hall', primary: '#d9232e', onPrimary: '#ffffff', custom: false, trial: true, rehearsal: false, logo: null, bg: null, bgSmall: null, bgs: {}, shade: 60, seatmap: null, winner: { show: 'name_dept', mask: false }, rules: null, claim: null, texts: {}, font: null, fontHash: null, layout: {} } });

    const dark = await api('PUT', `/api/events/${ev.id}/look`, { body: { primary: '#000080' } });
    expect(dark.json.look).toMatchObject({ primary: '#000080', onPrimary: '#ffffff', custom: true });
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { primary: ' #FF0 ' } })).json.look).toMatchObject({ primary: '#ffff00', onPrimary: '#000000' });
    expect((await api('GET', `/api/events/${ev.id}`)).json.look).toMatchObject({ primary: '#ffff00', custom: true });

    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { primary: null } })).json.look).toMatchObject({ primary: '#d9232e', custom: false });
  });

  it('內容不是 JSON 物件、或大得不合理：回 400／413，不會變成伺服器錯誤', async () => {
    const ev = await makeEvent();
    const send = (body: string) => call('PUT', `/api/events/${ev.id}/look`, { user: owner, org: orgId, raw: new TextEncoder().encode(body), headers: { 'content-type': 'application/json' } });
    for (const body of ['null', '[]', '"x"', '12', '{', '']) expect((await send(body)).status, body).toBe(400);
    expect((await send(JSON.stringify({ primary: '#000000', pad: 'x'.repeat(70 * 1024) }))).status).toBe(413);
    expect(await admin('select primary_color from events where id = $1', [ev.id])).toEqual([{ primary_color: null }]);
  });

  it('不是顏色的東西一律不收，也不會存進去', async () => {
    const ev = await makeEvent();
    for (const primary of ['red', '#12345', 'url(javascript:alert(1))', '#fff;background:url(//evil.example)', 123, {}, undefined]) {
      const res = await api('PUT', `/api/events/${ev.id}/look`, { body: { primary } });
      expect(res.status, String(primary)).toBe(400);
    }
    expect(await admin('select primary_color from events where id = $1', [ev.id])).toEqual([{ primary_color: null }]);
    // 資料表自己也擋（就算有程式繞過 API）
    await expect(admin("update events set primary_color = 'red' where id = $1", [ev.id])).rejects.toThrow(/check constraint/);
  });
});

describe('logo 與背景圖', () => {
  it('上傳後任何人都能用網址讀到；回應可以長期快取、不會被當成網頁執行', async () => {
    const ev = await makeEvent();
    const up = await api('PUT', `/api/events/${ev.id}/assets/logo`, { raw: RED });
    expect(up.status).toBe(200);
    const url = (up.json.look as LookJson).logo!;
    expect(url).toMatch(new RegExp(`^/api/look/${ev.id}/logo-[0-9a-f]{16}$`));

    const got = await call('GET', url); // 沒登入
    expect(got.status).toBe(200);
    expect(Buffer.compare(Buffer.from(got.bytes), Buffer.from(RED))).toBe(0);
    expect(got.headers.get('content-type')).toBe('image/png');
    expect(got.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(got.headers.get('x-content-type-options')).toBe('nosniff');
    expect(got.headers.get('content-security-policy')).toContain("script-src 'self'");
  });

  it('換圖就換網址：舊網址不再提供，新網址是新的內容', async () => {
    const ev = await makeEvent();
    const first = ((await api('PUT', `/api/events/${ev.id}/assets/logo`, { raw: RED })).json.look as LookJson).logo!;
    const second = ((await api('PUT', `/api/events/${ev.id}/assets/logo`, { raw: BLUE })).json.look as LookJson).logo!;
    expect(second).not.toBe(first);
    expect(Buffer.compare(Buffer.from((await call('GET', second)).bytes), Buffer.from(BLUE))).toBe(0);
    // 還沒被這個執行個體送出過的舊網址：讀不到
    const stale = first.replace(/[0-9a-f]{16}$/, '0000000000000000');
    expect((await call('GET', stale)).status).toBe(404);
    for (const bad of [`/api/look/${ev.id}/logo-xyz`, `/api/look/${ev.id}/secret-0000000000000000`, `/api/look/${crypto.randomUUID()}/logo-0000000000000000`, '/api/look/not-a-uuid/logo-0000000000000000']) {
      expect((await call('GET', bad)).status, bad).toBe(404);
    }
  });

  it('只收 PNG、JPEG、WebP：SVG、網頁、空檔、太大的檔案都不收', async () => {
    const ev = await makeEvent();
    const text = (s: string) => new TextEncoder().encode(s);
    for (const [name, raw] of [
      ['svg', text('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
      ['html', text('<!doctype html><script>alert(1)</script>')],
      ['gif', text('GIF89a........')],
    ] as const) {
      const res = await api('PUT', `/api/events/${ev.id}/assets/logo`, { raw });
      expect(res.status, name).toBe(400);
      expect(res.json.error, name).toBe('只能上傳 PNG、JPEG 或 WebP 圖片，請換一張。');
    }
    expect((await api('PUT', `/api/events/${ev.id}/assets/logo`, { raw: new Uint8Array(0) })).status).toBe(400);
    expect((await api('PUT', `/api/events/${ev.id}/assets/logo`, { body: {} })).status).toBe(400);
    expect((await api('PUT', `/api/events/${ev.id}/assets/favicon`, { raw: RED })).status).toBe(404);

    // logo 上限：剛好可以，多 1 個位元組不行
    expect((await api('PUT', `/api/events/${ev.id}/assets/logo`, { raw: sized(ASSET_MAX_BYTES.logo) })).status).toBe(200);
    const over = await api('PUT', `/api/events/${ev.id}/assets/logo`, { raw: sized(ASSET_MAX_BYTES.logo + 1) });
    expect(over.status).toBe(413);
    expect(over.json).toMatchObject({ code: 'too_large', error: `圖片太大了（上限 ${ASSET_MAX_BYTES.logo / 1024} KB），請縮小或換一張。` });
    // 標頭謊報大小：實際內容超過一樣被擋
    const lied = await api('PUT', `/api/events/${ev.id}/assets/logo`, { raw: sized(ASSET_MAX_BYTES.logo + 1), headers: { 'content-length': '100' } });
    expect(lied.status).toBe(413);
    // 手機用的小背景圖上限 60 KB
    expect((await putBackground(ev.id, BLUE, sized(ASSET_MAX_BYTES.bg_small + 1))).status).toBe(413);
    expect((await putBackground(ev.id, sized(ASSET_MAX_BYTES.bg + 1), BLUE)).status).toBe(413);
    expect(await admin('select kind, content_type from event_assets where event_id = $1', [ev.id])).toEqual([{ kind: 'logo', content_type: 'image/png' }]);
  });

  it('空白主題：每個畫面單獨換背景；拿掉共用的不影響；複製活動帶得走；別家公司、結束的活動都不行', async () => {
    const ev = await makeEvent();
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'blank' } })).json.look).toMatchObject({ theme: 'blank', scene: null, primary: '#2a5fe8', bgs: {} });
    const put = (view: string, raw: Uint8Array, as: Record<string, unknown> = {}) => api('PUT', `/api/events/${ev.id}/backgrounds/${view}`, { raw, ...as });
    await putBackground(ev.id, RED, BLUE);
    for (const v of BG_VIEWS) expect((await put(v, sized(ASSET_MAX_BYTES.bg))).status, v).toBe(200);
    const drawn = (await put('draw', GREEN)).json.look as LookJson;
    expect(Object.keys(drawn.bgs!).sort()).toEqual([...BG_VIEWS].sort());
    expect(Buffer.compare(Buffer.from((await call('GET', drawn.bgs!.draw!)).bytes), Buffer.from(GREEN))).toBe(0);
    // 不認得的畫面、太大、不是圖片
    expect((await put('small', GREEN)).status).toBe(404);
    expect((await put('nope', GREEN)).status).toBe(404);
    expect((await put('draw', sized(ASSET_MAX_BYTES.bg + 1))).status).toBe(413);
    expect((await put('draw', new TextEncoder().encode('<svg></svg>'))).status).toBe(400);
    await expect(asApp({ userId: owner.id, orgId }, (c) => c.query("select app.set_event_asset($1, 'bg_nope', 'image/png', $2)", [ev.id, Buffer.from(GREEN)]))).rejects.toThrow('fafa:bad_asset');
    expect((await call('PUT', `/api/events/${ev.id}/backgrounds/draw`, { user: other.user, org: other.orgId, raw: RED })).status).toBe(404);
    // 拿掉共用的：單獨換的還在；單獨的也能拿掉，舊網址馬上讀不到
    const rest = (await api('DELETE', `/api/events/${ev.id}/assets/bg`)).json.look as LookJson;
    expect([rest.bg, rest.bgs!.draw]).toEqual([null, drawn.bgs!.draw]);
    expect((await api('DELETE', `/api/events/${ev.id}/assets/bg_small`)).status).toBe(400);
    const copyId = ((await api('POST', `/api/events/${ev.id}/copy`, { body: { name: '空白複製', date: '2028-01-20' } })).json.event as { id: string }).id;
    expect((await lookOf(copyId)).look).toMatchObject({ theme: 'blank', bgs: { draw: drawn.bgs!.draw!.replace(ev.id, copyId) } });
    expect(((await api('DELETE', `/api/events/${ev.id}/assets/bg_draw`)).json.look as LookJson).bgs).not.toHaveProperty('draw');
    expect((await call('GET', drawn.bgs!.draw!)).status).toBe(404);
    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    expect((await put('draw', GREEN)).status).toBe(409);
  });

  it('尺寸太大的圖不收（檔案小、解開卻很大的圖會拖垮手機）；讀不出尺寸的也不收', async () => {
    const ev = await makeEvent();
    const wide = (side: number) => { const b = new Uint8Array(RED); new DataView(b.buffer).setUint32(16, side); return b; };
    expect((await api('PUT', `/api/events/${ev.id}/assets/logo`, { raw: wide(ASSET_MAX_SIDE.logo) })).status).toBe(200);
    const big = await api('PUT', `/api/events/${ev.id}/assets/logo`, { raw: wide(ASSET_MAX_SIDE.logo + 1) });
    expect(big.status).toBe(400);
    expect(big.json.error).toContain('尺寸太大');
    expect((await putBackground(ev.id, wide(ASSET_MAX_SIDE.bg + 1), BLUE)).status).toBe(400);
    expect((await putBackground(ev.id, BLUE, wide(ASSET_MAX_SIDE.bg_small + 1))).status).toBe(400);
    // 只有檔頭像 JPEG、裡面沒有尺寸資訊
    expect((await api('PUT', `/api/events/${ev.id}/assets/logo`, { raw: JPEG })).status).toBe(400);
    expect((await stored(ev.id)).map((r) => r.kind)).toEqual(['logo']);
  });

  it('換背景是一次寫兩張：任何一張有問題就都不換，原本的背景原封不動', async () => {
    const ev = await makeEvent();
    expect((await putBackground(ev.id, RED, BLUE)).status).toBe(200);
    const before = await stored(ev.id);
    expect(before.map((r) => r.kind)).toEqual(['bg', 'bg_small']);
    const text = new TextEncoder().encode('<svg></svg>');
    for (const [name, res] of [
      ['小圖不是圖片', await putBackground(ev.id, GREEN, text)],
      ['大圖不是圖片', await putBackground(ev.id, text, GREEN)],
      ['少了小圖', await putBackground(ev.id, GREEN, null)],
      ['少了大圖', await putBackground(ev.id, null, GREEN)],
      ['不是表單', await api('PUT', `/api/events/${ev.id}/background`, { raw: GREEN })],
      ['小圖太大', await putBackground(ev.id, GREEN, sized(ASSET_MAX_BYTES.bg_small + 1))],
    ] as const) {
      expect(res.status, name).toBeGreaterThanOrEqual(400);
      expect(await stored(ev.id), name).toEqual(before);
    }
    // 資料庫函式在第二張失敗時，第一張也不會留下
    const ctx = { userId: owner.id, orgId };
    await expect(asApp(ctx, (c) => c.query('select app.set_event_background($1, $2, $3, $4, $5)', [ev.id, 'image/png', Buffer.from(GREEN), 'image/png', Buffer.from(text)]))).rejects.toThrow();
    expect(await stored(ev.id)).toEqual(before);
    // 手機用的小圖不能單獨換，也沒有單獨上傳的入口
    await expect(asApp(ctx, (c) => c.query('select app.set_event_asset($1, $2, $3, $4)', [ev.id, 'bg_small', 'image/png', Buffer.from(GREEN)]))).rejects.toThrow('fafa:bad_asset');
    await expect(asApp(ctx, (c) => c.query('select app.set_event_asset($1, $2, $3, $4)', [ev.id, 'bg', 'image/png', Buffer.from(GREEN)]))).rejects.toThrow('fafa:bad_asset');
    for (const kind of ['bg', 'bg_small']) expect((await api('PUT', `/api/events/${ev.id}/assets/${kind}`, { raw: GREEN })).status, kind).toBe(404);
    expect(await stored(ev.id)).toEqual(before);
  });

  it('換掉或移除的圖，舊網址馬上讀不到（就算剛剛才有人讀過）', async () => {
    const ev = await makeEvent();
    const logo1 = ((await api('PUT', `/api/events/${ev.id}/assets/logo`, { raw: RED })).json.look as LookJson).logo!;
    const bg1 = (await putBackground(ev.id, RED, BLUE)).json.look as LookJson;
    for (const url of [logo1, bg1.bg!, bg1.bgSmall!]) expect((await call('GET', url)).status, url).toBe(200);
    // 換圖
    await api('PUT', `/api/events/${ev.id}/assets/logo`, { raw: GREEN });
    const bg2 = (await putBackground(ev.id, GREEN, RED)).json.look as LookJson;
    for (const url of [logo1, bg1.bg!, bg1.bgSmall!]) expect((await call('GET', url)).status, `換掉後 ${url}`).toBe(404);
    expect((await call('GET', bg2.bgSmall!)).status).toBe(200);
    expect((await call('GET', bg2.bg!)).status).toBe(200);
    // 移除
    await api('DELETE', `/api/events/${ev.id}/assets/bg`);
    for (const url of [bg2.bg!, bg2.bgSmall!]) expect((await call('GET', url)).status, `移除後 ${url}`).toBe(404);
  });

  it('同一張圖很多人同時來要：只讀一次資料庫；沒讀過的圖在流量太大時先請對方稍後再試', async () => {
    const ev = await makeEvent();
    const url = (await putBackground(ev.id, RED, BLUE)).json.look.bgSmall as string;
    limiter.keys.length = 0;
    const all = await Promise.all(Array.from({ length: 40 }, () => call('GET', url)));
    expect(all.every((r) => r.status === 200)).toBe(true);
    // 沒命中快取的才會去問次數限制（也才會去讀資料庫）：40 個人同時來，只有帶頭的那一個
    expect(limiter.keys.filter((k) => k.startsWith('look:')).length).toBe(1);
    limiter.keys.length = 0;
    expect((await call('GET', url)).status).toBe(200);
    expect(limiter.keys).toEqual([]);

    limiter.allows = false;
    try {
      // 已經讀過的照樣給；沒讀過的（亂猜的網址、主視覺資料）回 429，不碰資料庫
      expect((await call('GET', url)).status).toBe(200);
      const guess = await call('GET', url.replace(/[0-9a-f]{16}$/, '0123456789abcdef'));
      expect(guess.status).toBe(429);
      expect(guess.headers.get('retry-after')).toBeTruthy();
      expect((await call('GET', `/api/look/${ev.id}`)).status).toBe(429);
    } finally { limiter.allows = true; }
  });

  it('資料表自己也擋：不是圖片、類型和內容不符、太大，就算繞過 API 也寫不進去', async () => {
    const ev = await makeEvent();
    const ctx = { userId: owner.id, orgId };
    const set = (kind: string, type: string, bytes: Uint8Array) =>
      asApp(ctx, (c) => c.query('select app.set_event_asset($1, $2, $3, $4)', [ev.id, kind, type, Buffer.from(bytes)]));
    await expect(set('logo', 'image/png', new TextEncoder().encode('<svg></svg>'))).rejects.toThrow(/event_assets_is_image/);
    await expect(set('logo', 'image/png', JPEG)).rejects.toThrow(/event_assets_is_image/);
    await expect(set('logo', 'image/svg+xml', RED)).rejects.toThrow(/check constraint/);
    await expect(set('icon', 'image/png', RED)).rejects.toThrow('fafa:bad_asset');
    await expect(set('logo', 'image/png', sized(ASSET_MAX_BYTES.logo + 1))).rejects.toThrow(/event_assets_size/);
    const big = new Uint8Array(ASSET_MAX_BYTES.bg + 1); big.set(JPEG);
    await expect(asApp(ctx, (c) => c.query('select app.set_event_background($1, $2, $3, $4, $5)', [ev.id, 'image/jpeg', Buffer.from(big), 'image/png', Buffer.from(RED)]))).rejects.toThrow(/event_assets_size/);
    // 應用程式角色不能直接碰這張表，也不能直接改主色
    for (const sql of ['select * from event_assets', 'delete from event_assets', "update events set primary_color = '#000000'"]) {
      await expect(asApp(ctx, (c) => c.query(sql)), sql).rejects.toThrow(/permission denied/);
    }
    expect(await admin('select 1 from event_assets where event_id = $1', [ev.id])).toEqual([]);
  });

  it('移除背景圖時，手機用的小背景圖一起移除；logo 不受影響', async () => {
    const ev = await makeEvent();
    await api('PUT', `/api/events/${ev.id}/assets/logo`, { raw: RED });
    const withSmall = await putBackground(ev.id, BLUE, GREEN);
    expect(withSmall.json.look).toMatchObject({ logo: expect.any(String), bg: expect.any(String), bgSmall: expect.any(String) });
    // 小背景圖不能單獨移除（它跟著背景圖走）
    expect((await api('DELETE', `/api/events/${ev.id}/assets/bg_small`)).status).toBe(400);
    const after = await api('DELETE', `/api/events/${ev.id}/assets/bg`);
    expect(after.json.look).toMatchObject({ logo: expect.any(String), bg: null, bgSmall: null });
    expect((await api('DELETE', `/api/events/${ev.id}/assets/logo`)).json.look).toMatchObject({ logo: null });
  });

  it('別的組織的人改不了也刪不掉；不是成員直接叫資料庫函式也沒用', async () => {
    const ev = await makeEvent();
    await api('PUT', `/api/events/${ev.id}/assets/logo`, { raw: RED });
    const before = await admin('select kind, hash from event_assets where event_id = $1', [ev.id]);
    for (const org of [other.orgId, orgId]) {
      const as = { user: other.user, org };
      expect((await call('PUT', `/api/events/${ev.id}/look`, { ...as, body: { primary: '#000000' } })).status).toBeGreaterThanOrEqual(403);
      expect((await call('PUT', `/api/events/${ev.id}/assets/logo`, { ...as, raw: BLUE })).status).toBeGreaterThanOrEqual(403);
      expect((await call('DELETE', `/api/events/${ev.id}/assets/logo`, as)).status).toBeGreaterThanOrEqual(403);
      expect((await putBackground(ev.id, BLUE, RED, as)).status).toBeGreaterThanOrEqual(403);
    }
    for (const ctx of [{ userId: other.user.id, orgId }, { userId: other.user.id, orgId: other.orgId }]) {
      await expect(asApp(ctx, (c) => c.query('select app.set_event_asset($1, $2, $3, $4)', [ev.id, 'logo', 'image/png', Buffer.from(BLUE)]))).rejects.toThrow('fafa:event_not_found');
      await expect(asApp(ctx, (c) => c.query("select app.set_event_color($1, '#000000')", [ev.id]))).rejects.toThrow('fafa:event_not_found');
      await expect(asApp(ctx, (c) => c.query("select app.delete_event_asset($1, 'logo')", [ev.id]))).rejects.toThrow('fafa:event_not_found');
      await expect(asApp(ctx, (c) => c.query('select app.set_event_background($1, $2, $3, $2, $3)', [ev.id, 'image/png', Buffer.from(BLUE)]))).rejects.toThrow('fafa:event_not_found');
    }
    expect(await admin('select kind, hash from event_assets where event_id = $1', [ev.id])).toEqual(before);
    expect(await admin('select primary_color from events where id = $1', [ev.id])).toEqual([{ primary_color: null }]);
  });

  it('活動結束後不能再改主視覺，但還讀得到', async () => {
    const ev = await makeEvent();
    const url = ((await api('PUT', `/api/events/${ev.id}/assets/logo`, { raw: RED })).json.look as LookJson).logo!;
    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { primary: '#000000' } })).status).toBe(409);
    expect((await api('PUT', `/api/events/${ev.id}/assets/logo`, { raw: BLUE })).status).toBe(409);
    expect((await api('DELETE', `/api/events/${ev.id}/assets/logo`)).status).toBe(409);
    expect((await putBackground(ev.id, RED, BLUE)).status).toBe(409);
    expect((await call('GET', url)).status).toBe(200);
  });

  it('每次修改都留操作紀錄（手機用的小背景圖跟著背景圖，不另外記）', async () => {
    const ev = await makeEvent();
    await api('PUT', `/api/events/${ev.id}/look`, { body: { primary: '#123456' } });
    await putBackground(ev.id, RED, BLUE);
    await api('DELETE', `/api/events/${ev.id}/assets/bg`);
    expect(await admin("select detail from audit_log where event_id = $1 and action = 'event.branding' order by id", [ev.id])).toEqual([
      { detail: { item: 'color' } }, { detail: { item: 'bg' } }, { detail: { item: 'bg', removed: true } },
    ]);
    const list = await api('GET', `/api/audit?event=${ev.id}`);
    expect((list.json.entries as { label: string }[]).map((e) => e.label)).toContain('修改主視覺');
  });
});

describe('主題（T02a）', () => {
  const themeOf = (id: string) => admin<{ theme: string; primary_color: string | null }>('select theme, primary_color from events where id = $1', [id]);

  it('新活動是圓桌；四種都能選；沒選主色時跟著主題的預設主色走，選過主色就留著', async () => {
    const ev = await makeEvent('換主題');
    expect((await lookOf(ev.id)).look).toMatchObject({ theme: 'roundtable', primary: '#d9232e' });
    for (const [theme, primary] of [['newspaper', '#c4301b'], ['broadcast', '#ff3b30'], ['ticket', '#c8200f'], ['roundtable', '#d9232e']] as const) {
      const res = await api('PUT', `/api/events/${ev.id}/look`, { body: { theme } });
      expect(res.status, theme).toBe(200);
      expect(res.json.look).toMatchObject({ theme, primary, custom: false });
      expect((await lookOf(ev.id)).look).toMatchObject({ theme, primary });
      expect((await api('GET', `/api/events/${ev.id}`)).json.look).toMatchObject({ theme });
    }
    // 主色與主題一起改
    const both = await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'broadcast', primary: '#e5182a' } });
    expect(both.json.look).toMatchObject({ theme: 'broadcast', primary: '#e5182a', custom: true });
    // 只改主題：主色不動；只改主色：主題不動
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'newspaper' } })).json.look).toMatchObject({ theme: 'newspaper', primary: '#e5182a', custom: true });
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { primary: '#123456' } })).json.look).toMatchObject({ theme: 'newspaper', primary: '#123456' });
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { primary: null } })).json.look).toMatchObject({ theme: 'newspaper', primary: '#c4301b', custom: false });
    expect(await themeOf(ev.id)).toEqual([{ theme: 'newspaper', primary_color: null }]);
  });

  it('不是這五種的主題一律不收，也不會存進去；跟主色一起送時，其中一個不行就都不改', async () => {
    const ev = await makeEvent();
    for (const theme of ['Ticket', 'festive', '', ' ticket', 'newspaper;drop', 3, null, {}, ['ticket'], true]) {
      const res = await api('PUT', `/api/events/${ev.id}/look`, { body: { theme } });
      expect(res.status, JSON.stringify(theme)).toBe(400);
      expect(res.json.code, JSON.stringify(theme)).toBe('bad_theme');
    }
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'broadcast', primary: 'red' } })).status).toBe(400);
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'nope', primary: '#000000' } })).status).toBe(400);
    expect(await themeOf(ev.id)).toEqual([{ theme: 'roundtable', primary_color: null }]);
    // 資料庫函式與資料表自己也擋（就算有程式繞過 API）
    for (const bad of ['festive', '', null]) {
      await expect(asApp({ userId: owner.id, orgId }, (c) => c.query('select app.set_event_theme($1, $2)', [ev.id, bad]))).rejects.toThrow('fafa:bad_theme');
    }
    await expect(admin("update events set theme = 'festive' where id = $1", [ev.id])).rejects.toThrow(/check constraint/);
    await expect(admin('update events set theme = null where id = $1', [ev.id])).rejects.toThrow(/not-null|null value/);
    expect(await themeOf(ev.id)).toEqual([{ theme: 'roundtable', primary_color: null }]);
  });

  it('別的組織的人改不了；不是成員直接叫資料庫函式也沒用；應用程式的角色不能直接改那一欄', async () => {
    const ev = await makeEvent();
    for (const org of [other.orgId, orgId]) {
      const res = await call('PUT', `/api/events/${ev.id}/look`, { user: other.user, org, body: { theme: 'broadcast' } });
      expect(res.status, org).toBeGreaterThanOrEqual(403);
    }
    // 沒登入
    expect((await call('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'broadcast' } })).status).toBe(401);
    for (const ctx of [{ userId: other.user.id, orgId }, { userId: other.user.id, orgId: other.orgId }, { userId: crypto.randomUUID(), orgId }, {}]) {
      await expect(asApp(ctx, (c) => c.query("select app.set_event_theme($1, 'broadcast')", [ev.id])), JSON.stringify(ctx)).rejects.toThrow(/fafa:event_not_found|fafa:not_member|fafa:not_signed_in/);
    }
    // 這個組織的成員也不能跳過函式直接改（少了活動有沒有結束的檢查與操作紀錄）
    await expect(asApp({ userId: owner.id, orgId }, (c) => c.query("update events set theme = 'broadcast' where id = $1", [ev.id]))).rejects.toThrow(/permission denied/);
    expect(await themeOf(ev.id)).toEqual([{ theme: 'roundtable', primary_color: null }]);
    // 別的組織的人在自己的活動可以改，而且不影響這一場
    const theirs = (await call('POST', '/api/events', { user: other.user, org: other.orgId, body: { name: '別家的活動', date: '2027-01-22' } })).json.event as { id: string };
    expect((await call('PUT', `/api/events/${theirs.id}/look`, { user: other.user, org: other.orgId, body: { theme: 'newspaper' } })).status).toBe(200);
    expect(await themeOf(ev.id)).toEqual([{ theme: 'roundtable', primary_color: null }]);
    // 我們也改不了他們的
    expect((await api('PUT', `/api/events/${theirs.id}/look`, { body: { theme: 'broadcast' } })).status).toBeGreaterThanOrEqual(403);
    expect((await themeOf(theirs.id))[0]!.theme).toBe('newspaper');
  });

  it('活動結束或過了使用期限就不能再改主題，但還讀得到', async () => {
    for (const status of ['ended', 'readonly']) {
      const ev = await makeEvent();
      expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'newspaper' } })).status).toBe(200);
      await admin('update events set status = $2 where id = $1', [ev.id, status]);
      const res = await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'broadcast' } });
      expect([res.status, res.json.code], status).toEqual([409, 'event_closed']);
      // 跟主色一起送也一樣：兩個都不改
      expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'broadcast', primary: '#000000' } })).status).toBe(409);
      await expect(asApp({ userId: owner.id, orgId }, (c) => c.query("select app.set_event_theme($1, 'broadcast')", [ev.id]))).rejects.toThrow('fafa:event_closed');
      expect(await themeOf(ev.id)).toEqual([{ theme: 'newspaper', primary_color: null }]);
      expect((await lookOf(ev.id)).look.theme).toBe('newspaper');
    }
  });

  it('改主題留操作紀錄（記改成哪一個、誰改的）', async () => {
    const ev = await makeEvent();
    await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'broadcast' } });
    await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'newspaper', primary: '#123456' } });
    await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'nope' } });
    expect(await admin("select detail, actor_user_id = $2 as mine from audit_log where event_id = $1 and action = 'event.branding' order by id", [ev.id, owner.id])).toEqual([
      { detail: { item: 'theme', theme: 'broadcast' }, mine: true }, { detail: { item: 'theme', theme: 'newspaper' }, mine: true }, { detail: { item: 'color' }, mine: true },
    ]);
    const list = await api('GET', `/api/audit?event=${ev.id}`);
    expect((list.json.entries as { label: string }[]).map((e) => e.label)).toContain('修改主視覺');
  });

  it('參加者換憑證時拿到的主視覺帶主題', async () => {
    const ev = await makeEvent();
    await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'broadcast' } });
    await asApp({ userId: owner.id, orgId }, (c) => c.query(`select app.add_attendee($1, '{"name": "王小明"}', 'manual')`, [ev.id]));
    const [{ secret }] = await admin<{ secret: Buffer }>('select secret from event_secrets where event_id = $1', [ev.id]) as [{ secret: Buffer }];
    const code = await signPersonalCode(new Uint8Array(secret), 1, 1);
    expect((await call('POST', `/api/a/${ev.code}/session`, { body: { code } })).json.look).toMatchObject({ theme: 'broadcast', scene: 'wall', primary: '#ff3b30' });
  });

  it('複製活動帶走主題；之後改其中一場不影響另一場', async () => {
    const ev = await makeEvent('有主題的活動');
    await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'newspaper' } });
    const copyId = ((await api('POST', `/api/events/${ev.id}/copy`, { body: { name: '複製的活動', date: '2028-01-20' } })).json.event as { id: string }).id;
    expect((await lookOf(copyId)).look).toMatchObject({ theme: 'newspaper', primary: '#c4301b' });
    await api('PUT', `/api/events/${copyId}/look`, { body: { theme: 'broadcast' } });
    expect((await lookOf(ev.id)).look.theme).toBe('newspaper');
    expect((await lookOf(copyId)).look.theme).toBe('broadcast');
  });
});

describe('立體場景的開關', () => {
  const flatOf = async (id: string) => (await admin<{ s: unknown }>("select settings->'flat' as s from events where id = $1", [id]))[0]!.s;

  it('預設演立體場景；關掉改用平面版（預設主色跟著換），再打開就回來；別的設定不動；記進操作紀錄', async () => {
    const ev = await makeEvent('立體場景');
    await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'ticket', claim: '服務台領獎' } });
    expect((await lookOf(ev.id)).look).toMatchObject({ scene: 'box', primary: '#c8200f' });
    const off = await api('PUT', `/api/events/${ev.id}/look`, { body: { flat: true } });
    expect(off.status, off.text).toBe(200);
    expect(off.json.look).toMatchObject({ theme: 'ticket', scene: null, flat: true, primary: '#0c5a47', custom: false, claim: '服務台領獎' });
    expect((await lookOf(ev.id)).look).toMatchObject({ scene: null, primary: '#0c5a47' });
    expect(await flatOf(ev.id)).toBe(true);
    // 和主題一起送
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'broadcast', flat: false } })).json.look).toMatchObject({ theme: 'broadcast', scene: 'wall', flat: false });
    expect(await flatOf(ev.id)).toBeNull();
    expect(await admin("select detail from audit_log where event_id = $1 and detail->>'item' = 'scene' order by id", [ev.id])).toEqual([{ detail: { item: 'scene', on: false } }, { detail: { item: 'scene', on: true } }]);
  });

  it('不是開或關都不收，跟別的一起送時都不改；資料庫函式自己也擋', async () => {
    const ev = await makeEvent();
    for (const flat of ['true', 1, null, {}, []]) {
      const res = await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'broadcast', flat } });
      expect([res.status, res.json.code], JSON.stringify(flat)).toEqual([400, 'bad_scene']);
    }
    await expect(asApp({ userId: owner.id, orgId }, (c) => c.query('select app.set_stage_flat($1, null)', [ev.id]))).rejects.toThrow('fafa:bad_scene');
    expect((await lookOf(ev.id)).look).toMatchObject({ theme: 'roundtable', scene: 'hall' });
  });

  it('別的組織的人改不了；不是成員直接叫資料庫函式也沒用；活動結束後不能改；複製活動帶走這個設定', async () => {
    const ev = await makeEvent('平面版的活動');
    for (const [org, status] of [[other.orgId, 404], [orgId, 403]] as const) {
      expect((await call('PUT', `/api/events/${ev.id}/look`, { user: other.user, org, body: { flat: true } })).status, org).toBe(status);
    }
    expect((await call('PUT', `/api/events/${ev.id}/look`, { body: { flat: true } })).status).toBe(401);
    for (const ctx of [{ userId: other.user.id, orgId }, { userId: other.user.id, orgId: other.orgId }, {}]) {
      await expect(asApp(ctx, (c) => c.query('select app.set_stage_flat($1, true)', [ev.id])), JSON.stringify(ctx)).rejects.toThrow(/fafa:event_not_found|fafa:not_member|fafa:not_signed_in/);
    }
    expect(await flatOf(ev.id)).toBeNull();
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { flat: true } })).status).toBe(200);
    const copyId = ((await api('POST', `/api/events/${ev.id}/copy`, { body: { name: '複製的活動', date: '2028-01-20' } })).json.event as { id: string }).id;
    expect((await lookOf(copyId)).look).toMatchObject({ scene: null });
    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    const res = await api('PUT', `/api/events/${ev.id}/look`, { body: { flat: false } });
    expect([res.status, res.json.code]).toEqual([409, 'event_closed']);
    expect(await flatOf(ev.id)).toBe(true);
  });
});

describe('公開讀取只給主視覺', () => {
  it('用活動編號讀到的只有名稱、顏色、圖片網址；不存在的活動回 404', async () => {
    const ev = await makeEvent('公開看得到的名稱');
    await asApp({ userId: owner.id, orgId }, (c) => c.query(`select app.add_attendee($1, '{"name": "不該出現的人", "employee_no": "SECRET1"}', 'manual')`, [ev.id]));
    const res = await call('GET', `/api/look/${ev.id}`);
    expect(Object.keys(res.json).sort()).toEqual(['look', 'name']);
    expect(Object.keys(res.json.look as object).sort()).toEqual(['bg', 'bgSmall', 'bgs', 'claim', 'custom', 'font', 'fontHash', 'layout', 'logo', 'onPrimary', 'primary', 'rehearsal', 'rules', 'scene', 'seatmap', 'shade', 'texts', 'theme', 'trial', 'winner']);
    expect(res.text).not.toContain('不該出現的人');
    expect(res.text).not.toContain(ev.code);
    expect(res.text).not.toContain(orgId);
    expect(res.headers.get('cache-control')).toBe('no-store');
    // 正式開始後多一個「進行中」：舞台靠它決定要不要留著原本的外觀
    for (const [status, running] of [['checkin_open', true], ['live', true], ['ended', undefined]] as const) {
      await admin('update events set status = $2 where id = $1', [ev.id, status]);
      expect((await call('GET', `/api/look/${ev.id}`)).json.running, status).toBe(running);
    }
    expect((await call('GET', `/api/look/${crypto.randomUUID()}`)).status).toBe(404);
    expect((await call('GET', '/api/look/abc')).status).toBe(404);
  });

  it('參加者換憑證時一併拿到主視覺；開通後不再標試用', async () => {
    const ev = await makeEvent();
    await api('PUT', `/api/events/${ev.id}/look`, { body: { primary: '#000080' } });
    await putBackground(ev.id, RED, BLUE);
    await asApp({ userId: owner.id, orgId }, (c) => c.query(`select app.add_attendee($1, '{"name": "王小明"}', 'manual')`, [ev.id]));
    const [{ secret }] = await admin<{ secret: Buffer }>('select secret from event_secrets where event_id = $1', [ev.id]) as [{ secret: Buffer }];
    const code = await signPersonalCode(new Uint8Array(secret), 1, 1);
    const session = async () => (await call('POST', `/api/a/${ev.code}/session`, { body: { code } })).json.look as LookJson;
    expect(await session()).toMatchObject({ primary: '#000080', onPrimary: '#ffffff', trial: true, bg: expect.stringContaining(`/api/look/${ev.id}/bg-`), bgSmall: expect.stringContaining(`/api/look/${ev.id}/bg_small-`) });
    expect(Object.keys(await session()).sort()).toEqual(['bg', 'bgSmall', 'bgs', 'claim', 'custom', 'font', 'fontHash', 'layout', 'logo', 'onPrimary', 'primary', 'rehearsal', 'rules', 'scene', 'seatmap', 'shade', 'texts', 'theme', 'trial', 'winner']);
    await admin('update events set activated_at = now(), attendee_limit = 100 where id = $1', [ev.id]);
    expect((await session()).trial).toBe(false);
  });
});

describe('複製活動帶走主視覺（AC-PLT-13）', () => {
  it('主色與圖片都複製一份；之後改其中一場不影響另一場', async () => {
    const ev = await makeEvent('原本的活動');
    await api('PUT', `/api/events/${ev.id}/look`, { body: { primary: '#008040' } });
    await api('PUT', `/api/events/${ev.id}/assets/logo`, { raw: RED });
    await putBackground(ev.id, BLUE, GREEN);
    const original = (await lookOf(ev.id)).look;

    const copyId = ((await api('POST', `/api/events/${ev.id}/copy`, { body: { name: '複製的活動', date: '2028-01-20' } })).json.event as { id: string }).id;
    const copy = (await lookOf(copyId)).look;
    const swap = (u: string | null) => u!.replace(ev.id, copyId);
    expect(copy).toEqual({ ...original, logo: swap(original.logo), bg: swap(original.bg), bgSmall: swap(original.bgSmall) });
    expect(Buffer.compare(Buffer.from((await call('GET', copy.logo!)).bytes), Buffer.from(RED))).toBe(0);

    await api('PUT', `/api/events/${copyId}/look`, { body: { primary: '#ff00ff' } });
    await api('DELETE', `/api/events/${copyId}/assets/logo`);
    expect((await lookOf(ev.id)).look).toEqual(original);
    expect((await call('GET', original.logo!)).status).toBe(200);
  });
});

describe('舞台上的得獎者顯示（T11b）', () => {
  const settingsOf = async (id: string) => (await admin<{ s: unknown }>("select settings->'winner' as s from events where id = $1", [id]))[0]!.s;

  it('預設姓名＋部門、不遮名；四種都能選、可以遮名；主視覺、後台都讀得到；記進操作紀錄', async () => {
    const ev = await makeEvent('得獎者顯示');
    expect((await lookOf(ev.id)).look).toMatchObject({ winner: { show: 'name_dept', mask: false } });
    for (const show of ['name', 'name_no', 'name_dept_no', 'name_dept'] as const) {
      for (const mask of [true, false]) {
        const res = await api('PUT', `/api/events/${ev.id}/look`, { body: { winner: { show, mask } } });
        expect(res.status, `${show} ${mask}`).toBe(200);
        expect(res.json.look).toMatchObject({ winner: { show, mask } });
        expect((await lookOf(ev.id)).look).toMatchObject({ winner: { show, mask } });
      }
    }
    // 每次改都通知房間（正在顯示的得獎者要馬上照新的設定）；改別的不通知
    expect(masks.filter((m) => m.eventId === ev.id).map((m) => m.mask)).toEqual([true, false, true, false, true, false, true, false]);
    // 只改得獎者顯示：主題與主色不動
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'broadcast', primary: '#e5182a' } })).status).toBe(200);
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { winner: { show: 'name_no', mask: true } } })).json.look)
      .toMatchObject({ theme: 'broadcast', primary: '#e5182a', winner: { show: 'name_no', mask: true } });
    expect((await api('GET', `/api/events/${ev.id}`)).json.look).toMatchObject({ winner: { show: 'name_no', mask: true } });
    const audit = await admin<{ detail: Record<string, unknown> }>("select detail from audit_log where event_id = $1 and detail->>'item' = 'winner' order by id", [ev.id]);
    expect(audit.at(-1)!.detail).toEqual({ item: 'winner', show: 'name_no', mask: true });
  });

  it('格式不對一律不收，也不會存進去；跟主題一起送時其中一個不行就都不改', async () => {
    const ev = await makeEvent();
    for (const winner of [null, 'name', {}, { show: 'name' }, { mask: true }, { show: 'Name', mask: false }, { show: 'name', mask: 'yes' }, { show: 'name;drop', mask: false }, []]) {
      const res = await api('PUT', `/api/events/${ev.id}/look`, { body: { winner } });
      expect(res.status, JSON.stringify(winner)).toBe(400);
      expect(res.json.code, JSON.stringify(winner)).toBe('bad_winner_display');
    }
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'broadcast', winner: { show: 'nope', mask: false } } })).status).toBe(400);
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'nope', winner: { show: 'name', mask: false } } })).status).toBe(400);
    expect(await settingsOf(ev.id)).toBeNull();
    expect((await lookOf(ev.id)).look).toMatchObject({ theme: 'roundtable', winner: { show: 'name_dept', mask: false } });
    // 資料庫函式自己也擋
    for (const [show, mask] of [['festive', false], [null, false], ['name', null]] as const) {
      await expect(asApp({ userId: owner.id, orgId }, (c) => c.query('select app.set_winner_display($1, $2, $3)', [ev.id, show, mask]))).rejects.toThrow('fafa:bad_winner_display');
    }
  });

  it('別的組織的人改不了；不是成員直接叫資料庫函式也沒用', async () => {
    const ev = await makeEvent();
    for (const org of [other.orgId, orgId]) {
      const res = await call('PUT', `/api/events/${ev.id}/look`, { user: other.user, org, body: { winner: { show: 'name', mask: true } } });
      expect(res.status, org).toBeGreaterThanOrEqual(403);
    }
    expect((await call('PUT', `/api/events/${ev.id}/look`, { body: { winner: { show: 'name', mask: true } } })).status).toBe(401);
    for (const ctx of [{ userId: other.user.id, orgId }, { userId: other.user.id, orgId: other.orgId }, {}]) {
      await expect(asApp(ctx, (c) => c.query("select app.set_winner_display($1, 'name', true)", [ev.id])), JSON.stringify(ctx)).rejects.toThrow(/fafa:event_not_found|fafa:not_member|fafa:not_signed_in/);
    }
    expect(await settingsOf(ev.id)).toBeNull();
  });
});

describe('舞台的抽獎規則文字（T11c，AC-DRW-13）', () => {
  const rulesOf = async (id: string) => (await admin<{ s: unknown }>("select settings->'draw_rules' as s from events where id = $1", [id]))[0]!.s;

  it('預設自動產生（null）；寫了就存整理過的文字；送 null 改回自動；主題不動；記進操作紀錄', async () => {
    const ev = await makeEvent('規則文字');
    expect((await lookOf(ev.id)).look).toMatchObject({ rules: null });
    const res = await api('PUT', `/api/events/${ev.id}/look`, { body: { rules: '  到服務台領獎  \n\n  每人限領一次 ' } });
    expect(res.status, res.text).toBe(200);
    expect(res.json.look).toMatchObject({ rules: '到服務台領獎\n每人限領一次', theme: 'roundtable' });
    expect(await rulesOf(ev.id)).toBe('到服務台領獎\n每人限領一次');
    expect((await call('GET', `/api/look/${ev.id}`)).json.look).toMatchObject({ rules: '到服務台領獎\n每人限領一次' });
    // 空白也當成改回自動
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { rules: '   ' } })).json.look).toMatchObject({ rules: null });
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { rules: '再寫一次' } })).status).toBe(200);
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { rules: null } })).json.look).toMatchObject({ rules: null, theme: 'roundtable' });
    expect(await rulesOf(ev.id)).toBeNull();
    const audit = await admin<{ detail: Record<string, unknown> }>("select detail from audit_log where event_id = $1 and detail->>'item' = 'rules' order by id", [ev.id]);
    expect(audit.map((a) => a.detail.custom)).toEqual([true, false, true, false]);
  });

  it('太多行、太長、控制字元、不是文字都不收；資料庫函式自己也擋', async () => {
    const ev = await makeEvent();
    for (const rules of ['一\n二\n三\n四\n五\n六\n七\n八\n九', '字'.repeat(301), 'a\u0007b', 'a\u0085b', 42, ['x'], { a: 1 }]) {
      const res = await api('PUT', `/api/events/${ev.id}/look`, { body: { rules } });
      expect(res.status, JSON.stringify(rules)).toBe(400);
      expect(res.json.code, JSON.stringify(rules)).toBe('bad_draw_rules');
    }
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'broadcast', rules: 'a\u0007b' } })).status).toBe(400);
    expect((await lookOf(ev.id)).look).toMatchObject({ theme: 'roundtable', rules: null });
    // 審查回歸：資料庫的上限和 API 一樣是 300 字（不算換行），C1 控制字元也擋
    for (const text of ['   ', 'a\u0007b', 'a\u0085b', 'a\u009bb', '一\n二\n三\n四\n五\n六\n七\n八\n九', '字'.repeat(301), '字'.repeat(1001)]) {
      await expect(asApp({ userId: owner.id, orgId }, (c) => c.query('select app.set_draw_rules($1, $2)', [ev.id, text])), JSON.stringify(text)).rejects.toThrow('fafa:bad_draw_rules');
    }
    expect(await rulesOf(ev.id)).toBeNull();
    // 300 字分在 8 行（換行不算字數）：收
    const full = Array.from({ length: 8 }, (_, i) => '字'.repeat(i < 4 ? 38 : 37)).join('\n');
    await asApp({ userId: owner.id, orgId }, (c) => c.query('select app.set_draw_rules($1, $2)', [ev.id, full]));
    expect(await rulesOf(ev.id)).toBe(full);
  });

  it('別的組織的人改不了；不是成員直接叫資料庫函式也沒用', async () => {
    const ev = await makeEvent();
    for (const org of [other.orgId, orgId]) {
      expect((await call('PUT', `/api/events/${ev.id}/look`, { user: other.user, org, body: { rules: '偷改' } })).status, org).toBeGreaterThanOrEqual(403);
    }
    expect((await call('PUT', `/api/events/${ev.id}/look`, { body: { rules: '偷改' } })).status).toBe(401);
    for (const ctx of [{ userId: other.user.id, orgId }, { userId: other.user.id, orgId: other.orgId }, {}]) {
      await expect(asApp(ctx, (c) => c.query("select app.set_draw_rules($1, '偷改')", [ev.id])), JSON.stringify(ctx)).rejects.toThrow(/fafa:event_not_found|fafa:not_member|fafa:not_signed_in/);
    }
    expect(await rulesOf(ev.id)).toBeNull();
  });
});

describe('自訂的領獎說明（AC-DRW-13）', () => {
  const noteOf = async (id: string) => (await admin<{ s: unknown }>("select settings->'claim_note' as s from events where id = $1", [id]))[0]!.s;
  const NOTE = '請到舞台左側服務台，九點半前領獎';

  it('預設沒有；寫了就存整理過的一行；送 null 或空白就拿掉；別的設定不動；記進操作紀錄（不記內容）', async () => {
    const ev = await makeEvent('領獎說明');
    expect((await lookOf(ev.id)).look).toMatchObject({ claim: null });
    const res = await api('PUT', `/api/events/${ev.id}/look`, { body: { claim: `  ${NOTE}　 ` } });
    expect(res.status, res.text).toBe(200);
    expect(res.json.look).toMatchObject({ claim: NOTE, rules: null, theme: 'roundtable' });
    expect(await noteOf(ev.id)).toBe(NOTE);
    expect((await call('GET', `/api/look/${ev.id}`)).json.look).toMatchObject({ claim: NOTE });
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { claim: '   ' } })).json.look).toMatchObject({ claim: null });
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { claim: '<b>服務台</b>', rules: '自己寫' } })).json.look).toMatchObject({ claim: '<b>服務台</b>', rules: '自己寫' });
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { claim: null } })).json.look).toMatchObject({ claim: null, rules: '自己寫' });
    expect(await noteOf(ev.id)).toBeNull();
    const audit = await admin<{ action: string; detail: Record<string, unknown> }>("select action, detail from audit_log where event_id = $1 and detail->>'item' = 'claim' order by id", [ev.id]);
    expect(audit.map((a) => a.detail)).toEqual([true, false, true, false].map((custom) => ({ item: 'claim', custom })));
    expect(new Set(audit.map((a) => a.action))).toEqual(new Set(['event.branding']));
  });

  it('太長、換行、控制字元、不是文字都不收；跟別的一起送時都不改；資料庫函式自己也擋', async () => {
    const ev = await makeEvent();
    for (const claim of ['字'.repeat(81), '第一行\n第二行', 'a\u0007b', 'a\u0085b', 'a\u2028b', 42, ['x'], { a: 1 }, true]) {
      const res = await api('PUT', `/api/events/${ev.id}/look`, { body: { claim } });
      expect([res.status, res.json.code], JSON.stringify(claim)).toEqual([400, 'bad_claim_note']);
    }
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'broadcast', claim: 'a\u0007b' } })).status).toBe(400);
    expect((await lookOf(ev.id)).look).toMatchObject({ theme: 'roundtable', claim: null });
    for (const text of ['', '   ', ' 前後有空白 ', '第一行\n第二行', 'a\tb', 'a\u009bb', 'a\u2029b', '字'.repeat(81)]) {
      await expect(asApp({ userId: owner.id, orgId }, (c) => c.query('select app.set_claim_note($1, $2)', [ev.id, text])), JSON.stringify(text)).rejects.toThrow('fafa:bad_claim_note');
    }
    expect(await noteOf(ev.id)).toBeNull();
    // 剛好 80 個字（罕見字算一個字）：收
    const full = '𠮷'.repeat(80);
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { claim: full } })).json.look).toMatchObject({ claim: full });
  });

  it('別的組織的人改不了；不是成員直接叫資料庫函式也沒用；活動結束後不能改', async () => {
    const ev = await makeEvent();
    for (const [org, status] of [[other.orgId, 404], [orgId, 403]] as const) {
      expect((await call('PUT', `/api/events/${ev.id}/look`, { user: other.user, org, body: { claim: '偷改' } })).status, org).toBe(status);
    }
    expect((await call('PUT', `/api/events/${ev.id}/look`, { body: { claim: '偷改' } })).status).toBe(401);
    for (const ctx of [{ userId: other.user.id, orgId }, { userId: other.user.id, orgId: other.orgId }, {}]) {
      await expect(asApp(ctx, (c) => c.query("select app.set_claim_note($1, '偷改')", [ev.id])), JSON.stringify(ctx)).rejects.toThrow(/fafa:event_not_found|fafa:not_member|fafa:not_signed_in/);
    }
    expect(await noteOf(ev.id)).toBeNull();
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { claim: NOTE } })).status).toBe(200);
    for (const status of ['ended', 'readonly']) {
      await admin('update events set status = $2 where id = $1', [ev.id, status]);
      const res = await api('PUT', `/api/events/${ev.id}/look`, { body: { claim: '改掉' } });
      expect([res.status, res.json.code], status).toEqual([409, 'event_closed']);
    }
    expect(await noteOf(ev.id)).toBe(NOTE);
  });

  it('複製活動帶走領獎說明；之後改其中一場不影響另一場', async () => {
    const ev = await makeEvent('有領獎說明的活動');
    await api('PUT', `/api/events/${ev.id}/look`, { body: { claim: NOTE } });
    const copyId = ((await api('POST', `/api/events/${ev.id}/copy`, { body: { name: '複製的活動', date: '2028-01-20' } })).json.event as { id: string }).id;
    expect((await lookOf(copyId)).look).toMatchObject({ claim: NOTE });
    await api('PUT', `/api/events/${copyId}/look`, { body: { claim: null } });
    expect((await lookOf(ev.id)).look).toMatchObject({ claim: NOTE });
  });
});

describe('背景圖上的遮罩（AC-CON-10）', () => {
  it('存得進去、公開的主視覺讀得到；沒調過是預設，拉到最淡（0）也存得住；亂填的不收；別人改不了；複製活動帶走', async () => {
    const ev = await makeEvent('遮罩');
    expect((await lookOf(ev.id)).look).toMatchObject({ shade: 60 });
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { shade: 45 } })).json.look).toMatchObject({ shade: 45, theme: 'roundtable' });
    expect((await lookOf(ev.id)).look).toMatchObject({ shade: 45 });
    for (const shade of [-1, 101, 2.5, '30', null, true]) {
      const res = await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'broadcast', shade } });
      expect([res.status, res.json.code], String(shade)).toEqual([400, 'bad_shade']);
    }
    for (const n of [null, 101, -1]) await expect(asApp({ userId: owner.id, orgId }, (c) => c.query('select app.set_stage_shade($1, $2)', [ev.id, n]))).rejects.toThrow('fafa:bad_shade');
    for (const [org, status] of [[other.orgId, 404], [orgId, 403]] as const) expect((await call('PUT', `/api/events/${ev.id}/look`, { user: other.user, org, body: { shade: 10 } })).status).toBe(status);
    const copyId = ((await api('POST', `/api/events/${ev.id}/copy`, { body: { name: '複製遮罩', date: '2028-01-20' } })).json.event as { id: string }).id;
    expect((await lookOf(copyId)).look).toMatchObject({ shade: 45 });
    await api('PUT', `/api/events/${ev.id}/look`, { body: { shade: 0 } });
    expect((await lookOf(ev.id)).look).toMatchObject({ shade: 0 });
    expect(await admin("select settings->'shade' as s from events where id = $1", [ev.id])).toEqual([{ s: 0 }]);
    expect(await admin("select detail from audit_log where event_id = $1 and detail->>'item' = 'shade' order by id", [ev.id])).toEqual([{ detail: { item: 'shade', value: 45 } }, { detail: { item: 'shade', value: 0 } }]);
  });

  it('審查回歸：以前拉到 0 的活動（沒存值）補回 0；沒調過的、存著別的值的都不動', async () => {
    const [zero, never, kept] = [await makeEvent('以前拉到最淡'), await makeEvent('沒調過'), await makeEvent('調過')];
    for (const shade of [45, 0]) await api('PUT', `/api/events/${zero.id}/look`, { body: { shade } });
    for (const shade of [0, 45]) await api('PUT', `/api/events/${kept.id}/look`, { body: { shade } });
    // 舊版存 0 是把這一欄拿掉
    await admin("update events set settings = settings - 'shade' where id = $1", [zero.id]);
    const sql = readFileSync(new URL('../../../supabase/migrations/20270128000057_shade_default.sql', import.meta.url), 'utf8');
    await admin(/^with last as[\s\S]*?;$/m.exec(sql)![0]);
    expect(await Promise.all([zero, never, kept].map(async (ev) => ((await lookOf(ev.id)).look as { shade?: number }).shade))).toEqual([0, 60, 45]);
  });
});

describe('大螢幕的標題文字（AC-CUS-01、12、13、15）', () => {
  const textsOf = async (id: string) => (await admin<{ s: unknown }>("select settings->'texts' as s from events where id = $1", [id]))[0]!.s;
  it('存進去馬上讀得到，只改這一項；清空回到預設；複製活動會帶走', async () => {
    const ev = await makeEvent('改字的尾牙');
    const put = (texts: unknown) => api('PUT', `/api/events/${ev.id}/look`, { body: { texts } });
    await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'ticket', primary: '#123456' } });
    const res = await put({ title: '  沃克思之夜 ', cheer: '{人數} 位幸運兒！', sub: '' });
    expect(res.status).toBe(200);
    expect(res.json.look).toMatchObject({ theme: 'ticket', primary: '#123456', texts: { title: '沃克思之夜', cheer: '{人數} 位幸運兒！' } });
    expect((await lookOf(ev.id)).look).toMatchObject({ texts: { title: '沃克思之夜', cheer: '{人數} 位幸運兒！' } });
    const copy = await api('POST', `/api/events/${ev.id}/copy`, { body: { name: '明年的尾牙', date: '2028-01-21' } });
    expect(copy.status, JSON.stringify(copy.json)).toBeLessThan(300);
    expect(await textsOf((copy.json.event as { id: string }).id)).toEqual({ title: '沃克思之夜', cheer: '{人數} 位幸運兒！' });
    expect((await put({})).json.look).toMatchObject({ texts: {} });
    expect(await textsOf(ev.id)).toBeNull();
  });
  it('太長、不認得的項目、不是文字：不收，原本的留著；資料庫自己也擋', async () => {
    const ev = await makeEvent();
    await api('PUT', `/api/events/${ev.id}/look`, { body: { texts: { welcome: '回家囉' } } });
    for (const texts of ['x', [], { qr: '掃這裡' }, { title: '字'.repeat(41) }, { title: '一\n二' }, { sub: 5 }]) {
      const res = await api('PUT', `/api/events/${ev.id}/look`, { body: { texts } });
      expect([res.status, res.json.code], JSON.stringify(texts)).toEqual([400, 'bad_stage_texts']);
    }
    expect(await textsOf(ev.id)).toEqual({ welcome: '回家囉' });
    for (const bad of ['{"qr":"x"}', '{"title":5}', '[]', JSON.stringify({ title: 'x'.repeat(3000) })])
      await expect(asApp({ userId: owner.id, orgId }, (c) => c.query('select app.set_stage_texts($1, $2::jsonb)', [ev.id, bad]))).rejects.toThrow(/bad_stage_texts/);
  });
  it('別家公司改不到；活動結束後不能改', async () => {
    const ev = await makeEvent();
    expect((await call('PUT', `/api/events/${ev.id}/look`, { user: other.user, org: other.orgId, body: { texts: { title: '改掉' } } })).status).toBeGreaterThanOrEqual(400);
    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { texts: { title: '改掉' } } })).status).toBeGreaterThanOrEqual(400);
    expect(await textsOf(ev.id)).toBeNull();
  });
});

describe('大螢幕自己排位置（AC-CUS-06、12、13、15）', () => {
  const layoutOf = async (id: string) => (await admin<{ s: unknown }>("select settings->'layout' as s from events where id = $1", [id]))[0]!.s;
  it('存進去馬上讀得到；只改這一項；複製活動會帶走；全部照主題就拿掉', async () => {
    const ev = await makeEvent('排位置的尾牙');
    const put = (layout: unknown) => api('PUT', `/api/events/${ev.id}/look`, { body: { layout } });
    await api('PUT', `/api/events/${ev.id}/look`, { body: { texts: { title: '沃克思之夜' } } });
    const own = { standby: LAYOUT_START.standby, intro: LAYOUT_START.intro };
    expect((await put(own)).json.look).toMatchObject({ layout: own, texts: { title: '沃克思之夜' } });
    expect((await lookOf(ev.id)).look).toMatchObject({ layout: own });
    const copy = await api('POST', `/api/events/${ev.id}/copy`, { body: { name: '明年的尾牙', date: '2028-01-21' } });
    expect(await layoutOf((copy.json.event as { id: string }).id)).toEqual(own);
    expect((await put({})).json.look).toMatchObject({ layout: {} });
    expect(await layoutOf(ev.id)).toBeNull();
  });
  it('不合格的不收，原本的留著；資料庫自己也擋；別家公司與已結束的活動改不到', async () => {
    const ev = await makeEvent();
    const own = { standby: LAYOUT_START.standby };
    await api('PUT', `/api/events/${ev.id}/look`, { body: { layout: own } });
    for (const layout of ['x', [], { draw: {} }, { standby: { title: { x: 1, y: 1, s: 100, a: 'l' } } }, { standby: { ...LAYOUT_START.standby, title: { x: 101, y: 1, s: 100, a: 'l' } } }]) {
      const res = await api('PUT', `/api/events/${ev.id}/look`, { body: { layout } });
      expect([res.status, res.json.code], JSON.stringify(layout)).toEqual([400, 'bad_stage_layout']);
    }
    for (const bad of ['{"draw":{}}', '{"standby":5}', '[]', JSON.stringify({ standby: { a: 'x'.repeat(5000) } })])
      await expect(asApp({ userId: owner.id, orgId }, (c) => c.query('select app.set_stage_layout($1, $2::jsonb)', [ev.id, bad]))).rejects.toThrow(/bad_stage_layout/);
    expect((await call('PUT', `/api/events/${ev.id}/look`, { user: other.user, org: other.orgId, body: { layout: {} } })).status).toBeGreaterThanOrEqual(400);
    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    expect((await api('PUT', `/api/events/${ev.id}/look`, { body: { layout: {} } })).status).toBeGreaterThanOrEqual(400);
    expect(await layoutOf(ev.id)).toEqual(own);
  });
});

describe('大螢幕的字體（AC-CUS-03）', () => {
  it('存進去馬上讀得到、只改這一項；認不得的不收；複製會帶走；別家公司與結束後改不到', async () => {
    const ev = await makeEvent('換字體的尾牙');
    const put = (font: unknown) => api('PUT', `/api/events/${ev.id}/look`, { body: { font } });
    await api('PUT', `/api/events/${ev.id}/look`, { body: { theme: 'ticket', primary: '#123456' } });
    expect((await put('kai')).json.look).toMatchObject({ font: 'kai', theme: 'ticket', primary: '#123456' });
    expect((await lookOf(ev.id)).look).toMatchObject({ font: 'kai' });
    for (const bad of ['comic', '', 5, {}, 'constructor']) expect([(await put(bad)).status, (await put(bad)).json.code], JSON.stringify(bad)).toEqual([400, 'bad_stage_font']);
    await expect(asApp({ userId: owner.id, orgId }, (c) => c.query("select app.set_stage_font($1, 'comic')", [ev.id]))).rejects.toThrow(/bad_stage_font/);
    const copy = await api('POST', `/api/events/${ev.id}/copy`, { body: { name: '明年的尾牙', date: '2028-01-21' } });
    expect((await lookOf((copy.json.event as { id: string }).id)).look).toMatchObject({ font: 'kai' });
    expect((await call('PUT', `/api/events/${ev.id}/look`, { user: other.user, org: other.orgId, body: { font: 'round' } })).status).toBeGreaterThanOrEqual(400);
    expect((await put(null)).json.look).toMatchObject({ font: null });
    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    expect((await put('round')).status).toBeGreaterThanOrEqual(400);
  });
});
