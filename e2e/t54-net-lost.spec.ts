import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { FAKE_EVENT, fakeConsole, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk, openTab, worstTextContrast } from './helpers';

// 斷網與回線的提醒（AC-CON-05 的 S5～S9、AC-CON-06、07）。伺服器由 fake-console.ts 假裝。設 SHOTS=資料夾 會存截圖。

const SHOTS = process.env.SHOTS;
let server: ViteDevServer;
let base = '';
test.beforeAll(async () => { ({ server, base } = await serveConsole()); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await server?.close(); });

const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }); };
async function open(page: Page, o: FakeOptions = {}, saved = true) {
  await page.clock.install();
  const fake = await fakeConsole(page, o);
  if (!saved) await page.route('**/offline/pack', (r) => r.fulfill({ status: 503, json: { error: '暫時讀不到。' } }));
  await page.goto(`${base}/live/console/${FAKE_EVENT}`);
  await expect(page.getByTestId('console-status')).toHaveText('已連線');
  if (saved) {
    await openTab(page, 'gear');
    await expect(page.getByTestId('offline-saved')).toBeVisible();
  }
  await openTab(page, 'draw');
  return fake;
}
type Fake = Awaited<ReturnType<typeof open>>;
/** 網路全斷（連線和接口都不通），過了 ms 毫秒 */
async function lose(page: Page, fake: Fake, ms = 10_500) {
  fake.room.down = true;
  fake.drop();
  await expect(page.getByTestId('console-status')).not.toHaveText('已連線');
  await page.clock.fastForward(ms);
}
async function regain(page: Page, fake: Fake) {
  fake.room.down = false;
  fake.back();
  await expect(async () => {
    await page.clock.fastForward(5_000);
    await expect(page.getByTestId('console-status')).toHaveText('已連線', { timeout: 500 });
  }).toPass({ timeout: 20_000 });
}
const ask = (page: Page) => page.getByTestId('net-ask');
const big = (page: Page) => page.locator('.air .next button.primary');
async function offlineRound(page: Page, more = ['開始抽', '確定開始', '揭曉']) {
  await page.getByTestId('draw-next').click();
  for (const label of more) { await expect(big(page)).toContainText(label); await expect(big(page)).toBeEnabled(); await big(page).click(); }
}

for (const [width, height] of [[1366, 768], [375, 700], [320, 640]] as const) {
  test(`S5（${width} 寬）：斷線 10 秒跳出提醒，按一下就改成離線，不換分頁`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const fake = await open(page, { long: true });
    await openTab(page, 'quiz');
    await lose(page, fake, 8_000);
    await expect(ask(page)).toHaveCount(0);
    await page.clock.fastForward(2_500);
    await expect(page.getByTestId('net-title')).toHaveText('網路斷了，要不要改成離線繼續？');
    // 只提醒，不自己切
    await expect(page.getByTestId('console-offline')).toHaveCount(0);
    await expect(page.getByTestId('net-source')).toHaveValue('synced');
    await expect(page.getByTestId('net-note')).toContainText('還沒有任何報到紀錄');
    await expect(page.getByTestId('scene-rescue')).toHaveCSS('background-color', 'rgb(163, 36, 28)');
    // 捲到最下面也看得到
    await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
    await expect(page.getByTestId('net-go')).toBeInViewport();
    await page.evaluate(() => scrollTo(0, 0));
    await expectMobileLayoutOk(page);
    expect((await worstTextContrast(ask(page))).ratio).toBeGreaterThanOrEqual(4.5);
    await shot(page, `s5-${width}`);
    await page.getByTestId('net-source').selectOption('all');
    await expect(page.getByTestId('net-note')).toContainText('沒報到的人也抽得到');
    await expectMobileLayoutOk(page);
    await page.getByTestId('net-go').click();
    await expect(async () => { await page.clock.fastForward(2_000); await expect(page.getByTestId('offline-area')).toBeAttached({ timeout: 300 }); }).toPass({ timeout: 15_000 });
    await expect(ask(page)).toHaveCount(0);
    await expect(page.getByTestId('work-quiz')).toHaveAttribute('aria-selected', 'true');
    await openTab(page, 'draw');
    await offlineRound(page);
    await expect(page.getByTestId('draw-panel').getByTestId('draw-winners')).toBeVisible();
  });
}

