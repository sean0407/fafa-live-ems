import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { FAKE_EVENT, fakeConsole, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk, openTab } from './helpers';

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

test('審查回歸：切到離線就不能走；問到一半斷網，「還是離開」跟著收掉；問答作答中按了救場也會先問', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const fake = await open(page);
  const ask = page.getByTestId('console-back-ask');
  const back = page.getByTestId('console-back');
  // 作答中、大螢幕換成救場：題目還在收答案
  fake.say({ t: 'quiz', v: { game: 'g1', name: '公司小學堂', total: 3, step: 1, phase: 'open', idx: 0, round: 1, q: { kind: 'single', text: '題目', options: ['甲', '乙'], limit: 20, points: 'standard', image: null }, end: Date.now() + 60_000, count: 1, phones: 2 } });
  fake.say({ t: 'scene', seq: 9, s: 'hold' });
  await expect(page.getByTestId('console-scene')).not.toHaveText('問答');
  await back.click();
  await expect(ask).toContainText('問答還在作答');
  // 確認框開著時斷網
  fake.room.down = true;
  fake.drop();
  await expect(ask).toContainText('現在沒有網路');
  await expect(ask.getByRole('link')).toHaveCount(0);
  await page.close();
});

test('審查回歸：網路還通、但已經切到離線，回後台要先回到線上', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 700 });
  await open(page);
  await openTab(page, 'gear');
  await expect(page.getByTestId('offline-saved')).toBeVisible();
  await page.getByTestId('offline-enter').click();
  await page.getByText(/全部名單都算已到/).click();
  await page.getByTestId('offline-confirm').click();
  await expect(page.getByTestId('offline-area')).toBeAttached();
  await page.getByTestId('console-back').click();
  const ask = page.getByTestId('console-back-ask');
  await expect(ask).toContainText('先按「回到線上」');
  await expect(ask.getByRole('link')).toHaveCount(0);
  await expectMobileLayoutOk(page);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/place-offline-375.png` });
});

test('審查回歸：彩排控台按了開場，「回後台」還是回到原本的活動；讀不到活動資料時不先寫成正式活動', async ({ browser }) => {
  let page = await browser.newPage();
  await open(page, { rehearsal: HOME, holder: 'none' });
  await expect(page.getByTestId('console-back')).toHaveAttribute('href', `/app/#event:${HOME}`);
  // 之後重讀都失敗：只剩接手那一次的回應
  await page.route(/\/control$/, (r) => r.abort());
  await page.getByTestId('control-take').click();
  await expect(page.getByTestId('control-state')).toHaveAttribute('data-holder', 'me');
  await expect(page.getByTestId('console-back')).toHaveAttribute('href', `/app/#event:${HOME}`);
  await page.close();

  page = await browser.newPage();
  await fakeConsole(page, { rehearsal: HOME });
  await page.route(/\/control$|\/api\/look\//, (r) => r.abort());
  await page.goto(`${base}/live/console/${FAKE_EVENT}`);
  await expect(page.getByTestId('console-place')).toBeVisible();
  await page.waitForTimeout(800);
  await expect(page.getByTestId('console-place')).not.toContainText('正式活動');
  await page.close();
});
