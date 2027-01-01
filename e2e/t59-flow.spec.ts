import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { fakeAdmin, serveAdmin, type FakeAdminOptions } from './fake-admin';
import { FAKE_EVENT, fakeConsole, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk, openTab } from './helpers';

// 節目流程（AC-CON-19）：後台排順序；控台一路按「投放大螢幕」走完一場，可插入、跳過、改順序。伺服器是假的。設 SHOTS=資料夾 會存截圖。

const SHOTS = process.env.SHOTS;
let live: { server: ViteDevServer; base: string };
let admin: { server: ViteDevServer; base: string };
test.beforeAll(async () => { [live, admin] = await Promise.all([serveConsole(), serveAdmin()]); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await Promise.all([live?.server.close(), admin?.server.close()]); });
const shot = async (page: Page, name: string) => { if (SHOTS) { await page.waitForTimeout(400); await page.screenshot({ path: `${SHOTS}/${name}.png` }); } };

const QUIZ = '44444444-4444-4444-8444-444444444444';
async function open(page: Page, o: FakeOptions = {}) {
  const fake = await fakeConsole(page, o);
  await page.goto(`${live.base}/live/console/${FAKE_EVENT}`);
  await expect(page.getByTestId('console-status')).toHaveText('已連線');
  return fake;
}
const row = (page: Page, name: string) => page.getByTestId('flow-row').filter({ hasText: name });
const next = (page: Page) => page.locator('.cue .next-btn');
const cue = (page: Page) => page.locator('.cue').getByTestId('cue-name');
const big = (page: Page) => page.locator('.air .next button.primary');

/** 後台排好的一場：歡迎牆 → 第一位出場 → 第一個獎 → 問答 → 待機 → 得獎者總覽 */
async function planned(page: Page, extra: FakeOptions = {}) {
  // 編號先問假伺服器要
  const probe = await fakeConsole(await page.context().newPage(), { prizes: ['三獎', '頭獎'], intros: 2, ...extra });
  const intro = probe.room.intros[0]!.id;
  const prize = (n: number) => probe.room.prizes[n]!.id;
  const flow = [{ id: 'welcome', k: 'welcome' }, { id: 'i', k: 'intro', ref: intro }, { id: 'p', k: 'prize', ref: prize(0) }, { id: 'q', k: 'quiz', ref: QUIZ }, { id: 'standby', k: 'standby' }, { id: 'winners', k: 'winners' }];
  return open(page, { prizes: ['三獎', '頭獎'], intros: 2, quantity: 1, perDraw: 1, flow, ...extra });
}

