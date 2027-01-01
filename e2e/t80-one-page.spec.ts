import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { FAKE_ADMIN_EVENT, fakeAdmin, serveAdmin, type FakeAdminOptions } from './fake-admin';
import { FAKE_EVENT, fakeConsole, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk, openPrize, openTab } from './helpers';

// 一頁做完（AC-ONE-01、17、19、D15）：活動列表直接開控台、舊網址轉過去、手機一次只看一塊。伺服器是假的；整條流程在 t80-one-page-live。
// 設 SHOTS=資料夾 會存截圖。

const SHOTS = process.env.SHOTS;
const WIDTHS = [320, 375, 768, 1280, 1734] as const;
let admin: { server: ViteDevServer; base: string };
let live: { server: ViteDevServer; base: string };
test.beforeAll(async () => { admin = await serveAdmin(); live = await serveConsole(); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await admin?.server.close(); await live?.server.close(); });
const shot = async (page: Page, name: string, fullPage = true) => { if (SHOTS) { await page.waitForTimeout(400); await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage }); } };
async function openList(page: Page, o: FakeAdminOptions = {}, hash = '') {
  // 控台在另一個假伺服器：只看有沒有轉到對的網址
  await page.route(/\/live\/console\//, (r) => r.fulfill({ contentType: 'text/html', body: '<h1>控台</h1>' }));
  const fake = await fakeAdmin(page, { onePage: true, people: 30, prizes: 2, ...o });
  await page.goto(`${admin.base}/app/${hash}`);
  return fake;
}
async function openConsole(page: Page, o: FakeOptions = {}, hash = '') {
  const fake = await fakeConsole(page, o);
  await page.goto(`${live.base}/live/console/${FAKE_EVENT}${hash}`);
  await expect(page.getByTestId('console-status')).toHaveText('已連線');
  return fake;
}

for (const width of WIDTHS) {
  test(`活動列表與活動資料（${width} 寬）：「管理」開控台，付款、複製、刪除留在「活動資料」`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await openList(page, { others: 4, long: true, order: true });
    await expect(page.getByRole('link', { name: '管理：2027 春酒晚會' })).toHaveAttribute('href', `/live/console/${FAKE_ADMIN_EVENT}`);
    await expectMobileLayoutOk(page);
    await shot(page, `list-${width}`);
    await page.getByRole('button', { name: '活動資料：2027 春酒晚會' }).click();
    await expect(page.getByRole('heading', { name: '活動資料' })).toBeVisible();
    await expect(page.getByTestId('two-pages')).toBeVisible();
    for (const id of ['nav-home', 'nav-roster', 'nav-look']) await expect(page.getByTestId(id)).toHaveCount(0);
    await expectMobileLayoutOk(page);
    await shot(page, `info-${width}`);
    for (const part of ['watch', 'results'] as const) {
      await page.getByTestId(`seg-${part}`).click();
      await expect(page.getByTestId(`seg-${part}`)).toHaveAttribute('aria-pressed', 'true');
      await expectMobileLayoutOk(page);
      await shot(page, `info-${part}-${width}`);
    }
    await page.getByRole('link', { name: '開啟控台' }).click();
    await expect(page).toHaveURL(new RegExp(`/live/console/${FAKE_ADMIN_EVENT}$`));
  });
}

test('舊網址都轉到控台對的那一塊；按上一頁回到列表，不會又被轉走', async ({ page }) => {
  await openList(page);
  for (const [tab, go] of [['', ''], ['roster', 'roster'], ['flow', 'flow'], ['prizes', 'draw'], ['quiz', 'quiz'], ['intro', 'intro'], ['music', 'music'], ['party', 'party'], ['look', 'look'], ['live', 'checkin'], ['rehearsal', '']] as const) {
    await page.goto(`${admin.base}/app/?${tab}`);
    await expect(page.getByRole('link', { name: /^管理：/ }).first()).toBeVisible();
    await page.evaluate((h) => { location.hash = h; }, `#event:${FAKE_ADMIN_EVENT}${tab && `:${tab}`}`);
    await expect.poll(() => page.url(), { message: tab || 'home' }).toBe(`${admin.base}/live/console/${FAKE_ADMIN_EVENT}${go && `#go=${go}`}`);
  }
  await page.goBack();
  await expect(page.getByRole('link', { name: /^管理：/ }).first()).toBeVisible();
});

for (const width of [320, 1280]) {
  test(`結束後（${width} 寬）：名單、報到明細、問答成績在活動資料找得到，舊網址也留在這裡`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await openList(page, { status: 'ended', stations: 1, questions: 2 }, `#event:${FAKE_ADMIN_EVENT}:live`);
    await expect(page.getByRole('button', { name: '匯出報到明細' })).toBeVisible();
    await expectMobileLayoutOk(page);
    await shot(page, `over-live-${width}`);
    await page.getByTestId('seg-roster').click();
    await expect(page.getByText('林小明 0').first()).toBeVisible();
    await expectMobileLayoutOk(page);
    await page.getByTestId('seg-quiz').first().click();
    await expect(page.getByTestId('seg-quiz').first()).toHaveAttribute('aria-pressed', 'true');
    await expectMobileLayoutOk(page);
    await shot(page, `over-quiz-${width}`);
  });
}

