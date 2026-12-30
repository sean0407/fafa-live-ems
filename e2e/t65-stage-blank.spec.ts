import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { fakeAdmin, serveAdmin } from './fake-admin';
import { expectMobileLayoutOk, openAdmin } from './helpers';

// 空白主題（AC-CUS-09、10、11）與 4K 圖片（AC-CUS-17）：後台換各畫面的背景、太亮時提醒。伺服器是假的。設 SHOTS=資料夾 會存截圖。

const SHOTS = process.env.SHOTS;
let admin: { server: ViteDevServer; base: string };
test.beforeAll(async () => { admin = await serveAdmin(); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await admin?.server.close(); });
const shot = async (page: Page, name: string) => { if (SHOTS) { await page.waitForTimeout(300); await page.screenshot({ path: `${SHOTS}/t65-${name}.png`, fullPage: true }); } };

/** 在瀏覽器裡畫一張圖：漸層加雜點，像照片一樣不好壓 */
const picture = (page: Page, w: number, h: number, from: string, to: string, noise = 0) => page.evaluate(async ([w, h, from, to, noise]) => {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const g = c.getContext('2d')!;
  const fade = g.createLinearGradient(0, 0, w, h); fade.addColorStop(0, from); fade.addColorStop(1, to);
  g.fillStyle = fade; g.fillRect(0, 0, w, h);
  let r = 1;
  for (let i = 0; i < noise; i++) { r = (r * 48271) % 2147483647; g.fillStyle = `hsla(${r % 360},70%,${30 + (r % 40)}%,.5)`; g.fillRect((r >> 3) % w, (r >> 9) % h, 3 + (r % 9), 3 + (r % 7)); }
  const b = await new Promise<Blob>((done) => c.toBlob((x) => done(x!), 'image/jpeg', 0.97));
  return [...new Uint8Array(await b.arrayBuffer())];
}, [w, h, from, to, noise] as const).then((a) => ({ name: 'bg.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(a) }));

async function open(page: Page): Promise<void> {
  await fakeAdmin(page);
  await page.goto(`${admin.base}/app/`);
  await page.getByRole('button', { name: '管理' }).click();
  await expect(page.getByTestId('overview')).toHaveAttribute('data-ready', 'yes');
  await openAdmin(page, 'look');
  await page.getByTestId('theme-blank').click();
  await page.getByRole('button', { name: '儲存主題' }).click();
  await expect(page.getByRole('button', { name: '儲存主題' })).toBeDisabled();
}
const paint = (page: Page) => page.getByTestId('preview-stage').evaluate((el) => getComputedStyle(el).getPropertyValue('--photo').trim().slice(0, 14));

test('選空白主題：每個畫面都預覽得到；單獨換一張、改回共用；太亮會提醒，按一下就加深', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 900 });
  await open(page);
  const stage = page.getByTestId('preview-stage');
  await expect(stage).toHaveAttribute('data-blank', '');
  for (const v of ['standby', 'welcome', 'intro', 'draw', 'quiz', 'rules', 'winners']) {
    await page.getByTestId(`bg-${v}`).click();
    await expect(stage).toHaveAttribute('data-view', v);
    await expect(stage.locator('.stage-panel')).toBeVisible();
    await shot(page, `plain-${v}`);
  }
  expect(await paint(page)).toBe('none');
  await expect(page.getByTestId('bg-dim')).toHaveCount(0);
  // 抽獎換一張很亮的
  await page.getByTestId('bg-draw').click();
  await page.getByTestId('bg-view-file').setInputFiles(await picture(page, 1600, 900, '#fff6d8', '#ffffff'));
  await expect(page.getByTestId('bg-view-remove')).toBeVisible();
  await expect(page.getByTestId('bg-draw')).toHaveAttribute('data-own', '');
  expect(await paint(page)).toContain('url(');
  await expect(page.getByTestId('bg-dim')).toContainText('「抽獎」');
  await shot(page, 'bright');
  const saved = page.waitForRequest((r) => r.method() === 'PUT' && r.url().endsWith('/look'));
  await page.getByTestId('bg-deepen').click();
  const { shade } = (await saved).postDataJSON() as { shade: number };
  expect(shade).toBeGreaterThan(60);
  await expect(page.getByTestId('bg-dim')).toHaveCount(0);
  await shot(page, 'deepened');
  // 別的畫面不受影響；改回共用
  await page.getByTestId('bg-quiz').click();
  expect(await paint(page)).toBe('none');
  await page.getByTestId('bg-draw').click();
  await page.getByTestId('bg-view-remove').click();
  await expect(page.getByTestId('bg-draw')).not.toHaveAttribute('data-own', '');
  expect(await paint(page)).toBe('none');
});

test('4K：上傳 3840 寬的圖，送出去的最長邊還是 3840 而且放得下；比較小的不放大', async ({ page }) => {
  await open(page);
  await page.getByTestId('bg-welcome').click();
  const size = async (w: number, h: number, noise: number) => {
    const sent = page.waitForRequest((r) => r.url().endsWith('/backgrounds/welcome'));
    await page.getByTestId('bg-view-file').setInputFiles(await picture(page, w, h, '#101830', '#402060', noise));
    const body = (await sent).postDataBuffer()!;
    return { bytes: body.length, ...(await page.evaluate(async (a) => { const b = await createImageBitmap(new Blob([new Uint8Array(a)])); return { w: b.width, h: b.height }; }, [...body])) };
  };
  const big = await size(3840, 2160, 60_000);
  expect(big).toMatchObject({ w: 3840, h: 2160 });
  expect(big.bytes).toBeLessThanOrEqual(1536 * 1024);
  test.info().annotations.push({ type: '4K 檔案大小', description: `${Math.round(big.bytes / 1024)} KB` });
  expect(await size(1280, 720, 0)).toMatchObject({ w: 1280, h: 720 });
});

test('報到頁的大螢幕預覽也用歡迎畫面自己的背景，不是共用那張', async ({ page }) => {
  await open(page);
  await page.getByTestId('bg-welcome').click();
  await page.getByTestId('bg-view-file').setInputFiles(await picture(page, 800, 450, '#101830', '#402060'));
  await expect(page.getByTestId('bg-welcome')).toHaveAttribute('data-own', '');
  await openAdmin(page, 'live');
  await expect(page.locator('.stage-frame[data-view="welcome"]').filter({ visible: true }).first()).toHaveCSS('background-image', /bg_welcome|blob:|data:/);
});

for (const width of [320, 375]) test(`手機寬度 ${width}：各畫面的背景換得到、沒有東西超出畫面`, async ({ page }) => {
  await page.setViewportSize({ width, height: 740 });
  await open(page);
  await page.getByTestId('bg-winners').click();
  await page.getByTestId('bg-view-file').setInputFiles(await picture(page, 800, 450, '#ffffff', '#fff0d0'));
  await expect(page.getByTestId('bg-dim')).toBeVisible();
  await expectMobileLayoutOk(page);
  await shot(page, `phone-${width}`);
});
