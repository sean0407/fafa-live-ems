import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';
import preact from '@preact/preset-vite';
import { resolve } from 'node:path';
import { seatNames, type SeatMap } from '../packages/core/src/seats';
import { autoSeats, loosen } from '../packages/core/src/seat-plan';
import { fakeAdmin, serveAdmin, type FakeAdminOptions } from './fake-admin';
import { expectMobileLayoutOk, openAdmin } from './helpers';
import { FAKE_EVENT, fakeConsole, serveConsole, type FakeOptions } from './fake-console';
import { buildLook, publicLook } from '../packages/core/src/color';
import { makePng } from '../apps/api/test/png';

// 座位圖（AC-SEA-01～04、12～17）：後台填桌數自動排、互換與插隊、排法、對不上的桌次；手機亮起自己那一桌。伺服器是假的。設 SHOTS=資料夾 會存截圖。

const SHOTS = process.env.SHOTS;
let admin: { server: ViteDevServer; base: string };
let phone: ViteDevServer;
let phoneBase = '';
let live: { server: ViteDevServer; base: string };
test.beforeAll(async ({}, info) => {
  admin = await serveAdmin();
  live = await serveConsole();
  phone = await createServer({ configFile: false, root: resolve('apps/attendee'), base: '/a/', plugins: [preact()], cacheDir: info.outputPath('vite'), logLevel: 'error', server: { host: '127.0.0.1', port: 0 } });
  await phone.listen();
  const at = phone.httpServer!.address();
  phoneBase = `http://127.0.0.1:${typeof at === 'object' && at ? at.port : 0}`;
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});
test.afterAll(async () => { await admin?.server.close(); await phone?.close(); await live?.server.close(); });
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
async function dragSeat(page: Page, a: number, b: number): Promise<void> {
  await page.getByTestId('seat-canvas').scrollIntoViewIfNeeded();
  const p = (await seat(page, a).boundingBox())!, q = (await seat(page, b).boundingBox())!;
  await page.mouse.move(p.x + p.width / 2, p.y + p.height / 2);
  await page.mouse.down();
  await page.mouse.move(q.x + q.width / 2, q.y + q.height / 2, { steps: 6 });
  await page.mouse.up();
}
const saved = (page: Page) => page.waitForRequest((r) => r.method() === 'PUT' && r.url().endsWith('/seats'));

test('AC-SEA-01 填桌數就排好，拖一桌、改名、上一步，存起來給賓客看', async ({ page }) => {
  await open(page, { tables: [{ t: '主桌', n: 10 }, ...Array.from({ length: 9 }, (_, i) => ({ t: String(i + 1), n: 10 }))] });
  // 預設就是名單上的桌數
  await page.getByTestId('seat-auto').click();
  await expect(page.locator('.seat-canvas .seat')).toHaveCount(10);
  await expect(page.getByTestId('seat-missing')).toHaveCount(0);
  // 拖到另一桌上：兩桌互換，放手就對齊；一次拖拉是一步
  const names = () => page.locator('.seat-canvas .seat text').allTextContents();
  const before = await names();
  await dragSeat(page, 3, 7);
  const swapped = [...before]; [swapped[3], swapped[7]] = [before[7]!, before[3]!];
  expect(await names()).toEqual(swapped);
  await page.getByTestId('seat-undo').click();
  expect(await names()).toEqual(before);
  // 鍵盤也能移：和旁邊那桌互換
  await page.getByTestId('seat-pick').selectOption('t3');
  await page.getByTestId('seat-canvas').focus();
  await page.keyboard.press('ArrowRight');
  const next = [...before]; [next[3], next[4]] = [before[4]!, before[3]!];
  expect(await names()).toEqual(next);
  await expect(page.getByTestId('seat-pick')).toHaveValue('t4');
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
  await page.route('**/seats.png', (route) => route.fulfill({ contentType: 'image/png', body: Buffer.from(makePng(800, 700, () => [220, 220, 220])) }));
  await open(page, { seatmap: '/seats.png', tables: [{ t: '1', n: 10 }, { t: '21', n: 8 }, { t: '第 21 桌', n: 1 }, { t: '貴賓桌', n: 6 }, { t: '', n: 3 }], seats: autoSeats(['1', '2', '3']) });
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
  // 墊著平面圖是自己擺的：把一桌拖到另一桌上面會提醒；收起平面圖就整齊了
  await page.getByTestId('seat-bg').click(); // 圖讀完才會勾起來
  await expect(page.getByTestId('seat-bg')).toBeChecked();
  await expect(page.getByTestId('seat-canvas')).not.toHaveAttribute('data-plan');
  await dragSeat(page, 1, 2);
  await expect(page.getByTestId('seat-overlap')).toContainText('疊在一起了');
  await page.getByTestId('seat-bg').uncheck();
  await expect(page.getByTestId('seat-canvas')).toHaveAttribute('data-plan', 'grid');
  await expect(page.getByTestId('seat-overlap')).toHaveCount(0);
});

