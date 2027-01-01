import { mkdirSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { FAKE_EVENT, fakeConsole, fakeIntro, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk, openTab, putScene, openImages, seePane } from './helpers';

// 救場畫面（T39）：控台與舞台都不用後端，房間由 fake-console.ts 假裝（控台、舞台各有各的假房間）。
// 真的房間與配對由 t14-stage-rehearsal、t14-offline 對著伺服器測。設 SHOTS=資料夾 會存截圖。

const SHOTS = process.env.SHOTS;
const CLIP = 'e2e/fixtures/rescue.mp4';
let server: ViteDevServer;
let base = '';
test.beforeAll(async () => { ({ server, base } = await serveConsole()); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await server?.close(); });

const shot = async (page: Page, name: string, fullPage = false) => { if (SHOTS) { await page.waitForTimeout(700); await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage }); } };
async function openConsole(context: BrowserContext, o: FakeOptions = {}) {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1366, height: 768 });
  const fake = await fakeConsole(page, o);
  await page.goto(`${base}/live/console/${FAKE_EVENT}`);
  await expect(page.getByTestId('console-status')).toHaveText('已連線');
  return { page, fake, button: page.getByTestId('scene-rescue') };
}
async function openStage(context: BrowserContext, prepare?: (page: Page) => Promise<void>) {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1280, height: 720 });
  const fake = await fakeConsole(page);
  await prepare?.(page);
  await page.goto(`${base}/live/stage/${FAKE_EVENT}`);
  const scene = page.getByTestId('stage-scene');
  await expect(scene).toHaveAttribute('data-online', 'true');
  return { page, fake, scene, clip: page.getByTestId('stage-rescue') };
}
/** 舞台右下角的控制開場後藏著，按鍵盤 S 才出現 */
const wake = async (page: Page) => { await page.keyboard.press('KeyS'); };

test('控台：按救場換成救場畫面，再按一次回到原本的場景；只能看的控台按不動（AC-RES-01）', async ({ context }) => {
  const { page, fake, button } = await openConsole(context);
  await putScene(page, '歡迎牆');
  await expect(page.getByTestId('console-scene')).toHaveText('歡迎牆');
  await button.click();
  await expect(page.getByTestId('console-scene')).toHaveText('救場');
  await expect(button).toHaveText('收起救場');
  await expect(page.getByTestId('stage-mini')).toContainText('稍候片刻');
  await shot(page, 'console-1366-hold');
  await button.click();
  await expect(page.getByTestId('console-scene')).toHaveText('歡迎牆');
  expect(fake.heard).toEqual(['welcome', 'hold', 'welcome']);
  // 別台按的救場（這台沒按過）：收起時一樣回得去
  fake.say({ t: 'scene', s: 'rules' });
  await expect(page.getByTestId('console-scene')).toHaveText('抽獎規則');
  fake.say({ t: 'scene', s: 'hold' });
  await expect(button).toHaveText('收起救場');
  await button.click();
  await expect(page.getByTestId('console-scene')).toHaveText('抽獎規則');
  // 審查回歸：控台重新整理後，收起一樣回到原本的畫面
  await button.click();
  await expect(page.getByTestId('console-scene')).toHaveText('救場');
  await page.reload();
  await expect(button).toHaveText('收起救場');
  await button.click();
  await expect(page.getByTestId('console-scene')).toHaveText('抽獎規則');
  const other = await openConsole(context, { holder: 'other' });
  await expect(other.button).toBeDisabled();
});

test('控台斷線、還沒切離線：救場按得動，同一台電腦還連著的舞台也跟著換；連回來後送給房間（AC-RES-04）', async ({ context }) => {
  const c = await openConsole(context);
  const s = await openStage(context);
  s.fake.say({ t: 'scene', s: 'welcome' });
  await expect(s.scene).toHaveAttribute('data-scene', 'welcome');
  c.fake.drop();
  await expect(c.page.getByTestId('console-status')).not.toHaveText('已連線');
  await expect(c.page.locator('.con-scenes').getByRole('button', { name: '全黑' })).toBeDisabled();
  await c.button.click();
  await expect(c.button).toHaveText('收起救場');
  await expect(s.scene).toHaveAttribute('data-scene', 'hold');
  // 舞台也斷線：照樣是救場
  s.fake.drop();
  await expect(s.scene).toHaveAttribute('data-online', 'false');
  await expect(s.scene).toHaveAttribute('data-scene', 'hold');
  c.fake.back();
  await expect(c.page.getByTestId('console-status')).toHaveText('已連線', { timeout: 40_000 });
  await expect.poll(() => c.fake.heard).toEqual(['hold']);
  await expect(c.page.getByTestId('console-scene')).toHaveText('救場');
});

