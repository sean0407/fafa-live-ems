import { mkdirSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { ADDONS, ntd, quote } from '../packages/core/src/pricing';
import { FAKE_ADMIN_EVENT, fakeAdmin, serveAdmin, type FakeAdminOptions } from './fake-admin';
import { csvFile, expectMobileLayoutOk, openAdmin, worstTextContrast } from './helpers';
import { RECOMMENDED } from '../packages/core/src/music';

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
  await page.getByRole('button', { name: '管理' }).click();
  await expect(o.demo ? page.getByTestId('demo-run') : page.getByTestId('overview')).toHaveAttribute('data-ready', 'yes');
  return fake;
}
const FULL: FakeAdminOptions = {
  long: true, people: 300, prizes: 14, questions: 8, stations: 6, status: 'checkin_open', open: 3,
  name: '歐陽國際整合行銷活動策劃股份有限公司二〇二七年度春酒晚會暨年度表揚大會',
};
const PAGES = ['home', 'roster', 'show', 'look', 'live'] as const;

async function axeProblems(page: Page): Promise<string[]> {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  return r.violations.map((v) => `${v.id}：${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join('、')}`);
}

test('新活動：總覽說還差幾件；座位帶到那一塊；問答與外觀不算在內', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const fake = await open(page, { self: 'off' });
  await expect(page.getByTestId('overview-core')).toHaveText('還差 3 件');
  for (const key of ['roster', 'prizes', 'checkin']) await expect(page.getByTestId(`seat-${key}`)).toHaveAttribute('data-state', 'todo');
  for (const key of ['quiz', 'look']) await expect(page.getByTestId(`seat-${key}`)).toHaveAttribute('data-state', 'extra');
  // 整張桌子都在第一個畫面裡
  const m = await page.evaluate(() => ({ h: innerHeight, scroll: document.documentElement.scrollHeight }));
  expect(m.scroll, '總覽不用捲').toBeLessThanOrEqual(m.h);
  // 沒去過的頁還沒讀資料
  expect(fake.asked.filter((x) => ['/prizes', '/quizzes', '/checkin', '/winners', '/stage-images', '/reconcile'].includes(x))).toEqual([]);
  // 審查回歸：總覽只拿數字，姓名與個人連結要打開名單才讀
  expect(fake.asked).not.toContain('');
  await shot(page, 'home-1366');

  const to = { roster: 'roster-import', prizes: 'prizes-panel', quiz: 'quiz-panel', look: 'look-editor', checkin: 'self-options' };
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

test('審查回歸：設定的開始時間到了但名單是空的，總覽和報到頁都看得到提醒；報到頁開著不動，時間一到也會出現', async ({ browser }) => {
  for (const width of [320, 375, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 760 } });
    await open(page, { name: FULL.name!, opensAt: '2026-12-31T10:00:00Z' });
    await expect(page.getByTestId('overview-missed')).toContainText('名單是空的');
    await expectMobileLayoutOk(page);
    await shot(page, `missed-home-${width}`);
    await openAdmin(page, 'live');
    await expect(page.getByTestId('start-missed')).toContainText('名單是空的');
    await expect(page.getByTestId('open-empty')).toBeVisible();
    await page.getByRole('button', { name: '開放報到', exact: true }).click();
    await page.getByRole('button', { name: '先不要' }).scrollIntoViewIfNeeded();
    await expect(page.getByRole('button', { name: '先不要' })).toBeInViewport();
    await expectMobileLayoutOk(page);
    await shot(page, `missed-live-${width}`, true);
    await page.close();
  }
  const page = await browser.newPage();
  await page.clock.install({ time: new Date('2027-01-22T09:59:00Z') });
  await open(page, { opensAt: '2027-01-22T10:00:00Z' });
  await openAdmin(page, 'live');
  await expect(page.getByTestId('open-empty')).toBeVisible();
  await expect(page.getByTestId('start-missed')).toHaveCount(0);
  await page.clock.runFor(62_000);
  await expect(page.getByTestId('start-missed')).toContainText('名單是空的');
});

test('三步總覽：剛建立、準備好、彩排中、彩排過、已開場、已結束，狀態和下一步都對（AC-CON-24）；看得出控台有沒有人在用（AC-CON-26）', async ({ browser }) => {
  const all = { people: 120, prizes: 5, stations: 2 };
  for (const [name, o, states, texts, next, use] of [
    ['new', { self: 'off' }, 'now todo todo', ['還差 3 件', '還沒彩排', '還沒開始'], '下一步：放進名單', null],
    ['ready', { ...all, console: 'on' }, 'done now todo', ['準備好了', '還沒彩排', '還沒開始'], '下一步：去彩排', '控台使用中'],
    // 彩排的同時，正式的那一台也有人開著：兩個都要說
    ['both', { ...all, rehearsing: true, rehearsed: true, console: 'on', realConsole: 'on' }, 'done now todo', ['準備好了', '彩排中', '還沒開始'], null, '正式和彩排控台都使用中'],
    ['rehearsing', { ...all, rehearsing: true, rehearsed: true, console: 'on', realConsole: 'off' }, 'done now todo', ['準備好了', '彩排中', '還沒開始'], null, '彩排控台使用中'],
    ['rehearsed', { ...all, rehearsed: true, console: 'away' }, 'done done now', ['準備好了', '彩排過了', '還沒開始'], null, null],
    ['open', { ...all, rehearsed: true, status: 'checkin_open', console: 'on' }, 'done done now', ['準備好了', '彩排過了', '進行中'], null, '控台使用中'],
    ['away', { ...all, status: 'checkin_open', console: 'away' }, 'done todo now', ['準備好了', '沒有彩排', '進行中'], null, '主控的電腦沒連著'],
    ['ended', { ...all, rehearsed: true, status: 'ended' }, 'done done done', ['準備好了', '彩排過了', '已結束'], null, null],
  ] as const) {
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
    await open(page, o as Parameters<typeof fakeAdmin>[1]);
    const steps = page.getByTestId('event-steps').locator('li');
    expect((await steps.evaluateAll((l) => l.map((x) => (x as HTMLElement).dataset.state))).join(' '), name).toBe(states);
    for (const [i, t] of texts.entries()) await expect(steps.nth(i), name).toContainText(t);
    await expect(page.getByTestId('next-step'), name).toHaveCount(next ? 1 : 0);
    if (next) await expect(page.getByTestId('next-step')).toHaveText(next);
    await expect(page.getByTestId('console-use'), name).toHaveText(use ? [use] : []);
    if (name === 'rehearsing') await expect(page.getByRole('link', { name: '開啟彩排控台' })).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight), `${name} 不用捲`).toBe(true);
    await shot(page, `steps-${name}`);
    // 圓桌：每一段字的四個角都在圓裡面
    expect(await page.locator('.hub-core').evaluate((core) => { const c = core.getBoundingClientRect(); const R = c.width / 2, x0 = c.left + R, y0 = c.top + c.height / 2; if (Math.abs(c.width - c.height) > 2) return []; return [...core.children].filter((x) => { const range = document.createRange(); range.selectNodeContents(x); const t = range.getBoundingClientRect(); return [[t.left, t.top], [t.right, t.top], [t.left, t.bottom], [t.right, t.bottom]].some(([a, b]) => Math.hypot(a! - x0, b! - y0) > R + 1); }).map((x) => x.textContent); }), `${name} 在圓裡`).toEqual([]);
    // 視窗矮（筆電加上瀏覽器工具列）：可以捲，但桌子不能縮成一團
    for (const height of [700, 660, 620]) {
      await page.setViewportSize({ width: 1366, height });
      expect((await page.getByTestId('overview').boundingBox())!.width, `${name} 高 ${height}`).toBeGreaterThanOrEqual(360);
      // 中間的字和按鈕都在主桌裡面，沒有被切掉
      expect(await page.locator('.hub-core').evaluate((core) => { const c = core.getBoundingClientRect(); return [...core.children].filter((x) => { const r = x.getBoundingClientRect(); return r.top < c.top + 4 || r.bottom > c.bottom - 4 || r.left < c.left || r.right > c.right; }).length; }), `${name} 主桌放得下，高 ${height}`).toBe(0);
    }
    await shot(page, `steps-${name}-low`);
    for (const width of [320, 375]) { await page.setViewportSize({ width, height: 700 }); await expectMobileLayoutOk(page); await shot(page, `steps-${name}-${width}`); }
    if (name === 'ready') { await page.getByTestId('step-rehearse').getByRole('button').click(); await expect(page.getByTestId('rehearsal-panel')).toBeVisible(); }
    await page.close();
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
    [{ people: 120, prizes: 5, stations: 2, rehearsed: true }, '可以開始'],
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
  test(`出場（${width} 寬）：20 頁最長的文字、表單與預覽都排得好；邊打邊看；沒存就離開會先問（AC-ENT-01、02、05）`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page, { ...FULL, intros: 20 });
    await page.getByTestId('nav-show').click();
    await page.getByTestId('seg-intro').click();
    await expect(page.getByTestId('intro-row')).toHaveCount(20);
    await expectMobileLayoutOk(page);
    await expect(page.getByRole('button', { name: '新增出場' })).toHaveCount(0);
    await shot(page, `intro-full-${width}`, true);
    await page.getByTestId('intro-row').first().getByRole('button', { name: /^修改/ }).click();
    const form = page.getByTestId('intro-form');
    await form.getByLabel('名稱').fill('陳大文');
    await expect(form.locator('.pv').getByText('陳大文')).toBeVisible();
    await expectMobileLayoutOk(page);
    await shot(page, `intro-form-${width}`, true);
    let asked = '';
    page.once('dialog', (d) => { asked = d.message(); void d.dismiss(); });
    await page.getByTestId('intro-row').nth(1).getByRole('button', { name: /^修改/ }).click();
    expect(asked).toContain('出場頁');
    await expect(form.getByLabel('名稱')).toHaveValue('陳大文');
    // 審查回歸：沒動過照片就不送照片（別人剛上傳的不會被清掉）；儲存中不能再改，免得打了沒存到
    let sent = '';
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    await page.route(/\/intros\/[0-9a-f-]{36}$/, async (route) => { sent = route.request().postDataBuffer()?.toString() ?? ''; await gate; await route.fulfill({ status: 200, contentType: 'application/json', body: '{"intros":[]}' }); });
    await form.getByRole('button', { name: '儲存' }).click();
    await expect(form.getByLabel('名稱')).toBeDisabled();
    // 審查回歸：存的時候清單也不能動，不然存完會把別頁剛開的表單關掉
    await expect(page.getByTestId('intro-row').nth(1).getByRole('button', { name: /^修改/ })).toBeDisabled();
    release();
    await expect(form).toHaveCount(0);
    expect(sent).toContain('陳大文');
    expect(sent).not.toContain('photo');
  });

  test(`背景音樂（${width} 寬）：每種場景與 20 頁出場都排得好；選了就存；試聽只在這台；手動時收起選單（AC-BGM-02、07）`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page, { ...FULL, intros: 20 });
    await page.getByTestId('nav-show').click();
    await page.getByTestId('seg-music').click();
    const box = page.getByTestId('music-setup');
    await expect(box.getByRole('combobox')).toHaveCount(28);
    await expectMobileLayoutOk(page);
    await shot(page, `music-${width}`, true);
    await expect(box.getByLabel('抽獎', { exact: true })).toHaveValue(RECOMMENDED.draw[0]);
    await box.getByLabel('抽獎', { exact: true }).selectOption({ label: '搶答' });
    await expect(box.getByLabel('抽獎', { exact: true })).toHaveValue('quickfire');
    await box.getByLabel('問答', { exact: true }).selectOption({ label: '不放音樂' });
    await expect(box.getByLabel('問答', { exact: true })).toHaveValue('none');
    // 試聽：一次只有一個在播，再按一次就停
    const listen = box.locator('.listen');
    await listen.nth(0).click();
    await expect(listen.nth(0)).toHaveAttribute('aria-pressed', 'true');
    await listen.nth(5).click();
    await expect(listen.nth(5)).toHaveAttribute('aria-pressed', 'true');
    await expect(listen.nth(0)).toHaveAttribute('aria-pressed', 'false');
    await listen.nth(5).click();
    await expect(box.locator('.listen[aria-pressed="true"]')).toHaveCount(0);
    await box.getByRole('button', { name: '手動換' }).click();
    await expect(box.getByRole('combobox')).toHaveCount(0);
    await expectMobileLayoutOk(page);
    await shot(page, `music-manual-${width}`);
  });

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
      if (key === 'home') {
        await shot(page, `full-home-${width}-all`, true);
        // 審查回歸：名稱兩行、加上對帳提醒，電腦上還是不用捲
        if (width >= 800) expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight), '總覽不用捲').toBeLessThanOrEqual(0);
      }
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
    await page.getByRole('button', { name: '管理' }).click();
    await expect(page.getByTestId('overview')).toHaveAttribute('data-ready', 'yes');
    for (const area of [page.locator('.adm-rail'), page.getByTestId('overview'), page.locator('.adm-head')]) {
      const worst = await worstTextContrast(area);
      expect(worst.ratio, `${theme}：「${worst.text}」`).toBeGreaterThanOrEqual(4.5);
    }
    await shot(page, `theme-${theme}`);
  });
}