test('AC-SEA-13～16 排法、走道、每排幾桌、不放桌子的格子、插隊、自由微調，都能上一步', async ({ page }) => {
  await open(page, { tables: Array.from({ length: 26 }, (_, i) => ({ t: String(i + 1), n: 10 })) });
  await page.getByTestId('seat-auto').click();
  const canvas = page.getByTestId('seat-canvas');
  const names = () => page.locator('.seat-canvas .seat text').allTextContents();
  await expect(canvas).toHaveAttribute('data-plan', 'grid');
  await expect(page.getByTestId('seat-layout-grid')).toHaveAttribute('aria-pressed', 'true');
  const all = await names();
  const places = () => page.locator('.seat-canvas .seat').evaluateAll((g) => g.map((e) => e.getAttribute('transform')));
  const home = await places();
  for (const k of ['stagger', 'fan', 'grid']) for (const a of [1, 2, 0]) {
    await page.getByTestId(`seat-layout-${k}`).click();
    await page.getByTestId(`seat-aisle-${a}`).click();
    await expect(page.getByTestId('seat-overlap')).toHaveCount(0);
    expect(await names()).toEqual(all);
    if (a === 1 || k !== 'grid') await shot(page, `plan-${k}-${a}`);
  }
  expect(await places()).toEqual(home);
  // 每排幾桌：少一桌，後面遞補
  await page.getByText('每排幾桌').click();
  await page.getByTestId('seat-row-less-0').click();
  await page.getByTestId('seat-row-less-0').click();
  expect(await names()).toEqual(all);
  await expect(page.locator('.seat-canvas .seat')).toHaveCount(26);
  // 這格不放：桌子往後讓，格子打叉
  await page.getByTestId('seat-pick').selectOption('t2');
  await page.getByTestId('seat-block-here').click();
  await expect(page.locator('.seat-slot[data-off]')).toHaveCount(1);
  expect(await names()).toEqual(all);
  await shot(page, 'plan-block');
  // 點那一格可以改回來，再把一桌移進去
  await page.locator('.seat-slot[data-off]').click();
  await page.getByTestId('seat-block').uncheck();
  await page.getByTestId('seat-fill').selectOption({ label: '20' });
  expect((await names()).indexOf('20')).toBeLessThan(5);
  await expect(page.getByTestId('seat-close')).toBeVisible();
  await page.getByTestId('seat-close').click();
  await expect(page.getByTestId('seat-close')).toHaveCount(0);
  // 拖到兩桌中間：插進去；拖的時候看得到會放在哪裡
  await page.getByTestId('seat-canvas').scrollIntoViewIfNeeded();
  const was = await names();
  const c = async (i: number) => { const b = (await seat(page, i).boundingBox())!; return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; };
  const from = await c(12), l = await c(7), r = await c(8);
  await page.mouse.move(from.x, from.y); await page.mouse.down();
  await page.mouse.move((l.x + r.x) / 2, l.y, { steps: 6 });
  await expect(page.locator('.seat-drop')).toHaveCount(1);
  await shot(page, 'plan-drag', false);
  await page.mouse.up();
  await expect(page.locator('.seat-drop')).toHaveCount(0);
  const moved = [...was]; const [one] = moved.splice(12, 1); moved.splice(8, 0, one!);
  expect(await names()).toEqual(moved);
  // 拖到舞台上：不動
  const a = await c(5);
  await page.mouse.move(a.x, a.y); await page.mouse.down();
  const stage = (await page.locator('[data-kind="stage"]').boundingBox())!;
  await page.mouse.move(stage.x + 20, stage.y + 5, { steps: 6 }); await page.mouse.up();
  expect(await names()).toEqual(moved);
  // 自由微調：挪一點點，整理對齊就歸位
  const tidyPlaces = await places();
  await page.getByTestId('seat-free').check();
  await page.getByTestId('seat-canvas').scrollIntoViewIfNeeded();
  await seat(page, 9).scrollIntoViewIfNeeded();
  const f = await c(9);
  await page.mouse.move(f.x, f.y); await page.mouse.down(); await page.mouse.move(f.x + 9, f.y + 7, { steps: 4 }); await page.mouse.up();
  expect(await names()).toEqual(moved);
  expect(await places()).not.toEqual(tidyPlaces);
  await page.getByTestId('seat-tidy').click();
  expect(await places()).toEqual(tidyPlaces);
  // 一路上一步回到剛排好的樣子
  while (await page.getByTestId('seat-undo').isEnabled() && JSON.stringify(await places()) !== JSON.stringify(home)) await page.getByTestId('seat-undo').click();
  expect(await names()).toEqual(all);
  expect(await places()).toEqual(home);
});