test('控台的「開啟對帳」到結果那一頁；彩排分身、尾牙test 照舊開活動頁', async ({ page }) => {
  await openList(page, {}, `#reconcile:${FAKE_ADMIN_EVENT}`);
  await expect(page.getByTestId('seg-results')).toHaveAttribute('aria-pressed', 'true');
  for (const o of [{ clone: true }, { demo: true }] as const) {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await openList(page, { ...o, stations: 1 });
    await page.goto('about:blank');
    await page.goto(`${admin.base}/app/#event:${FAKE_ADMIN_EVENT}:live`);
    await expect(page.getByTestId('nav-live')).toHaveAttribute('aria-current', 'page');
  }
});

test('這台可以改回舊的兩頁做法，也改得回來', async ({ page }) => {
  await openList(page, {}, `#event:${FAKE_ADMIN_EVENT}:settings`);
  await page.getByRole('button', { name: '改用舊的兩頁做法' }).click();
  await expect(page.getByTestId('nav-roster')).toBeVisible();
  await page.getByTestId('nav-roster').click();
  await expect(page.getByTestId('nav-roster')).toHaveAttribute('aria-current', 'page');
  await page.getByTestId('nav-settings').click();
  await page.getByRole('button', { name: '改用同一頁' }).click();
  await expect(page.getByTestId('seg-settings')).toBeVisible();
  await expect(page.getByTestId('nav-roster')).toHaveCount(0);
});

test('控台：網址說要看哪一塊就打開哪一塊；正式進行中打開的是修改；看不懂的不理', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const [go, id] of [['roster', 'prep-roster-panel'], ['checkin', 'prep-checkin-panel'], ['look', 'prep-look-panel']] as const) {
    await openConsole(page, { status: 'draft' }, `#go=${go}`);
    await expect(page.getByTestId(id), go).toBeVisible();
    expect(page.url()).not.toContain('#');
    await page.goto('about:blank');
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
  await openConsole(page, {}, '#go=quiz');
  await expect(page.getByTestId('work-quiz')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('edit-toggle')).toHaveAttribute('aria-pressed', 'true');
  await page.goto('about:blank');
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await openConsole(page, {}, '#go=nothing');
  await expect(page.getByTestId('control-area')).toBeVisible();
});

for (const width of [320, 375] as const) {
  test(`手機（${width} 寬）一次只看一塊：流程、操作、大螢幕；投放之後留在操作，救場在大螢幕那一塊`, async ({ page }) => {
    await page.setViewportSize({ width, height: 667 });
    await openConsole(page, { eventName: '二〇二七年度全體同仁暨眷屬感恩尾牙晚會與年度優秀員工頒獎典禮', flow: null });
    await expect(page.getByTestId('pane-work')).toHaveAttribute('aria-current', 'true');
    // 大螢幕收成一行：寫現在播什麼，畫面和臨時換畫面在「大螢幕」那一塊
    const live = page.getByTestId('air').locator('.stage-live');
    await expect(page.getByTestId('console-scene')).toHaveText('待機');
    await expect(live).toBeHidden();
    await expect(page.getByRole('button', { name: '救場' })).toBeHidden();
    await expectMobileLayoutOk(page);
    await shot(page, `pane-work-${width}`);
    await page.getByTestId('pane-flow').click();
    await expect(page.locator('.flow').first()).toBeVisible();
    await expect(page.locator('.cue')).toBeHidden();
    await expect(live).toBeHidden();
    await expectMobileLayoutOk(page);
    await shot(page, `pane-flow-${width}`);
    // 投放之後留在操作，上面那一行跟著換
    await openTab(page, 'checkin');
    await expect(page.getByTestId('pane-work')).toHaveAttribute('aria-current', 'true');
    await page.getByTestId('welcome-put').click();
    await expect(page.getByTestId('pane-work')).toHaveAttribute('aria-current', 'true');
    await expect(page.getByTestId('console-scene')).toHaveText('歡迎牆');
    await shot(page, `pane-put-${width}`);
    await page.getByTestId('pane-air').click();
    await expect(live).toBeVisible();
    await expect(page.locator('.cue')).toBeHidden();
    await expect(page.getByRole('button', { name: '救場' })).toBeVisible();
    await expectMobileLayoutOk(page);
    await shot(page, `pane-air-${width}`);
    // 捲到底：最後一顆按鈕不會被切換列蓋住
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const last = await page.locator('.air button:visible').last().boundingBox();
    const bar = await page.locator('.pane-bar').boundingBox();
    expect(last!.y + last!.height).toBeLessThanOrEqual(bar!.y);
  });

  test(`手機（${width} 寬）設定階段：只有流程與內容兩塊，試投時才有大螢幕；結束後沒有切換列`, async ({ page }) => {
    await page.setViewportSize({ width, height: 667 });
    await openConsole(page, { status: 'draft', flow: null, long: true });
    await expect(page.getByTestId('pane-air')).toHaveCount(0);
    await page.getByTestId('pane-flow').click();
    await expect(page.getByTestId('prep-roster')).toBeVisible();
    await expectMobileLayoutOk(page);
    await shot(page, `setup-flow-${width}`);
    await page.getByTestId('prep-roster').click();
    await expect(page.getByTestId('prep-roster-panel')).toBeVisible();
    await expect(page.getByTestId('pane-work')).toHaveAttribute('aria-current', 'true');
    await expectMobileLayoutOk(page);
    await shot(page, `setup-work-${width}`, false);
    await page.goto('about:blank');
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await openConsole(page, { status: 'ended' });
    await expect(page.getByTestId('end-area')).toBeVisible();
    await expect(page.locator('.pane-bar')).toHaveCount(0);
  });
}

