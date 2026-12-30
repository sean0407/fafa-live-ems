import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { createServer, type ViteDevServer } from 'vite';
import { scenePhoto } from '@fafa/core/theme';
import { fakeAdmin, serveAdmin } from './fake-admin';
import { expectMobileLayoutOk, openAdmin } from './helpers';
import { drawAnyway, SCENE_ON } from './scene-on';

// 有背景圖時整個畫面透出背景（AC-CON-10）。不用後端，開 apps/live/gallery 的樣張頁（bg=busy 是明暗差到底的圖）。設 SHOTS=<資料夾> 會存截圖，存完要逐張看過。
test.use(SCENE_ON);
const SHOTS = process.env.SHOTS;
const KINDS = [['roundtable', ''], ['newspaper', ''], ['broadcast', ''], ['ticket', ''], ['roundtable', 'hall'], ['ticket', 'box'], ['broadcast', 'wall']] as const;
const STATES = ['standby', 'welcome-qr', 'draw-ready', 'draw-one', 'draw-10', 'draw-50', 'quiz-open', 'quiz-reveal', 'quiz-podium', 'rules-claim', 'intro-full', 'intro-name', 'winners-3', 'team-question'];
let server: ViteDevServer;
let base = '';
test.beforeAll(async () => {
  server = await createServer({
    configFile: false, root: resolve('apps/live'), publicDir: resolve('apps/api/public'), plugins: [react()], logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, ws: false },
  });
  await server.listen();
  const address = server.httpServer!.address();
  if (!address || typeof address === 'string') throw new Error('樣張頁的伺服器沒有開起來');
  base = `http://127.0.0.1:${address.port}/gallery/index.html`;
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});
test.afterAll(async () => { await server?.close(); });

for (const [theme, kind] of KINDS) test(`背景圖透出：${theme}${kind && `（${kind}）`} 每個畫面都看得到四個角落的背景，拉濃就變淡 @layout`, async ({ page }) => {
  test.setTimeout(120_000);
  if (kind) await drawAnyway(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 960, height: 540 });
  /** 左下角一小塊有多花：背景是黑白相間的，透得出來就很花 */
  const busy = async () => {
    const png = (await page.screenshot({ clip: { x: 0, y: 440, width: 960, height: 90 } })).toString('base64');
    return page.evaluate(async (data) => {
      const img = new Image(); img.src = `data:image/png;base64,${data}`; await img.decode();
      const c = document.createElement('canvas'); c.width = img.width; c.height = img.height; const g = c.getContext('2d')!; g.drawImage(img, 0, 0);
      const p = g.getImageData(0, 0, 6, c.height).data; const q = g.getImageData(c.width - 6, 0, 6, c.height).data;
      const mean = (d: Uint8ClampedArray) => { let n = 0; for (let i = 0; i < d.length; i += 4) n += d[i]! + d[i + 1]! + d[i + 2]!; return n / (d.length / 4) / 3; };
      return Math.abs(mean(p) - mean(q));
    }, png);
  };
  for (const state of STATES) {
    const open = async (shade: string) => {
      await page.goto(`${base}?${new URLSearchParams({ theme, state, bg: 'busy', shade, ...(kind ? { solid: '1' } : {}) })}`);
      const frame = page.locator('.stage-frame').first();
      await expect(frame).toBeVisible();
      if (kind && !/^(quiz|team)/.test(state)) await expect(frame).toHaveAttribute('data-live', kind, { timeout: 30_000 });
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(kind ? 400 : 50);
    };
    await open('0');
    // 紙和畫框一樣大：不再是蓋在背景上的方框
    const box = await page.locator('.stage-sheet').first().boundingBox();
    expect([box!.width, box!.height], state).toEqual([960, 540]);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${kind || theme}-${state}.png` });
    if (state === 'rules-claim') {
      const thin = await busy();
      // 宴會廳這時正對場內的大螢幕：背景圖畫在那面螢幕上
      const hall = kind === 'hall';
      if (hall) await expect(page.locator('.stage-scene > canvas')).toHaveAttribute('data-photo', 'on');
      else expect(thin, `${state} 透得出背景`).toBeGreaterThan(kind === 'wall' ? 10 : 20);
      await open('100');
      if (!hall) expect(await busy(), '拉濃').toBeLessThan(thin / 2);
    }
  }
});

test('審查回歸：紅、藍、綠這類主色配淺色遮罩時，宴會廳大螢幕上的字跟著換深色；沒有背景圖照舊', async ({ page }) => {
  await drawAnyway(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 960, height: 540 });
  const canvas = page.locator('.stage-scene > canvas');
  for (const primary of ['#ff0000', '#1c7ed6', '#2f9e44', '#d9232e']) for (const state of ['standby', 'welcome-qr']) {
    await page.goto(`${base}?${new URLSearchParams({ theme: 'roundtable', state, solid: '1', bg: 'busy', primary })}`);
    await expect(canvas, `${primary} ${state}`).toHaveAttribute('data-photo', 'on', { timeout: 30_000 });
    await expect(canvas, `${primary} ${state}`).toHaveAttribute('data-ink', scenePhoto({ theme: 'roundtable', primary, bg: 'x' })!.ink);
    await page.waitForTimeout(400);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/led-${primary.slice(1)}-${state}.png` });
  }
  await page.goto(`${base}?${new URLSearchParams({ theme: 'roundtable', state: 'standby', solid: '1', primary: '#ff0000' })}`);
  await expect(canvas).toHaveAttribute('data-photo', 'off', { timeout: 30_000 });
  await expect(canvas).toHaveAttribute('data-ink', '#ffffff');
});
test('審查回歸：轉播只抽一位，作廢的名字直接在背景圖上，不用灰字', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 540 });
  await page.goto(`${base}?${new URLSearchParams({ theme: 'broadcast', state: 'draw-one-void', bg: 'busy' })}`);
  const reel = page.locator('.reel[data-voided="true"]').first();
  await expect(reel).toBeVisible();
  const [name, ground] = await reel.evaluate((el) => { const probe = document.createElement('i'); probe.style.color = 'var(--on-ground)'; el.closest('.stage-sheet')!.append(probe); return [getComputedStyle(el).color, getComputedStyle(probe).color]; });
  expect(name).toBe(ground);
});