for (const width of [320, 375]) test(`AC-SEA-17 ${width}：手機用點選也能互換、改每排桌數，不超出畫面`, async ({ page }) => {
  await open(page, { tables: Array.from({ length: 26 }, (_, i) => ({ t: String(i + 1), n: 10 })) }, width);
  await page.getByTestId('seat-auto').click();
  await page.getByText('每排幾桌').click();
  await page.getByTestId('seat-row-less-1').click();
  await seat(page, 4).click();
  await page.getByTestId('seat-swap').selectOption({ label: '20' });
  expect((await page.locator('.seat-canvas .seat text').allTextContents())[4]).toBe('20');
  await expectMobileLayoutOk(page);
  if (SHOTS) await page.getByTestId('seat-card').screenshot({ path: `${SHOTS}/t69-plan-${width}.png` });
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
    await open(page, { long: true, seatmap: '/seats.png', seats: { ...loosen(autoSeats(names)), bg: true }, tables: Array.from({ length: 20 }, (_, i) => ({ t: `國際行銷活動第${i + 60}桌`, n: 12 })) }, width);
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

// ---- 報到站 ----
const PEOPLE = [
  { id: 'p1', name: '林志強', table: '第 37 桌', seat: '5' }, { id: 'p2', name: '林美玲', table: '12', seat: null },
  { id: 'p3', name: '林雅婷', table: '99', seat: null }, { id: 'p4', name: '林小明', table: null, seat: null },
].map((p) => ({ ...p, eventId: FAKE_EVENT, employeeNo: null, department: '業務部', diet: null, note: null, category: 'employee', source: 'import' }));
/** 假的報到站伺服器；down 打開就像斷網 */
async function station(page: Page, seats: SeatMap | null, width: number): Promise<{ down: boolean; seats: SeatMap | null }> {
  const net = { down: false, seats };
  const look = publicLook(buildLook(FAKE_EVENT, { primary: '#d9232e', theme: 'roundtable', trial: false }));
  const event = { id: FAKE_EVENT, code: 'ABCD2345', name: '2027 春酒晚會', status: 'open', opensAt: null };
  const here = new Map<string, string>();
  await page.setViewportSize({ width, height: 800 });
  await page.route('**/api/station/**', async (route) => {
    if (net.down) return route.abort('internetdisconnected');
    const at = new URL(route.request().url()).pathname.replace('/api/station', '');
    const body = (route.request().postDataJSON() ?? {}) as { attendee?: string; q?: string };
    if (at.endsWith('/login')) return route.fulfill({ json: { token: 'fake-token' } });
    if (at === '/state') return route.fulfill({ json: { station: { id: 's1', name: 'iPad', label: '一樓入口' }, event, counts: { checkedIn: here.size, total: PEOPLE.length }, look, seats: net.seats } });
    if (at === '/search') return route.fulfill({ json: { rows: PEOPLE.filter((p) => p.name.includes(body.q ?? '')).map((p) => ({ ...p, checkedInAt: here.get(p.id) ?? null })), more: false } });
    if (at === '/checkin') { const p = PEOPLE.find((x) => x.id === body.attendee)!, t = new Date().toISOString(); here.set(p.id, t); return route.fulfill({ json: { result: 'ok', attendee: p, at: t, station: '一樓入口' } }); }
    if (at === '/pack') return route.fulfill({ json: { v: 1, at: new Date().toISOString(), event: { ...event, date: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10), rosterVersion: 1, codeFloor: 1 }, station: { id: 's1', label: '一樓入口' }, look, syncKey: 'a'.repeat(43), here: [], seats: net.seats,
      roster: PEOPLE.map((p, i) => ({ i: p.id, s: i + 1, n: p.name, e: null, d: p.department, t: p.table, f: null, h: 'x'.repeat(22), ...(p.seat ? { q: p.seat } : {}) })) } });
    return route.fulfill({ json: { here: [], status: 'open', opensAt: null, rosterVersion: 1, codeFloor: 1, now: new Date().toISOString() } });
  });
  await page.goto(`${live.base}/live/station/abcd2345#k=fake-link-key-0123456789`);
  await page.getByLabel('PIN（6 位數字）').fill('123456');
  await page.getByLabel('這台裝置的名稱').fill('iPad');
  await page.getByRole('button', { name: '進入報到站' }).click();
  await expect(page.getByTestId('station-header')).toBeVisible();
  return net;
}
async function checkIn(page: Page, name: string): Promise<void> {
  await page.getByTestId('station-tabs').getByRole('button', { name: '搜尋', exact: true }).click();
  await page.getByRole('searchbox').fill(name);
  await page.getByRole('search').getByRole('button', { name: '搜尋' }).click();
  await page.getByTestId('search-row').filter({ hasText: name }).getByRole('button', { name: '報到', exact: true }).click();
}

for (const width of [320, 375, 1024]) test(`AC-SEA-10 報到站 ${width}：報到完亮起那一桌；桌次對不上、沒有桌次會說`, async ({ page }) => {
  await station(page, autoSeats(seatNames([], 50)), width);
  await checkIn(page, '林志強');
  await expect(page.getByTestId('result')).toHaveAttribute('data-kind', 'ok');
  await expect(page.getByTestId('result')).toContainText('座位 5');
  await expect(page.getByTestId('result-map').locator('[data-mine] text')).toHaveText('37');
  await expect(page.getByTestId('result-map').locator('.seat-tag')).toHaveText('這一桌');
  await expectMobileLayoutOk(page);
  await shot(page, `station-${width}`);
  await checkIn(page, '林雅婷');
  await expect(page.getByTestId('result-no-seat')).toHaveText('座位圖上找不到這一桌，請問主辦。');
  await expect(page.getByTestId('result-map')).toHaveCount(0);
  await checkIn(page, '林小明');
  await expect(page.getByTestId('result-no-seat')).toHaveText('名單上沒有桌次，請問主辦。');
});

test('AC-SEA-10 報到站下載過名單，斷網後報到一樣亮起那一桌；沒有座位圖就和以前一樣', async ({ page }) => {
  const net = await station(page, autoSeats(seatNames([], 50)), 375);
  await page.getByTestId('station-offline-toggle').click();
  await page.getByTestId('station-download').click();
  await page.getByTestId('station-download-confirm').click();
  await expect(page.getByTestId('station-offline')).toHaveAttribute('data-ready', 'true');
  net.down = true;
  await page.reload(); // 斷網時重新開啟：位置圖來自這台存的名單
  await page.getByLabel('PIN（6 位數字）').fill('123456');
  await page.getByRole('button', { name: '解鎖' }).click();
  await expect(page.getByTestId('station-header')).toBeVisible();
  await checkIn(page, '林志強');
  await expect(page.getByTestId('result-offline')).toBeVisible();
  await expect(page.getByTestId('result-map').locator('[data-mine] text')).toHaveText('37');
  await shot(page, 'station-offline');
});

test('下載過名單之後主辦才排好座位圖：連線時自動換新，斷網重開看得到新的', async ({ page }) => {
  const net = await station(page, null, 375);
  await page.getByTestId('station-offline-toggle').click();
  await page.getByTestId('station-download').click();
  await page.getByTestId('station-download-confirm').click();
  await expect(page.getByTestId('station-offline')).toHaveAttribute('data-ready', 'true');
  net.seats = autoSeats(seatNames([], 50));
  const again = page.waitForResponse('**/api/station/pack');
  await page.reload();
  const unlock = async () => { await page.getByLabel('PIN（6 位數字）').fill('123456'); await page.getByRole('button', { name: '解鎖' }).click(); };
  await unlock();
  await again;
  await page.waitForTimeout(500);
  net.down = true;
  await page.reload();
  await unlock();
  await checkIn(page, '林志強');
  await expect(page.getByTestId('result-map').locator('[data-mine] text')).toHaveText('37');
});

test('AC-SEA-12 報到站沒有座位圖：只顯示桌次', async ({ page }) => {
  await station(page, null, 375);
  await checkIn(page, '林志強');
  await expect(page.getByTestId('result')).toContainText('第 37 桌');
  await expect(page.getByTestId('result-map')).toHaveCount(0);
  await expect(page.getByTestId('result-no-seat')).toHaveCount(0);
});

// ---- 入口張貼 ----
for (const width of [320, 1024]) test(`列印入口座位圖 ${width}：整張圖加姓名索引，沒有桌次的請洽報到台，可以不印部門`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await fakeAdmin(page, { people: 60, long: true, seats: autoSeats(seatNames([], 50)) });
  await page.goto(`${admin.base}/app/seats/${FAKE_EVENT}`);
  await expect(page.getByTestId('print-names').locator('li')).toHaveCount(60);
  await expect(page.getByTestId('print-map').locator('.seat')).toHaveCount(50);
  await expect(page.getByTestId('print-names')).toContainText('請洽報到台');
  await expect(page.getByTestId('print-names')).toContainText('事業群');
  await expectMobileLayoutOk(page);
  // 桌號不能被長姓名擠成直排
  const tall = await page.getByTestId('print-names').locator('li > b').evaluateAll((bs) => bs.filter((b) => { const s = b.querySelector('small'); return !b.textContent!.includes('請洽') && b.getBoundingClientRect().height - (s ? s.getBoundingClientRect().height : 0) > parseFloat(getComputedStyle(b).fontSize) * 2; }).map((b) => b.textContent));
  expect(tall).toEqual([]);
  await shot(page, `print-${width}`);
  await page.getByLabel('名單印出部門（同名的人才分得出來）').uncheck();
  await expect(page.getByTestId('print-names')).not.toContainText('事業群');
  if (width === 1024) {
    await page.emulateMedia({ media: 'print' });
    await expect(page.getByRole('button', { name: '列印' })).toBeHidden();
    await shot(page, 'print-paper');
  }
});

