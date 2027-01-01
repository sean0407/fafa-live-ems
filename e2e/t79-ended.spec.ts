import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { FAKE_EVENT, fakeConsole, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk } from './helpers';

// 結束階段（AC-ONE-15）：按結束 → 中間換成清冊、成果、對帳 → 重新打開。伺服器由 fake-console.ts 假裝；規則由 apps/api/test/ended.test.ts 測。設 SHOTS=資料夾 會存截圖。

const SHOTS = process.env.SHOTS;
let server: ViteDevServer;
let base = '';
test.beforeAll(async () => { ({ server, base } = await serveConsole()); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await server?.close(); });
async function open(page: Page, o: FakeOptions = {}) {
  const fake = await fakeConsole(page, { flow: null, ...o });
  await page.goto(`${base}/live/console/${FAKE_EVENT}`);
  await expect(page.getByTestId('console-status')).toHaveText('已連線');
  return fake;
}
const shot = (page: Page, name: string, fullPage = false) => (SHOTS ? page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage }) : undefined);
const COUNTS = { checkins: 229, winners: 120, claims: 90, games: 1, photos: 0, any: true };

test('按結束：先說還有幾個獎沒領；先不要就不動；結束後換成清冊，重新打開回到控場', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fake = await open(page, { counts: COUNTS });
  await page.getByTestId('phase-end').click();
  await expect(page.getByTestId('end-unclaimed')).toContainText('還有 30 個獎沒領');
  await shot(page, 'end-ask-1440');
  await page.getByTestId('end-ask').getByRole('button', { name: '先不要' }).click();
  expect(fake.room.runs).toEqual([]);
  await page.getByTestId('phase-end').click();
  await page.getByTestId('end-go').click();
  await expect(page.getByTestId('phase-ended')).toHaveAttribute('data-state', 'on');
  await expect(page.getByTestId('end-area').getByTestId('winner-row').first()).toBeVisible();
  await expect(page.getByTestId('end-ask')).toHaveCount(0);
  await expect(page.getByTestId('control-area')).toHaveCount(0);
  // 散場的畫面還能換
  await page.getByTestId('desk-toggle').click();
  await expect(page.getByTestId('end-area')).toHaveCount(0);
  await expect(page.getByTestId('control-area')).toBeVisible();
  await shot(page, 'end-desk-1440');
  await page.getByTestId('desk-toggle').click();
  await page.getByTestId('phase-reopen').click();
  await page.getByTestId('reopen-go').click();
  await expect(page.getByTestId('phase-live')).toHaveAttribute('data-state', 'on');
  await expect(page.getByTestId('control-area')).toBeVisible();
  expect(fake.room.runs).toEqual(['end', 'reopen']);
});

test('伺服器說還不能結束：留在原地，寫出原因', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, { endError: { error: '上一輪抽獎還沒揭曉，請先揭曉。', code: 'draw_pending' } });
  await page.getByTestId('phase-end').click();
  await page.getByTestId('end-go').click();
  await expect(page.getByTestId('end-error')).toContainText('還沒揭曉');
  await expect(page.getByTestId('phase-live')).toHaveAttribute('data-state', 'on');
});

test('過了使用期限：看得到清冊，沒有重新打開', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, { status: 'readonly' });
  await expect(page.getByTestId('end-area')).toBeVisible();
  await expect(page.getByTestId('phase-reopen')).toHaveCount(0);
});

for (const [width, height] of [[320, 568], [375, 760], [768, 1024], [1280, 720], [1734, 980]] as const) {
  test(`結束後三個分頁都放得下（${width} 寬）`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page, { status: 'ended', eventName: '二〇二七年度全體同仁暨眷屬感恩尾牙晚會與年度優秀員工頒獎典禮' });
    await expect(page.getByTestId('winner-row').first()).toBeVisible();
    await expectMobileLayoutOk(page);
    await shot(page, `end-winners-${width}`);
    await page.getByTestId('end-tab-result').click();
    await expect(page.getByTestId('end-result')).toContainText('報到率');
    await expectMobileLayoutOk(page);
    await shot(page, `end-result-${width}`, true);
    await page.getByTestId('end-tab-reconcile').click();
    await expect(page.getByTestId('reconcile-none')).toBeVisible();
    await expectMobileLayoutOk(page);
    await shot(page, `end-reconcile-${width}`);
  });
}

test('審查回歸：不是主控的那台，結束後也能重新打開、接手換散場的畫面', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fake = await open(page, { status: 'ended', holder: 'other' });
  await page.getByTestId('desk-toggle').click();
  await page.getByTestId('control-takeover').click();
  await page.getByTestId('control-takeover-confirm').click();
  await expect(page.getByTestId('control-state')).toHaveAttribute('data-holder', 'me');
  await shot(page, 'end-takeover-1440');
  await page.getByTestId('desk-toggle').click();
  await page.getByTestId('phase-reopen').click();
  await page.getByTestId('reopen-go').click();
  await expect(page.getByTestId('phase-live')).toHaveAttribute('data-state', 'on');
  expect(fake.room.runs).toEqual(['reopen']);
});

test('審查回歸：別台是主控時，這台也能重新打開', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, { status: 'ended', holder: 'other' });
  await page.getByTestId('phase-reopen').click();
  await page.getByTestId('reopen-go').click();
  await expect(page.getByTestId('phase-live')).toHaveAttribute('data-state', 'on');
});

test('審查回歸：讀不到還有幾個沒領時照實說，還是能結束', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, { countsFail: true });
  await page.getByTestId('phase-end').click();
  await expect(page.getByTestId('end-unclaimed')).toContainText('讀不到');
  await page.getByTestId('end-go').click();
  await expect(page.getByTestId('phase-ended')).toHaveAttribute('data-state', 'on');
});

test('審查回歸：從對帳回到清冊會重讀', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, { status: 'ended' });
  await expect(page.getByTestId('winner-row').first()).toBeVisible();
  await page.getByTestId('end-tab-reconcile').click();
  const again = page.waitForRequest((r) => r.url().endsWith('/winners'));
  await page.getByTestId('end-tab-winners').click();
  await again;
});

for (const width of [320, 375]) {
  test(`結束的確認框、重新打開、散場畫面都放得下（${width} 寬）`, async ({ page }) => {
    await page.setViewportSize({ width, height: 640 });
    await open(page, { counts: COUNTS });
    await page.getByTestId('phase-end').click();
    await expect(page.getByTestId('end-unclaimed')).toBeVisible();
    await expectMobileLayoutOk(page);
    await shot(page, `end-ask-${width}`);
    await page.getByTestId('end-go').click();
    await page.getByTestId('phase-reopen').click();
    await expectMobileLayoutOk(page);
    await shot(page, `reopen-ask-${width}`);
    await page.getByTestId('reopen-ask').getByRole('button', { name: '先不要' }).click();
    await page.getByTestId('desk-toggle').click();
    await expectMobileLayoutOk(page);
    await shot(page, `end-desk-${width}`, true);
  });
}