test('一路按「投放大螢幕」走完一場：預覽自動準備下一項，大螢幕照順序換', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fake = await planned(page);
  await expect(page.getByTestId('flow-row')).toHaveCount(6);
  await expect(cue(page)).toHaveText('歡迎牆');
  await expect(next(page)).toHaveText('投放大螢幕');
  await expect(next(page)).toHaveAttribute('data-flow', '');
  await shot(page, 'con-1440-start');
  await next(page).click();
  await expect(page.getByTestId('console-scene')).toHaveText('歡迎牆');
  await expect(row(page, '歡迎牆')).toHaveAttribute('data-state', 'air');

  await expect(cue(page)).toHaveText('王小明');
  await expect(next(page)).toBeEnabled();
  await next(page).click();
  await expect(page.getByTestId('console-scene')).toHaveText('王小明');
  await expect(row(page, '歡迎牆')).toHaveAttribute('data-state', 'done');

  await expect(cue(page)).toHaveText('三獎');
  await expect(next(page)).toBeEnabled();
  await next(page).click();
  await expect(page.getByTestId('console-scene')).toHaveText('抽獎');
  await expect(row(page, '三獎')).toHaveAttribute('data-state', 'air');
  // 抽獎還沒做完，預覽已經是問答
  await expect(cue(page)).toHaveText('公司小學堂');
  await shot(page, 'con-1440-mid');
  for (const label of ['開始抽', '確定開始']) { await expect(big(page)).toContainText(label); await expect(big(page)).toBeEnabled(); await big(page).click(); }
  await expect(big(page)).toContainText('揭曉');
  await expect(big(page)).toBeEnabled();
  await big(page).click();
  await expect(next(page)).toHaveAttribute('data-flow', '');
  await expect(next(page)).toBeEnabled();
  await next(page).click();
  await expect(page.getByTestId('console-scene')).toHaveText('問答');
  await expect(row(page, '公司小學堂')).toHaveAttribute('data-state', 'air');

  // 問答結束，接著待機、得獎者總覽
  fake.room.showQuiz('ended');
  await expect(cue(page)).toHaveText('待機畫面');
  await expect(next(page)).toBeEnabled();
  await next(page).click();
  await expect(page.getByTestId('console-scene')).toHaveText('待機');
  await expect(cue(page)).toHaveText('得獎者總覽');
  await expect(next(page)).toBeEnabled();
  await next(page).click();
  await expect(page.getByTestId('console-scene')).toHaveText('得獎者總覽');
  await expect(page.getByTestId('flow-restart')).toBeVisible();
  await expect(page.getByTestId('flow-row').locator('xpath=self::*[@data-state="done"]')).toHaveCount(5);
  await shot(page, 'con-1440-end');
  expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeLessThanOrEqual(0);
});

test('可插入、跳過、改順序、拿掉；中場按待機不會亂跳；重新整理接得下去', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const fake = await planned(page);
  await next(page).click();
  await expect(cue(page)).toHaveText('王小明');
  // 臨時按待機：不會被當成流程後面的那一個待機
  await page.locator('.air-quick').getByRole('button', { name: '待機' }).click();
  await expect(page.getByTestId('console-scene')).toHaveText('待機');
  await expect(row(page, '待機畫面')).toHaveAttribute('data-state', 'wait');
  await expect(cue(page)).toHaveText('王小明');
  // 跳過
  await page.getByTestId('flow-skip').click();
  await expect(row(page, '王小明')).toHaveAttribute('data-state', 'skip');
  await expect(cue(page)).toHaveText('三獎');
  // 插入：接在現在這一項後面，下一步就是它
  await page.getByTestId('flow-add').click();
  await shot(page, 'con-1366-add');
  await page.getByTestId('flow-rest').getByRole('button', { name: '＋ 抽獎：頭獎' }).click();
  await expect(page.getByTestId('flow-row').nth(1)).toContainText('頭獎');
  await expect(cue(page)).toHaveText('頭獎');
  await expect.poll(() => fake.room.saves.filter((x) => x.startsWith('flow:')).length).toBe(1);
  // 改順序與拿掉
  await page.getByTestId('flow-sort').click();
  await shot(page, 'con-1366-sort');
  await page.getByRole('button', { name: '三獎 往前移' }).click();
  await page.getByRole('button', { name: '從流程拿掉 待機畫面' }).click();
  await expect(page.getByTestId('flow-row')).toHaveCount(6);
  await expect.poll(() => (fake.room.flow as { k: string }[]).some((x) => x.k === 'standby')).toBe(false);
  await page.getByTestId('flow-sort').click();
  // 點一列：直接準備那一項
  await row(page, '公司小學堂').getByRole('button').click();
  await expect(cue(page)).toHaveText('公司小學堂');
  await expect(next(page)).toHaveAttribute('data-flow', '');
  // 自己在分頁裡選別的：按鈕是平常的「投放大螢幕」
  await openTab(page, 'draw');
  await page.getByTestId('draw-prizes').locator('button').filter({ hasText: '頭獎' }).first().click();
  await expect(next(page)).not.toHaveAttribute('data-flow');
  await page.reload();
  await expect(row(page, '歡迎牆')).toHaveAttribute('data-state', 'done');
  await expect(row(page, '王小明')).toHaveAttribute('data-state', 'skip');
});