test('每一頁有自己的網址：重新整理、上一頁都回到同一頁；回列表後網址也乾淨', async ({ page }) => {
  await open(page, { people: 10, prizes: 2, questions: 2 });
  await expect(page).toHaveURL(new RegExp(`#event:${FAKE_ADMIN_EVENT}$`));
  await openAdmin(page, 'quiz');
  await expect(page).toHaveURL(/:quiz$/);
  await page.reload();
  await expect(page.getByTestId('quiz-panel')).toBeVisible();
  await openAdmin(page, 'roster');
  await page.goBack();
  await expect(page.getByTestId('seg-quiz')).toHaveAttribute('aria-pressed', 'true');
  // 從別頁回到「節目」，還是上次看的問答
  await page.getByTestId('nav-look').click();
  await page.getByTestId('nav-show').click();
  await expect(page.getByTestId('seg-quiz')).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: '← 回活動列表' }).click();
  await expect(page).toHaveURL(/\/app\/$/);
  await page.goBack();
  await expect(page.getByTestId('seg-quiz')).toHaveAttribute('aria-pressed', 'true');
});

for (const width of [320, 375, 1366] as const) {
  test(`活動列表在 ${width} 寬：最近的在前、辦完的另外放；一鍵示範資料直接到彩排控台`, async ({ page }) => {
    await page.setViewportSize({ width, height: 768 });
    await fakeAdmin(page, { ...FULL, others: 12, rehearsing: true, status: 'draft' });
    await page.goto(`${base}/app/`);
    await expect(page.locator('.ev-card').first()).toContainText('還有 5 天');
    await expect(page.locator('.ev-card[data-past]').first()).toContainText('已結束');
    await expectMobileLayoutOk(page);
    await shot(page, `list-${width}`, true);
    await page.getByTestId('demo-event').click();
    await expect(page.getByRole('link', { name: '開啟彩排控台' })).toBeInViewport();
    await expect(page.getByRole('link', { name: '開啟彩排控台' })).toHaveAttribute('href', /99999999/);
    await expectMobileLayoutOk(page);
    await shot(page, `demo-${width}`, true);
  });
}

for (const theme of ['roundtable', 'newspaper', 'broadcast', 'ticket'] as const) {
  test(`頂列「${theme}」：選單和它的名稱在同一行，同一行的東西上下對齊`, async ({ page }) => {
    await fakeAdmin(page, { long: true, staff: true });
    for (const width of [320, 375, 768, 1024, 1366]) {
      await page.setViewportSize({ width, height: 768 });
      await page.goto(`${base}/app/`);
      await expect(page.getByTestId('platform-link')).toBeVisible();
      await page.getByTestId('admin-theme').selectOption(theme);
      await expectMobileLayoutOk(page);
      const r = await page.evaluate(() => {
        const mid = (b: DOMRect) => b.top + b.height / 2;
        // 名稱是純文字，用選取範圍量它真正的位置
        const label = (el: Element) => { const range = document.createRange(); range.selectNodeContents(el.firstChild!); return Math.abs(mid(range.getBoundingClientRect()) - mid(el.querySelector('select')!.getBoundingClientRect())); };
        const top = document.querySelector('[data-testid="admin-top"]')!;
        const items = [...top.querySelectorAll('select, .help-btn, .muted, a, button:not(.help-btn)')].map((e) => mid(e.getBoundingClientRect()));
        return { labels: [...document.querySelectorAll('main label')].filter((l) => l.querySelector('select')).map(label), spread: Math.max(...items) - Math.min(...items) };
      });
      expect(r.labels, `${width} 寬：外觀、組織兩個選單`).toHaveLength(2);
      expect(Math.max(...r.labels), `${width} 寬：名稱和選單差了幾像素`).toBeLessThanOrEqual(3);
      if (width >= 1024) expect(r.spread, `${width} 寬：頂列右邊的東西差了幾像素`).toBeLessThanOrEqual(3);
      expect((await worstTextContrast(page.getByTestId('admin-top'))).ratio, `${width} 寬：頂列的字看得清楚`).toBeGreaterThanOrEqual(4.5);
      await shot(page, `top-${theme}-${width}`);
    }
  });
}

const DEMO: FakeAdminOptions = { name: '尾牙test', demo: true, people: 18, prizes: 3, questions: 3, rehearsing: true };
for (const width of [320, 375, 768, 1366]) {
  test(`尾牙test 的「跑一場」（${width} 寬）：第一步不用捲就看得到，QR 掃得到，重新開始要先確認`, async ({ page }) => {
    await page.setViewportSize({ width, height: width < 700 ? 740 : 768 });
    const o = { ...DEMO };
    const fake = await open(page, o);
    const run = page.getByTestId('demo-run');
    const waiting = run.getByRole('list', { name: '還沒報到的人' }).getByRole('listitem');
    await expect(run.getByRole('link', { name: '開啟彩排控台' })).toBeInViewport({ ratio: 1 });
    await expect(run.getByTestId('demo-count')).toHaveText('已報到 12／18 人');
    await expect(run.getByTestId('demo-link')).toHaveAttribute('href', /\/a\/TEST2345\?/);
    expect((await run.getByTestId('demo-link').locator('svg').boundingBox())!.width).toBeGreaterThanOrEqual(130);
    await expect(waiting).toHaveCount(6);
    await expectMobileLayoutOk(page);
    // 總覽的圓桌不和它擠在同一頁
    await expect(page.getByTestId('overview')).toHaveCount(0);
    await shot(page, `demo-${width}`, true);
    // 有人用手機報到了：不用重新整理，那一位就從清單拿掉
    o.arrived = 13;
    await expect(waiting).toHaveCount(5);
    await expect(run.getByText('D013')).toHaveCount(0);
    await run.getByRole('button', { name: '重新開始…' }).click();
    await expect(run.getByRole('button', { name: '先不要' })).toBeFocused();
    await expectMobileLayoutOk(page);
    await shot(page, `demo-restart-${width}`, true);
    await run.getByRole('button', { name: '確定重新開始' }).click();
    await expect(run.getByText('重新開始了')).toBeVisible();
    await expect(run.getByTestId('demo-link')).toHaveAttribute('href', /\/a\/TEST2346\?/);
    await expect(waiting).toHaveCount(6);
    expect(fake.asked).toContain('/demo/restart');
    if (width === 1366) expect(await axeProblems(page)).toEqual([]);
  });
}

test('「跑一場」：彩排結束後剩「開始」；讀不到會說並可以再試；都報到了、自己取名「尾牙test」的活動', async ({ browser }) => {
  const at = async (o: FakeAdminOptions) => { const ctx = await browser.newContext({ viewport: { width: 375, height: 740 } }); const page = await ctx.newPage(); await open(page, o); return page; };
  const off = await at({ ...DEMO, rehearsing: false });
  await off.getByTestId('demo-run').getByRole('button', { name: '開始' }).click();
  await expect(off.getByTestId('demo-count')).toBeVisible();
  const o: FakeAdminOptions = { ...DEMO, demo: 'broken' };
  const broken = await at(o);
  await expect(broken.getByTestId('demo-run').getByRole('alert')).toHaveText('現在連不上，請再試一次。');
  o.demo = true;
  await broken.getByTestId('demo-run').getByRole('button', { name: '再試一次' }).click();
  await expect(broken.getByTestId('demo-count')).toBeVisible();
  await expect(broken.getByTestId('demo-run').getByRole('alert')).toHaveCount(0);
  const all = await at({ ...DEMO, arrived: 18 });
  await expect(all.getByTestId('demo-run')).toContainText('大家都報到了');
  // 審查回歸：看伺服器的標記，不看名稱
  const mine = await at({ name: '尾牙test', people: 18, rehearsing: true });
  await expect(mine.getByTestId('demo-run')).toHaveCount(0);
  for (const p of [off, broken, all, mine]) await p.context().close();
});

test('沒有活動時：示範資料的按鈕看得到，連不上時說得出原因', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await fakeAdmin(page, { empty: true });
  await page.goto(`${base}/app/`);
  await expect(page.getByText('還沒有活動。')).toBeVisible();
  await expect(page.getByTestId('demo-event')).toBeInViewport();
  await shot(page, 'list-empty');
  await page.route('**/api/events/demo', async (r) => { await new Promise((ok) => setTimeout(ok, 700)); await r.fulfill({ status: 503, json: { error: '系統忙碌中，請稍後再試。' } }); });
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
  await page.getByTestId('demo-event').click();
  // 還在等的時候標在按的那一顆，失敗了也會拿掉
  await expect(page.getByTestId('demo-event')).toHaveAttribute('aria-busy', 'true');
  await expect(page.getByRole('alert')).toContainText('系統忙碌中');
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
});

for (const slow of ['slowReconcile', 'slowCheckin'] as const) test(`審查回歸：${slow === 'slowReconcile' ? '上面的卡片' : '要去的那一塊'}晚一點才長出來，捲到的那一塊還在畫面裡；使用者自己捲就放手`, async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await open(page, { people: 120, prizes: 5, stations: 4, open: 6, [slow]: 700 });
  await page.getByTestId('seat-checkin').click();
  await expect(page.getByTestId('self-options')).toBeVisible();
  await expect(page.getByTestId('reconcile-panel')).toBeVisible();
  await page.waitForTimeout(400);
  await expect(page.getByTestId('self-options').getByRole('heading')).toBeInViewport();
  expect(await page.getByTestId('self-options').evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await page.mouse.move(700, 400);
  await page.mouse.wheel(0, -5000);
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => scrollY)).toBe(0);
});