for (const width of [768, 1280, 1734] as const) {
  test(`控台（${width} 寬）：沒有切換列，流程、操作、大螢幕都看得到`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await openConsole(page, { flow: null });
    await expect(page.locator('.pane-bar')).toBeHidden();
    await expect(page.getByTestId('air')).toBeVisible();
    await expectMobileLayoutOk(page);
    await shot(page, `live-${width}`);
  });
}

for (const width of [320, 375] as const) {
  test(`手機（${width} 寬）抽一輪：不用換塊，按鈕和得獎名單都在「操作」`, async ({ page }) => {
    await page.setViewportSize({ width, height: 667 });
    await openConsole(page);
    await openPrize(page, /三獎/);
    for (const name of ['開始抽獎', '確定開始', '揭曉']) await page.getByTestId('air').getByRole('button', { name }).click();
    await expect(page.getByTestId('draw-panel').getByTestId('draw-winners')).toBeVisible();
    await expect(page.getByTestId('pane-work')).toHaveAttribute('aria-current', 'true');
    await expectMobileLayoutOk(page);
    await shot(page, `pane-drawn-${width}`);
  });
}

test('審查回歸：手機照流程走，得獎者總覽這種沒有分頁的也投放得到；看一眼流程再回來，預覽還在', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await openConsole(page, { flow: [{ id: 'welcome', k: 'welcome' }, { id: 'standby', k: 'standby' }, { id: 'winners', k: 'winners' }] });
  await page.getByTestId('pane-flow').click();
  await page.getByTestId('flow-row').filter({ hasText: '得獎者總覽' }).getByRole('button').first().click();
  await expect(page.getByTestId('pane-work')).toHaveAttribute('aria-current', 'true');
  for (const other of ['pane-flow', 'pane-air']) {
    await page.getByTestId(other).click();
    await page.getByTestId('pane-work').click();
    await expect(page.getByTestId('cue-name')).toContainText('得獎者總覽');
  }
  await expectMobileLayoutOk(page);
  // 設備開著時換到大螢幕：再按設備是打開，不是關掉
  await page.getByTestId('work-gear').click();
  await page.getByTestId('pane-air').click();
  await expect(page.getByTestId('work-gear')).toHaveAttribute('aria-pressed', 'false');
  await page.getByTestId('work-gear').click();
  await expect(page.getByTestId('work-gear')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('pane-work')).toHaveAttribute('aria-current', 'true');
});

test('彩排中：缺的東西按「去處理」回到設定的那一塊；報到分頁有彩排用的報到站連結', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const home = 'aaaaaaaa-1111-4222-8333-444444444444';
  await openConsole(page, { rehearsal: home, ready: { prizes: 0, questions: 0 } });
  await openTab(page, 'checkin');
  await expect(page.getByTestId('rehearsal-stations')).toHaveAttribute('href', `/app/#event:${FAKE_EVENT}:live`);
  await page.getByTestId('phase-start').click();
  await page.getByTestId('start-program').getByRole('button', { name: '去處理' }).click();
  await expect.poll(() => page.url()).toContain(`/live/console/${home}`);
});
