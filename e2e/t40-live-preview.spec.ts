import { mkdirSync, statSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { FAKE_EVENT, fakeConsole, fakeRef, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk, seePane } from './helpers';
import { drawAnyway, SCENE_ON } from './scene-on';

// 控台的縮圖＝大螢幕實際的畫面（T40）：同一個立體場景；舞台自己按了救場、用平面版、沒連上，控台都看得到。
// 真的房間怎麼轉達由 room-scene.test.ts 測。設 SHOTS=資料夾 會存截圖。
test.use(SCENE_ON);

const SHOTS = process.env.SHOTS;
let server: ViteDevServer;
let base = '';
test.beforeAll(async () => { ({ server, base } = await serveConsole()); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await server?.close(); });

async function openConsole(context: BrowserContext, o: FakeOptions = {}, width = 1366) {
  const page = await context.newPage();
  await drawAnyway(page);
  // 減少動態：直接畫最後的樣子，沒有顯示卡的電腦也量得到
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width, height: width < 700 ? 812 : 768 });
  const fake = await fakeConsole(page, { solid: true, ...o });
  await page.goto(`${base}/live/console/${FAKE_EVENT}`);
  await expect(page.getByTestId('console-status')).toHaveText('已連線');
  const mini = page.getByTestId('stage-live');
  return { page, fake, mini, frame: mini.getByTestId('stage-scene'), odd: page.getByTestId('stage-mini-odd') };
}

/** 選獎項、開始、確認 */
async function spin(page: Page) {
  const big = page.getByTestId('draw-panel').locator('.next button.primary');
  await big.click();
  await expect(page.getByTestId('draw-ready')).toBeVisible();
  await big.click();
  await expect(page.getByTestId('draw-confirm')).toBeVisible();
  await big.click();
  await expect(page.getByTestId('draw-spinning')).toBeVisible();
}