test('影片：不能播的檔當場說明；選好的重新整理後還在、按救場就蓋住整個畫面從頭播、標示仍在；移除後回到內建畫面（AC-RES-02、03、07、09）', async ({ context }) => {
  const c = await openConsole(context);
  await openTab(c.page, 'gear');
  const card = c.page.getByTestId('rescue-card');
  await expect(card).toHaveAttribute('data-has', 'no');
  await card.getByTestId('rescue-file').setInputFiles({ name: '壞掉的.mp4', mimeType: 'video/mp4', buffer: Buffer.from('not a video') });
  await expect(card.getByRole('alert')).toContainText('播不出這支影片');
  await card.getByTestId('rescue-file').setInputFiles({ name: '節目表.pdf', mimeType: 'application/pdf', buffer: Buffer.from('x') });
  await expect(card.getByRole('alert')).toContainText('這不是影片檔');
  await expect(card).toHaveAttribute('data-has', 'no');
  const s = await openStage(context);
  await card.getByTestId('rescue-file').setInputFiles(CLIP);
  await expect(card.getByTestId('rescue-name')).toHaveText('rescue.mp4');
  await expect(card.getByRole('alert')).toHaveCount(0);
  await card.scrollIntoViewIfNeeded();
  await shot(c.page, 'console-1366-card');
  // 同一台電腦的舞台視窗馬上知道；重新整理後還在
  await expect(s.clip).toHaveAttribute('src', /^blob:/);
  await s.page.reload();
  await expect(s.scene).toHaveAttribute('data-online', 'true');
  await expect(s.clip).toHaveAttribute('src', /^blob:/);
  await expect(s.clip).not.toHaveAttribute('data-on', 'true');
  s.fake.say({ t: 'offline', on: true });
  s.fake.say({ t: 'scene', s: 'hold' });
  await expect(s.clip).toHaveAttribute('data-on', 'true');
  expect(await s.clip.evaluate((v: HTMLVideoElement) => ({ playing: !v.paused, loop: v.loop, box: [v.clientWidth, v.clientHeight], wide: v.videoWidth }))).toMatchObject({ playing: true, loop: true, wide: 320 });
  const mark = s.page.getByTestId('offline-mark');
  await expect(mark).toBeVisible();
  // 標示真的在影片上面，不是被蓋住
  expect(await mark.evaluate((el) => {
    const clip = document.querySelector<HTMLElement>('.stage-rescue')!;
    for (const x of [el as HTMLElement, clip]) x.style.pointerEvents = 'auto';
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  })).toBe(true);
  await shot(s.page, 'stage-video');
  s.fake.say({ t: 'scene', s: 'standby' });
  await expect(s.clip).not.toHaveAttribute('data-on', 'true');
  expect(await s.clip.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
  // 手機寬度的控台、舞台上選影片的視窗都不超出畫面
  for (const width of [320, 375]) {
    await c.page.setViewportSize({ width, height: 700 });
    await seePane(c.page, 'work');
    await expectMobileLayoutOk(c.page);
    await card.scrollIntoViewIfNeeded();
    await shot(c.page, `console-${width}-card`);
    await seePane(c.page, 'air');
    await c.page.evaluate(() => scrollTo(0, 0));
    await c.button.scrollIntoViewIfNeeded();
    await shot(c.page, `console-${width}-button`);
  }
  await c.page.setViewportSize({ width: 1366, height: 768 });
  await card.getByRole('button', { name: '移除' }).click();
  await expect(card).toHaveAttribute('data-has', 'no');
  await expect(s.clip).toHaveCount(0);
  s.fake.say({ t: 'scene', s: 'hold' });
  await expect(s.page.getByTestId('stage-panel')).toContainText('稍候片刻');
});

test('舞台自己按救場：重新整理還在，控台換畫面就收起；也能在這台選影片（AC-RES-05）', async ({ context }) => {
  const s = await openStage(context);
  s.fake.say({ t: 'scene', s: 'welcome' });
  const toggle = s.page.getByTestId('stage-rescue-toggle');
  await wake(s.page);
  await toggle.click();
  await expect(s.scene).toHaveAttribute('data-scene', 'hold');
  await expect(s.page.getByTestId('stage-panel')).toContainText('節目馬上繼續');
  await shot(s.page, 'stage-hold-controls');
  await s.page.reload();
  await expect(s.scene).toHaveAttribute('data-scene', 'hold');
  await wake(s.page);
  await toggle.click();
  await expect(s.scene).not.toHaveAttribute('data-scene', 'hold');
  await wake(s.page);
  await toggle.click();
  await expect(s.scene).toHaveAttribute('data-scene', 'hold');
  s.fake.say({ t: 'scene', s: 'rules' });
  await expect(s.scene).toHaveAttribute('data-scene', 'rules');
  await wake(s.page);
  await s.page.getByTestId('stage-rescue-open').click();
  const box = s.page.getByTestId('rescue-dialog');
  await box.getByTestId('rescue-file').setInputFiles(CLIP);
  await expect(box.getByTestId('rescue-name')).toHaveText('rescue.mp4');
  await s.page.waitForTimeout(4000);
  await expect(box, '滑鼠停著不動時，視窗不會跟著控制列一起消失').toBeVisible();
  expect(await box.evaluate((el) => Number(getComputedStyle(el.parentElement!).opacity))).toBe(1);
  await shot(s.page, 'stage-dialog');
  for (const width of [320, 375]) {
    await s.page.setViewportSize({ width, height: 700 });
    const r = (await box.boundingBox())!;
    expect(r.x >= 0 && r.x + r.width <= width && r.y >= 0 && r.y + r.height <= 700, `${width} 寬的視窗在畫面裡`).toBe(true);
    await shot(s.page, `stage-dialog-${width}`);
  }
  await box.getByRole('button', { name: '關閉' }).click();
  await expect(box).toBeHidden();
});

test('配對的舞台斷線 60 秒自動救場，觀眾看不到「連線中斷」；連回來回到控台指定的畫面（AC-RES-06）', async ({ context }) => {
  await context.clock.install();
  const token = `${Buffer.from(JSON.stringify({ x: 4102444800 })).toString('base64url')}.sig`;
  const s = await openStage(context, async (page) => {
    await page.addInitScript((id) => localStorage.setItem(`fafa-stage-pair:${id}`, JSON.stringify({ id: 'p1', secret: 's1' })), FAKE_EVENT);
    await page.route('**/api/stage/pair/status', (r) => r.fulfill({ json: { state: 'paired', token } }));
  });
  s.fake.say({ t: 'scene', s: 'welcome' });
  await expect(s.scene).toHaveAttribute('data-scene', 'welcome');
  s.fake.drop();
  await expect(s.scene).toHaveAttribute('data-online', 'false');
  await context.clock.runFor(50_000);
  await expect(s.scene).toHaveAttribute('data-scene', 'welcome');
  await context.clock.runFor(12_000);
  await expect(s.scene).toHaveAttribute('data-scene', 'hold');
  await expect(s.scene).not.toContainText('連線中斷');
  await expect(s.page.getByTestId('stage-net')).toHaveText('連線中斷，正在重新連線…');
  s.fake.back();
  await context.clock.runFor(40_000);
  await expect(s.scene).toHaveAttribute('data-online', 'true');
  await expect(s.scene).not.toHaveAttribute('data-scene', 'hold');
});

test('轉動中按救場：這一輪不自動揭曉，收起後改成手動（AC-RES-08）', async ({ context }) => {
  const { page, button } = await openConsole(context, { autoReveal: 4 });
  await spin(page);
  await button.click();
  await expect(page.getByTestId('console-scene')).toHaveText('救場');
  await page.waitForTimeout(6000);
  await expect(page.getByTestId('draw-spinning')).toBeVisible();
  await expect(page.getByTestId('console-scene')).toHaveText('救場');
  await button.click();
  await page.getByTestId('draw-panel').getByRole('button', { name: '揭曉' }).click();
  await expect(page.getByTestId('draw-spinning')).toHaveCount(0);
});

/** 選獎項、開始抽，停在轉動中 */
async function spin(page: Page) {
  const big = page.getByTestId('draw-panel').locator('.next button.primary');
  await big.click();
  await expect(page.getByTestId('draw-ready')).toBeVisible();
  await big.click();
  await expect(page.getByTestId('draw-confirm')).toBeVisible();
  await big.click();
  await expect(page.getByTestId('draw-spinning')).toBeVisible();
}

test('審查回歸：轉動中在舞台上按救場，同一台電腦的控台跟著進救場，這一輪也不自動揭曉；從舞台收起時控台一起回去', async ({ context }) => {
  const c = await openConsole(context, { autoReveal: 5 });
  const s = await openStage(context);
  await spin(c.page);
  await wake(s.page);
  await s.page.getByTestId('stage-rescue-toggle').click();
  await expect(s.scene).toHaveAttribute('data-scene', 'hold');
  await expect(c.page.getByTestId('console-scene')).toHaveText('救場');
  // 真的房間會同時通知舞台；這裡兩頁各有各的假房間，替它說
  s.fake.say({ t: 'scene', s: 'hold' });
  await c.page.waitForTimeout(7000);
  await expect(c.page.getByTestId('draw-spinning')).toBeVisible();
  await wake(s.page);
  await s.page.getByTestId('stage-rescue-toggle').click();
  await expect(c.page.getByTestId('console-scene')).toHaveText('抽獎');
  expect(c.fake.heard.slice(-2)).toEqual(['hold', 'draw']);
});

test('審查回歸：舞台按的救場，斷線時控台換過畫面、或控台繼續抽獎，就收起來；沒換過就留著', async ({ context }) => {
  const s = await openStage(context);
  const toggle = s.page.getByTestId('stage-rescue-toggle');
  const hold = async () => { await wake(s.page); await toggle.click(); await expect(s.scene).toHaveAttribute('data-scene', 'hold'); };
  const reconnect = async () => { s.fake.back(); await expect(s.scene).toHaveAttribute('data-online', 'true', { timeout: 40_000 }); };
  await hold();
  s.fake.drop();
  await expect(s.scene).toHaveAttribute('data-online', 'false');
  await reconnect();
  await expect(s.scene).toHaveAttribute('data-scene', 'hold');
  s.fake.drop();
  await expect(s.scene).toHaveAttribute('data-online', 'false');
  s.fake.room.set('rules');
  await reconnect();
  await expect(s.scene).toHaveAttribute('data-scene', 'rules');
  // 斷線時場景一直是抽獎，但控台已經揭曉到下一步
  const prize = { id: 'p0', name: '頭獎', animation: 'slot', image: null, quantity: 1, left: 1, kind: 'normal', provider: null };
  s.fake.say({ t: 'draw', d: { phase: 'ready', prize, count: 1, eligible: 9 } });
  s.fake.say({ t: 'scene', s: 'draw' });
  await expect(s.scene).toHaveAttribute('data-scene', 'draw');
  await hold();
  s.fake.drop();
  await expect(s.scene).toHaveAttribute('data-online', 'false');
  s.fake.say({ t: 'draw', d: { phase: 'spinning', prize, count: 1, id: 'd1', seq: 1, round: 1, sample: ['王小明', '林志強'] } });
  await reconnect();
  await expect(s.scene).toHaveAttribute('data-scene', 'draw');
  s.fake.say({ t: 'scene', s: 'rules' });
  await expect(s.scene).toHaveAttribute('data-scene', 'rules');
  await hold();
  s.fake.say({ t: 'draw', d: { phase: 'ready', prize: { id: 'p0', name: '頭獎', animation: 'slot', image: null, quantity: 1, left: 1, kind: 'normal', provider: null }, count: 1, eligible: 9 } });
  await expect(s.scene).toHaveAttribute('data-scene', 'rules');
});

test('審查回歸：連線看起來還在、其實送不到時，按救場也馬上有用；控台斷線時收得起房間裡的救場', async ({ context }) => {
  const c = await openConsole(context);
  const s = await openStage(context);
  c.fake.room.deaf = true;
  await c.button.click();
  await expect(s.scene).toHaveAttribute('data-scene', 'hold');
  expect(c.fake.heard).toEqual([]);
  c.fake.room.deaf = false;
  c.fake.drop();
  await expect(c.page.getByTestId('console-status')).not.toHaveText('已連線');
  s.fake.say({ t: 'scene', s: 'hold' });
  await c.button.click();
  await expect(c.button).toHaveText('救場');
  await expect(s.scene).toHaveAttribute('data-scene', 'standby');
});

test('審查回歸：原本那張圖片在救場時被刪掉，收起就回到待機，不會卡住', async ({ context }) => {
  const { page, fake, button } = await openConsole(context, { images: 1 });
  await openImages(page);
  await page.getByTestId('scene-image').click();
  await expect.poll(() => fake.heard).toEqual(['image']);
  await button.click();
  await expect.poll(() => fake.heard).toEqual(['image', 'hold']);
  fake.room.refuse = 'image';
  await button.click();
  await expect(page.getByTestId('console-scene')).toHaveText('待機');
  await expect(button).toHaveText('救場');
});

test('審查回歸：用滑鼠按完救場，控制列會自己收起；連按幾下影片仍有聲音；很久沒用的別場影片會清掉', async ({ context }) => {
  const s = await openStage(context);
  await s.page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((ok, no) => { const r = indexedDB.open('fafa-rescue', 1); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
    const tx = db.transaction(['videos', 'used'], 'readwrite');
    for (const [eventId, days] of [['old', 31], ['new', 29]] as const) {
      tx.objectStore('videos').put({ eventId, name: 'x', size: 1, seconds: 1, blob: new Blob(['x']) });
      tx.objectStore('used').put({ eventId, usedAt: Date.now() - days * 86_400_000 });
    }
    await new Promise((ok) => { tx.oncomplete = ok; });
    db.close();
  });
  await wake(s.page);
  await s.page.getByTestId('stage-rescue-open').click();
  await s.page.getByTestId('rescue-file').setInputFiles(CLIP);
  await expect(s.page.getByTestId('rescue-name')).toHaveText('rescue.mp4');
  await s.page.getByTestId('rescue-dialog').getByRole('button', { name: '關閉' }).click();
  const toggle = s.page.getByTestId('stage-rescue-toggle');
  await wake(s.page);
  for (let i = 0; i < 5; i += 1) await toggle.click();
  await expect(s.clip).toHaveAttribute('data-on', 'true');
  expect(await s.clip.evaluate((v: HTMLVideoElement) => ({ muted: v.muted, paused: v.paused }))).toEqual({ muted: false, paused: false });
  const bar = toggle.locator('xpath=..');
  await expect.poll(() => bar.evaluate((el) => Number(getComputedStyle(el.closest('.stage-sound') ?? el).opacity)), { timeout: 8000 }).toBe(0);
  await s.page.reload();
  const kept = () => s.page.evaluate(() => new Promise<unknown>((ok) => { const r = indexedDB.open('fafa-rescue', 1); r.onsuccess = () => { const q = r.result.transaction('videos').objectStore('videos').getAllKeys(); q.onsuccess = () => { r.result.close(); ok(q.result); }; }; }));
  await expect.poll(kept).toEqual([FAKE_EVENT, 'new']);
});

test('交叉審查回歸：倒數完、還在等憑證時按救場，不會把揭曉送出去', async ({ context }) => {
  test.setTimeout(120_000);
  await context.clock.install();
  const { page, fake, button } = await openConsole(context, { autoReveal: 14 });
  // 憑證 8 分鐘換一次：讓倒數結束時剛好要換，而且換得很慢
  await context.clock.runFor(470_000);
  await expect(page.getByTestId('console-status')).toHaveText('已連線');
  fake.welcome();
  await spin(page);
  let release = () => {};
  const gate = new Promise<void>((ok) => { release = ok; });
  await page.route('**/room-token', async (r) => { await gate; await r.fallback(); });
  const reveals: string[] = [];
  page.on('request', (r) => { if (r.url().endsWith('/draw/reveal')) reveals.push(r.url()); });
  await expect.poll(() => page.evaluate(() => JSON.stringify({ ...localStorage }).includes('sent:')), { timeout: 30_000, intervals: [50] }).toBe(true);
  await button.click();
  release();
  await page.waitForTimeout(3000);
  expect(reveals).toEqual([]);
  await expect(page.getByTestId('draw-spinning')).toBeVisible();
  await expect(page.getByTestId('console-scene')).toHaveText('救場');
});

test('交叉審查回歸：斷線時按的救場，主控換過手就不補送；離線時換過畫面再救場，連回來收起還是那個畫面', async ({ context }) => {
  const a = await openConsole(context);
  a.fake.drop();
  await expect(a.page.getByTestId('console-status')).not.toHaveText('已連線');
  await a.button.click();
  await expect(a.button).toHaveText('收起救場');
  a.fake.room.retake();
  a.fake.room.set('rules');
  a.fake.back();
  await expect(a.page.getByTestId('console-status')).toHaveText('已連線', { timeout: 40_000 });
  await expect(a.page.getByTestId('console-scene')).toHaveText('抽獎規則');
  await a.page.waitForTimeout(1500);
  expect(a.fake.heard).toEqual([]);
  await expect(a.page.getByTestId('console-scene')).toHaveText('抽獎規則');

  await openTab(a.page, 'gear');
  const card = a.page.getByTestId('offline-card');
  await expect(card.getByTestId('offline-saved')).toBeVisible();
  a.fake.drop();
  await expect(a.page.getByTestId('console-status')).not.toHaveText('已連線');
  await card.getByTestId('offline-enter').click();
  await card.getByText(/全部名單都算已到/).click();
  await card.getByTestId('offline-confirm').click();
  await expect(a.page.getByTestId('console-offline')).toHaveCount(1);
  await putScene(a.page, '歡迎牆');
  await a.button.click();
  await expect(a.button).toHaveText('收起救場');
  a.fake.back();
  await expect.poll(() => a.fake.heard, { timeout: 40_000 }).toEqual(['hold']);
  await a.button.click();
  await expect(a.page.getByTestId('console-scene')).toHaveText('歡迎牆');
});

test('交叉審查回歸：觸控螢幕在舞台空白處按住兩秒，也叫得出救場', async ({ browser }) => {
  const context = await browser.newContext({ hasTouch: true, viewport: { width: 375, height: 700 } });
  const s = await openStage(context);
  await s.page.setViewportSize({ width: 375, height: 700 });
  await s.page.touchscreen.tap(180, 120);
  await s.page.waitForTimeout(300);
  await expect(s.page.getByTestId('stage-sound-panel')).not.toHaveAttribute('data-shown', 'true');
  await s.page.mouse.move(180, 120);
  await s.page.mouse.down();
  await s.page.waitForTimeout(2200);
  await s.page.mouse.up();
  await expect(s.page.getByTestId('stage-sound-panel')).toHaveAttribute('data-shown', 'true');
  await s.page.getByTestId('stage-rescue-toggle').tap();
  await expect(s.scene).toHaveAttribute('data-scene', 'hold');
  await context.close();
});

test('審查回歸：離線問答出題、公布、計分都不會收掉救場與全黑，還沒送到的救場照樣送到；停在別的畫面才換回問答', async ({ context }) => {
  const question = { kind: 'truefalse', text: '尾牙在晚上', options: ['對', '錯'], answer: 0, limit: 10, points: 'standard', image: null };
  const { page, fake, button } = await openConsole(context, { quizzes: [{ id: fakeIntro(700), name: '暖身', version: 1, questions: [701, 702, 703].map((i) => ({ ...question, id: fakeIntro(i) })) }] });
  const scene = page.getByTestId('console-scene');
  await openTab(page, 'gear');
  const card = page.getByTestId('offline-card');
  await expect(card.getByTestId('offline-saved')).toBeVisible();
  fake.drop();
  await expect(page.getByTestId('console-status')).not.toHaveText('已連線');
  await card.getByTestId('offline-enter').click();
  await card.getByText(/全部名單都算已到/).click();
  await card.getByTestId('offline-confirm').click();
  await expect(page.getByTestId('console-offline')).toHaveCount(1);
  await openTab(page, 'quiz');
  const team = page.getByTestId('offline-team');
  await team.getByTestId('offline-team-custom').check();
  await team.getByTestId('offline-team-names').fill('紅隊\n藍隊');
  await team.getByTestId('offline-team-start').click();
  await expect(scene).toHaveText('問答');
  const next = async (phase: string) => {
    await team.getByTestId('team-main').click();
    await expect(team.getByTestId('team-now')).toHaveAttribute('data-phase', phase);
    await page.waitForTimeout(200);
  };
  // 停在別的畫面：出題就換回問答；全黑是操作的人自己蓋的，不掀開
  const scenes = page.locator('.con-scenes');
  await putScene(page, '歡迎牆');
  await openTab(page, 'quiz');
  await next('question');
  await expect(scene).toHaveText('問答');
  await scenes.getByRole('button', { name: '全黑' }).click();
  await page.getByTestId('air-ask-go').click();
  await openTab(page, 'quiz');
  await next('answer');
  await expect(scene).toHaveText('全黑');
  // 救場：問答照樣往下走，大螢幕不動，控台看得出還在救場
  await button.click();
  for (const phase of ['scores', 'question', 'answer']) {
    await next(phase);
    await expect(scene).toHaveText('救場');
    await expect(button).toHaveText('收起救場');
  }
  // 這時才連回來：送給房間的還是救場，不是問答
  fake.back();
  await expect.poll(() => fake.heard, { timeout: 40_000 }).toEqual(['hold']);
  await expect(scene).toHaveText('救場');
});
