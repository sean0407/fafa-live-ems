import { photoProblem } from '../packages/core/src/photo-wall';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';
import preact from '@preact/preset-vite';
import { FAKE_EVENT, fakeConsole, fakePhoto, photoRows, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk } from './helpers';

// 照片牆（AC-GAM-14、15）：控台選圖案與管理照片、大螢幕拼圖案、手機傳照片。伺服器是假的。設 SHOTS=資料夾 會存截圖。

const SHOTS = process.env.SHOTS;
const THEMES = ['roundtable', 'ticket', 'newspaper', 'broadcast', 'blank'] as const;
let live: { server: ViteDevServer; base: string }, phone: ViteDevServer, phoneBase = '';
test.beforeAll(async ({}, info) => {
  live = await serveConsole();
  phone = await createServer({ configFile: false, root: resolve('apps/attendee'), base: '/a/', plugins: [preact()], cacheDir: info.outputPath('vite'), logLevel: 'error', server: { host: '127.0.0.1', port: 0 } });
  await phone.listen();
  const at = phone.httpServer!.address();
  phoneBase = `http://127.0.0.1:${typeof at === 'object' && at ? at.port : 0}`;
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});
test.afterAll(async () => { await phone?.close(); await live?.server.close(); });
const shot = async (page: Page, name: string) => { if (SHOTS) { await page.waitForTimeout(500); await page.screenshot({ path: `${SHOTS}/t71-${name}.png` }); } };

// ---- 控台 ----
async function desk(page: Page, o: FakeOptions, width: number) {
  await page.setViewportSize({ width, height: width < 700 ? 800 : 860 });
  const fake = await fakeConsole(page, { people: 120, party: true, ...o });
  await page.goto(`${live.base}/live/console/${FAKE_EVENT}`);
  await page.getByTestId('work-party').click();
  await page.getByTestId('party-kind-photo').click();
  return fake;
}
for (const width of [320, 375, 1280, 1366, 1440]) {
  test(`AC-GAM-14、15 控台 ${width}：選圖案有預覽、投放就開始收；拿掉、通過、停止某個人、停止收照片`, async ({ page }) => {
    const fake = await desk(page, {}, width);
    const cue = page.getByTestId('cue').getByTestId('photo-wall'), put = page.getByTestId('party-start');
    await expect(cue).toHaveAttribute('data-shape', 'heart');
    await page.getByTestId('photo-shape-text').click();
    await expect(put).toBeDisabled();
    await page.getByTestId('photo-words').fill('春酒');
    await expect(cue).toHaveAttribute('data-shape', 'text');
    await shot(page, `con-${width}-0-setup`);
    await put.click();
    await expect(page.getByTestId('console-scene')).toHaveText('照片牆');
    expect(fake.photo.setup).toMatchObject({ shape: 'text', words: '春酒', open: true });
    fake.photo.rows.push(...photoRows(24)); fake.sendPhotos();
    await expect(page.getByTestId('photo-grid').locator('li')).toHaveCount(24);
    // 先看過再上牆：馬上生效，不必重新投放
    await page.getByTestId('photo-review').selectOption('1');
    await expect.poll(() => fake.photo.setup.review).toBe(true);
    fake.photo.rows.push(...photoRows(3, 24).map((r) => ({ ...r, wait: true }))); fake.sendPhotos();
    await expect(page.getByTestId('photo-wait')).toHaveText('等你看 3 張');
    await page.getByTestId('photo-grid').locator('button').first().click();
    await expect(page.getByTestId('photo-pick')).toContainText('第 27 桌');
    await page.getByTestId('photo-pick').scrollIntoViewIfNeeded();
    if (width < 700) await expectMobileLayoutOk(page);
    await page.getByTestId('photo-pick').scrollIntoViewIfNeeded();
    await shot(page, `con-${width}-1-pick`);
    await page.getByTestId('photo-ok').click();
    await expect(page.getByTestId('photo-wait')).toHaveText('等你看 2 張');
    await page.getByTestId('photo-ok-all').click();
    await expect(page.getByTestId('photo-wait')).toHaveCount(0);
    await page.getByTestId('photo-grid').locator('button').first().click();
    await page.getByTestId('photo-off').click();
    await expect(page.getByTestId('photo-grid').locator('li')).toHaveCount(26);
    await page.getByTestId('photo-grid').locator('button').first().click();
    await page.getByTestId('photo-block').click();
    await expect(page.getByTestId('photo-grid').locator('li')).toHaveCount(25);
    await expect(page.getByTestId('photo-blocked')).toContainText('已停止');
    await page.getByTestId('photo-open').click();
    await expect(page.getByTestId('photo-open')).toHaveText('繼續收照片');
    await page.getByTestId('photo-blocked').scrollIntoViewIfNeeded();
    await shot(page, `con-${width}-2-manage`);
    if (width < 700) await expectMobileLayoutOk(page);
  });
}
test('AC-GAM-15 玩別的遊戲時還是看得到照片，馬上能拿掉；重新整理停在照片牆', async ({ page }) => {
  const fake = await desk(page, { photos: 12 }, 1366);
  await page.getByTestId('party-start').click();
  await expect(page.getByTestId('console-scene')).toHaveText('照片牆');
  await page.getByTestId('party-kind-rps').click();
  await page.getByTestId('party-start').click();
  await expect(page.getByTestId('party-main')).toBeVisible();
  await page.getByTestId('photo-grid').locator('button').first().click();
  await page.getByTestId('photo-off').click();
  await expect.poll(() => fake.photo.rows.length).toBe(11);
  await shot(page, 'con-with-game');
});
test('AC-GAM-14 沒上傳 Logo、舞台是更新前的畫面：說明原因，不能投放', async ({ page }) => {
  await desk(page, { stages: [{ s: 'standby' }] } as FakeOptions, 1366);
  await expect(page.getByTestId('cue')).toContainText('請到舞台視窗重新整理');
  await expect(page.getByTestId('party-start')).toBeDisabled();
  await page.getByTestId('photo-shape-logo').click();
  await expect(page.getByTestId('cue')).toContainText('上傳 Logo');
});