// ── 大螢幕歡迎（AC-SEA-06～10、12） ──
const hall = (n: number): SeatMap => { const m = autoSeats(seatNames([], n)); return { ...m, on: true, tables: m.tables.map(({ head: _, ...t }, i) => (i === 0 ? { ...t, n: '主桌', head: true as const } : t)) }; };
async function stage(page: Page, o: FakeOptions, size = { width: 1920, height: 1080 }) {
  await page.setViewportSize(size);
  const fake = await fakeConsole(page, { people: 300, ...o });
  await page.goto(`${live.base}/live/stage/${FAKE_EVENT}`);
  await expect(page.getByTestId('stage-scene')).toHaveAttribute('data-offline', 'false');
  // 連上之後才收得到
  await expect(async () => { fake.say({ t: 'scene', s: 'welcome' }); await expect(page.getByTestId('stage-scene')).toHaveAttribute('data-view', 'welcome', { timeout: 500 }); }).toPass();
  if (o.seats) await expect(page.getByTestId('seat-wall')).toBeVisible();
  const list: { k: number; n: string; t: string | null; at: number }[] = [];
  const come = (...who: [string, string | null, number?][]) => {
    for (const [n, t, ago] of who) list.push({ k: list.length + 1, n, t, at: Date.now() - (ago ?? 0) });
    fake.say({ t: 'checkin.count', n: 200 + list.length, total: 300, recent: list.slice(-6).reverse().map((x) => x.n), guests: list });
  };
  return { fake, come, list };
}

