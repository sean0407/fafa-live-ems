import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { FAKE_EVENT, FAKE_NEXT, FAKE_TWIN, fakeConsole, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk } from './helpers';

// 最上面的階段列：設定和彩排隨時切換、重新彩排（AC-ONE-07、08）。伺服器由 fake-console.ts 假裝。設 SHOTS=資料夾 會存截圖。

const HOME = '77777777-2222-4333-8444-555555555555';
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
const at = (id: string) => new RegExp(`/live/console/${id}$`);

test('設定 → 彩排 → 設定：留在同一個控台；打開的舞台視窗一起換；進彩排預設全部已報到，順便接手主控', async ({ page, context }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const takes: string[] = [];
  page.on('request', (r) => { if (r.url().endsWith('/control/take')) takes.push(r.url().split('/').at(-3)!); });
  const fake = await open(page, { status: 'draft' });
  await page.getByTestId('desk-toggle').click();
  const [stage] = await Promise.all([context.waitForEvent('page'), page.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await page.getByTestId('phase-to-rehearsal').click();
  await expect(page).toHaveURL(at(FAKE_TWIN));
  await expect(stage).toHaveURL(new RegExp(`/live/stage/${FAKE_TWIN}`));
  expect(fake.room.runs).toEqual(['enter:{"allHere":true}']);
  expect(takes).toContain(FAKE_TWIN);
});

test('彩排回設定：換回原本的那一場，什麼都不清', async ({ page }) => {
  const fake = await open(page, { rehearsal: HOME });
  await page.getByTestId('phase-to-setup').click();
  await expect(page).toHaveURL(at(HOME));
  expect(fake.room.runs).toEqual([]);
});

for (const width of [320, 375, 768, 1440]) {
  test(`重新彩排（${width} 寬）：先確認，可以從報到開始，也可以直接試抽`, async ({ page }) => {
    await page.setViewportSize({ width, height: 760 });
    const fake = await open(page, { rehearsal: HOME });
    await page.getByTestId('rehearse-again').click();
    const ask = page.getByTestId('again-ask');
    await expect(ask).toContainText('正式紀錄不受影響');
    await expect(ask.getByRole('button', { name: '先不要' })).toBeFocused();
    await expectMobileLayoutOk(page);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/again-${width}.png` });
    await ask.getByRole('button', { name: '先不要' }).click();
    await expect(ask).toHaveCount(0);
    expect(fake.room.runs).toEqual([]);
    await page.getByTestId('rehearse-again').click();
    await page.getByTestId(width === 320 ? 'again-here' : 'again-empty').click();
    await expect(page).toHaveURL(at(FAKE_NEXT));
    expect(fake.room.runs).toEqual([`again:${JSON.stringify({ expect: FAKE_EVENT, allHere: width === 320 })}`]);
  });
}

test('舊版開的那一輪帶不進新的設定：先問，不偷偷清掉；可以照舊進去', async ({ page }) => {
  const fake = await open(page, { status: 'draft' });
  fake.room.oldRun = true;
  await page.getByTestId('phase-to-rehearsal').click();
  await expect(page.getByTestId('again-ask')).toContainText('帶不進新的設定');
  await expect(page).toHaveURL(at(FAKE_EVENT));
  await page.getByTestId('again-keep').click();
  await expect(page).toHaveURL(at(FAKE_TWIN));
  expect(fake.room.runs).toEqual(['enter:{"allHere":true}']);
});

test('抽獎轉動中要換先問；沒有網路時留在原地；伺服器說不行時說原因', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 760 });
  const fake = await open(page, { rehearsal: HOME, flow: [] });
  await page.getByTestId('draw-next').click();
  const big = page.locator('.air .next button.primary');
  for (const label of ['開始抽', '確定開始']) { await expect(big).toContainText(label); await expect(big).toBeEnabled(); await big.click(); }
  await expect(big).toContainText('揭曉');
  for (const id of ['phase-to-setup', 'rehearse-again']) {
    await page.getByTestId(id).click();
    const ask = page.getByTestId('console-back-ask');
    await expect(ask).toContainText('抽獎還在轉動');
    await ask.getByRole('button', { name: '留在控台' }).click();
  }
  await expect(page).toHaveURL(at(FAKE_EVENT));
  await expect(big).toBeEnabled();
  await big.click();
  await expect(big.filter({ hasText: '揭曉' })).toHaveCount(0);
  await page.route('**/rehearsal/restart', (r) => r.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ code: 'rehearsal_changed', error: '這一輪彩排已經被結束，現在的是另一輪。' }) }));
  await page.getByTestId('rehearse-again').click();
  await page.getByTestId('again-here').click();
  await expect(page.getByTestId('phase-stuck')).toContainText('現在的是另一輪');
  await expectMobileLayoutOk(page);
  fake.room.down = true;
  fake.drop();
  await expect(page.getByTestId('console-status')).not.toHaveText('已連線');
  await page.getByTestId('phase-to-setup').click();
  await expect(page.getByTestId('console-back-ask')).toContainText('現在沒有網路');
  await expect(page).toHaveURL(at(FAKE_EVENT));
});

test('設定改到一半沒存：換到彩排前先問，取消就留著', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fake = await open(page, { status: 'draft' });
  await page.getByTestId('prep-checkin').click();
  const box = page.getByTestId('prep-checkin-panel').getByText('現場新增的來賓可以參加抽獎');
  await box.click();
  const asked: string[] = [];
  page.once('dialog', (d) => { asked.push(d.message()); void d.dismiss(); });
  await page.getByTestId('phase-to-rehearsal').click();
  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).toContain('還沒儲存');
  await expect(page).toHaveURL(at(FAKE_EVENT));
  expect(fake.room.runs).toEqual([]);
  page.once('dialog', (d) => { asked.push(d.type()); void d.accept(); });
  await page.getByTestId('phase-to-rehearsal').click();
  await expect(page).toHaveURL(at(FAKE_TWIN));
  expect(asked).toHaveLength(2);
});
