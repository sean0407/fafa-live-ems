import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { fakeAdmin, serveAdmin, type FakeAdminOptions } from './fake-admin';
import { openAdmin } from './helpers';

// 後台名單：逐位刪除。伺服器的規則（報到過、得獎的不能刪）在 apps/api/test/roster-walkin.test.ts。
const SHOTS = process.env.SHOTS ?? '';
let admin: { server: ViteDevServer; base: string };
test.beforeAll(async () => { admin = await serveAdmin(); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await admin?.server.close(); });

async function open(page: Page, o: FakeAdminOptions) {
  await fakeAdmin(page, o);
  await page.goto(`${admin.base}/app/`);
  await page.getByRole('button', { name: '管理' }).click();
  await openAdmin(page, 'roster');
}

for (const width of [320, 375, 1280]) {
  test(`名單可以刪除一位：先確認、刪不掉時說原因，${width} 寬放得下`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await open(page, { people: 6, long: true });
    const rows = page.getByTestId('attendee-row');
    await expect(rows).toHaveCount(6);
    const ask = page.getByTestId('remove-attendee');

    const del = rows.nth(0).getByRole('button', { name: /^刪除/ });
    expect((await del.boundingBox())!.height, '兩個字沒有被擠成直排').toBeLessThanOrEqual(48);
    expect(await del.evaluate((el) => { const x = document.createRange(); x.selectNodeContents(el); return x.getClientRects().length; })).toBe(1);
    await del.click();
    await expect(ask.getByRole('button', { name: '先不要' })).toBeFocused();
    await page.waitForTimeout(150);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/remove-${width}.png` });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    const box = (await ask.locator('.warn').boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.width).toBeGreaterThan(width * 0.6);
    for (const b of await ask.getByRole('button').all()) expect((await b.boundingBox())!.x + (await b.boundingBox())!.width).toBeLessThanOrEqual(width);
    await ask.getByRole('button', { name: '先不要' }).click();
    await expect(ask).toHaveCount(0);
    await expect(rows).toHaveCount(6);

    await rows.nth(1).getByRole('button', { name: /^刪除/ }).click();
    await ask.getByRole('button', { name: '確定刪除' }).click();
    await expect(ask.getByRole('alert')).toHaveText('他已經報到過了，不能從名單刪除，請保留這一位。');
    await expect(rows).toHaveCount(6);

    await rows.nth(0).getByRole('button', { name: /^刪除/ }).click();
    await expect(ask).toHaveCount(1);
    await ask.getByRole('button', { name: '確定刪除' }).click();
    await expect(rows).toHaveCount(5);
    await expect(ask).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: '已刪除' })).toBeVisible();
    await expect(page.getByTestId('roster-list').getByRole('heading')).toContainText('5 人');
  });
}

test('活動結束後，名單沒有刪除按鈕', async ({ page }) => {
  await open(page, { people: 3, status: 'ended' });
  await expect(page.getByTestId('attendee-row')).toHaveCount(3);
  await expect(page.getByTestId('roster-list').getByRole('button', { name: /^刪除/ })).toHaveCount(0);
});