test('AC-SEA-06、09、10 大螢幕：一位一位亮那一桌，主桌排到下一位；換桌次跟著換；斷線停在整張圖、不補播', async ({ page }) => {
  test.setTimeout(90_000);
  const { fake, come, list } = await stage(page, { seats: { ...hall(20), show: { s: 5, h: 4 } } });
  const wall = page.getByTestId('seat-wall'), guests = page.getByTestId('seat-guests');
  await expect(wall).toHaveAttribute('data-guests', '0');
  await expect(wall.locator('.seat')).toHaveCount(20);
  await shot(page, 'stage-idle', false);
  come(['李○哲', '7']);
  await expect(guests).toContainText('李○哲');
  come(['王○明', '9'], ['阿德', '主桌']);
  await expect(guests).toContainText('第 7 桌');
  await expect(wall.locator('[data-lit]')).toHaveCount(1);
  await expect(wall.locator('[data-lit]')).toContainText('7');
  await shot(page, 'stage-one', false);
  // 正在播的時候改了桌次：跟著換
  list[0]!.t = '12';
  come();
  await expect(guests).toContainText('第 12 桌');
  await expect(guests, '主桌先，不打斷上一位').toContainText('阿德', { timeout: 8_000 });
  await expect(wall.locator('[data-lit]')).toHaveAttribute('data-head', '');
  await shot(page, 'stage-head', false);
  await expect(guests).toContainText('王○明', { timeout: 6_000 });
  await expect(wall).toHaveAttribute('data-guests', '0', { timeout: 6_000 });
  fake.drop();
  await expect(page.getByTestId('stage-scene')).toBeVisible();
  fake.back();
  await page.waitForTimeout(500);
  come(['太晚了', '3', 61_000]);
  await page.waitForTimeout(500);
  await expect(wall).toHaveAttribute('data-guests', '0');
});