test('雲端回歸：捲到那一塊之後，使用者拖捲軸（沒有滾輪事件）離開，不會被拉回去', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await open(page, { people: 120, prizes: 5, stations: 4, open: 6 });
  await page.getByTestId('seat-checkin').click();
  await expect(page.getByTestId('self-options').getByRole('heading')).toBeInViewport();
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(200);
  // 還在看著那一塊的時候就捲走
  await page.evaluate(() => window.scrollTo(0, 0));
  for (let i = 0; i < 8; i++) { await page.waitForTimeout(100); expect(await page.evaluate(() => scrollY)).toBe(0); }
});

test('沒存就離開會先問：關分頁、重新整理、回活動列表、按上一頁；存好或沒改過就不問', async ({ page }) => {
  await open(page, { ...FULL, questions: 3, status: 'draft', open: 0 });
  /** 每一次詢問：種類與說的話。answer 是要按確定還是取消 */
  const asked: string[] = [];
  let answer = false;
  page.on('dialog', (d) => { asked.push(d.type() === 'beforeunload' ? 'unload' : d.message()); void (answer ? d.accept() : d.dismiss()); });
  const back = page.getByRole('button', { name: '← 回活動列表' });

  // 打開表單但什麼都沒改：不問
  await openAdmin(page, 'prizes');
  await page.getByRole('button', { name: '新增獎項', exact: true }).click();
  await back.click();
  await expect(page.getByRole('heading', { name: '我的活動' })).toBeVisible();
  expect(asked).toEqual([]);

  // 題目改了沒存
  await page.getByRole('button', { name: '管理' }).click();
  await openAdmin(page, 'quiz');
  await page.getByRole('button', { name: /^編輯題目/ }).click();
  const text = page.getByLabel('第 2 題的題目');
  await text.fill('改到一半的題目');
  await page.close({ runBeforeUnload: true });
  await expect.poll(() => asked).toEqual(['unload']);
  await expect(text).toHaveValue('改到一半的題目');
  // 在活動裡換頁不用問，回來還在；獎項也改到一半，問的時候兩個都說
  await openAdmin(page, 'prizes');
  await page.getByRole('button', { name: '新增獎項', exact: true }).click();
  await page.getByLabel('獎項名稱').fill('沒存的獎');
  expect(asked).toHaveLength(1);
  await back.click();
  expect(asked[1]).toMatch(/「問答題庫」「獎項」還沒儲存/);
  await expect(page.getByLabel('獎項名稱')).toHaveValue('沒存的獎');
  // 一路按上一頁：到要離開活動的那一次才問；不離開的話網址也放回來
  for (let i = 0; i < 8 && asked.length < 3; i += 1) { await page.evaluate(() => history.back()); await page.waitForTimeout(150); }
  expect(asked[2]).toMatch(/還沒儲存/);
  await expect(page.getByTestId('nav-home')).toBeVisible();
  expect(new URL(page.url()).hash).not.toBe('');
  // 取消獎項、放棄題目之後就不問了
  await openAdmin(page, 'prizes');
  await page.getByTestId('prizes-panel').getByRole('button', { name: '取消' }).click();
  await openAdmin(page, 'quiz');
  await expect(text).toHaveValue('改到一半的題目');
  // 按鈕消失的同一刻就不該再問：晚一步的話，馬上重新整理會被攔下來
  await page.evaluate(() => new MutationObserver((_, o) => {
    if ([...document.querySelectorAll('button')].some((b) => b.textContent === '放棄修改')) return;
    o.disconnect();
    document.body.dataset.asks = String(!window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  }).observe(document.body, { childList: true, subtree: true }));
  await page.getByRole('button', { name: '放棄修改' }).click();
  await expect(page.getByRole('button', { name: '放棄修改' })).toBeHidden(); // 重讀完才算放棄
  await expect(page.locator('body')).toHaveAttribute('data-asks', 'false');
  asked.length = 0;
  await page.reload();
  await expect(page.getByTestId('nav-home')).toBeVisible();
  expect(asked).toEqual([]);

  // 名單在表格裡改過、還沒匯入
  await openAdmin(page, 'roster');
  await page.getByLabel('選擇名單檔案').setInputFiles(csvFile('名單.csv', [['姓名', '員工編號'], ['', 'E1'], ['王小明', 'E2']]));
  await page.getByLabel('第 2 列姓名').fill('林小美');
  answer = true;
  await back.click();
  expect(asked).toEqual([expect.stringMatching(/「匯入名單」還沒儲存/)]);
  await expect(page.getByRole('heading', { name: '我的活動' })).toBeVisible();
});

test('審查回歸：太長還不能存的字、改過欄位對應、接受邀請、改別的獎項，也都會先問；勾掉再勾回來不算改過', async ({ page }) => {
  await open(page, { ...FULL, status: 'draft', open: 0, invited: true, only: ['employee', 'family'] });
  const asked: string[] = [];
  page.on('dialog', (d) => { asked.push(d.message()); void d.dismiss(); });
  const back = page.getByRole('button', { name: '← 回活動列表' });

  // 獎項：勾掉再勾回來和原本一樣，換去改別的獎項不問；真的改過才問
  await openAdmin(page, 'prizes');
  const panel = page.getByTestId('prizes-panel');
  const edits = panel.getByRole('button', { name: /^修改/ });
  await edits.nth(0).click();
  const name = panel.getByLabel('獎項名稱');
  const first = await name.inputValue();
  const kind = panel.getByLabel('員工', { exact: true });
  await kind.click();
  await kind.click();
  await edits.nth(1).click();
  await expect(name).not.toHaveValue(first);
  expect(asked).toEqual([]);
  await name.fill('改到一半的獎');
  await edits.nth(0).click();
  await panel.getByRole('button', { name: /^刪除/ }).nth(2).click();
  expect(asked).toEqual(Array(2).fill('「獎項」還沒儲存，改到一半的會不見。確定要放棄嗎？'));
  await expect(name).toHaveValue('改到一半的獎');
  // 接受邀請會換到別的組織，活動跟著關掉
  await page.getByTestId('pending-invite').getByRole('button', { name: '接受' }).click();
  expect(asked[2]).toMatch(/「獎項」還沒儲存，離開後就不見了/);
  await expect(name).toHaveValue('改到一半的獎');
  await panel.getByRole('button', { name: '取消' }).click();

  // 領獎說明貼太長，還不能存
  await openAdmin(page, 'look');
  await page.getByRole('button', { name: '規則與領獎' }).click();
  await page.getByTestId('claim-editor').getByRole('textbox').fill('很長的領獎說明'.repeat(60));
  asked.length = 0;
  await back.click();
  expect(asked).toEqual([expect.stringMatching(/「領獎說明」還沒儲存/)]);
  await page.getByTestId('claim-editor').getByRole('textbox').fill('');

  // 名單只改了「這一欄是什麼」
  await openAdmin(page, 'roster');
  await page.getByLabel('選擇名單檔案').setInputFiles(csvFile('名單.csv', [['姓名', '員工編號'], ['林小美', 'E1'], ['王小明', 'E2']]));
  await page.getByLabel('B 欄是什麼').selectOption({ label: '不匯入' });
  asked.length = 0;
  await back.click();
  expect(asked).toEqual([expect.stringMatching(/「匯入名單」還沒儲存/)]);

  // 修改活動填到一半，再按一次「修改活動」或「複製活動」
  await openAdmin(page, 'settings');
  await page.getByRole('button', { name: '修改活動' }).click();
  await page.getByLabel('修改活動的名稱').fill('改到一半的名稱');
  asked.length = 0;
  await page.getByRole('button', { name: '複製活動' }).click();
  expect(asked).toEqual(['「修改活動」還沒儲存，改到一半的會不見。確定要放棄嗎？']);
  await expect(page.getByLabel('修改活動的名稱')).toHaveValue('改到一半的名稱');
});

test('審查回歸：修改活動填到一半，換頁再回來還在', async ({ page }) => {
  await open(page);
  await openAdmin(page, 'settings');
  await page.getByRole('button', { name: '修改活動' }).click();
  await page.getByTestId('event-settings').getByLabel('修改活動的名稱').fill('改到一半的名稱');
  await openAdmin(page, 'roster');
  await openAdmin(page, 'settings');
  await expect(page.getByTestId('event-settings').getByLabel('修改活動的名稱')).toHaveValue('改到一半的名稱');
});

test('審查回歸：結束後不催準備；個資刪掉後不說「0 人到場」；頁首的狀態跟著伺服器', async ({ browser }) => {
  const at = async (o: FakeAdminOptions) => { const page = await browser.newPage({ viewport: { width: 1366, height: 768 } }); await open(page, o); return page; };
  let page = await at({ people: 120, prizes: 5, status: 'ended' });
  await expect(page.getByTestId('overview')).toContainText('96 人到場');
  await expect(page.locator('.hub-seat:not([data-state="done"])')).toHaveCount(0);
  await page.getByTestId('seat-roster').click();
  await expect(page.getByTestId('roster-list')).toBeInViewport();
  await page.close();

  page = await at({ people: 0, prizes: 5, status: 'readonly', purged: true, open: 2 });
  await expect(page.getByTestId('overview-core')).toHaveText('已結束');
  await expect(page.getByTestId('overview')).not.toContainText('人到場');
  await expect(page.getByTestId('seat-roster')).toHaveCount(0);
  await expect(page.getByTestId('overview-reconcile')).toHaveCount(0);
  await page.close();

  page = await at({ people: 10, status: 'checkin_open', staleStatus: 'draft' });
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');
  await page.close();

  // 彩排用的分身沒有自己的設定：不放一頁空白的
  page = await at({ people: 10, clone: true });
  await expect(page.getByTestId('nav-settings')).toHaveCount(0);
  await expect(page.getByTestId('rehearsal-banner')).toContainText('ABCD2345');
  await page.close();
});

const HEAD = ['員工編號', '姓名', '部門', '桌次', '身分類別', '抽獎資格', '到職日', '葷素', '標籤', '備註', '驗證碼'];
for (const width of [320, 375, 1366] as const) {
  test(`名單檔攤成表格（${width} 寬）：紅框直接改，改好也不會消失；驗證碼不顯示`, async ({ page }) => {
    await page.setViewportSize({ width, height: 768 });
    await open(page, { ...FULL, people: 30 });
    await openAdmin(page, 'roster');
    await shot(page, `import-pick-${width}`);
    const rows = Array.from({ length: 40 }, (_, i) => [`E${i}`, i % 9 ? `歐陽菲菲菲菲・Alexandria Montgomery ${i}` : '', '亞太區企業客戶暨策略夥伴發展事業群第二處', `${i}`, i % 7 ? '員工' : '董事', '', '', '素', '', '備註', i === 3 ? 'SECRET77' : '']);
    await page.getByLabel('選擇名單檔案').setInputFiles(csvFile('名單.csv', [HEAD, ...rows]));
    const problems = page.getByTestId('row-problems');
    await expect(problems).toContainText('有 11 個問題');
    await expect(page.getByRole('button', { name: '上傳並預覽' })).toBeDisabled();
    await expectMobileLayoutOk(page);
    await problems.scrollIntoViewIfNeeded();
    await shot(page, `import-bad-${width}`);
    expect(await axeProblems(page)).toEqual([]);
    // 點錯誤說明就跳到那一格
    await page.getByRole('button', { name: '第 2 列：身分類別' }).click();
    await expect(page.getByLabel('第 2 列身分類別')).toBeFocused();
    await expect(page.getByLabel('第 2 列身分類別')).toBeInViewport();
    await shot(page, `import-jump-${width}`);
    // 一個字一個字打：第一個字就修好了，但這一格要留著讓人打完
    await page.getByLabel('第 2 列姓名').pressSequentially('王小明');
    await expect(page.getByLabel('第 2 列姓名')).toHaveValue('王小明');
    await expect(page.getByLabel('第 2 列姓名')).toBeFocused();
    for (const line of [11, 20, 29, 38]) await page.getByLabel(`第 ${line} 列姓名`).fill(`補上 ${line}`);
    for (const line of [2, 9, 16, 23, 30]) await page.getByLabel(`第 ${line} 列身分類別`).fill('員工');
    await page.getByRole('button', { name: '第 37 列不要匯入' }).click();
    await expect(page.getByText('都改好了。')).toBeVisible();
    await expect(page.getByText('共 39 人')).toBeVisible();
    await expect(page.getByRole('button', { name: '上傳並預覽' })).toBeEnabled();
    // 換成別的意思或不匯入，驗證碼都不會顯示成看得到的字
    await page.getByLabel('K 欄是什麼').selectOption('');
    await expect(page.locator('.sheet-edit')).toBeVisible();
    expect(await page.locator('.sheet-edit').innerText()).not.toContain('SECRET77');
    await expectMobileLayoutOk(page);
  });

  test(`審查回歸：名單重複時兩列都改得到、上傳後分不出是誰的列回來看得到、第二欄驗證碼也不顯示（${width} 寬）`, async ({ page }) => {
    await page.setViewportSize({ width, height: 768 });
    await open(page, { ...FULL, people: 30 });
    await openAdmin(page, 'roster');
    const people = Array.from({ length: 30 }, (_, i) => [i === 24 ? 'E3' : `E${i}`, `人${i}`, `CODE${i}00`, `OLDPIN${i}`]);
    await page.getByLabel('選擇名單檔案').setInputFiles(csvFile('名單.csv', [['員工編號', '姓名', '驗證碼', '報到驗證碼（舊）', ...Array<string>(400).fill('')], ...people]));
    const sheet = page.locator('.sheet-edit');
    // 尾端 400 個空白欄不畫出來
    await expect(sheet.locator('thead select')).toHaveCount(4);
    expect(await sheet.innerText()).not.toMatch(/OLDPIN|CODE/);
    // 第二欄驗證碼當成備註：擋下，也還是看不到內容
    await page.getByLabel('D 欄是什麼').selectOption('note');
    await expect(page.getByTestId('verify-conflict')).toContainText('不能當成「備註」');
    await expect(page.getByRole('button', { name: '上傳並預覽' })).toBeDisabled();
    expect(await sheet.innerText()).not.toMatch(/OLDPIN|CODE/);
    await page.getByLabel('D 欄是什麼').selectOption('');
    // 第 26 列和第 5 列重複：打錯的可能是第 5 列，兩列都在
    await expect(sheet).toContainText('員工編號 E3 和第 5 列重複');
    await page.getByLabel('第 5 列員工編號').fill('E300');
    await expect(page.getByText('都改好了。')).toBeVisible();
    // 改過的列清成空白：說出來，不會悄悄少一個人
    await page.getByLabel('第 5 列姓名').fill('');
    for (const label of ['員工編號', '驗證碼']) await page.getByLabel(`第 5 列${label}`).fill('');
    await expect(page.getByLabel('第 5 列姓名')).toHaveValue('');
    await page.getByLabel('第 5 列員工編號').fill('E300');
    await expect(sheet).toContainText('第 5 列：沒有姓名');
    await page.getByLabel('第 5 列姓名').fill('人3');
    await page.getByRole('button', { name: '上傳並預覽' }).click();
    await page.getByRole('button', { name: '回表格改' }).click();
    await expect(page.getByTestId('flagged-rows')).toContainText('第 7 列');
    await expect(page.getByLabel('第 7 列姓名')).toHaveValue('人5');
    await expectMobileLayoutOk(page);
    await page.getByTestId('flagged-rows').scrollIntoViewIfNeeded();
    await shot(page, `import-flag-${width}`);
    expect(await axeProblems(page)).toEqual([]);
  });
}

for (const width of [320, 375, 1366] as const) {
  test(`獎項邊改邊看（${width} 寬）：試轉、符合人數跟著勾選變、拖拉換順序`, async ({ page }) => {
    await page.setViewportSize({ width, height: 768 });
    const fake = await open(page, { ...FULL, people: 30, prizes: 4 });
    await openAdmin(page, 'prizes');
    const rows = page.getByTestId('prize-row');
    const names = () => rows.evaluateAll((els) => els.slice().sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top).map((el) => (el as HTMLElement).dataset.id));
    await expect.poll(names).toEqual(['p0', 'p1', 'p2', 'p3']);
    // 把第一個拖到第二個下面：放開才存，存完順序不變
    await rows.first().scrollIntoViewIfNeeded();
    const grip = (await rows.nth(0).getByTestId('grip').boundingBox())!;
    const second = (await rows.nth(1).boundingBox())!;
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + 10, second.y + second.height / 2 + 12, { steps: 8 });
    await expect.poll(names).toEqual(['p1', 'p0', 'p2', 'p3']);
    expect(fake.asked).not.toContain('/prizes/order');
    await page.mouse.up();
    await expect.poll(() => fake.asked.filter((x) => x === '/prizes/order').length).toBe(1);
    expect(await names()).toEqual(['p1', 'p0', 'p2', 'p3']);
    // 按 Esc 就不換
    const again = (await rows.nth(0).getByTestId('grip').boundingBox())!;
    await page.mouse.move(again.x + 20, again.y + 20);
    await page.mouse.down();
    await page.mouse.move(again.x + 20, again.y + 420, { steps: 6 });
    await page.keyboard.press('Escape');
    await page.mouse.up();
    expect(await names()).toEqual(['p1', 'p0', 'p2', 'p3']);
    await shot(page, `prizes-${width}`);

    await page.getByRole('button', { name: '新增獎項' }).click();
    const form = page.getByTestId('prize-form');
    const preview = form.getByTestId('prize-preview');
    await form.getByLabel('獎項名稱').fill('頭獎 雙人來回機票');
    await expect(preview).toContainText('頭獎 雙人來回機票');
    await form.getByLabel('數量').fill('10');
    await form.getByLabel('每次抽幾位').fill('5');
    await expect(form.getByTestId('draft-eligible')).toContainText('30 人');
    await form.getByLabel('業務部').check();
    await expect(form.getByTestId('draft-eligible')).toContainText('2 人');
    await expect(form.getByTestId('draft-eligible')).toContainText('比這一輪要抽的 5 位少');
    await expectMobileLayoutOk(page);
    await shot(page, `prize-form-${width}`);
    await form.getByLabel('舞台動畫').selectOption('cards');
    await preview.scrollIntoViewIfNeeded();
    await preview.getByRole('button', { name: '試轉一次' }).click();
    await expect(preview).toHaveAttribute('data-phase', 'revealed', { timeout: 6000 });
    await expect(preview.locator('.reel, .flip-wall li, .draw-grid > *').first()).toBeVisible();
    await page.waitForTimeout(1500);
    await shot(page, `prize-spin-${width}`);
    expect(await axeProblems(page)).toEqual([]);
    // 試轉不送任何抽獎的要求
    expect(fake.asked.filter((x) => /draw|start|reveal/.test(x))).toEqual([]);
  });

  test(`題目邊打邊看（${width} 寬）：大螢幕與手機跟著變、拖拉換順序`, async ({ page }) => {
    await page.setViewportSize({ width, height: 768 });
    await open(page, { ...FULL, questions: 3 });
    await openAdmin(page, 'quiz');
    await page.getByRole('button', { name: /^編輯題目/ }).click();
    const editor = page.getByTestId('quiz-editor');
    if (width < 1100) await editor.getByRole('button', { name: '看畫面：第 2 題' }).click();
    await editor.getByLabel('第 2 題的題目').fill('公司的吉祥物是哪一種動物？');
    await editor.getByLabel('第 2 題的選項 A').fill('會飛的長頸鹿，從創業第一年就陪著大家到現在');
    const preview = editor.getByTestId('question-preview').filter({ visible: true });
    await expect(preview).toHaveCount(1);
    await expect(preview).toHaveAttribute('data-idx', '1');
    await expect(preview.getByTestId('stage-quiz-text')).toHaveText('公司的吉祥物是哪一種動物？');
    await expect(preview.locator('.pv-phone')).toContainText('會飛的長頸鹿');
    // 手機預覽是整支等比縮小，不是把字擠成直排；也沒有超出它的欄位
    const phone = await preview.locator('.pv-phone').evaluate((el) => ({ q: el.querySelector('.pad-q > span')!.getBoundingClientRect(), box: el.getBoundingClientRect(), room: el.parentElement!.getBoundingClientRect() }));
    expect(phone.q.width).toBeGreaterThan(phone.q.height * 2);
    expect(phone.box.right).toBeLessThanOrEqual(phone.room.right + 0.5);
    expect(phone.box.left).toBeGreaterThanOrEqual(phone.room.left - 0.5);
    await expectMobileLayoutOk(page);
    await preview.scrollIntoViewIfNeeded();
    await shot(page, `quiz-edit-${width}`);
    // 停在同一個秒數，不倒數
    const left = await preview.getByTestId('stage-quiz-left').textContent();
    await page.waitForTimeout(1300);
    await expect(preview.getByTestId('stage-quiz-left')).toHaveText(left!);
    await preview.getByRole('button', { name: '公布答案' }).click();
    await expect(preview.getByTestId('stage-quiz-right')).toBeVisible();
    await shot(page, `quiz-reveal-${width}`);
    expect(await axeProblems(page)).toEqual([]);
    // 題目卡比畫面高：把最後一題拖到畫面上緣停住，會自己往上捲，一路拖到第一題
    const order = () => editor.getByTestId('question-row').evaluateAll((els) => els.slice().sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top).map((el) => el.querySelector('input')!.value));
    const before = await order();
    const last = editor.getByTestId('question-row').nth(2).getByTestId('grip');
    await last.scrollIntoViewIfNeeded();
    const grip = (await last.boundingBox())!;
    await page.mouse.move(grip.x + 20, grip.y + 20);
    await page.mouse.down();
    await page.mouse.move(grip.x + 20, 40, { steps: 6 });
    await expect.poll(order, { timeout: 8000 }).toEqual([before[2], before[0], before[1]]);
    await page.mouse.up();
    expect(await order()).toEqual([before[2], before[0], before[1]]);
  });
}