test('S5：「再等一下」收成一條，隨時能打開；網路自己回來就不見，下次斷線重新問', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const fake = await open(page);
  await lose(page, fake);
  await page.getByTestId('net-wait').click();
  await expect(ask(page)).toContainText('持續重連中');
  await expectMobileLayoutOk(page);
  await shot(page, 's5-wait-320');
  await page.clock.fastForward(60_000);
  await expect(page.getByTestId('net-title')).toHaveCount(0);
  await page.getByTestId('net-again').click();
  await expect(page.getByTestId('net-title')).toBeVisible();
  await page.getByTestId('net-wait').click();
  await regain(page, fake);
  await expect(ask(page)).toHaveCount(0);
  await expect(page.getByTestId('scene-rescue')).not.toHaveAttribute('data-urgent', 'true');
  await lose(page, fake);
  await expect(page.getByTestId('net-title')).toBeVisible();
});

for (const width of [1366, 320]) {
  test(`S6（${width} 寬）：這台還沒存到活動資料就斷線，說清楚不能離線抽獎，先救場`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 });
    const fake = await open(page, {}, false);
    await lose(page, fake);
    await expect(page.getByTestId('net-title')).toHaveText('網路斷了，這台電腦不能離線抽獎');
    await expect(page.getByTestId('net-go')).toHaveCount(0);
    await expectMobileLayoutOk(page);
    await shot(page, `s6-${width}`);
    await page.getByTestId('net-rescue').click();
    await expect(page.getByTestId('stage-mini')).toHaveAttribute('data-scene', 'hold');
    await expect(page.getByTestId('net-rescue')).toHaveCount(0);
  });
}

for (const width of [1366, 320]) {
  test(`S7、S8（${width} 寬）：離線中網路回來會提醒，抽獎轉動中不提醒；按一下回到線上並補傳`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 });
    const fake = await open(page);
    await lose(page, fake);
    await page.getByTestId('net-source').selectOption('all');
    await page.getByTestId('net-go').click();
    await expect(async () => { await page.clock.fastForward(2_000); await expect(page.getByTestId('offline-area')).toBeAttached({ timeout: 300 }); }).toPass({ timeout: 15_000 });
    await offlineRound(page);
    await expect(page.getByTestId('console-lamp')).toContainText('離線進行中');
    await expect(page.getByTestId('offline-backup-go')).toBeVisible();
    await offlineRound(page, ['開始抽', '確定開始']);
    await expect(big(page)).toContainText('揭曉');
    await regain(page, fake);
    await page.clock.fastForward(4_000);
    await expect(page.getByTestId('net-back')).toHaveCount(0);
    await big(page).click();
    await expect(page.getByTestId('draw-panel').getByTestId('draw-winners')).toBeVisible();
    await expect(async () => { await page.clock.fastForward(1_500); await expect(page.getByTestId('net-back')).toBeVisible({ timeout: 300 }); }).toPass({ timeout: 10_000 });
    await expect(page.getByTestId('offline-hold')).toContainText('網路回來了');
    await expectMobileLayoutOk(page);
    await shot(page, `s8-${width}`);
    await page.getByTestId('net-back').click();
    await expect(page.getByTestId('offline-area')).toHaveCount(0);
    await expect(page.getByTestId('offline-sync-done')).toContainText('已經補傳到伺服器');
    expect(fake.room.synced.length).toBeGreaterThan(3);
  });
}