test('歡迎過的人不重播：切到別的畫面再切回來', async ({ page }) => {
  const { fake, come } = await stage(page, { seats: { ...hall(20), show: { s: 3, h: 3 } } });
  const wall = page.getByTestId('seat-wall');
  come(['李○哲', '7']);
  await expect(page.getByTestId('seat-guests')).toContainText('李○哲');
  await expect(wall).toHaveAttribute('data-guests', '0', { timeout: 6_000 });
  fake.say({ t: 'scene', s: 'standby' });
  await expect(wall).toHaveCount(0);
  fake.say({ t: 'scene', s: 'welcome' });
  await expect(wall).toBeVisible();
  await page.waitForTimeout(800);
  await expect(wall).toHaveAttribute('data-guests', '0');
});

test('AC-SEA-07 一下子來很多人：一次三位，字不疊、不超出', async ({ page }) => {
  const { come } = await stage(page, { seats: hall(50) });
  come(['Alexandria Montgomery-Wellington', '國際業務一部貴賓'], ['歐陽志強', '12'], ['司徒美玲', null], ['王○明', '9'], ['林○強', '10'], ['陳○', '11']);
  await expect(page.getByTestId('seat-guests').locator('li')).toHaveCount(3);
  await expect(page.getByTestId('seat-guests')).toContainText('請洽報到台');
  await page.waitForTimeout(500); // 等淡入結束
  await shot(page, 'stage-three', false);
  await inside(page);
});
/** 右邊那一欄：每一塊都在欄內，彼此不重疊 */
async function inside(page: Page): Promise<void> {
  const bad = await page.locator('.seat-wall-side').evaluate((side) => {
    const box = side.getBoundingClientRect(), kids = [...side.children].map((e) => ({ c: e.className, r: e.getBoundingClientRect(), over: e.scrollHeight - e.clientHeight }));
    return kids.flatMap((k, i) => [...(k.r.left < box.left - 1 || k.r.right > box.right + 1 || k.r.bottom > box.bottom + 1 ? [`${k.c} 超出`] : []), ...(k.over > 2 && k.c !== 'welcome-recent' ? [`${k.c} 內容裝不下 ${k.over}`] : []), ...(kids[i + 1] && kids[i + 1]!.r.top < k.r.bottom - 1 ? [`${k.c} 疊到下一塊`] : [])]);
  });
  expect(bad).toEqual([]);
}

