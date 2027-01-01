import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { FAKE_EVENT, FAKE_TWIN, fakeConsole, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk } from './helpers';

// 正式開始之後退回並清除、7 天內復原（AC-ONE-10、12）。伺服器由 fake-console.ts 假裝；真的清掉與復原由 apps/api/test/retreat.test.ts 測。設 SHOTS=資料夾 會存截圖。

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
const shot = (page: Page, name: string) => (SHOTS ? page.screenshot({ path: `${SHOTS}/${name}.png` }) : undefined);
const COUNTS = { checkins: 1286, winners: 42, claims: 30, games: 6, photos: 318, any: true };
const LONG = '二〇二七年度全體同仁暨眷屬感恩尾牙晚會與年度優秀員工頒獎典禮台北總公司場';
const ROUND = { id: '99999999-2222-4333-8444-555555555555', at: '2027-01-22T12:00:00Z', by: null, until: '2027-01-29T12:00:00Z', counts: COUNTS, why: null };

test('沒有正式紀錄：只確認一次就退回設定；先不要就什麼都不做', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fake = await open(page);
  await page.getByTestId('phase-back-setup').click();
  await expect(page.getByTestId('retreat-ask')).toContainText('不會清掉任何東西');
  await expect(page.getByTestId('retreat-no')).toBeFocused();
  await page.getByTestId('retreat-no').click();
  await expect(page.getByTestId('retreat-ask')).toHaveCount(0);
  expect(fake.room.runs).toEqual([]);
  await page.getByTestId('phase-back-setup').click();
  await page.getByTestId('retreat-go').click();
  await expect(page.getByTestId('phase-setup')).toHaveAttribute('data-state', 'on');
  await expect(page.getByTestId('phase-stuck')).toContainText('已經退回');
  expect(fake.room.runs).toHaveLength(1);
});

for (const [width, height] of [[320, 568], [375, 760], [768, 1024], [1280, 720]] as const) {
  test(`有正式紀錄（${width} 寬）：整個畫面變紅、數字對、活動名稱打錯按不下去，捲得到最下面`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const fake = await open(page, { counts: COUNTS, eventName: LONG });
    await page.getByTestId('phase-back-setup').click();
    const red = page.getByTestId('retreat-red');
    await expect(red).toBeVisible();
    for (const t of ['1,286 人的報到', '42 位得獎者', '30 筆領獎', '6 場問答與遊戲', '318 張照片']) await expect(red).toContainText(t);
    await expect(page.getByTestId('retreat-no')).toBeFocused();
    const box = (await red.boundingBox())!;
    expect([Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height)]).toEqual([0, 0, width, height]);
    expect(await red.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    await red.evaluate((el) => { el.scrollTop = 0; });
    await expect(red.getByRole('heading')).toBeInViewport({ ratio: 1 });
    await shot(page, `red-${width}`);
    const go = page.getByTestId('retreat-go');
    await expect(go).toBeDisabled();
    await page.getByTestId('retreat-name').fill(LONG.slice(0, -1));
    await expect(go).toBeDisabled();
    await page.getByTestId('retreat-name').press('Enter');
    expect(fake.room.runs).toEqual([]);
    await page.getByTestId('retreat-name').fill(LONG);
    await go.scrollIntoViewIfNeeded();
    await expect(go).toBeInViewport({ ratio: 1 });
    await shot(page, `red-${width}-end`);
    await go.click();
    await expect(page.getByTestId('phase-setup')).toHaveAttribute('data-state', 'on');
    expect(fake.room.runs).toEqual([`retreat:${JSON.stringify({ counts: COUNTS, name: LONG })}`]);
  });
}

test('按下去時剛好有人報到：不清，換成新的數字，名稱重新打；Esc 是不要', async ({ page }) => {
  const fake = await open(page, { counts: COUNTS, eventName: '尾牙', countsMoved: { ...COUNTS, checkins: 1287 } });
  await page.getByTestId('phase-back-setup').click();
  await page.getByTestId('retreat-name').fill('尾牙');
  await page.getByTestId('retreat-go').click();
  await expect(page.getByTestId('retreat-error')).toContainText('再按一次');
  await expect(page.getByTestId('retreat-red')).toContainText('1,287 人的報到');
  await expect(page.getByTestId('retreat-name')).toHaveValue('');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('retreat-red')).toHaveCount(0);
  expect(fake.room.runs).toEqual([]);
});