test('S8：舞台模式問答進行到一半，網路回來先不提醒；結束後才提醒', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const fake = await open(page);
  await lose(page, fake);
  await page.getByTestId('net-go').click();
  await expect(async () => { await page.clock.fastForward(2_000); await expect(page.getByTestId('offline-area')).toBeAttached({ timeout: 300 }); }).toPass({ timeout: 15_000 });
  await openTab(page, 'quiz');
  await page.getByTestId('offline-team-custom').check();
  await page.getByTestId('offline-team-names').fill('第一桌\n第二桌');
  await page.getByTestId('offline-team-start').click();
  await expect(page.getByTestId('team-main')).toBeEnabled();
  await regain(page, fake);
  await page.clock.fastForward(5_000);
  await expect(page.getByTestId('offline-hold')).toBeVisible();
  await expect(page.getByTestId('net-back')).toHaveCount(0);
  await page.getByRole('button', { name: '結束問答' }).click();
  await page.getByRole('button', { name: /確定結束/ }).click();
  await expect(async () => { await page.clock.fastForward(1_500); await expect(page.getByTestId('net-back')).toBeVisible({ timeout: 300 }); }).toPass({ timeout: 10_000 });
});

test('S8：網路沒斷過、只是自己切成離線，不說「網路回來了」', async ({ page }) => {
  await open(page);
  await openTab(page, 'gear');
  await page.getByTestId('offline-enter').click();
  await page.getByText(/全部名單都算已到/).click();
  await page.getByTestId('offline-confirm').click();
  await expect(page.getByTestId('offline-area')).toBeAttached();
  await page.clock.fastForward(5_000);
  await expect(page.getByTestId('offline-hold')).toBeVisible();
  await expect(page.getByTestId('net-back')).toHaveCount(0);
  // 重新整理（連線一開始也不是「已連線」）：網路沒斷過，照樣不說
  await page.reload();
  await expect(page.getByTestId('offline-hold')).toBeVisible();
  await expect(page.getByTestId('console-status')).toHaveText('已連線');
  await page.clock.fastForward(5_000);
  await page.waitForTimeout(300);
  await expect(page.getByTestId('net-back')).toHaveCount(0);
});

for (const width of [1366, 320]) {
  test(`S9（${width} 寬）：補傳失敗說原因，可以再試一次或匯出備份`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 });
    const fake = await open(page);
    await lose(page, fake);
    await page.getByTestId('net-source').selectOption('all');
    await page.getByTestId('net-go').click();
    await expect(async () => { await page.clock.fastForward(2_000); await expect(page.getByTestId('offline-area')).toBeAttached({ timeout: 300 }); }).toPass({ timeout: 15_000 });
    await offlineRound(page);
    await expect(page.getByTestId('draw-panel').getByTestId('draw-winners')).toBeVisible();
    fake.room.syncError = '伺服器正忙。';
    await regain(page, fake);
    await expect(async () => { await page.clock.fastForward(1_500); await expect(page.getByTestId('net-back')).toBeVisible({ timeout: 300 }); }).toPass({ timeout: 10_000 });
    await page.getByTestId('net-back').click();
    const note = page.getByTestId('offline-unsynced');
    await expect(note).toContainText('離線紀錄補傳沒有成功。伺服器正忙。');
    const [file] = await Promise.all([page.waitForEvent('download'), page.getByTestId('offline-sync-backup').click()]);
    expect(file.suggestedFilename()).toMatch(/^fafa-control-ABCD2345-/);
    await expect(page.getByTestId('offline-sync-saved')).toContainText('已匯出');
    await expectMobileLayoutOk(page);
    await shot(page, `s9-${width}`);
    fake.room.syncError = '';
    await page.getByTestId('offline-sync-retry').click();
    await expect(page.getByTestId('offline-sync-done')).toBeVisible();
    await expect(page.getByTestId('draw-next')).toBeEnabled();
  });
}

