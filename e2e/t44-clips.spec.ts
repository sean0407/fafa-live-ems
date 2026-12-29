import { mkdirSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { FAKE_EVENT, fakeConsole, fakeIntro, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk, openTab } from './helpers';
import { RECOMMENDED } from '../packages/core/src/music';

// 出場影片（AC-ENT-06）：存在舞台這台電腦，那一頁放上大螢幕時播一次，播完停在介紹頁。
// 真的沒有網路時由 t42-intros 對著伺服器測。設 SHOTS=資料夾 會存截圖。影片是自己產生的色塊與單音，6 秒。

const SHOTS = process.env.SHOTS;
const CLIP = 'e2e/fixtures/clip.mp4';
const QUIET = 'e2e/fixtures/clip-quiet.mp4';
test.use({ launchOptions: { args: ['--autoplay-policy=no-user-gesture-required', ...(process.env.SCENE_ARGS ?? '').split(' ').filter(Boolean)] } });
let server: ViteDevServer;
let base = '';
test.beforeAll(async () => { ({ server, base } = await serveConsole()); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await server?.close(); });
const shot = async (page: Page, name: string) => { if (SHOTS) { await page.waitForTimeout(500); await page.screenshot({ path: `${SHOTS}/${name}.png` }); } };

async function openConsole(context: BrowserContext, o: FakeOptions = {}, width = 1366) {
  const page = await context.newPage();
  await page.setViewportSize({ width, height: 768 });
  const fake = await fakeConsole(page, { intros: 3, ...o });
  await page.goto(`${base}/live/console/${FAKE_EVENT}`);
  await expect(page.getByTestId('console-status')).toHaveText('已連線');
  await openTab(page, 'intro');
  await page.getByTestId('clip-more').locator('summary').click();
  return { page, fake, card: page.getByTestId('clip-card') };
}
async function openStage(context: BrowserContext, o: FakeOptions = {}) {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1280, height: 720 });
  const fake = await fakeConsole(page, { intros: 3, report: true, ...o });
  await page.goto(`${base}/live/stage/${FAKE_EVENT}`);
  await expect(page.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  return { page, fake, bgm: page.locator('[data-bgm]'), clip: (n: number) => page.locator(`[data-testid="stage-clip"][data-intro="${fakeIntro(n)}"]`), panel: page.locator('.stage-panel') };
}
async function choose(page: Page, n: number, file: Parameters<ReturnType<Page['getByTestId']>['setInputFiles']>[0]) {
  const row = page.getByTestId('clip-row').nth(n);
  await Promise.all([page.waitForEvent('filechooser'), row.getByRole('button', { name: /的影片$/ }).first().click()]).then(([c]) => c.setFiles(file as string));
  return row;
}