test('斷網時改的先留著，連上再送；後台同時改過就不蓋掉，說清楚', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const fake = await planned(page);
  await expect(cue(page)).toHaveText('歡迎牆');
  fake.room.down = true;
  await page.getByTestId('flow-add').click();
  await page.getByTestId('flow-rest').getByRole('button', { name: '＋ 規則：抽獎規則' }).click();
  await expect(row(page, '抽獎規則')).toHaveCount(1);
  expect(fake.room.saves).toEqual([]);
  fake.room.down = false;
  await expect.poll(() => fake.room.saves.length, { timeout: 15_000 }).toBe(1);
  await expect(row(page, '抽獎規則')).toHaveCount(1);
  // 後台剛改過
  fake.room.flow = [{ id: 'winners', k: 'winners' }];
  await page.getByTestId('flow-add').click();
  await page.getByTestId('flow-rest').getByRole('button', { name: '＋ 待機：待機畫面' }).click();
  await expect(page.getByTestId('flow-panel').getByRole('alert')).toContainText('後台也改過流程');
  await expect(page.getByTestId('flow-row')).toHaveCount(1);
});

test('沒排過流程：照常見順序，一打開就準備第一項；一路按同一顆按鈕，不用點左邊', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await open(page, { prizes: ['三獎', '頭獎'], intros: 2, flow: null });
  await expect(page.getByTestId('flow-row')).toHaveCount(7);
  const names = await page.getByTestId('flow-row').locator('strong').allTextContents();
  for (const [i, name] of names.slice(0, 4).entries()) {
    await expect(cue(page)).toHaveText(name);
    await expect(next(page)).toHaveAttribute('data-flow', '');
    await expect(next(page)).toBeEnabled();
    await next(page).click();
    await expect(row(page, name)).toHaveAttribute('data-state', 'air');
    await expect(cue(page)).toHaveText(names[i + 1]!);
  }
});

test('預覽永遠是還沒播的那一項：正在播的不佔著預覽，大按鈕一直按得到', async ({ page }) => {
  await page.setViewportSize({ width: 1739, height: 929 });
  await planned(page);
  await next(page).click();
  await expect(page.getByTestId('console-scene')).toHaveText('歡迎牆');
  const ready = async () => { await expect(cue(page)).toHaveText('王小明'); await expect(next(page)).toHaveText('投放大螢幕'); await expect(next(page)).toBeEnabled(); };
  await ready();
  // 大螢幕放著第一項時按「從頭走」：第一項已經在播，直接準備第二項
  await page.getByTestId('flow-restart').click();
  await ready();
  // 點正在播的那一列、切到「報到」分頁：都不會變成按不下去
  await row(page, '歡迎牆').getByRole('button').click();
  await ready();
  await openTab(page, 'checkin');
  await ready();
  // 臨時換到待機再回來，也不會停在正在播的那一項
  await page.locator('.air-quick').getByRole('button', { name: '待機' }).click();
  await expect(page.getByTestId('console-scene')).toHaveText('待機');
  await ready();
  await row(page, '歡迎牆').getByRole('button').click();
  await expect(cue(page)).toHaveText('歡迎牆');
  await expect(next(page)).toBeEnabled();
  await next(page).click();
  await expect(page.getByTestId('console-scene')).toHaveText('歡迎牆');
  await ready();
  // 沒按之前，大螢幕不動
  await row(page, '三獎').getByRole('button').click();
  await expect(cue(page)).toHaveText('三獎');
  await expect(page.getByTestId('console-scene')).toHaveText('歡迎牆');
});