test('審查回歸：補傳失敗後網路又斷，說明和匯出都還在；主控換到別台，照樣匯得出來', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 700 });
  const fake = await open(page);
  await lose(page, fake);
  await page.getByTestId('net-source').selectOption('all');
  await page.getByTestId('net-go').click();
  await expect(async () => { await page.clock.fastForward(2_000); await expect(page.getByTestId('offline-area')).toBeAttached({ timeout: 300 }); }).toPass({ timeout: 15_000 });
  await offlineRound(page);
  await expect(page.getByTestId('draw-panel').getByTestId('draw-winners')).toBeVisible();
  Object.assign(fake.room, { syncError: '伺服器正忙。', seized: true });
  await regain(page, fake);
  const note = page.getByTestId('offline-unsynced');
  await expect(async () => { await page.clock.fastForward(1_500); await expect(note).toContainText('補傳沒有成功', { timeout: 300 }); }).toPass({ timeout: 15_000 });
  await expect(page.getByTestId('control-takeover')).toBeVisible();
  fake.room.down = true;
  fake.drop();
  await expect(page.getByTestId('offline-sync-retry')).toBeDisabled();
  await expect(note).toContainText('連上網路後會自動再試');
  const [file] = await Promise.all([page.waitForEvent('download'), page.getByTestId('offline-sync-backup').click()]);
  expect(file.suggestedFilename()).toMatch(/^fafa-control-rescue-/);
  await expect(page.getByTestId('offline-sync-saved')).toContainText('不能直接匯入');
  await expectMobileLayoutOk(page);
  await shot(page, 's9-other-375');
});

test('審查回歸：離線狀態存不進這台電腦，要說沒切成，不能按了沒反應', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const fake = await open(page);
  await lose(page, fake);
  await page.evaluate(() => { const real = IDBObjectStore.prototype.put; IDBObjectStore.prototype.put = function (v: unknown, k?: IDBValidKey) { if (JSON.stringify(v).includes('"reported":')) throw new DOMException('滿了', 'QuotaExceededError'); return k === undefined ? real.call(this, v) : real.call(this, v, k); }; });
  await page.getByTestId('net-go').click();
  await expect(async () => { await page.clock.fastForward(2_000); await expect(page.getByTestId('console-off-alert').getByText('存不下離線狀態')).toBeVisible({ timeout: 300 }); }).toPass({ timeout: 15_000 });
  await expect(page.getByTestId('net-go')).toBeEnabled();
  await expectMobileLayoutOk(page);
});

test('審查回歸：沒有活動資料，「設備」的切換離線也按不動', async ({ page }) => {
  await open(page, {}, false);
  await openTab(page, 'gear');
  await expect(page.getByTestId('offline-enter')).toBeDisabled();
});

for (const [width, height] of [[1280, 800], [1366, 768], [1024, 700], [375, 700]] as const) {
  test(`審查回歸（${width}×${height}）：離線的舞台問答，每一隊都看得到、勾得到，不會被備份卡片擠掉`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const fake = await open(page);
    await lose(page, fake);
    await page.getByTestId('net-go').click();
    await expect(async () => { await page.clock.fastForward(2_000); await expect(page.getByTestId('offline-area')).toBeAttached({ timeout: 300 }); }).toPass({ timeout: 15_000 });
    await openTab(page, 'quiz');
    const team = page.getByTestId('offline-team');
    await team.getByTestId('offline-team-custom').check();
    const names = Array.from({ length: 8 }, (_, i) => `第 ${i + 1} 隊 業務部南區與客服中心聯隊`.slice(0, 20));
    await team.getByTestId('offline-team-names').fill(names.join('\n'));
    await team.getByTestId('offline-team-start').click();
    const now = page.getByTestId('team-now');
    for (const phase of ['question', 'answer']) { await page.getByTestId('team-main').click(); await expect(now).toHaveAttribute('data-phase', phase); }
    const rows = page.getByTestId('team-row');
    await expect(rows).toHaveCount(8);
    // 設定那一塊不用自己捲，就看得到前兩隊
    if (width >= 1000) for (const i of [0, 1]) {
      const [row, box] = await Promise.all([rows.nth(i).boundingBox(), page.locator('.setup .side:visible').first().boundingBox()]);
      expect(row!.y + row!.height, `第 ${i + 1} 隊`).toBeLessThanOrEqual(box!.y + box!.height + 1);
    }
    await shot(page, `team-${width}`);
    for (const i of [0, 7]) {
      await rows.nth(i).getByRole('checkbox').check({ timeout: 3_000 });
      expect((await rows.nth(i).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    await expectMobileLayoutOk(page);
  });
}