test('紅色畫面開著時閃斷又連回來：警告照樣在，名稱重新打，按得到不要', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fake = await open(page, { counts: COUNTS });
  await page.getByTestId('phase-back-setup').click();
  await page.getByTestId('retreat-name').fill('打到一半');
  fake.drop();
  await expect(page.getByTestId('retreat-stop')).toContainText('沒有連線');
  fake.back();
  await expect(page.getByTestId('retreat-red')).toBeVisible();
  await expect(page.getByTestId('retreat-name')).toHaveValue('');
  await page.getByTestId('retreat-no').click();
  await expect(page.getByTestId('retreat-red')).toHaveCount(0);
});

test('退回到彩排：清掉之後直接進彩排', async ({ page }) => {
  const fake = await open(page, { counts: COUNTS, eventName: '尾牙' });
  await page.getByTestId('phase-back-rehearsal').click();
  await page.getByTestId('retreat-name').fill('尾牙');
  await page.getByTestId('retreat-go').click();
  await expect(page).toHaveURL(new RegExp(`/live/console/${FAKE_TWIN}$`));
  expect(fake.room.runs.map((r) => r.split(':')[0])).toEqual(['retreat', 'enter']);
});

test('沒有「退回並清除」的權限：說清楚請誰做，沒有可以按的清除', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 760 });
  await open(page, { counts: COUNTS, noUndo: true });
  await page.getByTestId('phase-back-setup').click();
  await expect(page.getByTestId('retreat-stop')).toContainText('請擁有者操作');
  await expect(page.getByTestId('retreat-go')).toHaveCount(0);
  await expectMobileLayoutOk(page);
  await shot(page, 'no-undo-375');
});

for (const width of [320, 375, 1280]) {
  test(`清掉的紀錄（${width} 寬）：查看、匯出、復原；斷線電腦補傳的另外列`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    const fake = await open(page, { status: 'draft', cleared: { rounds: [ROUND, { ...ROUND, id: ROUND.id.replace('9', '8'), why: 'taken' }], late: [{ at: '2027-01-22T11:00:00Z', from: 'station', kind: 'checkin', who: '歐陽王小明', prize: null }, { at: '2027-01-22T11:20:00Z', from: 'console', kind: 'draw', who: '陳大文、李小美、張三', prize: '頭獎：機票兌換券與三天兩夜住宿' }] } });
    await page.getByTestId('cleared').locator('summary').click();
    await expect(page.getByTestId('cleared-round')).toHaveCount(2);
    await expect(page.getByTestId('cleared-restore')).toHaveCount(1);
    await expect(page.getByTestId('cleared-late')).toContainText('沒有放進現在的活動');
    await page.getByTestId('cleared-view').first().click();
    await expect(page.getByTestId('cleared-list')).toContainText('已領取');
    const [file] = await Promise.all([page.waitForEvent('download'), page.getByTestId('cleared-export').first().click()]);
    expect(file.suggestedFilename()).toBe('退回時清掉的紀錄.csv');
    await page.getByTestId('cleared-restore').click();
    await expectMobileLayoutOk(page);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/cleared-${width}.png`, fullPage: true });
    await page.getByTestId('cleared-go').click();
    await expect(page.getByTestId('phase-live')).toHaveAttribute('data-state', 'on');
    expect(fake.room.runs).toEqual(['restore']);
  });
}

test('正式進行中：清掉的紀錄放在「設備」，不佔控場的高度', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await open(page, { cleared: { rounds: [{ ...ROUND, why: 'taken' }], late: [] } });
  await expect(page.getByTestId('cleared')).toBeHidden();
  await page.getByTestId('work-gear').click();
  await expect(page.getByTestId('cleared')).toBeVisible();
  await shot(page, 'gear-1280');
});