test('問答還在進行、大螢幕放著別的：右邊的按鈕都完整看得到，不會被切掉一半', async ({ page }) => {
  await page.setViewportSize({ width: 1739, height: 929 });
  const fake = await planned(page);
  await row(page, '公司小學堂').getByRole('button').click();
  await expect(cue(page)).toHaveText('公司小學堂');
  await next(page).click();
  await expect(page.getByTestId('console-scene')).toHaveText('問答');
  fake.say({ t: 'scene', s: 'welcome' });
  await expect(page.getByTestId('air-back')).toBeVisible();
  for (const height of [929, 860, 800]) {
    await page.setViewportSize({ width: 1739, height });
    await page.waitForTimeout(200);
    await shot(page, `air-${height}`);
    expect(await page.locator('.air-act').evaluate((el) => el.scrollHeight - el.clientHeight), `${height}`).toBeLessThanOrEqual(1);
  }
  // 再加上「舞台還沒有聲音」的提示
  fake.say({ t: 'stages', v: [{ s: 'welcome', snd: 'wait', vol: 70 }] });
  await expect(page.getByTestId('stage-alert-wake')).toBeVisible();
  await expect(page.getByTestId('stage-wake')).toBeVisible();
  for (const height of [929, 860, 800, 768, 720]) {
    await page.setViewportSize({ width: 1739, height });
    await page.waitForTimeout(200);
    await shot(page, `air-sound-${height}`);
    // 再矮就讓中間那塊自己捲，最下面的「救場」一定在畫面裡
    if (height >= 768) expect(await page.locator('.air-act').evaluate((el) => el.scrollHeight - el.clientHeight), `聲音 ${height}`).toBeLessThanOrEqual(1);
    const low = await page.locator('.air').evaluate((el) => Math.max(...[...el.querySelectorAll('button')].filter((b) => !b.closest('.air-act') && b.offsetParent).map((b) => b.getBoundingClientRect().bottom)));
    expect(low, `最下面的按鈕 ${height}`).toBeLessThanOrEqual(height);
  }
});

test('最後一個獎揭曉後：預覽準備下一項，下面還留在抽獎，作廢與重抽馬上按得到', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await open(page, { prizes: ['頭獎'], quantity: 1, perDraw: 1, flow: null });
  await row(page, '頭獎').getByRole('button').click();
  await expect(cue(page)).toHaveText('頭獎');
  await next(page).click();
  const big = page.locator('.air .next button.primary');
  for (const label of ['開始抽', '確定開始', '揭曉']) { await expect(big).toContainText(label); await big.click(); }
  await expect(page.getByTestId('draw-result')).toBeVisible();
  await expect(cue(page)).not.toHaveText('頭獎');
  await expect(page.getByTestId('draw-result').getByRole('button', { name: '作廢' }).first()).toBeVisible();
  // 播出下一項，設定才跟著換
  await next(page).click();
  await expect(page.getByTestId('draw-result')).toBeHidden();
});

test('在「問答」分頁頒獎：大螢幕放出得獎者，操作的分頁留在問答，可以接著頒下一個', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const fake = await open(page, { prizes: ['頭獎'], intros: 1, flow: null });
  await openTab(page, 'quiz');
  const prize = { id: '77777777-7777-4777-8777-777777777777', name: '問答優勝獎', kind: 'contest', animation: 'slot', image: null, provider: null };
  fake.say({ t: 'draw', d: { phase: 'revealed', id: '88888888-8888-4888-8888-888888888888', seq: 1, round: 1, prize, count: 1, winners: [{ id: '99999999-9999-4999-8999-999999999999', n: '李小華', d: '業務部' }] } });
  fake.say({ t: 'scene', s: 'draw' });
  await expect(page.getByTestId('console-scene')).toHaveText('抽獎');
  await expect(page.getByTestId('draw-result')).toHaveCount(1);
  await page.waitForTimeout(300);
  await expect(page.getByTestId('work-quiz')).toHaveAttribute('aria-selected', 'true');
});

