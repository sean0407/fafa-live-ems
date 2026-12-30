import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { FAKE_EVENT, fakeConsole, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk } from './helpers';

// 頒獎給遊戲的贏家（AC-GAM-10）。伺服器是假的。設 SHOTS=資料夾 會存截圖。
const SHOTS = process.env.SHOTS;
let live: { server: ViteDevServer; base: string };
test.beforeAll(async () => { live = await serveConsole(); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await live?.server.close(); });
const shot = async (page: Page, name: string) => { if (SHOTS) { await page.waitForTimeout(500); await page.screenshot({ path: `${SHOTS}/t72-${name}.png` }); } };
async function desk(page: Page, o: FakeOptions, width: number) {
  await page.setViewportSize({ width, height: width < 700 ? 800 : 860 });
  const fake = await fakeConsole(page, { people: 120, party: true, ...o });
  await page.goto(`${live.base}/live/console/${FAKE_EVENT}`);
  await page.getByTestId('work-party').click();
  return fake;
}
for (const width of [320, 375, 1280, 1366, 1440]) {
  test(`AC-GAM-10 控台 ${width}：選不頒給誰、填獎項、確認後大螢幕公布`, async ({ page }) => {
    const fake = await desk(page, { won: 12 }, width);
    await page.getByTestId('party-award-open').click();
    const panel = page.getByTestId('party-award');
    await expect(panel.getByRole('checkbox')).toHaveCount(12);
    await expect(page.getByTestId('party-award-ask')).toBeDisabled();
    await page.getByTestId('party-award-name').fill('全員猜拳大會冠軍獎');
    await panel.getByRole('checkbox').first().uncheck();
    await page.getByTestId('party-award-ask').click();
    await expect(page.getByTestId('party-award-confirm')).toContainText('的這 11 位');
    if (width < 700) await expectMobileLayoutOk(page);
    await page.getByTestId('party-award-confirm').scrollIntoViewIfNeeded();
    await shot(page, `con-${width}`);
    if (width < 700) { await page.getByTestId('party-award-name').scrollIntoViewIfNeeded(); await shot(page, `con-${width}-top`); }
    await page.getByTestId('party-award-yes').click();
    await expect.poll(() => fake.awarded.length).toBe(1);
    expect(fake.awarded[0]!.exclude).toEqual(['88888888-0000-4000-8000-000000000000']);
    await expect(page.getByTestId('console-scene')).toHaveText(/抽獎/);
    await page.getByTestId('work-party').click();
    await expect(page.getByTestId('party-award-done')).toContainText('頒給 11 位');
    await expect(panel.getByRole('checkbox', { checked: true })).toHaveCount(1);
  });
}
test('AC-GAM-10 沒有贏家就沒有按鈕；名單剛變了：不頒，換成最新的名單再確認', async ({ page }) => {
  await desk(page, {}, 1366);
  await page.waitForTimeout(400);
  await expect(page.getByTestId('party-award-open')).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' }); await page.goto('about:blank');
  const fake = await desk(page, { won: 3, wonChanged: true }, 1366);
  await page.getByTestId('party-award-open').click();
  await page.getByTestId('party-award-name').fill('冠軍');
  await page.getByTestId('party-award-ask').click();
  await page.getByTestId('party-award-yes').click();
  await expect(page.getByTestId('party-award').getByRole('alert')).toContainText('名單剛剛有變動');
  await expect(page.getByTestId('party-award-rows')).toContainText('已經取消報到，不能頒');
  expect(fake.awarded).toEqual([]);
  await page.getByTestId('party-award-ask').click();
  await expect(page.getByTestId('party-award-confirm')).toContainText('這 2 位');
});

test('審查回歸：頒了但沒收到回應，名單重讀後還是能用同一個編號再送；確認框寫哪一場、不會自己關；自己取消的勾留著', async ({ page }) => {
  const fake = await desk(page, { won: 3, wonLost: true }, 1366);
  await page.getByTestId('party-award-open').click();
  await page.getByTestId('party-award-name').fill('冠軍');
  await page.getByTestId('party-award').getByRole('checkbox').nth(1).uncheck();
  await page.getByTestId('party-award-ask').click();
  await expect(page.getByTestId('party-award-confirm')).toContainText('全員猜拳大會（20:30 結束）的這 2 位');
  await page.waitForTimeout(2500);
  await page.getByTestId('party-award-yes').click();
  await page.getByTestId('work-party').click();
  await expect(page.getByTestId('party-award-again')).toHaveText('再送一次：冠軍');
  await expect(page.getByTestId('party-award-ask')).toBeDisabled();
  await page.getByTestId('party-award-again').click();
  await expect(page.getByTestId('party-award-done')).toContainText('頒給 2 位');
  expect(new Set(fake.awarded.map((x) => x.request)).size).toBe(1);
  await expect(page.getByTestId('party-award-again')).toHaveCount(0);
});
test('審查回歸：剛結束的那一場還沒存好時說明白，不先給別場；存好後按鈕自己出現', async ({ page }) => {
  await desk(page, { won: 2, wonSlow: 3 }, 1366);
  await page.getByTestId('party-start').click();
  const main = page.getByTestId('party-main');
  for (const t of ['開始第 1 輪', '提前截止', '系統出拳', '開始第 2 輪', '提前截止', '系統出拳', '公布贏家']) { await expect(main).toHaveText(t, { timeout: 5000 }); await main.click(); }
  await expect(page.getByTestId('party-winners')).toBeVisible();
  await main.click();
  await expect(page.getByTestId('party-award-saving')).toHaveText('正在存剛結束的那一場…');
  await expect(page.getByTestId('party-award-open')).toHaveCount(0);
  await expect(page.getByTestId('party-award-open')).toContainText('全員猜拳大會', { timeout: 15_000 });
});
