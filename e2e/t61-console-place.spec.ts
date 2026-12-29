import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { FAKE_EVENT, fakeConsole, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk } from './helpers';

// 控台最上面一條：彩排還是正式、回後台（AC-CON-25、26）。伺服器由 fake-console.ts 假裝。設 SHOTS=資料夾 會存截圖。

const SHOTS = process.env.SHOTS;
const HOME = 'aaaaaaaa-1111-4222-8333-444444444444';
let server: ViteDevServer;
let base = '';
test.beforeAll(async () => { ({ server, base } = await serveConsole()); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await server?.close(); });
async function open(page: Page, o: FakeOptions = {}) {
  await page.route('**/app/**', (r) => r.fulfill({ contentType: 'text/html', body: '<title>後台</title>' }));
  const fake = await fakeConsole(page, o);
  await page.goto(`${base}/live/console/${FAKE_EVENT}`);
  await expect(page.getByTestId('console-status')).toHaveText('已連線');
  return fake;
}

for (const [width, height] of [[320, 700], [375, 700], [1280, 720], [1366, 768], [1440, 900]] as const) {
  test(`${width} 寬：一打開就分得出彩排與正式，回後台回到原本的活動`, async ({ browser }) => {
    let page = await browser.newPage();
    await page.setViewportSize({ width, height });
    await open(page);
    let place = page.getByTestId('console-place');
    await expect(place).toContainText('正式活動');
    await expect(page.getByTestId('console-rehearsal')).toHaveCount(0);
    await expect(page.getByTestId('console-back')).toHaveAttribute('href', `/app/#event:${FAKE_EVENT}`);
    await expect(place).toBeInViewport();
    await expectMobileLayoutOk(page);
    // 桌機寬度：多了這一條，抽獎的大按鈕還是不用捲就按得到
    if (width >= 1280) expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeLessThanOrEqual(0);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/place-real-${width}.png` });
    await page.close();
    page = await browser.newPage({ viewport: { width, height } });
    await open(page, { rehearsal: HOME });
    place = page.getByTestId('console-place');
    await expect(page.getByTestId('console-rehearsal')).toHaveText('彩排中，不影響正式活動');
    await expect(place).toHaveAttribute('data-k', 'rehearsal');
    await expectMobileLayoutOk(page);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/place-rehearsal-${width}.png` });
    await page.getByTestId('console-back').click();
    await expect(page).toHaveURL(new RegExp(`/app/#event:${HOME}$`));
    await page.close();
  });
}

test('抽獎轉動中先確認；轉完就不再問；沒有網路時說明，留在控台', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 700 });
  const fake = await open(page);
  const ask = page.getByTestId('console-back-ask');
  await page.getByTestId('draw-next').click();
  const big = page.locator('.air .next button.primary');
  for (const label of ['開始抽', '確定開始']) { await expect(big).toContainText(label); await expect(big).toBeEnabled(); await big.click(); }
  await expect(big).toContainText('揭曉');
  await page.getByTestId('console-back').click();
  await expect(ask).toContainText('抽獎還在轉動');
  await expect(ask.getByRole('button', { name: '留在控台' })).toBeFocused();
  await expect(ask.getByRole('link', { name: '還是離開' })).toHaveAttribute('href', `/app/#event:${FAKE_EVENT}`);
  await expectMobileLayoutOk(page);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/place-ask-375.png` });
  await ask.getByRole('button', { name: '留在控台' }).click();
  await expect(ask).toHaveCount(0);
  await page.getByTestId('console-back').click();
  await expect(big).toBeEnabled();
  await big.click();
  await expect(ask).toHaveCount(0);

  fake.room.down = true;
  fake.drop();
  await expect(page.getByTestId('console-status')).not.toHaveText('已連線');
  await page.getByTestId('console-back').click();
  await expect(ask).toContainText('現在沒有網路');
  await expect(ask.getByRole('link')).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(FAKE_EVENT));
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/place-net-375.png` });
});