test('審查回歸：抽獎的回應比房間慢時，預覽還是流程的下一個獎，不會變成清單的下一個', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const probe = await fakeConsole(await page.context().newPage(), { prizes: ['三獎', '二獎', '頭獎'] });
  const id = (n: number) => probe.room.prizes[n]!.id;
  const fake = await open(page, { prizes: ['三獎', '二獎', '頭獎'], quantity: 1, perDraw: 1, flow: [{ id: 'a', k: 'prize', ref: id(0) }, { id: 'b', k: 'prize', ref: id(2) }, { id: 'c', k: 'prize', ref: id(1) }] });
  await expect(cue(page)).toHaveText('三獎');
  await expect(next(page)).toBeEnabled();
  fake.room.slow = 600;
  await next(page).click();
  await expect(cue(page)).toHaveText('頭獎');
  await page.waitForTimeout(1_000);
  await expect(cue(page)).toHaveText('頭獎');
});

test('審查回歸：下一項是歡迎牆時，自己點獎項預覽就換；播完再接回流程；網路閃斷不搶走預覽', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const fake = await planned(page);
  await expect(cue(page)).toHaveText('歡迎牆');
  // 人已經在抽獎分頁，不用再點一次分頁
  await expect(page.getByTestId('draw-prizes')).toBeVisible();
  const prize = (name: string) => page.getByTestId('draw-prizes').locator('button').filter({ hasText: name }).first();
  await prize('頭獎').click();
  await expect(cue(page)).toHaveText('頭獎');
  await expect(next(page)).not.toHaveAttribute('data-flow');
  fake.drop();
  await expect(page.getByTestId('console-status')).not.toHaveText('已連線');
  await expect(page.locator('.cue')).not.toContainText('流程走完了');
  fake.back();
  await expect(page.getByTestId('console-status')).toHaveText('已連線', { timeout: 30_000 });
  await expect(cue(page)).toHaveText('頭獎');
  await expect(next(page)).toBeEnabled();
  await next(page).click();
  await expect(page.getByTestId('console-scene')).toHaveText('抽獎');
  await expect(cue(page)).toHaveText('歡迎牆');
  await expect(next(page)).toHaveAttribute('data-flow', '');
});

test('審查回歸：連點兩下「投放大螢幕」只播一項；點了舊的一列又改播別的，不會停在舊的', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await planned(page);
  await next(page).click();
  await expect(cue(page)).toHaveText('王小明');
  await expect(next(page)).toBeEnabled();
  // 第二下落在預覽剛換成抽獎的時候
  await next(page).click();
  await expect(cue(page)).toHaveText('三獎');
  expect(await next(page).isDisabled()).toBe(true);
  await next(page).click({ force: true });
  await page.waitForTimeout(400);
  await expect(page.getByTestId('console-scene')).toHaveText('王小明');
  // 點正在播的那一列：預覽不動，還是下一項
  await row(page, '王小明').getByRole('button').click();
  await expect(cue(page)).toHaveText('三獎');
  // 想重放歡迎牆又改變主意，改播三獎
  await row(page, '歡迎牆').getByRole('button').click();
  await expect(cue(page)).toHaveText('歡迎牆');
  await openTab(page, 'draw');
  await page.getByTestId('draw-prizes').locator('button').filter({ hasText: '三獎' }).first().click();
  await expect(next(page)).toBeEnabled();
  await next(page).click();
  await expect(cue(page)).toHaveText('公司小學堂');
  // 從頭走
  await page.getByTestId('flow-restart').click();
  await expect(cue(page)).toHaveText('歡迎牆');
});