test('活動列表沒有無障礙問題', async ({ page }) => {
  await fakeAdmin(page, { ...FULL, others: 5 });
  await page.goto(`${base}/app/`);
  await expect(page.locator('.ev-card').first()).toBeVisible();
  expect(await axeProblems(page)).toEqual([]);
});

test('每一頁都沒有無障礙問題；只用鍵盤也換得了頁', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await open(page, FULL);
  for (const tab of ['home', 'roster', 'prizes', 'quiz', 'look', 'live', 'settings'] as const) {
    await openAdmin(page, tab);
    await page.waitForLoadState('networkidle');
    expect(await axeProblems(page), tab).toEqual([]);
  }
  await page.getByTestId('nav-home').focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('nav-roster')).toHaveAttribute('aria-current', 'page');
});

test('審查回歸：拖拉只跟著按下去的那根手指；按著不動不會捲；存不了就放回去；按上一頁就取消', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 700 });
  const fake = await open(page, { ...FULL, people: 30, prizes: 4 });
  await openAdmin(page, 'prizes');
  const rows = page.getByTestId('prize-row');
  const names = () => rows.evaluateAll((els) => els.slice().sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top).map((el) => (el as HTMLElement).dataset.id));
  const saved = () => fake.asked.filter((x) => x === '/prizes/order').length;
  const fire = (type: string, pointerId: number, y: number) => page.evaluate(([t, id, cy]) => { window.dispatchEvent(new PointerEvent(t as string, { pointerId: id as number, clientX: 40, clientY: cy as number })); }, [type, pointerId, y] as const);
  const grab = async (i: number) => {
    const box = (await rows.nth(i).getByTestId('grip').boundingBox())!;
    await rows.nth(i).getByTestId('grip').dispatchEvent('pointerdown', { pointerId: 7, button: 0, clientX: box.x + 10, clientY: box.y + 10, bubbles: true });
    return box.y + 10;
  };
  await rows.first().scrollIntoViewIfNeeded();
  let y = await grab(0);
  // 另一根手指移到最下面、放開：不影響
  await fire('pointermove', 9, 690); await fire('pointerup', 9, 690);
  expect(await names()).toEqual(['p0', 'p1', 'p2', 'p3']);
  expect(saved()).toBe(0);
  // 自己的手指放開：沒動過就不存
  await fire('pointerup', 7, y);
  await expect(page.locator('[data-dragging]')).toHaveCount(0);
  expect(saved()).toBe(0);

  // 把手靠近畫面下緣，按著不動：畫面不自己捲
  await page.evaluate(() => { const g = document.querySelectorAll('[data-testid="prize-row"] [data-testid="grip"]')[1]!; scrollBy(0, g.getBoundingClientRect().top - (innerHeight - 40)); });
  y = await grab(1);
  const at = await page.evaluate(() => scrollY);
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => scrollY)).toBe(at);
  await fire('pointerup', 7, y);
  expect(saved()).toBe(0);

  // 存不了：說出來，順序放回原本的
  await page.route('**/prizes/order', (r) => r.fulfill({ status: 503, json: { error: '系統忙碌中，請稍後再試。' } }));
  await rows.first().scrollIntoViewIfNeeded();
  y = await grab(0);
  await fire('pointermove', 7, y + 10); await fire('pointermove', 7, (await rows.nth(1).boundingBox())!.y + (await rows.nth(1).boundingBox())!.height);
  await expect.poll(names).not.toEqual(['p0', 'p1', 'p2', 'p3']);
  await fire('pointerup', 7, y + 200);
  await expect(page.getByTestId('prizes-panel').getByRole('alert')).toContainText('系統忙碌中');
  await expect.poll(names).toEqual(['p0', 'p1', 'p2', 'p3']);

  // 拖到一半按上一頁：不存
  let sent = 0;
  await page.unroute('**/prizes/order');
  await page.route('**/prizes/order', (r) => { sent += 1; return r.fallback(); });
  y = await grab(0);
  await fire('pointermove', 7, y + 300);
  await page.goBack();
  await fire('pointermove', 7, y + 320); await fire('pointerup', 7, y + 320);
  await page.waitForTimeout(100);
  expect(sent).toBe(0);
});