test('控台選影片，同一台電腦的舞台馬上有；重新整理後照播；播一次停在介紹頁，背景音樂先停、播完接回來；換影片、移除', async ({ context }) => {
  const c = await openConsole(context, { report: true });
  const s = await openStage(context);
  await expect((await choose(c.page, 1, { name: '壞掉的.mp4', mimeType: 'video/mp4', buffer: Buffer.from('x') } as never)).getByRole('alert')).toContainText('播不出這支影片');
  // 審查回歸：檢查時讀屏聽得到，做完焦點回到同一列
  const said = c.page.evaluate(() => new Promise<string>((ok) => { const el = document.querySelector('[data-testid="clip-card"] [role="status"]'); if (!el) { ok('沒有播報'); return; } new MutationObserver(() => { if (el.textContent) ok(el.textContent); }).observe(el, { childList: true, characterData: true, subtree: true }); }));
  await c.page.getByRole('button', { name: '選 勁舞社 的影片' }).focus();
  const row = await choose(c.page, 1, CLIP);
  expect(await said).toBe('正在檢查影片');
  await expect(c.page.getByRole('button', { name: '換掉 勁舞社 的影片' })).toBeFocused();
  await expect(row).toContainText('clip.mp4・0:06');
  await expect(c.page.getByTestId('scene-intro').nth(1)).toContainText('有影片');
  await expect(c.page.getByTestId('clip-more').locator('summary')).toHaveText('出場影片（1／3）');
  await s.page.reload();
  await expect(s.bgm).toHaveAttribute('data-bgm', RECOMMENDED.standby[0]);
  s.fake.say({ t: 'scene', s: 'intro', i: fakeIntro(0) });
  await expect(s.panel).toContainText('王小明');
  // 下一位的影片先載好
  await expect(s.clip(1)).toHaveCount(1);
  await expect(s.clip(1)).not.toHaveAttribute('data-on');
  // 審查回歸：換過去的第一格就蓋著，不會先閃一下介紹頁
  const flash = s.page.evaluate((id) => new Promise<number>((done) => {
    let bare = 0, seen = 0;
    const look = () => {
      if (document.querySelector('[data-testid="stage-intro"]')?.textContent?.includes('勁舞社')) {
        seen += 1;
        const clip = document.querySelector(`[data-intro="${id}"]`);
        if (!clip || Number(getComputedStyle(clip).opacity) < 1 || getComputedStyle(clip).visibility !== 'visible') bare += 1;
      }
      if (seen < 30) requestAnimationFrame(look); else done(bare);
    };
    look();
  }), fakeIntro(1));
  s.fake.say({ t: 'scene', s: 'intro', i: fakeIntro(1) });
  await expect(s.clip(1)).toHaveAttribute('data-on', 'true', { timeout: 2000 });
  expect(await flash, '沒蓋住的格數').toBe(0);
  // 審查回歸：鍵盤的媒體鍵按停，會自己接著播
  await s.clip(1).evaluate((v: HTMLVideoElement) => v.pause());
  await expect.poll(() => s.clip(1).evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);
  await expect(s.bgm).toHaveAttribute('data-bgm', '');
  await shot(s.page, 'stage-clip');
  const report = s.fake.shown.at(-1) as { s: string; i: string; video: number };
  expect(report).toMatchObject({ s: 'intro', i: fakeIntro(1) });
  expect(report.video).toBeGreaterThan(1000);
  // 控台的縮圖也看得到正在播，並說得出來
  c.fake.say({ t: 'scene', s: 'intro', i: fakeIntro(1) });
  c.fake.say({ t: 'stages', v: [report] });
  await expect(c.page.getByTestId('stage-mini-clip')).toHaveText('影片播放中');
  await expect(c.page.locator('.stage-live video')).toHaveAttribute('src', /^blob:/);
  // 審查回歸：音樂分頁說得出為什麼沒聲音
  await openTab(c.page, 'music');
  await expect(c.page.getByTestId('music-filming')).toHaveText('影片播放中，音樂先停，播完就接回來。');
  for (const width of [320, 375, 1366]) {
    await c.page.setViewportSize({ width, height: width < 768 ? 700 : 768 });
    await expectMobileLayoutOk(c.page);
    await shot(c.page, `console-${width}-filming`);
  }
  await openTab(c.page, 'intro');
  // 播完：停在介紹頁，音樂接回來，不會自己重播
  await expect(s.clip(1)).not.toHaveAttribute('data-on', 'true', { timeout: 10_000 });
  await expect(s.panel).toContainText('勁舞社');
  await expect(s.bgm).toHaveAttribute('data-bgm', RECOMMENDED.show[0]);
  await expect.poll(() => (s.fake.shown.at(-1) as { video?: number }).video).toBeUndefined();
  s.fake.say({ t: 'scene', s: 'blackout' });
  await s.page.waitForTimeout(300);
  s.fake.say({ t: 'scene', s: 'intro', i: fakeIntro(1) });
  await expect(s.panel).toContainText('勁舞社');
  await s.page.waitForTimeout(500);
  await expect(s.clip(1)).not.toHaveAttribute('data-on', 'true');
  // 換過別的畫面再叫他：從頭播
  s.fake.say({ t: 'scene', s: 'standby' });
  await s.page.waitForTimeout(300);
  s.fake.say({ t: 'scene', s: 'intro', i: fakeIntro(1) });
  await expect(s.clip(1)).toHaveAttribute('data-on', 'true');
  // 播到一半移除：馬上回到介紹頁
  await c.page.getByRole('button', { name: '移除 勁舞社 的影片' }).click();
  await expect(s.clip(1)).toHaveCount(0);
  await expect(s.panel).toContainText('勁舞社');
  await expect(s.bgm).toHaveAttribute('data-bgm', RECOMMENDED.show[0]);
});