// ---- 大螢幕 ----
async function stage(page: Page, o: object, size = { width: 1280, height: 720 }) {
  await page.setViewportSize(size);
  const fake = await fakeConsole(page, { people: 120, party: true, report: true, ...o } as FakeOptions);
  await page.goto(`${live.base}/live/stage/${FAKE_EVENT}`);
  await expect(page.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  fake.say({ t: 'scene', seq: 9, s: 'photos' });
  await expect(page.getByTestId('photo-wall')).toBeVisible();
  return fake;
}
/** 格子都在紙裡面、彼此不重疊；回傳一格多寬 */
const tiles = (page: Page) => page.evaluate(() => {
  const area = document.querySelector('.photo-wall-area')!.getBoundingClientRect();
  const rs = [...document.querySelectorAll('.photo-tile, .photo-cell, .photo-copy')].map((x) => x.getBoundingClientRect());
  const out = rs.filter((r) => r.left < area.left - 1 || r.right > area.right + 1 || r.top < area.top - 1 || r.bottom > area.bottom + 1).length;
  let hit = 0;
  for (let i = 0; i < rs.length; i++) for (let j = i + 1; j < rs.length; j++) if (Math.min(rs[i]!.right, rs[j]!.right) - Math.max(rs[i]!.left, rs[j]!.left) > 1 && Math.min(rs[i]!.bottom, rs[j]!.bottom) - Math.max(rs[i]!.top, rs[j]!.top) > 1) hit++;
  return { out, hit, w: rs[0]!.width, photos: document.querySelectorAll('.photo-tile').length };
});
for (const theme of THEMES) {
  test(`AC-GAM-14 大螢幕 ${theme}：1、10、100、500 張都放得下，張數多就變小`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const fake = await stage(page, { theme, ...(theme === 'blank' ? { solid: true } : {}), photos: 1 });
    let last = Infinity;
    for (const n of [1, 10, 100, 500]) {
      fake.photo.rows = photoRows(n); fake.sendPhotos();
      await expect(page.getByTestId('photo-wall')).toHaveAttribute('data-count', String(n));
      await expect(page.locator('.photo-tile')).toHaveCount(n);
      await expect(page.getByTestId('photo-qr')).toBeVisible();
      const t = await tiles(page);
      expect(t).toMatchObject({ out: 0, hit: 0, photos: n });
      expect(t.w).toBeLessThanOrEqual(last); last = t.w;
      await shot(page, `stage-${theme}-${n}`);
    }
    await expect(page.locator('body')).not.toContainText('測試');
  });
}
for (const [name, setup] of [['square', { shape: 'square' }], ['circle', { shape: 'circle' }], ['star', { shape: 'star' }], ['word2', { shape: 'text', words: '春酒' }], ['word8', { shape: 'text', words: '沃克思2027' }], ['en', { shape: 'text', words: 'LOVE' }], ['one', { shape: 'text', words: '龍' }], ['word4', { shape: 'text', words: '新年快樂' }]] as const) {
  test(`AC-GAM-14 大螢幕圖案 ${name}：放得下、看得出形狀`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const fake = await stage(page, { photos: 40, photoSetup: { open: true, ...setup } }, { width: 1920, height: 1080 });
    await expect(page.locator('.photo-tile')).toHaveCount(40);
    await page.waitForTimeout(600);
    expect(await tiles(page)).toMatchObject({ out: 0, hit: 0, photos: 40 });
    await shot(page, `shape-${name}-40`);
    fake.photo.rows = photoRows(300); fake.sendPhotos();
    await expect(page.locator('.photo-tile')).toHaveCount(300);
    expect(await tiles(page)).toMatchObject({ out: 0, hit: 0 });
    await shot(page, `shape-${name}-300`);
  });
}
test('AC-GAM-14 新照片先放大再進牆；拿掉的馬上不見；停止收照片就不放 QR；斷線時牆還在', async ({ page }) => {
  const fake = await stage(page, { photos: 30 });
  await expect(page.locator('.photo-tile')).toHaveCount(30);
  await expect(page.locator('.photo-hero')).toHaveCount(0);
  fake.photo.rows.push(...photoRows(1, 30)); fake.sendPhotos();
  await expect(page.locator('.photo-hero')).toBeVisible();
  await expect.poll(async () => (await page.locator('.photo-hero').boundingBox())?.height ?? 0).toBeGreaterThan(350);
  await shot(page, 'stage-hero');
  // 飛進牆裡的途中比例不變，不會先變成一條細線
  const shape = () => page.locator('.photo-hero').evaluateAll((l) => l.map((x) => { const r = x.getBoundingClientRect(); return [r.width / r.height, r.width]; })[0] ?? null);
  const first = (await shape())!, seen: number[][] = [];
  for (let i = 0; i < 60; i++) { const s = await shape(); if (!s) break; seen.push(s); await page.waitForTimeout(40); }
  expect(Math.max(...seen.map(([r]) => Math.abs(r! - first[0]!)))).toBeLessThan(0.05);
  expect(Math.min(...seen.map(([, w]) => w!))).toBeLessThan(first[1]! / 2);
  await expect(page.locator('.photo-tile')).toHaveCount(31, { timeout: 5000 });
  await expect(page.locator('.photo-hero')).toHaveCount(0);
  // 正在放大的那一張被拿掉：馬上收起來
  fake.photo.rows.push(...photoRows(1, 31)); fake.sendPhotos();
  await expect(page.locator('.photo-hero')).toBeVisible();
  fake.photo.rows.pop(); fake.sendPhotos();
  await expect(page.locator('.photo-hero')).toHaveCount(0);
  fake.photo.rows.splice(3, 2); fake.sendPhotos();
  await expect(page.locator('.photo-tile')).toHaveCount(29);
  // 拿掉的那兩張，補空格用的也一起不見
  expect(await page.locator('.photo-copy').evaluateAll((l) => l.filter((x) => /-00000000000[34]-/.test((x as HTMLImageElement).src)).length)).toBe(0);
  // 一次來 20 張：最多演 10 張，全部都會進牆
  fake.photo.rows.push(...photoRows(20, 40)); fake.sendPhotos();
  await expect(page.locator('.photo-tile')).toHaveCount(49, { timeout: 25_000 });
  fake.photo.setup.open = false; fake.sendPhotos();
  await expect(page.getByTestId('photo-qr')).toHaveCount(0);
  await shot(page, 'stage-closed');
  fake.room.down = true; fake.drop();
  await expect(page.locator('.photo-tile')).toHaveCount(49);
});