test('審查回歸：改了條件，舊的符合人數馬上收掉；算不出來會說，並自己再試', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await open(page, { ...FULL, people: 30, prizes: 2, slowEligible: 700 });
  await openAdmin(page, 'prizes');
  await page.getByRole('button', { name: '新增獎項' }).click();
  const pool = page.getByTestId('draft-eligible');
  const stage = page.getByTestId('prize-preview');
  // 還不知道有幾個人：預覽寫「—」，不寫 0 人
  await expect(stage).toContainText('符合資格 — 人');
  await expect(pool).toContainText('30 人');
  await expect(stage).toContainText('符合資格 30 人');
  await page.locator('.prize-options').first().getByRole('checkbox').first().click();
  await expect(pool).toContainText('計算中', { timeout: 500 });
  await expect(pool).toContainText('2 人');
  let down = true;
  await page.route('**/prizes/eligible', (r) => (down ? r.fulfill({ status: 503, json: { error: '系統忙碌中，請稍後再試。' } }) : r.fallback()));
  await page.locator('.prize-options').first().getByRole('checkbox').nth(1).click();
  await expect(pool).toContainText('暫時算不出來');
  down = false;
  await expect(pool).toContainText('2 人', { timeout: 10_000 });
});

test('打開活動的網址：身分還在讀時，不先閃一下活動列表的頂列', async ({ page }) => {
  await fakeAdmin(page, FULL);
  await page.route('**/api/me?*', async (r) => { await new Promise((ok) => setTimeout(ok, 600)); await r.fallback(); });
  await page.goto(`${base}/app/#event:${FAKE_ADMIN_EVENT}:prizes`);
  await expect(page.getByText('載入中…')).toBeVisible();
  await page.waitForTimeout(200);
  await expect(page.getByTestId('admin-top')).toHaveCount(0);
  await expect(page.getByTestId('prizes-panel')).toBeVisible();
});

test('審查回歸：沒登入時點活動連結，用登入信的連結登入後，回到那一頁', async ({ page }) => {
  await fakeAdmin(page, FULL);
  const hash = `#event:${FAKE_ADMIN_EVENT}:prizes`;
  await page.addInitScript((h) => { if (!sessionStorage.getItem('once')) { sessionStorage.setItem('once', '1'); localStorage.setItem('fafa.after-login', JSON.stringify({ hash: h, at: Date.now() })); } }, hash);
  await page.goto(`${base}/app/`);
  await expect(page.getByTestId('prizes-panel')).toBeVisible();
  expect(new URL(page.url()).hash).toBe(hash);
  // 只用一次：之後自己打開後台，照常在活動列表
  await page.goto(`${base}/`); await page.goto(`${base}/app/`);
  await expect(page.getByRole('button', { name: '管理' })).toBeVisible();
});

for (const width of [320, 375, 1366] as const) {
  test(`外觀（${width} 寬）：一個大預覽，點哪一塊就跳到改它的欄位；還沒存的也看得到`, async ({ page }) => {
    await page.setViewportSize({ width, height: 768 });
    await open(page, { ...FULL, people: 30, prizes: 3 });
    await openAdmin(page, 'look');
    const stage = page.getByTestId('preview-stage');
    const check = async (name: string) => {
      await expectMobileLayoutOk(page);
      // 手機預覽裡的字沒有被擠成直排
      const thin = await page.getByTestId('look-preview').evaluate((el) => Array.from(el.querySelectorAll('.look-phone p, .look-phone span')).filter((x) => {
        const b = x.getBoundingClientRect();
        return (x.textContent ?? '').trim().length > 3 && b.width > 0 && b.height > b.width * 2;
      }).map((x) => x.textContent));
      expect(thin, name).toEqual([]);
      const f = (await stage.boundingBox())!;
      expect(Math.abs(f.width / f.height - 16 / 9), `${name}：大螢幕是 16:9`).toBeLessThan(0.02);
      expect((await worstTextContrast(stage)).ratio, name).toBeGreaterThanOrEqual(4.5);
      await page.getByTestId('look-editor').scrollIntoViewIfNeeded();
      await shot(page, `look-${name}-${width}`);
      expect(await axeProblems(page), name).toEqual([]);
    };
    await check('main');
    // 桌次的底色和盤子同色：四個角都要在圓裡，不然會露出一塊方的
    const out = await page.getByTestId('preview-phone').evaluate((el) => {
      const plate = el.querySelector('.pass-b')!, t = el.querySelector('.pass-table')!;
      const p = plate.getBoundingClientRect(), b = t.getBoundingClientRect();
      const k = p.width / (plate as HTMLElement).offsetWidth;
      return Math.max(...[[b.left, b.top], [b.right, b.top], [b.left, b.bottom], [b.right, b.bottom]].map(([x, y]) => Math.hypot(x! - p.left - p.width / 2, y! - p.top - p.height / 2))) - (p.width / 2 - 25 * k);
    });
    expect(out, '桌次的角落超出盤子').toBeLessThanOrEqual(0);
    await stage.getByTestId('preview-panel').locator('.stage-title').click();
    await expect(page.getByTestId('theme-picker').locator('input:checked')).toBeFocused();
    if (width === 1366) {
      // 預覽和欄位並排，一個畫面都看得到，不用捲動
      await page.evaluate(() => scrollTo(0, 0));
      await expect(stage).toBeInViewport({ ratio: 1 });
      await expect(page.getByTestId('theme-picker')).toBeInViewport({ ratio: 1 });
    }

    await openAdmin(page, 'winner');
    const name = stage.locator('.draw-grid');
    await expect(name).toHaveText(/^歐陽志強\s*業務部$/);
    await name.click();
    await expect(page.getByTestId('winner-show')).toBeFocused();
    await page.getByTestId('winner-show').selectOption('name_no');
    await page.getByTestId('winner-mask').check();
    await expect(name).toHaveText(/^歐○○強\s*123$/);
    await check('winner');

    await openAdmin(page, 'rules');
    const lines = stage.getByTestId('rules-list').locator('li');
    await expect(lines.first()).toBeVisible();
    await lines.last().click();
    await expect(page.getByTestId('claim-text')).toBeFocused();
    const NOTE = '請到舞台左側服務台，九點半前領獎，逾時視同放棄並由主辦單位全權處理';
    await page.getByTestId('claim-text').fill(NOTE);
    await expect(lines.last()).toHaveText(NOTE);
    await expect(page.getByTestId('preview-claim')).toHaveText(NOTE);
    // 太長的還不能用：預覽留著上一個能用的
    await page.getByTestId('claim-text').fill('字'.repeat(81));
    await expect(lines.last()).toHaveText(NOTE);
    await page.getByTestId('claim-text').fill(NOTE);
    await page.getByTestId('preview-claim').click();
    await expect(page.getByTestId('claim-text')).toBeFocused();
    await lines.first().click();
    await expect(page.getByTestId('rules-mode-auto')).toBeFocused();
    await page.getByTestId('rules-mode-custom').check();
    await page.getByTestId('rules-text').fill(Array.from({ length: 8 }, (_, i) => `第${i + 1}條：得獎者請於活動結束前到服務台出示領獎QR並簽名`).join('\n'));
    await expect(lines).toHaveCount(8);
    // 審查回歸：照畫面上現在選的跳（還沒儲存）。自己寫的：每一行都到文字框
    await lines.last().click();
    await expect(page.getByTestId('rules-text')).toBeFocused();
    // 審查回歸：全部刪掉還不能存，預覽留著上一個能用的
    const typed = await page.getByTestId('rules-text').inputValue();
    await page.getByTestId('rules-text').fill('');
    await expect(lines).toHaveCount(8);
    await page.getByTestId('rules-text').fill(typed);
    await check('rules');
    // 換頁再回來，填到一半的還在
    await openAdmin(page, 'home');
    await openAdmin(page, 'rules');
    await expect(page.getByTestId('rules-text')).toHaveValue(/第8條/);
  });
}

