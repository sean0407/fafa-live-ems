import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { createServer, type ViteDevServer } from 'vite';
import { LAYOUT_START, overlaps, type Box, type Place } from '../packages/core/src/stage-layout';
import { fakeAdmin, serveAdmin } from './fake-admin';
import { expectMobileLayoutOk, openAdmin } from './helpers';
import { drawAnyway, SCENE_ON } from './scene-on';
import { measure } from './stage-measure';

// 大螢幕自己排位置（AC-CUS-06、07、08、14）：後台怎麼拖、舞台怎麼放。伺服器是假的。設 SHOTS=資料夾 會存截圖。
test.use(SCENE_ON);

const SHOTS = process.env.SHOTS;
let admin: { server: ViteDevServer; base: string };
let live: ViteDevServer;
let gallery = '';
test.beforeAll(async () => {
  admin = await serveAdmin();
  live = await createServer({ configFile: false, root: resolve('apps/live'), publicDir: resolve('apps/api/public'), plugins: [react()], logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false } });
  await live.listen();
  gallery = `http://127.0.0.1:${(live.httpServer!.address() as { port: number }).port}/gallery/index.html`;
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});
test.afterAll(async () => { await admin?.server.close(); await live?.close(); });
const shot = async (page: Page, name: string, fullPage = false) => { if (SHOTS) { await page.waitForTimeout(300); await page.screenshot({ path: `${SHOTS}/t64-${name}.png`, fullPage }); } };

/** 每一塊在畫框裡的位置（百分比） */
const boxes = (page: Page, root = '.stage-frame'): Promise<Record<string, Box>> => page.locator(root).first().evaluate((f) => {
  const o = f.getBoundingClientRect();
  return Object.fromEntries([...f.querySelectorAll<HTMLElement>('.free-item')].map((el) => { const r = el.getBoundingClientRect(); return [el.dataset.item!, { l: ((r.left - o.left) / o.width) * 100, r: ((r.right - o.left) / o.width) * 100, t: ((r.top - o.top) / o.height) * 100, b: ((r.bottom - o.top) / o.height) * 100 }]; }));
});
/** 照設定應該在的地方 */
const anchor = (b: Box, p: Place) => ({ x: p.a === 'l' ? b.l : p.a === 'r' ? b.r : (b.l + b.r) / 2, y: (b.t + b.b) / 2 });
const near = (b: Box, p: Place, where: string) => { const a = anchor(b, p); expect.soft(Math.abs(a.x - p.x), `${where} 左右`).toBeLessThan(1); expect.soft(Math.abs(a.y - p.y), `${where} 上下`).toBeLessThan(1); };

const FREE = ['free-standby', 'free-standby-edge', 'free-welcome-qr', 'free-welcome', 'free-welcome-tight-qr', 'free-intro-photo', 'free-intro-wide', 'free-intro-text', 'free-intro-long'];
for (const [theme, solid] of [['roundtable', '1'], ['ticket', '1'], ['broadcast', '1'], ['roundtable', ''], ['newspaper', ''], ['broadcast', ''], ['ticket', '']] as const) test(`舞台照排的位置放（${theme}${solid ? ' 立體' : ''}）：不同大小與比例都一樣，不超出畫面，不蓋到 QR、人數、照片 @layout`, async ({ page }) => {
  test.setTimeout(180_000);
  await drawAnyway(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const size of solid ? [{ width: 1280, height: 720 }] : [{ width: 1920, height: 1080 }, { width: 1280, height: 720 }, { width: 1024, height: 768 }, { width: 480, height: 270 }]) {
    await page.setViewportSize(size);
    for (const state of FREE) {
      const where = `${theme}${solid} ${state} ${size.width}`;
      await page.goto(`${gallery}?${new URLSearchParams({ theme, state, logo: '1', ...(solid ? { solid } : {}) })}`);
      await page.evaluate(() => document.fonts.ready);
      if (solid) await expect(page.locator('.stage-frame').first()).toHaveAttribute('data-live', /./, { timeout: 30_000 });
      await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; }' });
      await page.waitForTimeout(150);
      const at = await boxes(page);
      expect.soft(Object.keys(at), where).toContain('logo');
      for (const [k, b] of Object.entries(at)) {
        expect.soft(Math.min(b.l, b.t, 100 - b.r, 100 - b.b), `${where} ${k} 在畫面裡`).toBeGreaterThan(1.5);
        for (const [o, c] of Object.entries(at)) if (o !== k && ['qr', 'count', 'photo'].includes(o)) expect.soft(overlaps(b, c), `${where}：${k} 蓋到 ${o}`).toBe(false);
      }
      if (state === 'free-standby') for (const k of ['title', 'sub', 'logo']) near(at[k]!, LAYOUT_START.standby[k]!, `${where} ${k}`);
      if (state === 'free-welcome-qr') for (const k of ['title', 'count', 'qr', 'logo']) near(at[k]!, LAYOUT_START.welcome[k]!, `${where} ${k}`);
      if (state === 'free-intro-photo') for (const k of ['photo', 'text', 'logo']) near(at[k]!, LAYOUT_START.intro[k]!, `${where} ${k}`);
      // 有文字的每一塊都真的看得到字
      expect.soft(await page.locator('.free-item').evaluateAll((els) => els.filter((e) => ['title', 'sub', 'text', 'count'].includes((e as HTMLElement).dataset.item!) && !(e as HTMLElement).innerText.trim()).length), where).toBe(0);
      const m = await measure(page);
      expect.soft([...m.out, ...m.clipped, ...m.squeezed, ...m.ellipsis], where).toEqual([]);
      if (SHOTS && size.width === 1280) await page.screenshot({ path: `${SHOTS}/f-${theme}${solid}-${state}.png` });
    }
  }
});

