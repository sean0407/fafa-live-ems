import { expect, test } from '@playwright/test';

// T20（AC-PLT-10、AC-PLT-14）：關掉 JavaScript 也讀得到官網；價格表開放的級距和下單頁讀的是同一份。
test('官網：關閉 JavaScript 讀得到介紹與價格，開放的級距和價格 API 一致，法務頁標草稿，試用連到登入', async ({ browser, request }) => {
  const ctx = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 375, height: 800 } });
  const page = await ctx.newPage();
  // 官網的級距最多晚 10 秒更新，所以整段重試
  await expect(async () => {
    const { tiers } = (await (await request.get('/api/pricing')).json()) as { tiers: { key: string; price: number; open: boolean }[] };
    expect(tiers.length).toBeGreaterThan(0);
    await page.goto('/');
    for (const t of tiers) {
      const row = page.locator(`[data-tier="${t.key}"]`);
      await expect(row).toContainText(`NT$${t.price.toLocaleString('en-US')}`, { timeout: 1000 });
      await expect(row).toContainText(t.open ? '線上下單' : '請洽詢', { timeout: 1000 });
    }
  }).toPass({ timeout: 30_000 });
  await expect(page.getByRole('heading', { level: 1 })).toContainText('尾牙報到');
  await page.getByText('賓客要裝 App 或加好友嗎？').click();
  await expect(page.getByText('都不用。掃個人 QR')).toBeVisible();
  for (const [name, path] of [['服務條款', '/terms'], ['隱私權政策', '/privacy'], ['個資委託處理說明', '/data-processing']] as const) {
    await page.getByRole('navigation', { name: '頁尾' }).getByRole('link', { name }).click();
    await expect(page).toHaveURL(path);
    await expect(page.getByTestId('legal-draft')).toBeVisible();
  }
  await page.goto('/');
  await expect(page.getByRole('link', { name: '免費試用' }).first()).toHaveAttribute('href', '/app/');
  // 不存在的網址不會變成首頁
  expect((await request.get('/no-such-page')).status()).toBe(404);
  await ctx.close();
});
