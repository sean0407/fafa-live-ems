import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { fakeAdmin, serveAdmin } from './fake-admin';
import { expectMobileLayoutOk, openAdmin } from './helpers';

// 後台選大螢幕的字體（AC-CUS-03）：點了就存、預覽當場換；只下載選到的那一套。伺服器是假的。設 SHOTS=資料夾 會存截圖。

const SHOTS = process.env.SHOTS;
let admin: { server: ViteDevServer; base: string };
test.beforeAll(async () => { admin = await serveAdmin(); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await admin?.server.close(); });

async function open(page: Page): Promise<void> {
  await fakeAdmin(page);
  await page.goto(`${admin.base}/app/`);
  await page.getByRole('button', { name: '管理' }).click();
  await expect(page.getByTestId('overview')).toHaveAttribute('data-ready', 'yes');
  await openAdmin(page, 'look');
  await page.getByTestId('look-texts').click();
}

test('選圓體：馬上存、預覽換成圓體；沒選到的不下載；改回照主題', async ({ page }) => {
  const got: string[] = [];
  page.on('request', (r) => { const f = /\/fonts\/(fafa-(?!sample)[\w-]+)\.woff2/.exec(r.url())?.[1]; if (f) got.push(f); });
  await page.setViewportSize({ width: 1366, height: 900 });
  await open(page);
  await expect(page.getByTestId('font-theme')).toBeChecked();
  const saved = page.waitForRequest((r) => r.method() === 'PUT' && r.url().endsWith('/look'));
  await page.getByTestId('font-round').check();
  expect((await saved).postDataJSON()).toEqual({ font: 'round' });
  const stage = page.getByTestId('preview-stage');
  await expect(stage).toHaveAttribute('data-font', 'round');
  expect(await stage.locator('.stage-title').first().evaluate((el) => getComputedStyle(el).fontFamily)).toMatch(/^"FaFa Round"/);
  await expect.poll(() => got).toContain('fafa-round-400');
  expect(got.filter((f) => /kai|hand|poster|serif/.test(f))).toEqual([]);
  if (SHOTS) { await page.waitForTimeout(600); await page.screenshot({ path: `${SHOTS}/t67-1366.png` }); }
  await page.getByTestId('font-theme').check();
  await expect(stage).not.toHaveAttribute('data-font', /./);
});

test('鍵盤連按方向鍵：焦點留在字體選單，最後選到的那一個存起來', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 900 });
  await open(page);
  const saved: unknown[] = [];
  page.on('request', (r) => { if (r.method() === 'PUT' && r.url().endsWith('/look')) saved.push(r.postDataJSON()); });
  await page.getByTestId('font-theme').focus();
  for (const k of ['sans', 'serif', 'round', 'kai']) { await page.keyboard.press('ArrowDown'); await expect(page.getByTestId(`font-${k}`)).toBeFocused(); }
  await expect.poll(() => saved.at(-1)).toEqual({ font: 'kai' });
  await expect(page.getByTestId('preview-stage')).toHaveAttribute('data-font', 'kai');
  await expect(page.getByTestId('font-kai')).toBeChecked();
});

test('審查回歸：名單字型檢查看的是選到的字體；換了字體，舊的結果收掉', async ({ page }) => {
  await page.addInitScript(() => {
    const seen: string[] = []; (window as unknown as { seen: string[] }).seen = seen;
    const load = document.fonts.load.bind(document.fonts);
    document.fonts.load = (font: string, text?: string) => { seen.push(font); return load(font, text); };
  });
  await page.setViewportSize({ width: 1366, height: 900 });
  await open(page);
  await page.getByTestId('font-hand').check();
  await expect(page.getByTestId('preview-stage')).toHaveAttribute('data-font', 'hand');
  await page.evaluate(() => { (window as unknown as { seen: string[] }).seen.length = 0; });
  await page.getByTestId('font-check-run').click();
  await expect(page.getByTestId('font-check-result')).toBeVisible();
  expect((await page.evaluate(() => (window as unknown as { seen: string[] }).seen))[0]).toContain('FaFa Hand');
  await page.getByTestId('font-theme').check();
  await expect(page.getByTestId('font-check-result')).toHaveCount(0);
});

for (const width of [320, 375]) test(`手機寬度 ${width}：六種都選得到、字樣看得見、沒有東西超出畫面 @layout`, async ({ page }) => {
  await page.setViewportSize({ width, height: 740 });
  await open(page);
  for (const f of ['sans', 'serif', 'round', 'kai', 'hand', 'poster']) await page.getByTestId(`font-${f}`).check();
  await expectMobileLayoutOk(page);
  if (SHOTS) { await page.getByTestId('font-picker').scrollIntoViewIfNeeded(); await page.waitForTimeout(300); await page.screenshot({ path: `${SHOTS}/t67-${width}.png` }); }
});
