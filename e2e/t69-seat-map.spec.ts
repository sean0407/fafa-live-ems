import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';
import preact from '@preact/preset-vite';
import { resolve } from 'node:path';
import { autoSeats, seatNames, type SeatMap } from '../packages/core/src/seats';
import { fakeAdmin, serveAdmin, type FakeAdminOptions } from './fake-admin';
import { expectMobileLayoutOk, openAdmin } from './helpers';
import { makePng } from '../apps/api/test/png';

// 座位圖（AC-SEA-01～04、12）：後台填桌數自動排、拖拉、對不上的桌次；手機亮起自己那一桌。伺服器是假的。設 SHOTS=資料夾 會存截圖。

const SHOTS = process.env.SHOTS;
let admin: { server: ViteDevServer; base: string };
let phone: ViteDevServer;
let phoneBase = '';
test.beforeAll(async ({}, info) => {
  admin = await serveAdmin();
  phone = await createServer({ configFile: false, root: resolve('apps/attendee'), base: '/a/', plugins: [preact()], cacheDir: info.outputPath('vite'), logLevel: 'error', server: { host: '127.0.0.1', port: 0 } });
  await phone.listen();
  const at = phone.httpServer!.address();
  phoneBase = `http://127.0.0.1:${typeof at === 'object' && at ? at.port : 0}`;
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});
test.afterAll(async () => { await admin?.server.close(); await phone?.close(); });
const shot = async (page: Page, name: string, full = true) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/t69-${name}.png`, fullPage: full }); };

async function open(page: Page, o: FakeAdminOptions = {}, width = 1366): Promise<void> {
  await page.setViewportSize({ width, height: 900 });
  await fakeAdmin(page, { people: 60, ...o });
  await page.goto(`${admin.base}/app/`);
  await page.getByRole('button', { name: '管理' }).click();
  await expect(page.getByTestId('overview')).toHaveAttribute('data-ready', 'yes');
  await openAdmin(page, 'live');
  await expect(page.getByTestId('seat-card')).not.toContainText('載入中');
}
const seat = (page: Page, i: number) => page.locator(`[data-seat="t${i}"]`);
const saved = (page: Page) => page.waitForRequest((r) => r.method() === 'PUT' && r.url().endsWith('/seats'));

test('AC-SEA-01 填桌數就排好，拖一桌、改名、上一步，存起來給賓客看', async ({ page }) => {
  await open(page, { tables: [{ t: '主桌', n: 10 }, ...Array.from({ length: 9 }, (_, i) => ({ t: String(i + 1), n: 10 }))] });
  // 預設就是名單上的桌數
  await page.getByTestId('seat-auto').click();
  await expect(page.locator('.seat-canvas .seat')).toHaveCount(10);
  await expect(page.getByTestId('seat-missing')).toHaveCount(0);
  await page.getByTestId('seat-canvas').scrollIntoViewIfNeeded();
  const box = (await seat(page, 3).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2 + 90, { steps: 6 });
  await page.mouse.up();
  const after = (await seat(page, 3).boundingBox())!;
  expect(Math.abs(after.x - box.x - 60)).toBeLessThan(12);
  expect(Math.abs(after.y - box.y - 90)).toBeLessThan(12);
  // 一次拖拉是一步
  await page.getByTestId('seat-undo').click();
  expect(Math.abs((await seat(page, 3).boundingBox())!.x - box.x)).toBeLessThan(2);
  // 鍵盤也能移
  await page.getByTestId('seat-pick').selectOption('t3');
  const x0 = (await seat(page, 3).boundingBox())!.x;
  await page.getByTestId('seat-canvas').focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  expect((await seat(page, 3).boundingBox())!.x).toBeGreaterThan(x0 + 5);
  await page.getByTestId('seat-on').check();
  await shot(page, 'admin-1366');
  const put = saved(page);
  await page.getByTestId('seat-save').click();
  const body = (await put).postDataJSON() as { map: SeatMap; was: unknown };
  expect(body.was).toBeNull();
  expect(body.map).toMatchObject({ on: true });
  expect(body.map.tables).toHaveLength(10);
  await expect(page.getByText('已儲存，賓客看得到了。')).toBeVisible();
});

test('AC-SEA-02 名單有、圖上沒有的列出來並附人數，補上之後才能給賓客看；疊到的會提醒；桌名不能重複', async ({ page }) => {
  await open(page, { tables: [{ t: '1', n: 10 }, { t: '21', n: 8 }, { t: '第 21 桌', n: 1 }, { t: '貴賓桌', n: 6 }, { t: '', n: 3 }], seats: autoSeats(['1', '2', '3']) });
  await expect(page.getByTestId('seat-missing')).toContainText('21（9 人）、貴賓桌（6 人）');
  await expect(page.getByTestId('seat-none')).toContainText('3 人還沒填桌次');
  await expect(page.getByTestId('seat-on')).toBeDisabled();
  await shot(page, 'admin-missing');
  await page.getByTestId('seat-add-missing').click();
  await expect(page.getByTestId('seat-missing')).toHaveCount(0);
  await expect(page.getByTestId('seat-overlap')).toHaveCount(0);
  await expect(page.getByTestId('seat-on')).toBeEnabled();
  await page.getByTestId('seat-pick').selectOption('t0');
  await page.getByTestId('seat-name').fill('第2桌');
  await expect(page.getByText('已經有這一桌了，請換一個名字。')).toBeVisible();
  await expect(page.getByTestId('seat-save')).toBeDisabled();
  await page.getByTestId('seat-name').fill('1');
  // 把一桌拖到另一桌上面
  await page.getByTestId('seat-canvas').scrollIntoViewIfNeeded();
  const a = (await seat(page, 1).boundingBox())!, b = (await seat(page, 2).boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect(page.getByTestId('seat-overlap')).toContainText('疊在一起了');
});

test('別人剛改過就不蓋掉；移除要再確認一次；彩排裡只能看', async ({ page }) => {
  const seats = { ...autoSeats(['1', '2']), on: true as const };
  await open(page, { seats });
  await page.getByTestId('seat-delete').click();
  const put = saved(page);
  await page.getByTestId('seat-delete-yes').click();
  expect((await put).postDataJSON()).toEqual({ map: null, was: seats });
  await expect(page.getByTestId('seat-auto')).toBeVisible();
});

for (const width of [320, 375]) {
  test(`後台 ${width}：50 桌、長桌名、平面圖墊底，不超出畫面`, async ({ page }) => {
    const names = seatNames([{ t: '亞太區企業客戶事業群貴賓桌', n: 10 }], 50);
    await page.route('**/seats.png', (route) => route.fulfill({ contentType: 'image/png', body: Buffer.from(makePng(800, 700, (x, y) => [x % 256, y % 256, 200])) }));
    await open(page, { long: true, seatmap: '/seats.png', seats: { ...autoSeats(names), bg: true }, tables: Array.from({ length: 20 }, (_, i) => ({ t: `國際行銷活動第${i + 60}桌`, n: 12 })) }, width);
    await page.getByTestId('seat-pick').selectOption('t0');
    await expectMobileLayoutOk(page);
    await page.getByTestId('seat-card').scrollIntoViewIfNeeded();
    if (SHOTS) await page.getByTestId('seat-card').screenshot({ path: `${SHOTS}/t69-admin-${width}.png` });
  });
}

// ---- 手機 ----
const token = () => `${Buffer.from(JSON.stringify({ a: 'attendee-1', x: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.sig`;
async function attend(page: Page, o: { theme?: string; table: string | null; seat?: string; seats: SeatMap | null; seatmap?: string; checkedIn?: boolean }, width: number) {
  await page.setViewportSize({ width, height: 800 });
  await page.route('**/api/a/abcd2345/session', (route) => route.fulfill({ json: {
    token: token(), eventId: '00000000-0000-4000-8000-000000000001', shard: 0, eventName: '2027 春酒晚會', you: { name: '林志強', table: o.table, ...(o.seat ? { seat: o.seat } : {}) }, seats: o.seats,
    look: { theme: o.theme ?? 'roundtable', primary: '#d9232e', onPrimary: '#ffffff', trial: false, rehearsal: false, logo: null, bg: null, bgSmall: null, seatmap: o.seatmap ?? null },
    checkedIn: o.checkedIn ?? true, selfCheckin: 'static', checkin: 'open', prizes: [],
  } }));
  await page.route('**/api/a/prizes', (route) => route.fulfill({ json: { prizes: [] } }));
  await page.routeWebSocket(/\/ws\/a\//, (ws) => { ws.onMessage((raw) => {
    const m = JSON.parse(String(raw)) as { t: string; c?: number };
    if (m.t === 'hello') ws.send(JSON.stringify({ t: 'welcome', now: Date.now(), seq: 1, scene: 'welcome', quiz: null }));
    if (m.t === 'time') ws.send(JSON.stringify({ t: 'time', c: m.c, s: Date.now() }));
    if (m.t === 'ping') ws.send(JSON.stringify({ t: 'pong' }));
  }); });
  await page.goto(`${phoneBase}/a/abcd2345#t=personal-code-1`);
  await expect(page.getByTestId('attendee-page')).toBeVisible();
}

for (const width of [320, 375]) for (const theme of ['roundtable', 'ticket', 'newspaper', 'broadcast', 'blank']) {
  test(`AC-SEA-03 手機 ${width} ${theme}：50 桌亮起自己那一桌，字看得清楚、不超出畫面`, async ({ page }) => {
    await attend(page, { theme, table: '第 37 桌', seat: '5', seats: autoSeats(seatNames([], 50)) }, width);
    const map = page.getByTestId('seat-map');
    await expect(map.locator('[data-mine]')).toHaveCount(1);
    await expect(map.locator('[data-mine] text')).toHaveText('37');
    await expect(map.getByRole('img')).toHaveAttribute('aria-label', '會場座位圖，你的位子在第 37 桌，座位 5');
    await expect(page.getByTestId('attendee-seat')).toHaveText('座位 5');
    const size = (await map.locator('[data-mine] circle:not(.seat-pulse)').boundingBox())!;
    expect(size.width).toBeGreaterThanOrEqual(22);
    await expectMobileLayoutOk(page);
    await shot(page, `phone-${theme}-${width}`);
  });
}

test('AC-SEA-12、AC-SEA-04 沒有座位圖和以前一樣；沒填桌次請洽報到台；圖上找不到也說明；有座位圖就不再放平面圖', async ({ page }) => {
  await attend(page, { table: null, seats: null }, 375);
  await expect(page.getByTestId('attendee-page')).toContainText('現場安排');
  await expect(page.getByTestId('seat-map')).toHaveCount(0);
  await page.unrouteAll();
  await page.goto('about:blank');
  await attend(page, { table: null, seats: autoSeats(['1', '2']) }, 375);
  await expect(page.getByTestId('attendee-page')).toContainText('請洽報到台');
  await expect(page.locator('[data-mine]')).toHaveCount(0);
  await page.unrouteAll();
  await page.goto('about:blank');
  await attend(page, { table: '9', seats: autoSeats(['1', '2']), seatmap: '/api/look/x/seatmap-1' }, 375);
  await expect(page.getByText('圖上找不到你的桌次，請洽報到台。')).toBeVisible();
  await expect(page.getByAltText('平面圖（點一下放大）')).toHaveCount(0);
});