test('外觀：獎項頁點「抽獎規則與領獎說明」直接到那一塊；每次打開都是最新的獎項', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const fake = await open(page, { ...FULL, people: 30, prizes: 3 });
  await openAdmin(page, 'prizes');
  await page.getByRole('button', { name: '抽獎規則與領獎說明' }).click();
  // 審查回歸：直接到那一塊，焦點也過去，不是停在頁面頂端
  await expect(page.getByTestId('rules-editor')).toBeInViewport();
  await expect.poll(() => page.getByTestId('rules-editor').evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await expect(page.getByTestId('look-rules')).toHaveAttribute('aria-pressed', 'true');
  const reads = () => fake.asked.filter((x) => x === '/prizes').length;
  await expect(page.getByTestId('preview-stage').getByTestId('rules-list').locator('li').first()).toBeVisible();
  const before = reads();
  await openAdmin(page, 'prizes');
  await openAdmin(page, 'rules');
  await expect.poll(reads).toBeGreaterThan(before);
});

for (const width of [320, 375, 1366] as const) {
  test(`現場（${width} 寬）：切換報到方式，旁邊的大螢幕和手機就是賓客會看到的；報到、彩排、結果分開`, async ({ page }) => {
    await page.setViewportSize({ width, height: 768 });
    const fake = await open(page, { ...FULL, people: 120, stations: 3, winners: 40, open: 0, long: true });
    await openAdmin(page, 'live');
    const phone = page.getByTestId('checkin-phone');
    const wall = page.getByTestId('checkin-preview').getByTestId('stage-panel');
    const check = async (name: string) => {
      await expectMobileLayoutOk(page);
      if (SHOTS && (name === 'static' || name === 'dynamic')) await page.getByTestId('self-options').screenshot({ path: `${SHOTS}/live-${name}-${width}.png` });
      else await shot(page, `live-${name}-${width}`);
      expect(await axeProblems(page), name).toEqual([]);
    };
    // 沒去過的塊還沒讀資料
    expect(fake.asked).not.toContain('/winners');
    await expect(page.getByTestId('self-static')).toBeChecked();
    await page.getByTestId('self-options').scrollIntoViewIfNeeded();
    await expect(wall.getByTestId('welcome-qr')).toBeVisible();
    await expect(wall.getByTestId('welcome-recent')).toHaveCount(0);
    await check('static');
    await page.getByTestId('names-masked').check();
    await expect(wall.getByTestId('welcome-recent')).toContainText('王○明');
    await page.getByTestId('names-full').check();
    await expect(wall.getByTestId('welcome-recent')).toContainText('王小明');
    // 審查回歸：示範姓名時，人數還是真的（這場 0 人報到）
    await expect(wall.getByTestId('welcome-count')).toHaveText(/已報到\s*0\s*／\s*120 位/);
    await expect(page.getByTestId('checkin-preview')).toContainText('姓名和桌次是虛構的');
    // 剛報到的姓名不壓到旁邊的桌子
    const clear = await page.getByTestId('checkin-preview').evaluate((el) => {
      const names = Array.from(el.querySelectorAll('.welcome-recent li'), (x) => x.getBoundingClientRect().right);
      return Math.min(...Array.from(el.querySelectorAll('.hall-seat'), (x) => x.getBoundingClientRect().left)) - Math.max(...names);
    });
    expect(clear, '姓名壓到桌子').toBeGreaterThanOrEqual(0);
    await page.getByTestId('self-dynamic').check();
    await expect(phone).toContainText('掃描大螢幕上的 QR 就能報到');
    await page.getByTestId('self-options').scrollIntoViewIfNeeded();
    await check('dynamic');
    // 鍵盤也能換
    await page.getByTestId('self-dynamic').press('ArrowDown');
    await expect(page.getByTestId('self-off')).toBeChecked();
    await expect(wall).toHaveAttribute('data-qr', 'off');
    await expect(phone).toContainText('請到報到站出示座位卡上的 QR');
    if (width === 1366) {
      // 選項和兩個預覽一起看得到，不用捲動
      await page.getByTestId('self-options').evaluate((el) => el.scrollIntoView({ block: 'start' }));
      for (const box of [wall, phone, page.getByTestId('self-static').locator('..'), page.getByTestId('names-full').locator('..')]) await expect(box).toBeInViewport({ ratio: 0.95 });
    }

    await openAdmin(page, 'rehearsal');
    await expect(page.getByTestId('rehearsal-panel')).toBeVisible();
    await expect(page.getByTestId('self-options')).toBeHidden();
    await check('rehearsal');

    await openAdmin(page, 'results');
    await expect(page.getByTestId('winners-all')).toHaveText('全部 40');
    await page.getByTestId('winners-void').click();
    await expect(page.getByTestId('winner-row')).toHaveCount(8);
    for (const r of await page.getByTestId('winner-row').all()) await expect(r).toHaveAttribute('data-state', 'void');
    await check('results');
    // 重新整理還在同一塊；換回報到，還沒儲存的選擇在離開頁面前都留著
    await page.reload();
    await expect(page.getByTestId('winners-panel')).toBeVisible();
    await openAdmin(page, 'live');
    await page.getByTestId('self-off').check();
    await openAdmin(page, 'home');
    await openAdmin(page, 'live');
    await expect(page.getByTestId('self-off')).toBeChecked();
  });
}

for (const width of [320, 375, 1366]) {
  test(`顧場：每一台有沒有連著、要處理的排前面，錯誤展開才看得到位置（${width}）`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    const o: FakeAdminOptions = { ...FULL, watch: 'bad' };
    const fake = await open(page, o);
    expect(fake.asked).not.toContain('/watch');
    await openAdmin(page, 'watch');
    // 要處理的時候先看到這一塊：對帳在別塊才顯示
    await expect(page.getByTestId('reconcile-panel')).toBeHidden();
    const rows = page.getByTestId('watch-device');
    await expect(rows).toHaveCount(10);
    await expect(rows.nth(0)).toHaveAttribute('data-state', 'dropped');
    await expect(rows.nth(0).getByTestId('watch-state')).toHaveText('斷線 3 分鐘');
    await expect(rows.nth(1).getByTestId('watch-state')).toHaveText('沒回應 6 分鐘');
    await expect(rows.last()).toHaveAttribute('data-state', 'closed');
    await expect(page.getByTestId('watch-sum')).toHaveText('7 台連著2 台要處理');
    await expect(page.getByTestId('watch-missing')).toHaveCount(0);
    const check = async (name: string) => {
      await expectMobileLayoutOk(page);
      if (SHOTS) await page.getByTestId('watch-panel').screenshot({ path: `${SHOTS}/watch-${name}-${width}.png` });
      expect(await axeProblems(page), name).toEqual([]);
      // 狀態不能被擠成直排
      for (const el of await page.getByTestId('watch-state').all()) { const b = (await el.boundingBox())!; expect(b.height, name).toBeLessThan(40); }
    };
    await check('bad');
    await expect(page.getByText('TypeError').first()).toBeHidden();
    for (const s of await page.getByTestId('watch-panel').locator('summary').all()) await s.click();
    await expect(page.getByText('TypeError').first()).toBeVisible();
    await check('open');
    // 切到別塊就不再問；回來馬上問一次
    const before = fake.asked.filter((x) => x === '/watch').length;
    await openAdmin(page, 'live');
    o.watch = 'ok';
    await openAdmin(page, 'watch');
    await expect(page.getByTestId('watch-sum')).toHaveText('8 台連著');
    expect(fake.asked.filter((x) => x === '/watch').length).toBe(before + 1);
    await check('ok');
    o.watch = 'down';
    await page.getByTestId('watch-panel').getByRole('button', { name: '重新整理' }).click();
    await expect(page.getByTestId('watch-room')).toBeVisible();
    await expect(page.getByTestId('watch-missing')).toHaveCount(0);
    await check('down');
    delete o.watch;
    await page.getByTestId('watch-panel').getByRole('button', { name: '重新整理' }).click();
    await expect(page.getByTestId('watch-missing')).toHaveText('沒有控台和舞台連著，請現場開啟。');
    await expect(rows).toHaveCount(0);
  });
}

test('已結束的活動把彩排也結束後：畫面回到報到，網址跟著改，按上一頁也不會停在彩排', async ({ page }) => {
  await open(page, { people: 30, status: 'ended', rehearsing: true });
  await openAdmin(page, 'live');
  await page.getByTestId('seg-rehearsal').click();
  await expect(page).toHaveURL(/:rehearsal$/);
  const panel = page.getByTestId('rehearsal-panel');
  await panel.getByRole('button', { name: /結束.*彩排|結束並清除/ }).first().click();
  await page.getByRole('button', { name: '確定結束彩排並清除' }).click();
  await expect(page.getByText('彩排結束了')).toBeVisible();
  await expect(page.getByTestId('seg-rehearsal')).toHaveCount(0);
  await expect(page).toHaveURL(/:live$/);
  await page.reload();
  await expect(page.getByTestId('checkin-panel')).toBeVisible();
});

test('現場：正在彩排的分身沒有「彩排」；網址指到那裡也會到報到', async ({ page }) => {
  await open(page, { people: 30, clone: true });
  await openAdmin(page, 'live');
  await expect(page.getByTestId('seg-results')).toBeVisible();
  await expect(page.getByTestId('seg-rehearsal')).toHaveCount(0);
  await page.goto(`${base}/app/#event:${FAKE_ADMIN_EVENT}:rehearsal`);
  await expect(page.getByTestId('self-options')).toBeVisible();
});

for (const width of [320, 375] as const) {
  test(`現場（${width} 寬）：開放報到之前的設定、已經結束的活動`, async ({ page }) => {
    await page.setViewportSize({ width, height: 768 });
    await open(page, { ...FULL, people: 120, status: 'draft', long: true });
    await openAdmin(page, 'live');
    await expect(page.getByLabel('自動開放報到的時間（台北時間，選填）')).toBeVisible();
    await expectMobileLayoutOk(page);
    if (SHOTS) await page.getByTestId('checkin-panel').screenshot({ path: `${SHOTS}/live-draft-${width}.png` });
    expect(await axeProblems(page)).toEqual([]);
  });
}

test('審查回歸：已結束的活動，預覽照實沒有 QR、手機不能報到', async ({ page }) => {
  await open(page, { ...FULL, people: 120, status: 'ended' });
  await openAdmin(page, 'live');
  await expect(page.getByTestId('checkin-preview').getByTestId('stage-panel')).toHaveAttribute('data-qr', 'off');
  await expect(page.getByTestId('checkin-phone')).toContainText('活動已經結束');
});

test('成員與操作紀錄讀不到時：說得出原因、有重試的按鈕，不會一直寫載入中，也不會說沒有紀錄', async ({ page }) => {
  await fakeAdmin(page, {});
  await page.goto(`${base}/app/`);
  for (const [tab, wrong] of [['成員', '載入中'], ['操作紀錄', '還沒有紀錄']] as const) {
    await page.getByRole('button', { name: tab, exact: true }).click();
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByText(wrong)).toHaveCount(0);
    await expect(page.getByRole('button', { name: '再試一次' })).toBeEnabled();
  }
});