const PHOTO = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"><rect width="16" height="9" fill="#fff"/><rect width="8" height="9" fill="#05060c"/></svg>')}`;
for (const width of [320, 375, 1366] as const) test(`後台遮罩滑桿（${width} 寬）：拉的時候預覽當場變、放開才存一次；鍵盤也能調；沒有背景圖就沒有滑桿 @layout`, async ({ page }) => {
  const admin = await serveAdmin();
  try {
    await page.setViewportSize({ width, height: 768 });
    const sent: unknown[] = [];
    page.on('request', (r) => { if (r.method() === 'PUT' && r.url().endsWith('/look')) sent.push(r.postDataJSON()); });
    const start = async (bg?: string) => {
      await fakeAdmin(page, { people: 30, prizes: 3, ...(bg ? { bg } : {}) });
      await page.goto(`${admin.base}/app/`);
      await page.getByRole('button', { name: '管理' }).click();
      await expect(page.getByTestId('overview')).toHaveAttribute('data-ready', 'yes');
      await openAdmin(page, 'look');
    };
    await start(PHOTO);
    const slider = page.getByTestId('look-shade');
    const veil = () => page.getByTestId('preview-stage').evaluate((el) => Number(/([\d.]+)\)$/.exec(getComputedStyle(el).getPropertyValue('--veil').trim())![1]));
    // 沒調過時是比較濃的預設；可以拉到比預設淡
    await expect(slider).toHaveValue('60');
    const usual = await veil();
    await slider.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    const box = (await slider.boundingBox())!;
    await page.mouse.move(box.x + 8, box.y + box.height / 2);
    await page.mouse.down();
    await expect.poll(veil).toBeLessThan(usual - 0.1);
    const thin = await veil();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
    await expect.poll(veil).toBeGreaterThan(thin + 0.05);
    expect(sent).toEqual([]);
    await page.mouse.up();
    await expect.poll(() => sent.length).toBe(1);
    const at = (sent[0] as { shade: number }).shade;
    expect(at).toBeGreaterThan(30);
    expect(at).toBeLessThan(70);
    await expect(slider).toHaveValue(String(at));
    await slider.press('ArrowRight');
    await expect.poll(() => sent.at(-1)).toEqual({ shade: at + 5 });
    // 離開滑桿不會重複存
    await slider.blur();
    await page.waitForTimeout(200);
    expect(sent).toHaveLength(2);
    await expectMobileLayoutOk(page);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/admin-shade-${width}.png`, fullPage: true });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await start();
    await expect(page.getByTestId('preview-stage')).toBeVisible();
    await expect(slider).toHaveCount(0);
  } finally { await admin.server.close(); }
});

test('審查回歸：上一筆還在存的時候又調，最後那個值也會存；存檔失敗滑桿回到存著的值', async ({ page }) => {
  const admin = await serveAdmin();
  try {
    await page.setViewportSize({ width: 1366, height: 768 });
    await fakeAdmin(page, { people: 30, prizes: 3, bg: PHOTO });
    const sent: number[] = [];
    let fail = false, pressed = () => undefined as void;
    const done = new Promise<void>((r) => { pressed = r; });
    await page.route(/\/look$/, async (route) => {
      if (route.request().method() !== 'PUT') return route.fallback();
      sent.push((route.request().postDataJSON() as { shade: number }).shade);
      if (fail) return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '現在連不上，請再試一次。' }) });
      // 第一筆等四下都按完才存好：主機再忙也是「還在存的時候又調」
      await done;
      await new Promise((r) => setTimeout(r, 300));
      return route.fallback();
    });
    await page.goto(`${admin.base}/app/`);
    await page.getByRole('button', { name: '管理' }).click();
    await expect(page.getByTestId('overview')).toHaveAttribute('data-ready', 'yes');
    await openAdmin(page, 'look');
    const slider = page.getByTestId('look-shade');
    for (let i = 0; i < 4; i += 1) await slider.press('ArrowRight');
    pressed();
    await expect.poll(() => sent).toEqual([65, 80]);
    await page.waitForTimeout(700);
    await expect(slider).toHaveValue('80');
    fail = true;
    await slider.press('ArrowRight');
    await expect(page.getByRole('alert')).toContainText('現在連不上');
    await expect(slider).toHaveValue('80');
  } finally { await admin.server.close(); }
});
