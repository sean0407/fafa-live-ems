import { mkdirSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { FAKE_ADMIN_EVENT, fakeAdmin, serveAdmin, type FakeAdminOptions } from './fake-admin';
import { expectMobileLayoutOk, openAdmin, worstTextContrast } from './helpers';

// 後台活動頁的版面與選單（改版計畫任務 1）：總覽一眼看得出還差什麼；五格選單；換頁不會弄丟填到一半的東西。
// 不用後端：伺服器由 fake-admin.ts 假裝。設 SHOTS=資料夾 會存截圖。

const SHOTS = process.env.SHOTS;
let server: ViteDevServer;
let base = '';
test.beforeAll(async () => { ({ server, base } = await serveAdmin()); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await server?.close(); });

const shot = async (page: Page, name: string, fullPage = false) => { if (SHOTS) { await page.waitForTimeout(500); await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage }); } };
async function open(page: Page, o: FakeAdminOptions = {}) {
  const fake = await fakeAdmin(page, o);
  await page.goto(`${base}/app/`);
  await page.getByRole('button', { name: '管理', exact: true }).click();
  await expect(page.getByTestId('overview')).toHaveAttribute('data-ready', 'yes');
  return fake;
}
const FULL: FakeAdminOptions = {
  long: true, people: 300, prizes: 14, questions: 8, stations: 6, status: 'checkin_open', open: 3,
  name: '歐陽國際整合行銷活動策劃股份有限公司二〇二七年度春酒晚會暨年度表揚大會',
};
const PAGES = ['home', 'roster', 'show', 'look', 'live'] as const;

test('新活動：總覽說還差幾件；座位帶到那一塊；問答與外觀不算在內', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const fake = await open(page, { self: 'off' });
  await expect(page.getByTestId('overview-core')).toHaveText('還差 4 件');
  for (const key of ['roster', 'prizes', 'checkin', 'rehearsal']) await expect(page.getByTestId(`seat-${key}`)).toHaveAttribute('data-state', 'todo');
  for (const key of ['quiz', 'look']) await expect(page.getByTestId(`seat-${key}`)).toHaveAttribute('data-state', 'extra');
  // 整張桌子都在第一個畫面裡
  const m = await page.evaluate(() => ({ h: innerHeight, scroll: document.documentElement.scrollHeight }));
  expect(m.scroll, '總覽不用捲').toBeLessThanOrEqual(m.h);
  // 沒去過的頁還沒讀資料
  expect(fake.asked.filter((x) => ['/prizes', '/quizzes', '/checkin', '/winners', '/stage-images'].includes(x))).toEqual([]);
  await shot(page, 'home-1366');

  const to = { roster: 'roster-import', prizes: 'prizes-panel', quiz: 'quiz-panel', look: 'look-editor', checkin: 'station-links', rehearsal: 'rehearsal-panel' };
  for (const [key, panel] of Object.entries(to)) {
    await page.getByTestId('nav-home').click();
    await page.getByTestId(`seat-${key}`).click();
    const box = page.getByTestId(panel);
    await expect(box, key).toBeVisible();
    // 焦點也跟著過去：用鍵盤或報讀軟體的人才接得下去
    await expect.poll(() => box.evaluate((el) => el.contains(document.activeElement)), key).toBe(true);
    await expect(box, key).toBeInViewport();
  }
});

test('換頁再回來：填到一半的東西還在', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await open(page);
  await page.getByTestId('nav-roster').click();
  await page.getByLabel('姓名', { exact: true }).fill('填到一半');
  await page.getByTestId('nav-show').click();
  await page.getByTestId('seg-quiz').click();
  await page.getByTestId('nav-roster').click();
  await expect(page.getByLabel('姓名', { exact: true })).toHaveValue('填到一半');
});

test('都準備好了、報到中、結束後：桌子中央說不同的話', async ({ browser }) => {
  for (const [o, text] of [
    [{ people: 120, prizes: 5, stations: 2, rehearsed: true }, '可以開場'],
    [{ people: 120, prizes: 5, stations: 2, rehearsed: true, status: 'checkin_open' }, '96 人'],
    [{ people: 120, prizes: 5, stations: 2, rehearsed: true, status: 'ended' }, '已結束'],
  ] as const) {
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
    await open(page, o);
    await expect(page.getByTestId('overview-core')).toHaveText(text);
    await expect(page.getByRole('link', { name: '開啟控台' })).toHaveCount(1);
    await shot(page, `home-${('status' in o ? o.status : 'ready')}`);
    await page.close();
  }
});

test('離線紀錄要決定：總覽提醒，按了就到', async ({ page }) => {
  await open(page, FULL);
  await expect(page.getByTestId('overview-reconcile')).toContainText('3 筆');
  await page.getByRole('button', { name: '去對帳' }).click();
  await expect(page.getByTestId('reconcile-panel')).toBeInViewport();
});

for (const [width, height] of [[320, 640], [375, 812], [1366, 768]] as const) {
  test(`塞滿資料，每一頁在 ${width} 寬都排得好`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page, FULL);
    for (const key of PAGES) {
      await page.getByTestId(`nav-${key}`).click();
      await page.waitForLoadState('networkidle');
      await expectMobileLayoutOk(page);
      // 五格選單每一格都按得到
      for (const b of await page.locator('.adm-rail button').all()) { const box = (await b.boundingBox())!; expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44); }
      await shot(page, `full-${key}-${width}`);
      if (key === 'home') await shot(page, `full-home-${width}-all`, true);
    }
    await page.getByTestId('nav-show').click();
    await page.getByTestId('seg-quiz').click();
    await expectMobileLayoutOk(page);
    await page.getByTestId('nav-settings').click();
    await expectMobileLayoutOk(page);
    await shot(page, `full-settings-${width}`);
  });
}

for (const theme of ['roundtable', 'newspaper', 'broadcast', 'ticket'] as const) {
  test(`後台外觀「${theme}」：選單與總覽的字都看得清楚`, async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await fakeAdmin(page, { people: 120, stations: 1 });
    await page.goto(`${base}/app/`);
    await page.getByTestId('admin-theme').selectOption(theme);
    await page.getByRole('button', { name: '管理', exact: true }).click();
    await expect(page.getByTestId('overview')).toHaveAttribute('data-ready', 'yes');
    for (const area of [page.locator('.adm-rail'), page.getByTestId('overview'), page.locator('.adm-head')]) {
      const worst = await worstTextContrast(area);
      expect(worst.ratio, `${theme}：「${worst.text}」`).toBeGreaterThanOrEqual(4.5);
    }
    await shot(page, `theme-${theme}`);
  });
}

test('每一頁都沒有無障礙問題；只用鍵盤也換得了頁', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await open(page, FULL);
  for (const tab of ['home', 'roster', 'prizes', 'quiz', 'look', 'live', 'settings'] as const) {
    await openAdmin(page, tab);
    await page.waitForLoadState('networkidle');
    const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(r.violations.map((v) => `${tab}｜${v.id}：${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join('、')}`)).toEqual([]);
  }
  await page.getByTestId('nav-home').focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('nav-roster')).toHaveAttribute('aria-current', 'page');
});