// ---- 手機 ----
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
/** 一張真的 PNG */
function png(w: number, h: number): Buffer {
  const crc = (b: Buffer) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0); } return ~c >>> 0; };
  const part = (t: string, d: Buffer) => { const n = Buffer.alloc(4), e = Buffer.alloc(4), body = Buffer.concat([Buffer.from(t), d]); n.writeUInt32BE(d.length); e.writeUInt32BE(crc(body)); return Buffer.concat([n, body, e]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * (w * 3 + 1) + 1 + x * 3; raw[i] = (x * 255) / w; raw[i + 1] = (y * 255) / h; raw[i + 2] = 140; }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), part('IHDR', head), part('IDAT', deflateSync(raw)), part('IEND', Buffer.alloc(0))]);
}
async function attend(page: Page, o: { theme?: string; checkedIn?: boolean; on?: boolean; review?: boolean; party?: object; prizes?: object[] }, width: number) {
  const room: { ws: WebSocketRoute | null } = { ws: null };
  const wall = { per: 3, used: 0, blocked: false, open: o.on ?? true, photos: [] as { id: string; hash: string; wait: boolean }[] };
  const sent: string[] = [], fail: { next: { status: number; error: string } | null } = { next: null };
  await page.setViewportSize({ width, height: 568 });
  // 實際送出去的檔案：在頁面裡留一份（WebKit 的測試工具讀不到上傳的內容）
  await page.addInitScript(() => {
    const real = window.fetch; const w = window as unknown as { put: number[][] }; w.put = [];
    window.fetch = async (u, o) => { if (o?.method === 'PUT' && o.body instanceof Blob) w.put.push([...new Uint8Array(await o.body.arrayBuffer())]); return real(u, o); };
  });
  await page.route('**/api/a/abcd2345/session', (route) => route.fulfill({ json: {
    token: `${b64({ a: 'a1', x: Math.floor(Date.now() / 1000) + 600 })}.sig`, eventId: '00000000-0000-4000-8000-000000000001', shard: 0, eventName: '2027 春酒晚會', you: { name: '林志強', table: '第 3 桌' }, seats: null,
    look: { theme: o.theme ?? 'roundtable', primary: '#d9232e', onPrimary: '#ffffff', trial: false, rehearsal: false, logo: null, bg: null, bgSmall: null, seatmap: null },
    checkedIn: o.checkedIn ?? true, selfCheckin: 'static', checkin: 'open', prizes: o.prizes ?? [] } }));
  await page.route('**/api/a/prizes', (route) => route.fulfill({ json: { prizes: o.prizes ?? [] } }));
  await page.route(/\/api\/look\/.*photo-/, (route) => route.fulfill({ contentType: 'image/svg+xml', body: fakePhoto(new URL(route.request().url()).pathname) }));
  await page.route(/\/api\/a\/photos(\/drop)?$/, (route) => {
    const r = route.request();
    if (fail.next) { const f = fail.next; fail.next = null; return route.fulfill({ status: f.status, json: { error: f.error } }); }
    if (r.method() === 'PUT') { const [row] = photoRows(1, sent.length + 1); sent.push(r.headers()['content-type'] ?? ''); wall.used += 1; wall.photos.unshift({ id: row!.id, hash: row!.hash, wait: !!o.review }); }
    if (r.url().endsWith('/drop')) { const id = (r.postDataJSON() as { id: string }).id; wall.photos = wall.photos.filter((p) => p.id !== id); wall.used -= 1; }
    return route.fulfill({ json: wall });
  });
  await page.routeWebSocket(/\/ws\/a\//, (ws) => { room.ws = ws; ws.onMessage((raw) => {
    const m = JSON.parse(String(raw)) as { t: string; c?: number };
    if (m.t === 'hello') ws.send(JSON.stringify({ t: 'welcome', now: Date.now(), seq: 1, scene: 'photos', quiz: null, party: o.party ?? null, photo: wall.open ? wall.per : 0 }));
    if (m.t === 'time') ws.send(JSON.stringify({ t: 'time', c: m.c, s: Date.now() }));
    if (m.t === 'ping') ws.send(JSON.stringify({ t: 'pong' }));
  }); });
  await page.goto(`${phoneBase}/a/abcd2345#t=personal-code-1`);
  await expect(page.getByTestId('attendee-page')).toBeVisible();
  return { sent, wall, fail, say: (m: object) => room.ws!.send(JSON.stringify(m)) };
}
const choose = (page: Page) => page.getByTestId('photo-file').setInputFiles({ name: '合照.png', mimeType: 'image/png', buffer: png(1600, 1200) });