test('播到一半按救場：停住，收起後從原本的地方接著播；沒有聲音的影片不停背景音樂；壞掉的檔直接放介紹頁', async ({ context }) => {
  const c = await openConsole(context);
  await expect(await choose(c.page, 0, CLIP)).toContainText('clip.mp4');
  await expect(await choose(c.page, 1, QUIET)).toContainText('clip-quiet.mp4');
  await expect(await choose(c.page, 2, CLIP)).toContainText('clip.mp4');
  // 第三位的檔案存進去之後壞了
  await c.page.evaluate(async (id) => {
    const db = await new Promise<IDBDatabase>((ok) => { const r = indexedDB.open('fafa-media', 1); r.onsuccess = () => ok(r.result); });
    const files = db.transaction('files', 'readwrite').objectStore('files');
    const all = await new Promise<{ id: string; blob: Blob; at: number }[]>((ok) => { const r = files.getAll(); r.onsuccess = () => ok(r.result as never); });
    const bad = all.find((x) => x.id === id)!;
    await new Promise((ok) => { files.put({ ...bad, blob: new Blob(['x'], { type: 'video/mp4' }) }).onsuccess = ok; });
    db.close();
  }, fakeIntro(2));
  const s = await openStage(context);
  const at = () => s.clip(0).evaluate((v: HTMLVideoElement) => v.currentTime);
  s.fake.say({ t: 'scene', s: 'intro', i: fakeIntro(0) });
  await expect(s.clip(0)).toHaveAttribute('data-on', 'true');
  await expect.poll(at).toBeGreaterThan(1.2);
  s.fake.say({ t: 'scene', s: 'hold' });
  await expect(s.clip(0)).not.toHaveAttribute('data-on', 'true');
  const paused = await at();
  await s.page.waitForTimeout(600);
  expect(await at()).toBeCloseTo(paused, 1);
  s.fake.say({ t: 'scene', s: 'intro', i: fakeIntro(0) });
  await expect(s.clip(0)).toHaveAttribute('data-on', 'true');
  expect(await at()).toBeGreaterThanOrEqual(paused - 0.05);
  s.fake.say({ t: 'scene', s: 'intro', i: fakeIntro(1) });
  await expect(s.clip(1)).toHaveAttribute('data-on', 'true');
  await expect(s.bgm).toHaveAttribute('data-bgm', RECOMMENDED.show[0]);
  s.fake.say({ t: 'scene', s: 'intro', i: fakeIntro(2) });
  await expect(s.panel).toContainText('林美華');
  await expect(s.bgm).toHaveAttribute('data-bgm', RECOMMENDED.guest[0]);
  await expect(s.clip(2)).not.toHaveAttribute('data-on', 'true');
});

test('舞台這台電腦也能選；20 位、最長的名稱在 320、375 與桌機都排得好；很久沒用的別場檔案會清掉', async ({ context }) => {
  const s = await openStage(context, { intros: 20, long: true });
  await s.page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((ok) => { const r = indexedDB.open('fafa-media', 1); r.onsuccess = () => ok(r.result); });
    const tx = db.transaction(['files', 'used'], 'readwrite');
    for (const [eventId, days] of [['old', 31], ['new', 29]] as const) {
      tx.objectStore('files').put({ key: `${eventId}/clip/a`, eventId, kind: 'clip', id: 'a', name: 'x', size: 1, seconds: 1, quiet: false, at: 1, blob: new Blob(['x']) });
      tx.objectStore('used').put({ eventId, usedAt: Date.now() - days * 86_400_000 });
    }
    await new Promise((ok) => { tx.oncomplete = ok; });
    db.close();
  });
  await s.page.keyboard.press('KeyS');
  await s.page.getByTestId('stage-clip-open').click();
  await expect(await choose(s.page, 0, CLIP)).toContainText('clip.mp4');
  await expect(s.page.getByTestId('clip-row')).toHaveCount(20);
  await shot(s.page, 'stage-dialog');
  await s.page.getByTestId('clip-dialog').getByRole('button', { name: '關閉' }).click();
  await expect(s.page.getByTestId('stage-clip-open')).toHaveText('出場影片：1 支');
  await s.page.reload();
  const kept = () => s.page.evaluate(() => new Promise<unknown>((ok) => { const r = indexedDB.open('fafa-media', 1); r.onsuccess = () => { const q = r.result.transaction('files').objectStore('files').getAllKeys(); q.onsuccess = () => { r.result.close(); ok((q.result as string[]).map((k) => k.split('/')[0])); }; }; }));
  await expect.poll(kept).toEqual([FAKE_EVENT, 'new']);
  for (const width of [320, 375, 1366]) {
    const c = await openConsole(context, { intros: 20, long: true }, width);
    await expectMobileLayoutOk(c.page);
    for (const b of (await c.card.getByRole('button').all()).slice(0, 3)) expect((await b.boundingBox())!.height).toBeLessThan(60);
    for (const t of (await c.card.locator('.clip-text').all()).slice(0, 2)) expect((await t.boundingBox())!.width).toBeGreaterThan(120);
    await c.card.scrollIntoViewIfNeeded();
    await shot(c.page, `console-${width}`);
    await c.page.close();
  }
});
