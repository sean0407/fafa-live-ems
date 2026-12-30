import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { fakeAdmin, serveAdmin } from './fake-admin';
import { FAKE_EVENT, fakeConsole, serveConsole } from './fake-console';
import { expectMobileLayoutOk, openAdmin } from './helpers';
import { drawAnyway, SCENE_ON } from './scene-on';

// 公司字型（AC-CUS-04、05）：上傳前檢查、授權確認、預覽與舞台用同一套、斷網重開還在、載不到時照常顯示。伺服器是假的。設 SHOTS=資料夾 會存截圖。
test.use(SCENE_ON);

const SHOTS = process.env.SHOTS;
const FILE = 'apps/api/public/fonts/fafa-hand-400.woff2'; // 拿手寫體當公司字型，一看就知道有沒有換
const BYTES = readFileSync(FILE);
const HASH = createHash('sha256').update(BYTES).digest('hex').slice(0, 16);
let admin: { server: ViteDevServer; base: string };
let live: { server: ViteDevServer; base: string };
test.beforeAll(async () => { [admin, live] = await Promise.all([serveAdmin(), serveConsole()]); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await admin?.server.close(); await live?.server.close(); });
const shot = async (page: Page, name: string) => { if (SHOTS) { await page.waitForTimeout(500); await page.screenshot({ path: `${SHOTS}/t68-${name}.png` }); } };

async function openLook(page: Page): Promise<void> {
  await fakeAdmin(page);
  await page.goto(`${admin.base}/app/`);
  await page.getByRole('button', { name: '管理' }).click();
  await expect(page.getByTestId('overview')).toHaveAttribute('data-ready', 'yes');
  await openAdmin(page, 'look');
  await page.getByTestId('look-texts').click();
}
/** 這個頁面有沒有載好公司字型 */
const loaded = (page: Page) => page.evaluate(() => [...document.fonts].some((f) => f.family.replace(/"/g, '') === 'FaFa Own' && f.status === 'loaded'));
const upload = async (page: Page) => {
  await page.getByTestId('own-font-open').click();
  await page.getByTestId('own-font-licensed').check();
  await page.getByTestId('own-font-file').setInputFiles({ name: '沃克思標準字 Bold.woff2', mimeType: 'font/woff2', buffer: BYTES });
};

test('上傳：要先勾授權；不是字型、壞掉的說明原因且原本的設定不動；好的馬上用在預覽，可以換回、移除', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 900 });
  await openLook(page);
  const sent: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/font') && r.method() === 'PUT') sent.push(r.url()); });
  await page.getByTestId('font-kai').check();
  await page.getByTestId('own-font-open').click();
  const file = page.getByTestId('own-font-file'), error = page.getByTestId('own-font-error');
  await expect(file).toBeDisabled();
  await page.getByTestId('own-font-licensed').check();
  await file.setInputFiles({ name: '照片.woff2', mimeType: 'font/woff2', buffer: Buffer.alloc(400, 7) });
  await expect(error).toContainText('只能上傳 WOFF2、TTF 或 OTF');
  // 檔頭與長度都對、內容是亂的：瀏覽器載不起來
  const junk = Buffer.from(BYTES.subarray(0, 4000)); junk.writeUInt32BE(junk.length, 8);
  await file.setInputFiles({ name: '壞掉.woff2', mimeType: 'font/woff2', buffer: junk });
  await expect(error).toContainText('壞掉或不完整');
  await file.setInputFiles({ name: '太大.ttf', mimeType: 'font/ttf', buffer: Buffer.alloc(10 * 1024 * 1024 + 1) });
  await expect(error).toContainText('上限 10 MB');
  expect(sent).toEqual([]);
  await expect(page.getByTestId('font-kai')).toBeChecked();
  await shot(page, 'error');

  await file.setInputFiles({ name: '沃克思標準字 Bold.woff2', mimeType: 'font/woff2', buffer: BYTES });
  await expect(page.getByTestId('font-own')).toBeChecked();
  await expect(page.getByTestId('font-picker')).toContainText('沃克思標準字 Bold');
  await expect(file).toHaveCount(0);
  const stage = page.getByTestId('preview-stage');
  await expect(stage).toHaveAttribute('data-font', 'own');
  expect(await stage.locator('.stage-title').first().evaluate((el) => getComputedStyle(el).fontFamily)).toMatch(/^"FaFa Own"/);
  await expect.poll(() => loaded(page)).toBe(true);
  await shot(page, 'uploaded');
  // 選別的再選回來
  await page.getByTestId('font-theme').check();
  await expect(stage).not.toHaveAttribute('data-font', /./);
  await page.getByTestId('font-own').check();
  await expect(stage).toHaveAttribute('data-font', 'own');
  await page.getByTestId('own-font-remove').click();
  await page.getByTestId('own-font-remove-yes').click();
  await expect(page.getByTestId('font-own')).toHaveCount(0);
  await expect(page.getByTestId('font-theme')).toBeChecked();
});