test('審查回歸：伺服器忙線時每 5 秒才重送一次，好了就存進去；拿掉再加回來的會再播一次', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const fake = await planned(page);
  await next(page).click();
  await expect(cue(page)).toHaveText('王小明');
  fake.room.flowBroken = true;
  await page.getByTestId('flow-sort').click();
  await page.getByRole('button', { name: '從流程拿掉 歡迎牆' }).click();
  await page.getByTestId('flow-sort').click();
  await page.waitForTimeout(3_000);
  expect(fake.room.flowTries).toBe(1);
  fake.room.flowBroken = false;
  await expect.poll(() => fake.room.saves.length, { timeout: 10_000 }).toBe(1);
  await page.getByTestId('flow-add').click();
  await page.getByTestId('flow-rest').getByRole('button', { name: '＋ 報到：歡迎牆' }).click();
  await expect(row(page, '歡迎牆')).not.toHaveAttribute('data-state', 'done');
});

test('審查回歸：窄螢幕停在「流程」分頁再拉寬，設定區不會空白；寬螢幕的分頁裡沒有「流程」', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await planned(page);
  await page.getByTestId('work-flow').click();
  await expect(page.getByTestId('flow-row').first()).toBeVisible();
  await page.setViewportSize({ width: 1366, height: 768 });
  await expect(page.getByTestId('work-flow')).toHaveCount(0);
  await expect(page.getByTestId('flow-row').first()).toBeVisible();
  await expect(page.locator('.setup [role="tabpanel"]:visible')).toHaveCount(1);
});

for (const [width, height] of [[320, 700], [375, 700], [1024, 768], [1280, 720], [1440, 900]] as const) {
  test(`控台 ${width} 寬：流程很長、名稱很長也排得好`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page, { prizes: Array.from({ length: 14 }, (_, i) => `第 ${i + 1} 獎：雙人來回機票與五星級飯店住宿券（含稅）Montgomery`), intros: 12, long: true, flow: null } as FakeOptions);
    if (width < 1200) await page.getByTestId('work-flow').click();
    await expect(page.getByTestId('flow-row').first()).toBeVisible();
    await expect(page.getByTestId('flow-row')).toHaveCount(29);
    await expectMobileLayoutOk(page);
    if (width < 1000) await page.getByTestId('flow-panel').evaluate((x) => x.scrollIntoView());
    await shot(page, `con-long-${width}`);
    // 流程下面的「跳過」整顆看得到，沒有被畫面切掉
    if (width >= 1000) expect(await page.getByRole('button', { name: /^跳過「/ }).evaluate((b) => b.getBoundingClientRect().bottom - innerHeight)).toBeLessThanOrEqual(-4);
    if (width >= 1200) {
      // 三欄：左邊整欄流程；中間上面預覽、下面環節；右邊播出中
      const [flow, cue, setup, air] = await page.evaluate(() => ['.work > .flow', '.work > .cue', '.work > .setup', '.work > .air'].map((x) => document.querySelector(x)!.getBoundingClientRect()));
      expect(flow!.right).toBeLessThan(cue!.left); expect(cue!.left).toBeCloseTo(setup!.left, 0); expect(cue!.right).toBeLessThan(air!.left);
      expect(cue!.bottom).toBeLessThan(setup!.top); expect(flow!.top).toBeCloseTo(cue!.top, 0); expect(flow!.bottom).toBeCloseTo(setup!.bottom, 0);
    }
    await page.getByTestId('flow-sort').click();
    await expectMobileLayoutOk(page);
    if (width < 1000) await page.getByTestId('flow-panel').evaluate((x) => x.scrollIntoView());
    // 六個點、上下移、拿掉都在那一列的右邊；名稱沒有被擠扁
    const rows = await page.getByTestId('flow-row').evaluateAll((els) => els.slice(0, 6).map((li) => {
      const box = (sel: string) => li.querySelector(sel)!.getBoundingClientRect(), mid = (r: DOMRect) => r.top + r.height / 2;
      const [name, grip, arrows, drop] = [box('strong'), box('.grip'), box('.sort-arrows'), box('.flow-drop')];
      return { right: grip.right <= arrows.left + 1 && arrows.right <= drop.left + 1 && li.getBoundingClientRect().right - drop.right < 12, level: Math.abs(mid(grip) - mid(arrows)) < 2, beside: grip.left >= name.right - 1, name: li.querySelector('button')!.getBoundingClientRect().width };
    }));
    for (const r of rows) { expect(r).toMatchObject({ right: true, level: true, ...(width > 340 ? { beside: true } : {}) }); expect(r.name).toBeGreaterThan(110); }
    await shot(page, `con-long-sort-${width}`);
    if (width >= 1000) expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeLessThanOrEqual(0);
  });
}