async function open(page: Page): Promise<unknown[]> {
  const sent: unknown[] = [];
  page.on('request', (r) => { if (r.method() === 'PUT' && r.url().endsWith('/look')) sent.push(r.postDataJSON()); });
  await fakeAdmin(page);
  await page.goto(`${admin.base}/app/`);
  await page.getByRole('button', { name: '管理' }).click();
  await expect(page.getByTestId('overview')).toHaveAttribute('data-ready', 'yes');
  await openAdmin(page, 'look');
  await page.getByTestId('look-place').click();
  return sent;
}
const STAGE = '[data-testid="preview-stage"]';
/** 用滑鼠把一塊拖到畫框的某個地方（那一塊的中心） */
async function dragTo(page: Page, item: string, x: number, y: number) {
  const el = page.locator(`${STAGE} [data-item="${item}"]`);
  await el.scrollIntoViewIfNeeded();
  const b = (await el.boundingBox())!, f = (await page.locator(STAGE).boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(f.x + (f.width * x) / 100, f.y + (f.height * y) / 100, { steps: 8 });
  await page.mouse.up();
}
const mid = (b: Box) => ({ x: (b.l + b.r) / 2, y: (b.t + b.b) / 2 });

test('後台：拖、對齊中線、方向鍵、大小、對齊、上一步；存的是整份，預覽的位置就是存的位置', async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1366, height: 900 });
  const sent = await open(page);
  await expect(page.getByTestId('place-save')).toBeDisabled();
  await page.getByTestId('place-own').check();
  const at = async (k: string) => (await boxes(page, STAGE))[k]!;
  await shot(page, 'standby-1366');
  await dragTo(page, 'title', 42, 30);
  await expect.poll(async () => Math.abs(mid(await at('title')).x - 42)).toBeLessThan(2.5);
  // 靠近中線就吸過去
  await dragTo(page, 'title', 50.7, 49.4);
  await expect.poll(async () => Math.max(Math.abs(mid(await at('title')).x - 50), Math.abs(mid(await at('title')).y - 50))).toBeLessThan(0.3);
  // 拖出畫面：停在邊上
  await dragTo(page, 'sub', 130, 130);
  expect((await at('sub')).r).toBeLessThan(98.6);
  expect((await at('sub')).b).toBeLessThan(98.6);
  // 上一步回到拖之前（拖一次算一步）
  const corner = mid(await at('sub'));
  await page.getByTestId('place-undo').click();
  expect(mid(await at('sub')).x).toBeLessThan(corner.x - 10);
  // 鍵盤：點選之後用方向鍵；頁面不會跟著捲
  const top = await page.evaluate(() => scrollY);
  await page.locator(`${STAGE} [data-item="sub"]`).focus();
  const before = mid(await at('sub'));
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Shift+ArrowRight');
  const after = mid(await at('sub'));
  expect(Math.abs(before.y - after.y - 3)).toBeLessThan(0.5);
  expect(Math.abs(after.x - before.x - 5)).toBeLessThan(0.5);
  expect(await page.evaluate(() => scrollY)).toBe(top);
  // 大小與對齊：換靠左時東西留在原地
  await page.getByTestId('place-item-title').click();
  const was = await at('title');
  await page.getByTestId('place-align-l').click();
  expect(Math.abs((await at('title')).l - was.l)).toBeLessThan(0.5);
  await page.getByTestId('place-size').fill('150');
  await expect.poll(async () => { const b = await at('title'); return (b.r - b.l) / (was.r - was.l); }).toBeGreaterThan(1.3);
  await page.getByTestId('place-save').click();
  await expect(page.getByTestId('place-save')).toBeDisabled();
  expect(sent).toHaveLength(1);
  const saved = (sent[0] as { layout: { standby: Record<string, Place> } }).layout;
  expect(Object.keys(saved)).toEqual(['standby']);
  expect(saved.standby.title).toMatchObject({ a: 'l', s: 150 });
  for (const k of ['title', 'sub']) near(await at(k), saved.standby[k]!, `後台預覽 ${k}`);
  // 存好之後，主視覺的大預覽也是排好的樣子
  await page.getByTestId('look-main').click();
  near(await at('title'), saved.standby.title!, '主視覺預覽');
  await page.getByTestId('look-place').click();
  await page.getByTestId('place-reset').click();
  await expect(page.getByTestId('place-theme')).toBeChecked();
  await page.getByTestId('place-save').click();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).toEqual({ layout: {} });
});