// Google 登入：假的登入服務，只看畫面與來回的網址；真的登入要在測試站用真帳號走一次
const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
const SESSION = {
  access_token: `${b64({ alg: 'none' })}.${b64({ sub: 'u1', exp: 4102444800 })}.c2ln`, refresh_token: 'r', token_type: 'bearer', expires_in: 999999, expires_at: 4102444800,
  provider_token: 'google-secret', user: { id: 'u1', aud: 'authenticated', email: 'host@example.test' },
};
/** 別人的登入憑證 */
const OTHER = `${b64({ alg: 'none' })}.${b64({ sub: 'u2', exp: 4102444800 })}.c2ln`;
async function loginPage(page: Page, google: boolean, hash = '') {
  const asked: { url: URL; body: Record<string, unknown> }[] = [];
  await fakeAdmin(page, { ...FULL, signedOut: true });
  // stale：登入憑證已經失效（伺服器找不到這次登入）
  const seen = { asked, stall: false, stale: false };
  await page.route('http://127.0.0.1:54321/**', (r) => {
    const url = new URL(r.request().url());
    const json = (v: unknown) => r.fulfill({ json: v, headers: { 'access-control-allow-origin': '*' } });
    if (url.pathname.endsWith('/settings')) return json({ external: { google, email: true } });
    if (url.pathname.endsWith('/user')) return seen.stale
      ? r.fulfill({ status: 403, json: { error_code: 'session_not_found', msg: 'gone' }, headers: { 'access-control-allow-origin': '*' } })
      : json((r.request().headers().authorization ?? '').includes(OTHER) ? { id: 'u2', aud: 'authenticated', email: 'someone@else.test' } : SESSION.user);
    asked.push({ url, body: r.request().postData() ? r.request().postDataJSON() as Record<string, unknown> : {} });
    if (url.pathname.endsWith('/authorize')) return seen.stall ? r.fulfill({ status: 204 }) : r.fulfill({ contentType: 'text/html; charset=utf-8', body: '<h1>假的 Google</h1>' });
    return json(/\/(token|verify)$/.test(url.pathname) ? SESSION : {});
  });
  await page.goto(`${base}/app/${hash}`);
  await expect(page.getByRole('heading', { name: '發發互動 後台登入' })).toBeVisible();
  return seen;
}
const GOOGLE = '使用 Google 帳戶登入';
const stored = (page: Page) => page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
/** 記下每一次寫進瀏覽器的內容：寫了又刪也算 */
const watchStorage = (page: Page) => page.addInitScript(() => {
  const set = Storage.prototype.setItem;
  Storage.prototype.setItem = function (k: string, v: string) { const w = window as unknown as { wrote?: string[] }; (w.wrote ??= []).push(`${k}=${v}`); set.call(this, k, v); };
});

for (const width of [320, 375, 1366] as const) {
  test(`Google 登入（${width} 寬）：讓人選帳號；取消了說明原因；登入後回到原本那一頁，網址與瀏覽器不留憑證`, async ({ page }) => {
    await page.setViewportSize({ width, height: 768 });
    const place = `#event:${FAKE_ADMIN_EVENT}:prizes`;
    const { asked } = await loginPage(page, true, place);
    const button = page.getByRole('button', { name: GOOGLE });
    await expect(button).toBeVisible();
    await expectMobileLayoutOk(page);
    expect(await axeProblems(page)).toEqual([]);
    await shot(page, `login-google-${width}`);

    // 在 Google 按取消回來：說原因、網址不留英文；矮的螢幕也捲得到最下面
    await page.goto(`${base}/app/?error=access_denied&error_description=denied#error=access_denied&error_description=denied`);
    await expect(page.getByRole('alert')).toHaveText('登入沒有完成，請再試一次。');
    expect(new URL(page.url()).search).toBe('');
    await expectMobileLayoutOk(page);
    await shot(page, `login-google-cancel-${width}`);
    await page.setViewportSize({ width, height: 420 });
    await page.getByRole('alert').scrollIntoViewIfNeeded();
    await expect(page.getByRole('alert')).toBeInViewport({ ratio: 1 });
    await expect(button).toBeEnabled();

    await page.goto(`${base}/`); await page.goto(`${base}/app/${place}`);
    await button.click();
    await expect(page.getByRole('heading', { name: '假的 Google' })).toBeVisible();
    const go = asked[0]!.url;
    expect(go.pathname).toBe('/auth/v1/authorize');
    expect(Object.fromEntries(go.searchParams)).toMatchObject({ provider: 'google', prompt: 'select_account', code_challenge_method: 's256' });
    const to = new URL(go.searchParams.get('redirect_to')!);
    expect(to.origin + to.pathname).toBe(`${base}/app/`);

    to.searchParams.set('code', 'one-time');
    await watchStorage(page);
    await page.goto(to.href);
    await expect(page.getByTestId('prizes-panel')).toBeVisible();
    expect(page.url()).toBe(`${base}/app/${place}`);
    const swap = asked.find((a) => a.url.pathname.endsWith('/token'))!;
    expect(swap.body).toMatchObject({ auth_code: 'one-time', code_verifier: expect.stringMatching(/^.{40,}$/) });
    expect(await stored(page)).not.toMatch(/google/);
    expect((await page.evaluate(() => (window as unknown as { wrote?: string[] }).wrote ?? [])).join()).not.toMatch(/google-secret/);
  });
}

test('審查回歸：登入信帶回的憑證馬上從網址拿掉；代碼換不到就說明，不會停在載入中', async ({ page }) => {
  await loginPage(page, true);
  await page.goto(`${base}/app/?code=other-browser`);
  await expect(page.getByRole('alert')).toHaveText('登入沒有完成，請再試一次。');
  expect(page.url()).toBe(`${base}/app/`);
  const before = await page.evaluate(() => history.length);
  // 這個瀏覽器自己要過的信：直接登入，不多問
  await page.evaluate(() => localStorage.setItem('fafa.login-mail', JSON.stringify({ email: 'host@example.test', at: Date.now() })));
  page.on('dialog', () => { throw new Error('不該問'); });
  await page.goto('about:blank'); await page.goto(`${base}/app/#access_token=${SESSION.access_token}&refresh_token=r&type=magiclink`);
  await expect(page.getByRole('button', { name: '管理' })).toBeVisible();
  expect(page.url()).toBe(`${base}/app/`);
  // 沒有多出一筆，帶憑證的那一筆已經換掉
  expect(await page.evaluate(() => history.length)).toBe(before + 2);
});

test('審查回歸：別人傳來的登入連結要先問；不答應、連結失效都不影響原本的登入', async ({ page }) => {
  const seen = await loginPage(page, false);
  const asked: string[] = [];
  let answer = false;
  page.on('dialog', (d) => { asked.push(d.message()); void (answer ? d.accept() : d.dismiss()); });
  const open = async (token: string) => { await page.goto('about:blank'); await page.goto(`${base}/app/#access_token=${token}&refresh_token=r&type=magiclink`); };
  const who = () => page.evaluate(() => (JSON.parse(localStorage.getItem('sb-127-auth-token') ?? 'null') as { user: { id: string } } | null)?.user.id ?? null);

  await open(OTHER);
  await expect(page.getByRole('heading', { name: '發發互動 後台登入' })).toBeVisible();
  expect(asked).toEqual(['要用 someone@else.test 登入嗎？\n不是你的 Email 就按「取消」。']);
  expect(await who()).toBeNull();

  answer = true;
  await open(SESSION.access_token);
  await expect(page.getByRole('button', { name: '管理' })).toBeVisible();
  expect(await who()).toBe('u1');
  // 已經登入了：同一個人的連結不問；別人的要問，不答應就還是原本的人
  answer = false;
  await open(SESSION.access_token);
  await expect(page.getByRole('button', { name: '管理' })).toBeVisible();
  expect(asked).toHaveLength(2);
  await open(OTHER);
  await expect(page.getByRole('button', { name: '管理' })).toBeVisible();
  expect(asked[2]).toBe('現在登入的是 host@example.test。要換成 someone@else.test 嗎？');
  expect(await who()).toBe('u1');
  // 失效的連結：不會把原本的登入清掉
  seen.stale = true;
  await open(OTHER);
  await expect(page.getByRole('button', { name: '管理' })).toBeVisible();
  expect(await who()).toBe('u1');
  expect(asked).toHaveLength(3);
});

test('審查回歸：兩個分頁同時用 Google 登入，各換各的代碼', async ({ page, context }) => {
  const tabs = [page, await context.newPage()];
  const seen = [await loginPage(tabs[0]!, true), await loginPage(tabs[1]!, true)];
  for (const t of tabs) { await t.getByRole('button', { name: GOOGLE }).click(); await expect(t.getByRole('heading', { name: '假的 Google' })).toBeVisible(); }
  const sent: unknown[] = [];
  for (const i of [0, 1]) {
    await tabs[i]!.goto(`${base}/app/?code=c${i}`);
    await expect(tabs[i]!.getByRole('button', { name: '管理' })).toBeVisible();
    const swap = seen[i]!.asked.find((a) => a.url.pathname.endsWith('/token'))!.body;
    expect(swap.auth_code).toBe(`c${i}`);
    sent.push(swap.code_verifier);
  }
  expect(new Set(sent).size).toBe(2);
  expect(sent.every((v) => typeof v === 'string' && v.length > 40)).toBe(true);
});

test('審查回歸：取消過 Google、改用 Email 登入，之後登出不會又看到那句話；轉址被停下來，按鈕過一會兒能再按', async ({ page }) => {
  const seen = await loginPage(page, true);
  await page.goto(`${base}/app/?error=access_denied`);
  await expect(page.getByRole('alert')).toBeVisible();
  await page.getByLabel('Email').fill('host@example.test');
  await page.getByRole('button', { name: '寄驗證碼給我' }).click();
  await page.getByLabel('驗證碼').fill('123456');
  await page.getByRole('button', { name: '登入' }).click();
  await page.getByRole('button', { name: '登出' }).click();
  await expect(page.getByRole('heading', { name: '發發互動 後台登入' })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);

  seen.stall = true;
  await page.clock.install();
  await page.getByRole('button', { name: GOOGLE }).click();
  await expect(page.getByRole('button', { name: GOOGLE })).toBeDisabled();
  await expect.poll(() => seen.asked.some((a) => a.url.pathname.endsWith('/authorize'))).toBe(true);
  await page.clock.runFor(8500);
  await expect(page.getByRole('button', { name: GOOGLE })).toBeEnabled();
  await expect(page.getByRole('button', { name: '寄驗證碼給我' })).toBeEnabled();
});

