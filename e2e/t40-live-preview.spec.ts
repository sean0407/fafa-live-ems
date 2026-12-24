import { mkdirSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { FAKE_EVENT, fakeConsole, fakeRef, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk } from './helpers';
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
  // 舞台在播影片：這台也有同一支就一起播（沒有聲音），不然顯示內建的畫面
  fake.say({ t: 'stages', v: [{ s: 'hold', video: true }] });
  await expect(mini.getByTestId('stage-live-clip')).toHaveCount(0);
  await page.getByTestId('rescue-file').setInputFiles('e2e/fixtures/rescue.mp4');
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
  await expect(page.getByTestId('stage-mini')).toContainText('斷線前的舞台');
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
  await page.mouse.move(600, 300); await page.mouse.move(640, 340);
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

test('另一台電腦的舞台自己按了救場：這一輪不會自動揭曉', async ({ context }) => {
  test.setTimeout(120_000);
  const { page, fake } = await openConsole(context, { autoReveal: 8, stages: [{ s: 'standby' }] });
  const reveals: string[] = [];
  page.on('request', (r) => { if (r.url().endsWith('/draw/reveal')) reveals.push(r.url()); });
  await spin(page);
  fake.say({ t: 'stages', v: [{ s: 'draw' }] });
  await page.waitForTimeout(1000);
  fake.say({ t: 'stages', v: [{ s: 'hold' }] });
  await page.waitForTimeout(12_000);
  expect(reveals).toEqual([]);
  await expect(page.getByTestId('draw-spinning')).toBeVisible();
});