for (const width of [320, 375]) for (const theme of THEMES) {
  test(`AC-GAM-15 手機 ${width} ${theme}：先預覽再送、縮小成 640 以內的 JPEG、刪掉自己的`, async ({ page }) => {
    const p = await attend(page, { theme }, width);
    await expect(page.getByTestId('photo-card')).toContainText('照片會出現在大螢幕');
    await expect(page.getByTestId('photo-left')).toHaveText('還可以傳 3 張');
    await shot(page, `phone-${theme}-${width}-0`);
    await choose(page);
    await expect(page.getByTestId('photo-preview')).toBeVisible();
    expect(p.sent).toHaveLength(0);
    await page.getByTestId('photo-send').scrollIntoViewIfNeeded();
    await expectMobileLayoutOk(page);
    await page.getByTestId('photo-send').scrollIntoViewIfNeeded();
    await shot(page, `phone-${theme}-${width}-1`);
    await page.getByTestId('photo-send').click();
    await expect(page.getByTestId('photo-note')).toHaveText('傳好了，請看大螢幕！');
    expect(p.sent).toEqual(['image/jpeg']);
    const jpg = await page.evaluate(() => (window as unknown as { put: number[][] }).put[0]!);
    // 和伺服器收件時同一個檢查：iPhone 的瀏覽器重存時會自己補拍攝資訊的欄位，送出前要拿掉
    expect(photoProblem(Uint8Array.from(jpg))).toBeNull();
    const size = await page.evaluate(async (b) => { const m = await createImageBitmap(new Blob([Uint8Array.from(b)], { type: 'image/jpeg' })); return [m.width, m.height]; }, jpg);
    expect(size).toEqual([640, 480]);
    await choose(page); await page.getByTestId('photo-send').click();
    await expect(page.getByTestId('photo-mine').locator('li')).toHaveCount(2);
    await page.getByTestId('photo-mine').scrollIntoViewIfNeeded();
    await expectMobileLayoutOk(page);
    await page.getByTestId('photo-mine').scrollIntoViewIfNeeded();
    await shot(page, `phone-${theme}-${width}-2`);
    await page.getByTestId('photo-mine').locator('button').first().click();
    await page.getByRole('button', { name: '確定刪除' }).click();
    await expect(page.getByTestId('photo-mine').locator('li')).toHaveCount(1);
    await expect(page.locator('body')).not.toContainText('測試');
  });
}
test('AC-GAM-15 手機：沒報到、沒在收都看不到；張數用完、先看過、被停止、出錯都說得清楚', async ({ page }) => {
  const p = await attend(page, { on: false, review: true }, 320);
  await page.waitForTimeout(400);
  await expect(page.getByTestId('photo-card')).toHaveCount(0);
  p.wall.open = true; p.say({ t: 'photo', seq: 2, n: p.wall.per });
  await expect(page.getByTestId('photo-choose')).toBeVisible();
  await page.getByTestId('photo-file').setInputFiles({ name: '壞掉.png', mimeType: 'image/png', buffer: Buffer.from('不是圖') });
  await expect(page.getByTestId('photo-card').getByRole('alert')).toContainText('打不開');
  for (let i = 0; i < 3; i++) { await choose(page); await page.getByTestId('photo-send').click(); await expect(page.getByTestId('photo-mine').locator('li')).toHaveCount(i + 1); }
  await expect(page.getByTestId('photo-note')).toHaveText('傳好了，主辦看過就會上牆。');
  await expect(page.getByTestId('photo-choose')).toBeDisabled();
  await expect(page.getByTestId('photo-left')).toContainText('先刪掉自己傳過的');
  await shot(page, 'phone-full');
  // 停止收：自己的還看得到、刪得掉
  p.wall.open = false; p.say({ t: 'photo', seq: 3, n: 0 });
  await expect(page.getByTestId('photo-choose')).toHaveCount(0);
  await expect(page.getByTestId('photo-mine')).toBeVisible();
  p.wall.photos = []; p.wall.used = 1; p.wall.open = true; p.say({ t: 'photo', seq: 4, n: p.wall.per });
  await expect(page.getByTestId('photo-choose')).toBeEnabled();
  await choose(page);
  p.fail.next = { status: 409, error: '照片牆已經滿了，謝謝你的參與，請看大螢幕。' };
  await page.getByTestId('photo-send').click();
  await expect(page.getByTestId('photo-card').getByRole('alert')).toContainText('已經滿了');
  p.wall.blocked = true; p.say({ t: 'photo', seq: 5, n: 0 }); p.say({ t: 'photo', seq: 6, n: p.wall.per });
  await expect(page.getByTestId('photo-card')).toContainText('已經停止這支手機');
  await expectMobileLayoutOk(page);
});
test('AC-GAM-15 手機：還沒報到不能傳', async ({ page }) => {
  await attend(page, { checkedIn: false }, 375);
  await page.waitForTimeout(400);
  await expect(page.getByTestId('photo-card')).toHaveCount(0);
});

for (const width of [320, 375]) test(`審查回歸：手機 ${width} 還沒領的獎排在傳照片前面，領完就讓到後面`, async ({ page, context }) => {
  const prize = { id: 'w1', prize: '全員猜拳大會冠軍獎', kind: 'assigned', state: 'won', claimedAt: null, code: 'ABCD-EFGH' };
  const order = async (p: Page) => (await p.getByTestId('attendee-prize').boundingBox())!.y - (await p.getByTestId('photo-choose').boundingBox())!.y;
  await attend(page, { prizes: [prize] }, width);
  await expect(page.getByTestId('photo-choose')).toBeVisible();
  expect(await order(page)).toBeLessThan(0);
  await expect(page.getByText('恭喜中獎')).toBeInViewport();
  await shot(page, `phone-prize-${width}`);
  const later = await context.newPage();
  await attend(later, { prizes: [{ ...prize, state: 'claimed', claimedAt: '2027-01-20T12:00:00Z', code: null }] }, width);
  await expect(later.getByTestId('photo-choose')).toBeVisible();
  expect(await order(later)).toBeGreaterThan(0);
});