test('Google 登入：登入服務沒開就沒有按鈕，Email 照常；App 內建的瀏覽器改說要用哪個瀏覽器', async ({ page, browser }) => {
  await loginPage(page, false);
  await expect(page.getByRole('button', { name: '寄驗證碼給我' })).toBeEnabled();
  await page.waitForTimeout(300);
  await expect(page.getByRole('button', { name: GOOGLE })).toHaveCount(0);
  const line = await browser.newPage({ viewport: { width: 320, height: 700 }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari Line/14.9.0' });
  await loginPage(line, true);
  await expect(line.getByText('要用 Google 登入，請用 Safari 或 Chrome 打開這一頁。')).toBeVisible();
  await expect(line.getByRole('button', { name: GOOGLE })).toHaveCount(0);
  await expectMobileLayoutOk(line);
  await shot(line, 'login-google-line-320');
  await line.close();
});

for (const width of [320, 375, 1280]) {
  test(`下單（${width} 寬）：每種加購旁邊的「?」說明做什麼、不做什麼；點「?」不會勾到加購`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await open(page, { ...FULL, people: 30, order: true });
    await openAdmin(page, 'settings');
    const panel = page.getByTestId('order-panel');
    await expect(panel.getByTestId('order-tentative')).toContainText('暫定價格');
    // 超過 300 人、還沒談好開放的級距：寫客製洽談，不顯示價格
    await expect(panel.getByTestId('tier-choice').filter({ hasText: '客製洽談' })).toHaveCount(4);
    await expect(panel.getByTestId('tier-choice').filter({ hasText: 'NT$' })).toHaveCount(2);
    if (SHOTS) await panel.screenshot({ path: `${SHOTS}/order-tiers-${width}.png` });
    for (const a of ADDONS) {
      const help = panel.getByRole('button', { name: `${a.short}做什麼` });
      await help.scrollIntoViewIfNeeded();
      await help.click();
      const tip = page.getByRole('tooltip');
      await expect(tip).toHaveText(a.note);
      const box = (await tip.boundingBox())!;
      expect(box.x, a.short).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, a.short).toBeLessThanOrEqual(width);
      // 「?」和加購的第一行對齊，不掉到下一行
      const [q, c] = [(await help.boundingBox())!, (await panel.getByRole('checkbox', { name: new RegExp(a.label.slice(0, 4)) }).boundingBox())!];
      expect(Math.abs(q.y + q.height / 2 - c.y - c.height / 2), a.short).toBeLessThan(12);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/addon-${a.key}-${width}.png` });
      await page.keyboard.press('Escape');
      await expect(tip).toHaveCount(0);
      await expect(panel.getByRole('checkbox', { name: new RegExp(a.label.slice(0, 4)) })).not.toBeChecked();
    }
    if (width < 500) await expectMobileLayoutOk(page);
  });

  test(`下單（${width} 寬）：超過 300 人談好、開放後看得到價格；最大的金額放得下，捲得到下單鈕`, async ({ page }) => {
    await page.setViewportSize({ width, height: 640 });
    await open(page, { ...FULL, people: 30, order: 'large' });
    await openAdmin(page, 'settings');
    const panel = page.getByTestId('order-panel');
    await expect(panel.getByTestId('tier-choice').filter({ hasText: '客製洽談' })).toHaveCount(0);
    await panel.getByRole('radio', { name: /2,001 ～ 3,000 人/ }).check();
    for (const box of await panel.getByRole('checkbox').all()) await box.check();
    const want = quote({ tier: 't3000', addons: ['setup', 'remote', 'onsite'], orgDiscount: 'none', at: Date.now() }).total;
    await expect(panel.getByTestId('order-preview')).toContainText(`合計 ${ntd(want)}`);
    await panel.getByTestId('order-submit').scrollIntoViewIfNeeded();
    await expect(panel.getByTestId('order-submit')).toBeInViewport();
    await expect(panel.getByTestId('order-submit')).toBeEnabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    if (SHOTS) await panel.screenshot({ path: `${SHOTS}/order-large-${width}.png` });
  });
}

for (const width of [320, 375, 1366]) {
  test(`平台後台的洽詢（${width} 寬）：長內容不破版；結案、刪除先問一次；處理失敗說得出原因`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await fakeAdmin(page);
    const base1 = { created_at: '2027-01-02T03:04:00Z', people: 350, event_date: '2027-02-20', message: null, company: null, email: null, phone: null, notified: true };
    let rows: Record<string, unknown>[] = [
      { ...base1, id: 'q1', status: 'new', name: '歐陽國際整合行銷活動策劃股份有限公司執行製作'.repeat(2), company: 'LongCompanyNameWithoutAnySpaces'.repeat(2), email: `${'long.address.'.repeat(6)}example.test`, phone: '+886 2 1234 5678 #12345', people: 99999, message: `想先問清楚費用與檔期。\n${'一直寫一直寫，'.repeat(60)}\n${'x'.repeat(200)}` },
      { ...base1, id: 'q2', status: 'contacted', name: '小王', phone: '0912-345-678', event_date: null },
      { ...base1, id: 'q3', status: 'closed', name: null },
    ];
    // half：處理成功、但重讀清單失敗
    let down = false, half = false;
    const sent: unknown[] = [];
    await page.route('**/api/platform/**', (r) => {
      const path = new URL(r.request().url()).pathname.replace('/api/platform', '');
      if (path === '/overview') return r.fulfill({ json: { orgs: [], events: [], orders: [], tiers: [] } });
      if (path === '/alerts/inquiry-mail') return r.fulfill({ json: { setup: 'none' } });
      if (path === '/inquiries') return down ? r.fulfill({ status: 503, json: { error: '系統忙碌中，請稍後再試。' } }) : r.fulfill({ json: { inquiries: rows, fresh: rows.filter((x) => x.status === 'new').length } });
      if (path.startsWith('/inquiries/')) {
        if (down && !half) return r.fulfill({ status: 503, json: { error: '系統忙碌中，請稍後再試。' } });
        const id = path.split('/')[2], { status } = r.request().postDataJSON() as { status: string };
        sent.push([id, status]);
        rows = status === 'deleted' ? rows.filter((x) => x.id !== id) : rows.map((x) => (x.id === id ? { ...x, status, ...(status === 'closed' ? { name: null, company: null, email: null, phone: null, message: null } : {}) } : x));
        return r.fulfill({ json: { ok: true } });
      }
      return r.fulfill({ status: 503, json: { error: '系統忙碌中，請稍後再試。' } });
    });
    await page.goto(`${base}/app/platform`);
    const card = page.getByTestId('platform-inquiries');
    const check = async (state: string) => {
      await expectMobileLayoutOk(page);
      if (SHOTS) await card.screenshot({ path: `${SHOTS}/inquiries-${state}-${width}.png` });
      expect(await axeProblems(page), state).toEqual([]);
    };
    await expect(card.getByRole('heading', { name: '洽詢（1 筆未處理）' })).toBeVisible();
    await expect(card.getByTestId('inquiry-mail')).toContainText('Email 通知還沒設定');
    await expect(card.getByRole('link', { name: '+886 2 1234 5678 #12345' })).toHaveAttribute('href', 'tel:+886212345678');
    await check('list');
    const second = card.getByTestId('inquiry').filter({ hasText: '小王' });
    await second.getByRole('button', { name: '結案…' }).click();
    await expect(second.getByRole('alertdialog')).toContainText('救不回來');
    await expect(second.getByRole('button', { name: '先不要' })).toBeFocused();
    await check('ask');
    expect(sent).toEqual([]);
    down = true;
    await second.getByRole('button', { name: '確定結案' }).click();
    await expect(card.getByRole('alert')).toContainText('系統忙碌中');
    await expect(second).toBeVisible();
    half = true;
    await second.getByRole('button', { name: '結案…' }).click();
    await second.getByRole('button', { name: '確定結案' }).click();
    await expect(card.getByRole('status')).toContainText('已結案');
    await expect(card.getByRole('alert')).toContainText('系統忙碌中');
    await expect(card, '重讀失敗，畫面上也不留個資').not.toContainText('小王');
    down = false; half = false;
    await card.getByText('已結案（2）').click();
    await check('closed');
    await card.getByRole('button', { name: '標成已聯絡' }).click();
    await expect(card.getByRole('heading', { name: '洽詢（0 筆未處理）' })).toBeVisible();
    expect(sent).toEqual([['q2', 'closed'], ['q1', 'contacted']]);
  });
}

for (const width of [320, 375, 1366]) {
  test(`平台後台的官網風格（${width} 寬）：選了才能換、換完寫明現在是哪一個；換不成說得出原因；預覽連結跟著選的走`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await fakeAdmin(page);
    let style = 'hall', down = false;
    const sent: unknown[] = [];
    const orgs = [['g1', '歐陽國際整合行銷活動策劃股份有限公司', 'none'], ['g2', '小公司', 'five']].map(([id, name, discount]) => ({ id, name, discount, owner_email: 'a.very.long.owner.address@example.test', members: 12, events: 34 }));
    await page.route('**/api/platform/**', (r) => {
      const path = new URL(r.request().url()).pathname.replace('/api/platform', '');
      if (path === '/site-style') {
        sent.push(r.request().postDataJSON());
        if (down) return r.fulfill({ status: 503, json: { error: '系統忙碌中，請稍後再試。' } });
        style = (r.request().postDataJSON() as { style: string }).style;
        return r.fulfill({ json: { ok: true } });
      }
      if (path === '/overview') return r.fulfill({ json: { orgs, events: [], orders: [], tiers: [], site: { style, changed_at: null } } });
      return r.fulfill({ status: 503, json: { error: '系統忙碌中，請稍後再試。' } });
    });
    await page.goto(`${base}/app/platform`);
    const card = page.getByTestId('platform-site');
    const go = card.getByRole('button', { name: '換成這個' });
    await expect(card.getByTestId('site-hall')).toContainText('使用中');
    await expect(go).toBeDisabled();
    const check = async (state: string) => {
      await expectMobileLayoutOk(page);
      await card.scrollIntoViewIfNeeded();
      if (SHOTS) await card.screenshot({ path: `${SHOTS}/site-style-${state}-${width}.png` });
      // 三張縮圖都載到了、沒有變形，名字都在一行
      const m = await card.locator('.theme-option').evaluateAll((els) => els.map((el) => {
        const i = el.querySelector('img')!, b = i.getBoundingClientRect(), n = el.querySelector<HTMLElement>('.theme-name')!;
        return { loaded: i.naturalWidth > 0, ratio: Math.abs(b.width / b.height - i.naturalWidth / i.naturalHeight) < 0.03, line: n.offsetHeight < 40 };
      }));
      expect(m, state).toEqual(Array(3).fill({ loaded: true, ratio: true, line: true }));
      expect(await axeProblems(page), state).toEqual([]);
    };
    await check('now');
    // 組織的折扣選單：名稱和選單在同一行
    const list = page.getByTestId('platform-orgs');
    const off = await list.locator('label').evaluateAll((els) => els.map((el) => {
      const mid = (e: Element) => { const b = e.getBoundingClientRect(); return b.top + b.height / 2; };
      return Math.abs(mid(el.querySelector('span')!) - mid(el.querySelector('select')!));
    }));
    expect(off).toHaveLength(2);
    expect(Math.max(...off), '折扣兩個字和選單差了幾像素').toBeLessThanOrEqual(3);
    if (SHOTS) await list.screenshot({ path: `${SHOTS}/platform-orgs-${width}.png` });
    // 選了還沒換：官網不動，預覽先看那一個
    await card.getByTestId('site-box').click();
    await expect(card.getByRole('link', { name: '預覽「摸彩箱」' })).toHaveAttribute('href', '/?style=box');
    expect(sent).toEqual([]);
    down = true;
    await go.click();
    await expect(page.getByRole('alert').filter({ hasText: '系統忙碌中' }).first()).toBeVisible();
    await expect(card.getByTestId('site-hall')).toContainText('使用中');
    down = false;
    await go.click();
    await expect(card.getByTestId('site-box')).toContainText('使用中');
    await expect(page.getByText('官網已換成「摸彩箱」')).toBeVisible();
    await expect(go).toBeDisabled();
    expect(sent).toEqual([{ style: 'box' }, { style: 'box' }]);
    await check('changed');
  });
}
