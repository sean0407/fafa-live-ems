import { mkdirSync } from 'node:fs';
import { expect, test, type Page, type Route } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { FAKE_EVENT, fakeConsole, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk, openTab } from './helpers';

// 控台最上面的階段列：設定、彩排、正式開始、結束，以及回後台（AC-ONE-02～04、AC-CON-25、26）。伺服器由 fake-console.ts 假裝。設 SHOTS=資料夾 會存截圖。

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

/** 還沒正式開始時不能出現的字（AC-ONE-02） */
const calm = async (page: Page) => { for (const t of ['正式活動', '正式進行中', '播出中', '正在播出']) await expect(page.locator('body'), t).not.toContainText(t); };
const PHASES = [
  ['setup', { status: 'draft' }, '設定'],
  ['rehearsal', { rehearsal: HOME }, '彩排中'],
  ['live', {}, '正式進行中'],
  ['ended', { status: 'ended' }, '已結束'],
] as const satisfies readonly (readonly [string, FakeOptions, string])[];

for (const [width, height] of [[320, 700], [375, 700], [768, 1024], [1280, 720], [1366, 768], [1440, 900], [1734, 980]] as const) {
  test(`${width} 寬：一打開就分得出四個階段；還沒正式開始時不說正式、不說播出中；回到活動列表`, async ({ browser }) => {
    const colors = new Set<string>();
    for (const [phase, o, label] of PHASES) {
      const page = await browser.newPage({ viewport: { width, height } });
      await open(page, o);
      const place = page.getByTestId('console-place');
      await expect(place).toHaveAttribute('data-k', phase);
      await expect(place.locator('[aria-current="step"]')).toHaveText(label);
      await expect(place.locator('li')).toHaveCount(4);
      colors.add(await place.evaluate((el) => getComputedStyle(el).backgroundColor));
      if (phase === 'setup' || phase === 'rehearsal') {
        await calm(page);
        // 審查回歸：真的放上大螢幕之後也一樣
        if (width === 1440) {
          if (phase === 'setup') await page.getByTestId('desk-toggle').click();
          await openTab(page, 'checkin');
          await page.getByTestId('welcome-put').click();
          await expect(page.getByTestId('board-cue')).toContainText('已經在大螢幕上');
          await calm(page);
        }
      }
      await expect(page.getByTestId('phase-start')).toHaveCount(phase === 'setup' || phase === 'rehearsal' ? 1 : 0);
      await expect(place).toBeInViewport();
      // 審查回歸：窄螢幕上階段按鈕只有 42 寬，手指不好點
      for (const b of await place.locator('button, a').all()) { const box = (await b.boundingBox())!; expect(Math.min(box.width, box.height), (await b.textContent()) ?? '').toBeGreaterThanOrEqual(43.5); }
      await expectMobileLayoutOk(page);
      // 桌機寬度：多了這一列，抽獎的大按鈕還是不用捲就按得到
      if (width >= 1280 && phase === 'live') expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeLessThanOrEqual(0);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/phase-${phase}-${width}.png` });
      await page.getByTestId('console-back').click();
      await expect(page).toHaveURL(/\/app\/$/);
      await page.close();
    }
    expect(colors.size).toBe(4);
  });
}

for (const width of [320, 375, 768, 1440]) {
  test(`${width} 寬：正式開始前列出沒準備好的，照樣能開始；名單是空的擋住`, async ({ browser }) => {
    let page = await browser.newPage({ viewport: { width, height: 760 } });
    await open(page, { status: 'draft', holder: 'none', ready: { unseated: 128, stations: 0, selfCheckin: 'off', prizes: 0, questions: 0, rehearsed: false } });
    await page.getByTestId('phase-start').click();
    const ask = page.getByTestId('start-ask');
    for (const [key, text] of [['roster', '286 人'], ['seats', '128 人還沒有座位'], ['checkin', '還沒有報到站'], ['program', '還沒有獎項或題目'], ['rehearsal', '還沒彩排過']] as const) await expect(page.getByTestId(`start-${key}`)).toContainText(text);
    // 名單、座位、報到、獎項都在這一頁處理，不離開控台（O03）
    for (const key of ['seats', 'checkin', 'program']) await expect(page.getByTestId(`start-${key}`).getByRole('button', { name: '去處理' })).toBeVisible();
    await expect(page.getByTestId('start-go')).toHaveText('照樣正式開始');
    await expectMobileLayoutOk(page);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/start-todo-${width}.png`, fullPage: true });
    await calm(page);
    await page.getByTestId('start-go').click();
    // 開始之後：階段換成正式，這台順便成為主控，檢查清單收起來
    await expect(page.getByTestId('console-place')).toHaveAttribute('data-k', 'live');
    await expect(page.getByTestId('control-state')).toHaveAttribute('data-holder', 'me');
    await expect(ask).toHaveCount(0);
    await page.close();

    page = await browser.newPage({ viewport: { width, height: 760 } });
    await open(page, { status: 'draft', ready: { roster: 0, opensAt: '2026-12-31T10:00:00Z' } });
    await expect(page.getByTestId('start-missed')).toContainText('名單是空的');
    await page.getByTestId('phase-start').click();
    await expect(page.getByTestId('start-roster')).toHaveAttribute('data-state', 'block');
    await expect(page.getByTestId('start-go')).toBeDisabled();
    await expectMobileLayoutOk(page);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/start-block-${width}.png`, fullPage: true });
    await page.close();
  });
}

test('伺服器不准開始時說原因、留在設定；已經有人先開始了就照樣往下走', async ({ browser }) => {
  let page = await browser.newPage();
  await open(page, { status: 'draft', startError: { status: 409, code: 'no_roster', error: '名單還是空的，不能正式開始。請先放進名單。' } });
  await page.getByTestId('phase-start').click();
  await page.getByTestId('start-go').click();
  await expect(page.getByTestId('start-ask').getByRole('alert')).toContainText('名單還是空的');
  await expect(page.getByTestId('console-place')).toHaveAttribute('data-k', 'setup');
  await page.close();
  page = await browser.newPage();
  await open(page, { rehearsal: HOME, startError: { status: 409, code: 'already_open', error: '已經開放' } });
  await page.getByTestId('phase-start').click();
  await page.getByTestId('start-go').click();
  await expect(page).toHaveURL(new RegExp(`/live/console/${HOME}$`));
  await page.close();
});

test('別台在主控時不能在這台按正式開始；沒有網路時也不行', async ({ page }) => {
  const fake = await open(page, { status: 'draft', holder: 'other' });
  await page.getByTestId('phase-start').click();
  await expect(page.getByTestId('start-ask')).toContainText('請在那一台按正式開始');
  await expect(page.getByTestId('start-go')).toBeDisabled();
  fake.room.down = true;
  fake.drop();
  await expect(page.getByTestId('start-ask')).toContainText('現在沒有連線');
});

test('從彩排按正式開始：這台打開的舞台視窗一起換到正式的那一場，控台也換過去；抽獎還在轉就先擋住', async ({ page, context }) => {
  await open(page, { rehearsal: HOME });
  const [stage] = await Promise.all([context.waitForEvent('page'), page.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await page.getByTestId('draw-next').click();
  const big = page.locator('.air .next button.primary');
  for (const label of ['開始抽', '確定開始']) { await expect(big).toContainText(label); await expect(big).toBeEnabled(); await big.click(); }
  await expect(big).toContainText('揭曉');
  await page.getByTestId('phase-start').click();
  await expect(page.getByTestId('start-go')).toBeDisabled();
  await expect(big).toBeEnabled();
  await big.click();
  await expect(page.getByTestId('start-go')).toBeEnabled();
  await page.getByTestId('start-go').click();
  await expect(page).toHaveURL(new RegExp(`/live/console/${HOME}$`));
  await expect(stage).toHaveURL(new RegExp(`/live/stage/${HOME}`));
});

test('審查回歸：正式的那一場由別台主控、或拿不到舞台憑證時，停在彩排，正式的那一場沒有開始；舞台也不動', async ({ page, context }) => {
  await open(page, { rehearsal: HOME });
  const [stage] = await Promise.all([context.waitForEvent('page'), page.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await expect(stage).toHaveURL(/\/live\/stage\//);
  let opened = 0;
  page.on('request', (r) => { if (r.url().endsWith('/open-checkin')) opened += 1; });
  const held = (route: Route) => route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ code: 'control_held', error: '主控權換了' }) });
  await page.route(`**/api/live/${HOME}/control/take`, held);
  await page.getByTestId('phase-start').click();
  await page.getByTestId('start-go').click();
  await expect(page.getByTestId('start-ask').getByRole('alert')).toContainText('由另一台控台主控');
  await page.unroute(`**/api/live/${HOME}/control/take`, held);
  await page.route(`**/api/events/${HOME}/room-token`, (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '系統忙線中' }) }));
  await page.getByTestId('start-go').click();
  await expect(page.getByTestId('start-ask').getByRole('alert')).toContainText('系統忙線中');
  expect(opened).toBe(0);
  expect(new URL(stage.url()).pathname).toBe(`/live/stage/${FAKE_EVENT}`);
  await expect(page.getByTestId('console-place')).toHaveAttribute('data-k', 'rehearsal');
});

test('審查回歸：開了兩個舞台視窗，兩個都換過去；不是這台打開的大螢幕，先說要在那台重新開', async ({ page, context }) => {
  await open(page, { rehearsal: HOME, stages: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] });
  const stages = [];
  for (let i = 0; i < 2; i++) { const [w] = await Promise.all([context.waitForEvent('page'), page.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]); stages.push(w); }
  await page.getByTestId('phase-start').click();
  await expect(page.getByTestId('start-screen')).toContainText('1 個大螢幕不是從這裡打開的');
  await page.getByTestId('start-go').click();
  for (const w of stages) await expect(w).toHaveURL(new RegExp(`/live/stage/${HOME}`));
});

test('雲端抓到的回歸：舞台視窗重新整理、關掉，馬上算對台數', async ({ page, context }) => {
  await open(page, { rehearsal: HOME, stages: [{ id: 'a' }, { id: 'b' }] });
  const [w] = await Promise.all([context.waitForEvent('page'), page.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await page.getByTestId('phase-start').click();
  const line = page.getByTestId('start-screen');
  await expect(line).toContainText('1 個大螢幕不是從這裡打開的');
  for (let i = 0; i < 2; i++) await w.reload();
  await expect(line).toContainText('1 個大螢幕不是從這裡打開的', { timeout: 3000 });
  await w.close();
  await expect(line).toContainText('2 個大螢幕不是從這裡打開的', { timeout: 3000 });
});

test('審查回歸：開著不動也會更新：時間到了提醒名單是空的，別處先開始了就說已經開始', async ({ page }) => {
  await page.clock.install();
  const ready: Record<string, unknown> = { roster: 0, opensAt: null };
  await open(page, { rehearsal: HOME, ready });
  await expect(page.getByTestId('start-missed')).toHaveCount(0);
  await page.getByTestId('phase-start').click();
  await expect(page.getByTestId('start-go')).toBeDisabled();
  ready.opensAt = '2026-12-31T10:00:00Z';
  await page.clock.runFor(21_000);
  await expect(page.getByTestId('start-missed')).toContainText('名單是空的');
  Object.assign(ready, { roster: 5, status: 'checkin_open' });
  await page.clock.runFor(21_000);
  await expect(page.getByTestId('start-ask')).toContainText('正式的那一場已經開始了');
  await expect(page.getByTestId('start-go')).toHaveText('換到正式');
  await expect(page.getByTestId('start-go')).toBeEnabled();
});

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

test('審查回歸：彩排控台按了由這台主控，「回後台」還是回到原本的活動；讀不到活動資料時不先寫成正式活動', async ({ browser }) => {
  let page = await browser.newPage();
  // 改用舊的兩頁做法的電腦
  await page.addInitScript(() => localStorage.setItem('fafa:two-pages', '1'));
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