async function openAdminFlow(page: Page, o: FakeAdminOptions) {
  await fakeAdmin(page, o);
  await page.goto(`${admin.base}/app/`);
  await page.getByRole('button', { name: '管理' }).click();
  await page.getByTestId('nav-show').click();
  await page.getByTestId('seg-flow').click();
  await expect(page.getByTestId('flow-rows').locator('li').first()).toBeVisible();
}
for (const width of [320, 375, 1366]) {
  test(`後台流程（${width} 寬）：先照常見順序排好；拖拉、↑↓、加進來、拿掉都會存；滿滿的資料也排得好`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await openAdminFlow(page, { people: 20, prizes: 3, questions: 4, intros: 3 });
    const names = () => page.getByTestId('flow-rows').locator('li').evaluateAll((l) => (l as HTMLElement[]).sort((a, b) => Number(a.style.order) - Number(b.style.order)).map((x) => x.querySelector('strong')!.textContent));
    const start = await names();
    expect(start[0]).toBe('歡迎牆');
    expect(start.at(-1)).toBe('得獎者總覽');
    await shot(page, `adm-${width}`);
    await page.getByRole('button', { name: `${start[1]} 往後移` }).click();
    await expect.poll(names).toEqual([start[0], start[2], start[1], ...start.slice(3)]);
    await expect(page.getByTestId('flow-editor')).toHaveAttribute('data-planned', 'true');
    await page.getByRole('button', { name: '從流程拿掉 歡迎牆' }).click();
    await expect.poll(async () => (await names()).includes('歡迎牆')).toBe(false);
    await page.getByTestId('flow-rest').getByRole('button', { name: '＋ 待機：待機畫面' }).click();
    await expect.poll(async () => (await names()).at(-1)).toBe('待機畫面');
    // 拖到最上面
    const grip = page.getByTestId('flow-rows').getByTestId('grip').nth(1);
    await grip.scrollIntoViewIfNeeded();
    const from = (await grip.boundingBox())!, top = (await page.getByTestId('flow-rows').locator('li').first().boundingBox())!;
    const moved = (await names())[1];
    await page.mouse.move(from.x + 10, from.y + 10); await page.mouse.down(); await page.mouse.move(from.x + 12, top.y + 2, { steps: 8 }); await page.mouse.up();
    await expect.poll(async () => (await names())[0]).toBe(moved);
    await page.getByTestId('flow-reset').click();
    await page.getByRole('button', { name: '重新排', exact: true }).click();
    await expect.poll(names).toEqual(start);
    await expectMobileLayoutOk(page);
  });
}
test('後台流程：別人剛改過就換成最新的並說明；長名稱在手機也排得好；活動結束只能看', async ({ browser }) => {
  let page = await browser.newPage({ viewport: { width: 320, height: 800 } });
  await openAdminFlow(page, { people: 20, prizes: 14, questions: 4, intros: 12, long: true, flowTaken: true });
  await expectMobileLayoutOk(page);
  await shot(page, 'adm-long-320');
  await page.getByTestId('flow-rows').locator('li').nth(1).getByRole('button', { name: /往後移$/ }).click();
  await expect(page.getByTestId('flow-editor').getByRole('alert')).toContainText('剛剛被別人改過');
  await expect(page.getByTestId('flow-rows').locator('li')).toHaveCount(1);
  await page.close();
  page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  await openAdminFlow(page, { people: 20, prizes: 3, questions: 4, intros: 3, status: 'ended' });
  await expect(page.getByTestId('flow-rest')).toHaveCount(0);
  await expect(page.getByTestId('flow-editor').getByRole('button', { name: /往|拿掉/ })).toHaveCount(0);
  await page.close();
});