for (const [theme, kind] of [['roundtable', 'hall'], ['ticket', 'box'], ['broadcast', 'wall']] as const) test(`縮圖演的是和舞台同一個立體場景：${kind}`, async ({ context }) => {
  test.setTimeout(240_000);
  for (const width of [320, 375, 1366]) {
    const { page, fake, mini, frame } = await openConsole(context, { theme, stages: [{ s: 'standby' }] }, width);
    await expect(frame).toHaveAttribute('data-live', kind, { timeout: 60_000 });
    for (const [scene, name] of [['welcome', '歡迎牆'], ['draw', '抽獎']] as const) {
      if (scene === 'draw') await page.getByTestId('draw-panel').locator('.next button.primary').click();
      else fake.say({ t: 'scene', s: scene });
      fake.say({ t: 'stages', v: [{ s: scene }] });
      await expect(page.getByTestId('console-scene')).toHaveText(name);
      await expect(frame).toHaveAttribute('data-live', kind, { timeout: 60_000 });
      await page.waitForTimeout(600);
      if (SHOTS) { await mini.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${SHOTS}/${kind}-${scene}-${width}.png` }); }
    }
    if (width < 700) await expectMobileLayoutOk(page);
    // 縮圖的畫布不超過 1,000 點寬：同一台電腦的大螢幕才不會跟著變慢
    expect(await mini.locator('canvas.scene').evaluate((c: HTMLCanvasElement) => c.width)).toBeLessThanOrEqual(1000);
    await page.close();
  }
});

test('舞台回報什麼，縮圖就是什麼：自己按的救場、救場影片、平面版、沒有舞台', async ({ context }) => {
  test.setTimeout(120_000);
  const { page, fake, mini, frame, odd } = await openConsole(context, { stages: [{ s: 'standby' }] });
  await expect(frame).toHaveAttribute('data-live', 'hall', { timeout: 60_000 });
  await expect(odd).toHaveCount(0);
  fake.say({ t: 'stages', v: [{ s: 'hold' }] });
  await expect(mini).toContainText('稍候片刻');
  await expect(odd).toHaveText('舞台現在放的是「救場」');
  // 控台指定的還是待機，按鈕不跟著跳
  await expect(page.getByTestId('console-scene')).toHaveText('待機');
  // 舞台在播影片：這台也有同一支就一起播（沒有聲音），沒有或不是同一支就顯示內建的畫面
  const size = statSync('e2e/fixtures/rescue.mp4').size;
  fake.say({ t: 'stages', v: [{ s: 'hold', video: size + 1 }] });
  await expect(mini.getByTestId('stage-live-clip')).toHaveCount(0);
  await page.getByTestId('rescue-file').setInputFiles('e2e/fixtures/rescue.mp4');
  await expect(page.getByTestId('rescue-card')).toHaveAttribute('data-has', 'yes');
  await expect(mini.getByTestId('stage-live-clip')).toHaveCount(0);
  fake.say({ t: 'stages', v: [{ s: 'hold', video: size }] });
  await expect(mini.getByTestId('stage-live-clip')).toBeVisible();
  expect(await mini.getByTestId('stage-live-clip').evaluate((v: HTMLVideoElement) => v.muted)).toBe(true);
  fake.say({ t: 'stages', v: [{ s: 'standby', flat: true }] });
  await expect(mini.getByTestId('stage-live-clip')).toHaveCount(0);
  await expect(frame).not.toHaveAttribute('data-live', 'hall');
  await expect(odd).toHaveCount(0);
  fake.say({ t: 'stages', v: [{ s: 'standby' }, { s: 'hold' }] });
  await expect(odd).toHaveText('有一台舞台現在放的是「救場」');
  await expect(frame).toHaveAttribute('data-scene', 'standby');
  fake.say({ t: 'stages', v: [] });
  await expect(odd).toHaveText('沒有舞台連線，這是預覽');
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/none-1366.png` });
  // 斷線之後不說舞台怎樣，只說這是斷線前的
  fake.drop();
  await expect(page.getByTestId('air')).toContainText('斷線前');
  await expect(odd).toHaveCount(0);
});

test('舞台換了畫面就回報；房間沒說要就不送（舊版房間會把不認得的訊息當成錯誤）', async ({ context }) => {
  const open = async (report: boolean) => {
    const page = await context.newPage();
    const fake = await fakeConsole(page, { report, images: 1 });
    await page.goto(`${base}/live/stage/${FAKE_EVENT}`);
    await expect(page.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
    return { page, fake };
  };
  const { page, fake } = await open(true);
  const now = async () => { const v = fake.shown.at(-1) as Record<string, unknown> | undefined; return v && { s: v.s, i: v.i }; };
  await expect.poll(now).toEqual({ s: 'standby', i: undefined });
  await page.keyboard.press('KeyS');
  await page.getByTestId('stage-rescue-toggle').click();
  await expect.poll(now).toEqual({ s: 'hold', i: undefined });
  fake.say({ t: 'scene', s: 'image', i: fakeRef(0) });
  // 圖片載不到（假伺服器沒有）：控台指定圖片，舞台其實停在待機，回報的是真的那個
  await expect.poll(now).toEqual({ s: 'standby', i: undefined });
  fake.say({ t: 'scene', s: 'welcome' });
  await expect.poll(now).toEqual({ s: 'welcome', i: undefined });
  const old = await open(false);
  old.fake.say({ t: 'scene', s: 'welcome' });
  await expect(old.page.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'welcome');
  await old.page.waitForTimeout(500);
  expect(old.fake.shown).toEqual([]);
});

test('另一台電腦的舞台自己按了救場：按一下就收起來，這一輪也不會自動揭曉', async ({ context }) => {
  test.setTimeout(120_000);
  const { page, fake } = await openConsole(context, { autoReveal: 5, stages: [{ s: 'standby' }] });
  const reveals: string[] = [];
  page.on('request', (r) => { if (r.url().endsWith('/draw/reveal')) reveals.push(r.url()); });
  await spin(page);
  fake.say({ t: 'stages', v: [{ s: 'hold', held: 'd1' }] });
  await page.waitForTimeout(300);
  fake.say({ t: 'stages', v: [{ s: 'draw' }] });
  await page.waitForTimeout(9000);
  expect(reveals).toEqual([]);
  await expect(page.getByTestId('draw-spinning')).toBeVisible();
});

test('審查回歸：舞台的網路慢，控台手上還是上一輪的救場回報：新的一輪照樣自動揭曉', async ({ context }) => {
  test.setTimeout(120_000);
  const b = await openConsole(context, { autoReveal: 5, stages: [{ s: 'hold', held: 'd0' }] });
  await spin(b.page);
  await expect(b.page.getByTestId('draw-spinning')).toHaveCount(0, { timeout: 20_000 });
});

test('舞台按救場時回報是哪一輪；還沒開始轉的不算', async ({ context }) => {
  const page = await context.newPage();
  const fake = await fakeConsole(page, { report: true });
  await page.goto(`${base}/live/stage/${FAKE_EVENT}`);
  await expect(page.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  const press = async () => { await page.keyboard.press('KeyS'); await page.getByTestId('stage-rescue-toggle').click(); };
  // 有沒有聲音看那台電腦，這裡只看畫面
  const last = () => ({ ...(fake.shown.at(-1) as object), snd: undefined, bgm: undefined, vol: undefined, solid: undefined, p: undefined });
  const prize = { id: 'p0', name: '頭獎', animation: 'slot', image: null, quantity: 1, left: 1, kind: 'normal', provider: null };
  fake.say({ t: 'scene', s: 'draw' });
  fake.say({ t: 'draw', d: { phase: 'ready', prize, count: 1, eligible: 9 } });
  await press();
  await expect.poll(() => last()).toEqual({ s: 'hold' });
  fake.say({ t: 'draw', d: { phase: 'spinning', prize, count: 1, id: 'd1', seq: 1, round: 1, sample: ['王小明'] } });
  await expect.poll(() => last()).toEqual({ s: 'draw' });
  await press();
  await expect.poll(() => last()).toEqual({ s: 'hold', held: 'd1' });
});

test('審查回歸：名稱很長時紅字提醒還是看得到；舞台還停在上一張圖片也會說', async ({ context }) => {
  for (const width of [1366, 375, 320]) {
    const { page, fake, odd } = await openConsole(context, { theme: 'newspaper', images: 2, stages: [] }, width);
    fake.say({ t: 'quiz', v: { game: 'g1', name: '公司創立二十週年暨歲末感恩晚會全體同仁一起來挑戰的超級無敵小學堂決賽', total: 5, step: 1, phase: 'lobby', idx: -1, round: 1 } });
    fake.say({ t: 'scene', s: 'quiz' });
    await seePane(page, 'air');
    await expect(odd).toHaveText('沒有舞台連線，這是預覽');
    const whole = () => odd.evaluate((el) => { const a = el.getBoundingClientRect(), b = el.closest('.stage-mini')!.getBoundingClientRect(); return a.right <= b.right + 1 && a.left >= b.left - 1 && el.scrollWidth <= el.clientWidth + 1 && a.width > 100; });
    expect(await whole(), `${width}`).toBe(true);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/note-${width}.png` });
    if (width < 700) await expectMobileLayoutOk(page);
    fake.say({ t: 'scene', s: 'image', i: fakeRef(1) });
    fake.say({ t: 'stages', v: [{ s: 'image', i: fakeRef(0) }] });
    await expect(odd).toHaveText('舞台現在放的是「贊助商感謝頁 1」');
    expect(await whole(), `${width} 圖片`).toBe(true);
    await page.close();
  }
});

test('問答開場再放一次活動 QR，開始作答就收起來；播出前的預覽也看得到', async ({ context }) => {
  const { page, fake } = await openConsole(context, { theme: 'roundtable', stages: [{ s: 'quiz' }] }, 1366);
  await page.getByTestId('work-quiz').click();
  await expect(page.getByTestId('stage-cue').getByTestId('quiz-qr')).toBeVisible();
  const quiz = { game: 'g1', name: '公司小學堂', total: 5, step: 1, phase: 'lobby' as const, idx: -1, round: 1 };
  fake.say({ t: 'quiz', v: quiz });
  fake.say({ t: 'scene', s: 'quiz' });
  const live = page.getByTestId('stage-live');
  await expect(live.getByTestId('quiz-qr')).toHaveAttribute('data-url', 'https://example.test/a/ABCD2345');
  fake.say({ t: 'quiz', v: { ...quiz, step: 2, phase: 'ready', idx: 0, until: Date.now() + 3000 } });
  await expect(live.getByTestId('quiz-qr')).toHaveCount(0);
  await page.close();
});

test('審查回歸：舞台的問答開場放活動 QR；切成離線就收起來，恢復連線再放回來', async ({ context }) => {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1280, height: 720 });
  const fake = await fakeConsole(page);
  await page.goto(`${base}/live/stage/${FAKE_EVENT}`);
  await expect(page.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  fake.say({ t: 'quiz', v: { game: 'g1', name: '公司小學堂', total: 5, step: 1, phase: 'lobby', idx: -1, round: 1 } });
  fake.say({ t: 'scene', s: 'quiz' });
  await expect(page.getByTestId('quiz-qr')).toBeVisible();
  fake.say({ t: 'offline', on: true });
  await expect(page.getByTestId('offline-mark')).toBeVisible();
  await expect(page.getByTestId('stage-quiz')).toBeVisible();
  await expect(page.getByTestId('quiz-qr')).toHaveCount(0);
  fake.say({ t: 'offline', on: false });
  await expect(page.getByTestId('quiz-qr')).toBeVisible();
  await page.close();
});

test('審查回歸：縮圖捲出畫面後，場景、彩紙、拋券都停', async ({ context }) => {
  const page = await context.newPage();
  await drawAnyway(page);
  await page.setViewportSize({ width: 375, height: 700 });
  const fake = await fakeConsole(page, { solid: true, theme: 'ticket', stages: [{ s: 'draw' }] });
  await page.goto(`${base}/live/console/${FAKE_EVENT}`);
  await expect(page.getByTestId('stage-live').getByTestId('stage-scene')).toHaveAttribute('data-live', 'box', { timeout: 60_000 });
  await spin(page);
  await page.evaluate(() => {
    const w = window as unknown as { drawn: number };
    w.drawn = 0;
    const real = CanvasRenderingContext2D.prototype.clearRect;
    CanvasRenderingContext2D.prototype.clearRect = function (...a) { if (this.canvas.closest('.stage-live')) w.drawn += 1; real.apply(this, a); };
  });
  const drawn = async () => { await page.evaluate(() => { (window as unknown as { drawn: number }).drawn = 0; }); await page.waitForTimeout(1500); return page.evaluate(() => (window as unknown as { drawn: number }).drawn); };
  await seePane(page, 'air');
  await page.getByTestId('stage-live').scrollIntoViewIfNeeded();
  expect(await drawn()).toBeGreaterThan(0);
  await page.addStyleTag({ content: 'body { padding-bottom: 3000px; }' });
  // 揭曉、撒彩紙的同時捲走
  await page.evaluate(() => { const w = window as unknown as { paper: number }; w.paper = 0; const real = CanvasRenderingContext2D.prototype.clearRect; CanvasRenderingContext2D.prototype.clearRect = function (...a) { if (this.canvas.className === 'scene-paper') w.paper += 1; real.apply(this, a); }; });
  const paper = () => page.evaluate(() => (window as unknown as { paper: number }).paper);
  fake.say({ t: 'draw', d: { phase: 'revealed', prize: { id: 'p0', name: '三獎', animation: 'slot', image: null, quantity: 1, left: 0, kind: 'normal', provider: null }, count: 1, id: 'd1', seq: 1, round: 1, winners: [{ id: 'w1', n: '王小明', d: '業務部' }] } });
  await expect.poll(paper, { intervals: [50] }).toBeGreaterThan(3);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForTimeout(400);
  expect(await drawn()).toBe(0);
  await page.getByTestId('stage-live').scrollIntoViewIfNeeded();
  expect(await drawn()).toBeGreaterThan(0);
});

for (const theme of ['roundtable', 'broadcast', 'ticket']) test(`審查回歸：控台視窗拉大後，縮圖的畫布也不會變太大（${theme}）`, async ({ browser }) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ deviceScaleFactor: 2 });
  const { page, mini, frame } = await openConsole(context, { theme, stages: [{ s: 'standby' }] }, 1000);
  await expect(frame).toHaveAttribute('data-live', /./, { timeout: 60_000 });
  const before = await mini.evaluate((el) => el.clientWidth);
  await page.setViewportSize({ width: 2400, height: 1500 });
  await expect.poll(() => mini.evaluate((el) => el.clientWidth)).toBeGreaterThan(before * 1.4);
  await expect.poll(() => mini.locator('canvas.scene').evaluate((c: HTMLCanvasElement) => c.width), { timeout: 20_000 }).toBeLessThanOrEqual(1000);
  await context.close();
});