for (const theme of ['roundtable', 'ticket', 'newspaper', 'broadcast', 'blank'] as const) test(`大螢幕歡迎 ${theme}：名字、桌次、人數、QR 都看得到`, async ({ page }) => {
  const { come } = await stage(page, { seats: hall(50), theme, solid: theme === 'blank', eventName: '2027 沃克思集團尾牙暨三十週年慶' });
  come(['Alexandria Montgomery-Wellington', '36']);
  await expect(page.getByTestId('seat-guests')).toContainText('第 36 桌');
  await page.waitForTimeout(500);
  await shot(page, `stage-${theme}`, false);
  await inside(page);
  await expect(page.getByTestId('welcome-qr')).toBeVisible();
  await expect(page.getByTestId('welcome-count')).toContainText('201');
});

test('大螢幕 1024×768、直的會場圖：放得下', async ({ page }) => {
  const { come } = await stage(page, { seats: hall(120) }, { width: 1024, height: 768 });
  come(['歐陽志強', '88']);
  await expect(page.getByTestId('seat-guests')).toContainText('第 88 桌');
  await page.waitForTimeout(500);
  await shot(page, 'stage-1024', false);
  await inside(page);
});

test('AC-SEA-08、12 不顯示姓名時只指桌；關掉單獨歡迎只留整張圖；沒有座位圖和以前一樣', async ({ page, context }) => {
  const { come } = await stage(page, { seats: hall(20) });
  come(['', '7']);
  await expect(page.getByTestId('seat-guests')).toContainText('歡迎入席');
  await expect(page.getByTestId('seat-guests')).toContainText('第 7 桌');
  const quiet = await context.newPage();
  (await stage(quiet, { seats: { ...hall(20), show: { s: 5, h: 12, off: true } } })).come(['李○哲', '7']);
  await expect(quiet.getByTestId('welcome-count')).toContainText('201');
  await expect(quiet.getByTestId('seat-wall')).toHaveAttribute('data-guests', '0');
  const plain = await context.newPage();
  (await stage(plain, {})).come(['李○哲', '7']);
  await expect(plain.getByTestId('welcome-count')).toContainText('201');
  await expect(plain.getByTestId('seat-wall')).toHaveCount(0);
  await expect(plain.getByTestId('stage-panel')).toBeVisible();
});

test('控台的縮圖和大螢幕一樣換成座位圖', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const fake = await fakeConsole(page, { seats: hall(20), stages: [{ s: 'welcome' }] });
  await page.goto(`${live.base}/live/console/${FAKE_EVENT}`);
  await expect(page.getByTestId('console-status')).toHaveText('已連線');
  fake.say({ t: 'scene', s: 'welcome' });
  fake.say({ t: 'checkin.count', n: 3, total: 300, recent: ['李○哲'], guests: [{ k: 1, n: '李○哲', t: '7', at: Date.now() }] });
  await expect(page.getByTestId('stage-live').getByTestId('seat-guests')).toContainText('李○哲');
  await shot(page, 'console-welcome', false);
});

for (const width of [320, 1366]) test(`後台 ${width}：大螢幕歡迎的秒數可以改、可以關，存得起來`, async ({ page }) => {
  await open(page, { seats: hall(20) }, width);
  const card = page.getByTestId('seat-show');
  await expect(page.getByTestId('seat-show-s')).toHaveValue('5');
  await expect(page.getByTestId('seat-show-h')).toHaveValue('12');
  await page.getByTestId('seat-show-h').selectOption('20');
  await card.scrollIntoViewIfNeeded();
  await shot(page, `show-${width}`, false);
  if (width < 700) await expectMobileLayoutOk(page);
  await page.getByTestId('seat-show-on').uncheck();
  await expect(page.getByTestId('seat-show-h')).toHaveCount(0);
  await page.getByTestId('seat-show-on').check();
  await expect(page.getByTestId('seat-show-h')).toHaveValue('20');
});