test('審查回歸：重新整理後先點了「出場」，流程晚一點才讀到，不搶走人剛選的預覽', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 860 });
  await fakeConsole(page, { intros: 2, flow: [{ id: 'standby', k: 'standby' }, { id: 'winners', k: 'winners' }] });
  let go = () => undefined as void;
  const gate = new Promise<void>((done) => { go = done; });
  await page.route(/\/(flow|offline[a-z-]*|pack)$/, async (route) => { await gate; await route.fallback(); });
  await page.goto(`${live.base}/live/console/${FAKE_EVENT}`);
  await expect(page.getByTestId('console-status')).toHaveText('已連線');
  await openTab(page, 'intro');
  await expect(cue(page)).toHaveText('王小明');
  go();
  await expect(page.getByTestId('flow-row')).toHaveCount(2);
  await page.waitForTimeout(500);
  await expect(cue(page)).toHaveText('王小明');
  await expect(page.getByTestId('work-intro')).toHaveAttribute('aria-selected', 'true');
  // 之後照常跟著流程走：播出人選的那一位，預覽就準備流程的下一項
  await next(page).click();
  await expect(page.getByTestId('console-scene')).toHaveText('王小明');
  await expect(cue(page)).toHaveText('得獎者總覽');
});

test('審查回歸：還不是主控時點過分頁，接手之後預覽照常跟著流程', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 860 });
  await fakeConsole(page, { holder: 'other', intros: 2, flow: [{ id: 'standby', k: 'standby' }, { id: 'winners', k: 'winners' }] });
  await page.goto(`${live.base}/live/console/${FAKE_EVENT}`);
  await expect(page.getByTestId('console-status')).toHaveText('已連線');
  await openTab(page, 'intro');
  await page.getByTestId('control-takeover').click();
  await page.getByTestId('control-takeover-confirm').click();
  await expect(cue(page)).toHaveText('得獎者總覽');
});

test('審查回歸：大螢幕放著出場頁時重開，流程與出場清單先後讀到，都不搶走人剛選的分頁；換了大螢幕才跟', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 860 });
  await fakeConsole(page, { intros: 2, flow: [{ id: 'standby', k: 'standby' }, { id: 'winners', k: 'winners' }] });
  await page.goto(`${live.base}/live/console/${FAKE_EVENT}`);
  await openTab(page, 'intro');
  await expect(cue(page)).toHaveText('王小明');
  await next(page).click();
  await expect(page.getByTestId('console-scene')).toHaveText('王小明');
  let flowIn = () => undefined as void, listIn = () => undefined as void;
  const flowGate = new Promise<void>((done) => { flowIn = done; }), listGate = new Promise<void>((done) => { listIn = done; });
  await page.evaluate(async () => { for (const d of await indexedDB.databases()) indexedDB.deleteDatabase(d.name!); });
  await page.route(/\/flow$/, async (route) => { await flowGate; await route.fallback(); });
  await page.route(/\/offline\/pack$/, (route) => route.abort());
  await page.route(/\/images$/, async (route) => { await listGate; await route.fallback(); });
  await page.reload();
  await expect(page.getByTestId('console-status')).toHaveText('已連線');
  await openTab(page, 'draw');
  await expect(cue(page)).toHaveText('三獎 氣炸鍋');
  flowIn();
  await expect(page.getByTestId('flow-row')).toHaveCount(2);
  await page.waitForTimeout(400);
  listIn();
  await expect(page.getByTestId('console-scene')).toHaveText('王小明');
  await page.waitForTimeout(400);
  await expect(cue(page)).toHaveText('三獎 氣炸鍋');
  await next(page).click();
  await expect(page.getByTestId('console-scene')).toHaveText('抽獎');
});