test('歡迎牆：疊到 QR 或人數時說清楚、不能存；出場頁三種內容都看得到', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 900 });
  await open(page);
  await page.getByTestId('place-welcome').click();
  await page.getByTestId('place-own').check();
  await expect(page.locator(`${STAGE} [data-item="qr"] svg, ${STAGE} [data-item="qr"] img`).first()).toBeVisible();
  await shot(page, 'welcome-1366');
  await dragTo(page, 'title', 20, 50);
  await expect(page.getByTestId('place-bad')).toContainText('報到 QR');
  await expect(page.getByTestId('place-save')).toBeDisabled();
  await expect(page.locator(`${STAGE} [data-item="qr"]`)).toHaveAttribute('data-bad', '');
  await shot(page, 'welcome-bad-1366');
  await page.getByTestId('place-undo').click();
  await expect(page.getByTestId('place-bad')).toHaveCount(0);
  await expect(page.getByTestId('place-save')).toBeEnabled();
  await page.getByTestId('place-intro').click();
  await page.getByTestId('place-own').check();
  for (const s of ['photo', 'text', 'long']) {
    await page.getByTestId(`place-sample-${s}`).click();
    await expect(page.locator(`${STAGE} [data-item="text"]`)).toBeVisible();
    await expect(page.locator(`${STAGE} [data-item="photo"]`)).toHaveCount(s === 'text' ? 0 : 1);
    await expect(page.getByTestId('place-bad'), s).toHaveCount(0);
    await shot(page, `intro-${s}-1366`);
  }
});

test('疊到的畫面沒在看也不能存；再點一次同一個畫面不會弄丟欄位；出場與報到的預覽跟著排好的樣子', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 900 });
  await open(page);
  await page.getByTestId('place-welcome').click();
  await page.getByTestId('place-own').check();
  await dragTo(page, 'title', 20, 50);
  await expect(page.getByTestId('place-bad')).toBeVisible();
  // 再點一次「歡迎牆」：欄位都還在，還是不能存
  await page.getByTestId('place-welcome').click();
  await expect(page.getByTestId('place-size')).toBeVisible();
  await expect(page.getByTestId('place-save')).toBeDisabled();
  // 切到待機：說是哪個畫面疊到，還是不能存
  await page.getByTestId('place-standby').click();
  await expect(page.getByTestId('place-bad-other')).toContainText('歡迎牆');
  await expect(page.getByTestId('place-save')).toBeDisabled();
  await page.getByTestId('place-welcome').click();
  await page.getByTestId('place-undo').click();
  await page.getByTestId('place-intro').click();
  await page.getByTestId('place-own').check();
  await page.getByTestId('place-save').click();
  await expect(page.getByTestId('place-save')).toBeDisabled();
  await openAdmin(page, 'live');
  await expect(page.getByTestId('checkin-preview').locator('.free-item')).not.toHaveCount(0);
  await expect(page.getByTestId('checkin-preview').locator('.stage-top')).toHaveCount(0);
  await shot(page, 'checkin-preview');
});

for (const width of [320, 375]) test(`手機寬 ${width}：手指拖得動、頁面不跟著捲；用按鈕也能移 @layout`, async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width, height: 740 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  await open(page);
  await page.getByTestId('place-own').check();
  await page.locator(STAGE).scrollIntoViewIfNeeded();
  const el = page.locator(`${STAGE} [data-item="title"]`);
  const b = (await el.boundingBox())!, was = mid((await boxes(page, STAGE)).title!), top = await page.evaluate(() => scrollY);
  const cdp = await context.newCDPSession(page);
  const x = b.x + b.width / 2, y = b.y + b.height / 2;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  for (let i = 1; i <= 6; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - i * 6 }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect.poll(async () => was.y - mid((await boxes(page, STAGE)).title!).y).toBeGreaterThan(8);
  expect(await page.evaluate(() => scrollY)).toBe(top);
  const now = mid((await boxes(page, STAGE)).title!);
  await page.getByTestId('place-item-title').click();
  await page.getByTestId('place-ArrowDown').click();
  await expect.poll(async () => mid((await boxes(page, STAGE)).title!).y).toBeGreaterThan(now.y + 0.5);
  await expectMobileLayoutOk(page);
  await shot(page, `phone-${width}`, true);
  await context.close();
});