for (const width of [320, 375]) test(`手機寬度 ${width}：上傳與移除都按得到，沒有東西超出畫面 @layout`, async ({ page }) => {
  await page.setViewportSize({ width, height: 740 });
  await openLook(page);
  await page.getByTestId('own-font-open').click();
  await expectMobileLayoutOk(page);
  await page.getByTestId('company-font').scrollIntoViewIfNeeded();
  await shot(page, `open-${width}`);
  await page.getByTestId('own-font-open').click();
  await upload(page);
  await expect(page.getByTestId('font-own')).toBeChecked();
  await page.getByTestId('own-font-remove').click();
  await expectMobileLayoutOk(page);
  await page.getByTestId('company-font').scrollIntoViewIfNeeded();
  await shot(page, `remove-${width}`);
});

/** 開舞台：主視覺選了公司字型；mode 是讀字型那一支的狀態 */
async function openStage(page: Page, o: { solid?: boolean; theme?: string } = {}) {
  const net = { mode: 'ok' as 'ok' | 'fail' | 'wrong', asked: [] as { auth: string; hash: string }[] };
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await fakeConsole(page, { theme: 'roundtable', ...o });
  await page.route(/\/api\/look\/[0-9a-f-]+$/, async (route) => {
    const base = { theme: o.theme ?? 'roundtable', scene: null, primary: '#d9232e', onPrimary: '#ffffff', custom: false, trial: false, rehearsal: false, shade: 60, logo: null, bg: null, bgSmall: null, bgs: {}, seatmap: null, winner: { show: 'name_dept', mask: false }, rules: null, claim: null, texts: {}, layout: {} };
    await route.fulfill({ json: { name: '沃克思之夜 二〇二七', look: { ...base, scene: o.solid ? 'hall' : null, font: 'own', fontHash: HASH } } });
  });
  await page.route(/\/api\/live\/[0-9a-f-]+\/font$/, async (route) => {
    net.asked.push({ auth: (await route.request().headerValue('authorization')) ?? '', hash: (route.request().postDataJSON() as { hash: string }).hash });
    if (net.mode === 'fail') return route.fulfill({ status: 503, json: { error: 'x' } });
    return route.fulfill({ contentType: 'font/woff2', body: net.mode === 'wrong' ? BYTES.subarray(0, 5000) : BYTES });
  });
  await page.goto(`${live.base}/live/stage/${FAKE_EVENT}`);
  await expect(page.getByTestId('stage-scene')).toHaveAttribute('data-font', 'own');
  return net;
}

test('舞台：帶連線憑證去讀，載好就換上；讀不到也能重新開，用的是存在這台電腦的那一份', async ({ page }) => {
  const net = await openStage(page);
  await expect.poll(() => loaded(page)).toBe(true);
  expect(net.asked).toEqual([{ auth: expect.stringMatching(/^Room .+/) as unknown as string, hash: HASH }]);
  await expect(page.getByTestId('stage-panel')).toContainText('沃克思之夜');
  await shot(page, 'stage');
  net.mode = 'fail';
  await page.reload();
  await expect.poll(() => loaded(page)).toBe(true);
  expect(net.asked).toHaveLength(1);
});

test('舞台：字型載不到、或載到的不完整，大字照常看得到（黑體），不會空白', async ({ page }) => {
  for (const mode of ['fail', 'wrong'] as const) {
    const net = await openStage(page);
    net.mode = mode;
    await page.evaluate(async () => { for (const k of await caches.keys()) await caches.delete(k); });
    net.asked.length = 0;
    await page.reload();
    await expect.poll(() => net.asked.length).toBeGreaterThan(0);
    const title = page.getByTestId('stage-panel').locator('.stage-title').first();
    await expect(title).toBeVisible();
    expect((await title.boundingBox())!.height).toBeGreaterThan(20);
    await page.waitForTimeout(300);
    expect(await loaded(page)).toBe(false);
    await shot(page, `stage-${mode}`);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});

test('立體場景：字型載好之後，場景裡的大字也換成公司字型', async ({ page }) => {
  test.setTimeout(120_000);
  await drawAnyway(page);
  await openStage(page, { solid: true });
  await expect(page.getByTestId('stage-scene')).toHaveAttribute('data-live', 'hall', { timeout: 60_000 });
  await expect.poll(() => loaded(page)).toBe(true);
  await expect(page.getByTestId('stage-scene')).toHaveAttribute('data-live', 'hall', { timeout: 60_000 });
  await page.waitForTimeout(1500);
  await shot(page, 'stage-hall');
});
