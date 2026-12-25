import { mkdirSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { FAKE_EVENT, fakeConsole, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk, openTab } from './helpers';

// 自己的音樂（AC-BGM-08）：存在舞台這台電腦，控台看得到、選得到。真的沒有網路時由 t14-offline 測。
// 設 SHOTS=資料夾 會存截圖。音樂是自己產生的單音。

const SHOTS = process.env.SHOTS;
const A = 'e2e/fixtures/song-a.mp3';
const B = 'e2e/fixtures/song-b.mp3';
test.use({ launchOptions: { args: ['--autoplay-policy=no-user-gesture-required', ...(process.env.SCENE_ARGS ?? '').split(' ').filter(Boolean)] } });
let server: ViteDevServer;
let base = '';
test.beforeAll(async () => { ({ server, base } = await serveConsole()); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await server?.close(); });
const shot = async (page: Page, name: string) => { if (SHOTS) { await page.waitForTimeout(500); await page.screenshot({ path: `${SHOTS}/${name}.png` }); } };

/** 記下每一個媒體元素，才看得到自己的音樂放到第幾秒 */
const watch = () => {
  const real = window.Audio;
  const all: HTMLAudioElement[] = [];
  (window as unknown as { songs: HTMLAudioElement[] }).songs = all;
  window.Audio = function (src?: string) { const a = new real(src); if (src) all.push(a); return a; } as unknown as typeof Audio;
};
const playing = (page: Page) => page.evaluate(() => (window as unknown as { songs: HTMLAudioElement[] }).songs.filter((a) => !a.paused).map((a) => a.currentTime));

async function openStage(context: BrowserContext, o: FakeOptions = {}) {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.addInitScript(watch);
  const fake = await fakeConsole(page, { report: true, ...o });
  await page.goto(`${base}/live/stage/${FAKE_EVENT}`);
  await expect(page.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  return { page, fake, bgm: page.locator('[data-bgm]') };
}
async function openConsole(context: BrowserContext, o: FakeOptions = {}, width = 1366) {
  const page = await context.newPage();
  await page.setViewportSize({ width, height: 768 });
  const fake = await fakeConsole(page, o);
  await page.goto(`${base}/live/console/${FAKE_EVENT}`);
  await expect(page.getByTestId('console-status')).toHaveText('已連線');
  await openTab(page, 'music');
  return { page, fake, card: page.getByTestId('song-card'), tracks: page.getByTestId('music-track'), more: page.getByTestId('song-more').locator('summary') };
}
type Listed = [string, string][];

test('在舞台那台加 → 控台看得到、選得到 → 舞台放、循環、暫停後從原處接回來 → 重新整理還在 → 移除後放推薦的，控台說得出來', async ({ context, browser }) => {
  const s = await openStage(context);
  await expect.poll(() => s.fake.songs).toEqual([[]]);
  await s.page.mouse.move(600, 300);
  await s.page.mouse.move(640, 340);
  await s.page.getByTestId('stage-song-open').click();
  const file = s.page.getByTestId('song-file');
  await file.setInputFiles([
    { name: '節目表.pdf', mimeType: 'application/pdf', buffer: Buffer.from('x') },
    { name: '壞掉的.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('not music') },
  ]);
  const wrong = s.page.getByTestId('song-dialog').getByRole('alert');
  await expect(wrong).toContainText('節目表.pdf：這不是音樂檔');
  await expect(wrong).toContainText('壞掉的.mp3：這台電腦播不出這首');
  await file.setInputFiles([A, B]);
  await expect(s.page.getByTestId('song-row')).toHaveText([/^song-a0:08・/, /^song-b0:03・/]);
  await expect(wrong).toHaveCount(0);
  await shot(s.page, 'stage-dialog');
  await s.page.getByTestId('song-dialog').getByRole('button', { name: '關閉' }).click();
  await expect.poll(() => (s.fake.songs.at(-1) as Listed).map((x) => x[1])).toEqual(['song-a', 'song-b']);
  const [[a], [b]] = s.fake.songs.at(-1) as Listed as [[string, string], [string, string]];

  // 控台在另一台電腦
  const other = await browser.newContext();
  const c = await openConsole(other);
  c.fake.say({ t: 'songs', v: [{ id: a, name: 'song-a' }, { id: b, name: 'song-b' }] });
  await c.tracks.filter({ hasText: 'song-a' }).click();
  await expect(c.page.getByTestId('music-now')).toHaveText('song-a');
  const picked = c.fake.lastMusic() as { picks: Record<string, string> };
  expect(picked.picks).toEqual({ standby: a });

  s.fake.say({ t: 'music', v: picked });
  await expect(s.bgm).toHaveAttribute('data-bgm', a);
  await expect.poll(async () => (await playing(s.page))[0] ?? 0).toBeGreaterThan(1);
  // 審查回歸：鍵盤的媒體鍵按停，會自己接著放
  await s.page.evaluate(() => (window as unknown as { songs: HTMLAudioElement[] }).songs.forEach((x) => x.pause()));
  await expect.poll(async () => (await playing(s.page)).length).toBe(1);
  s.fake.say({ t: 'scene', s: 'blackout' });
  await expect(s.bgm).toHaveAttribute('data-bgm', '');
  await expect.poll(() => playing(s.page), { timeout: 2000 }).toEqual([]);
  s.fake.say({ t: 'scene', s: 'standby' });
  await expect(s.bgm).toHaveAttribute('data-bgm', a);
  await expect.poll(async () => (await playing(s.page))[0] ?? 0).toBeGreaterThan(1);
  // 短的那首會循環；換回內建的，自己的那首真的停了
  s.fake.say({ t: 'music', v: { ...picked, picks: { standby: b } } });
  await expect(s.bgm).toHaveAttribute('data-bgm', b);
  await s.page.waitForTimeout(4000);
  expect((await playing(s.page)).length).toBe(1);
  s.fake.say({ t: 'music', v: { ...picked, picks: { standby: 'triumph' } } });
  await expect(s.bgm).toHaveAttribute('data-bgm', 'triumph');
  await expect.poll(() => playing(s.page), { timeout: 3000 }).toEqual([]);

  await s.page.reload();
  await expect(s.page.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  await expect.poll(() => (s.fake.songs.at(-1) as Listed).map((x) => x[0])).toEqual([a, b]);
  s.fake.say({ t: 'music', v: picked });
  await expect(s.bgm).toHaveAttribute('data-bgm', a);
  await s.page.mouse.move(600, 300);
  await s.page.mouse.move(640, 340);
  await s.page.getByTestId('stage-song-open').click();
  await s.page.getByRole('button', { name: '移除 song-a' }).click();
  await expect(s.bgm).toHaveAttribute('data-bgm', 'starlight');
  await expect.poll(() => (s.fake.songs.at(-1) as Listed).map((x) => x[0])).toEqual([b]);
  c.fake.say({ t: 'songs', v: [{ id: b, name: 'song-b' }] });
  c.fake.say({ t: 'stages', v: [{ s: 'standby', snd: 'on', bgm: 'starlight' }] });
  await expect(c.page.getByTestId('music-lost')).toContainText('放不出這首，先放推薦的');
  await other.close();
});

test('存進去之後檔案壞了：舞台改放推薦的，也不再告訴控台有這首', async ({ context }) => {
  const c = await openConsole(context);
  await c.more.click();
  await c.page.getByTestId('song-file').setInputFiles([A]);
  await expect(c.page.getByTestId('song-row')).toHaveCount(1);
  const id = await c.page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((ok) => { const r = indexedDB.open('fafa-media', 1); r.onsuccess = () => ok(r.result); });
    const files = db.transaction('files', 'readwrite').objectStore('files');
    const [row] = await new Promise<{ id: string }[]>((ok) => { const r = files.getAll(); r.onsuccess = () => ok(r.result as never); });
    await new Promise((ok) => { files.put({ ...row!, blob: new Blob(['x'], { type: 'audio/mpeg' }) }).onsuccess = ok; });
    db.close();
    return row!.id;
  });
  const s = await openStage(context);
  await expect.poll(() => (s.fake.songs.at(-1) as Listed | undefined)?.length).toBe(1);
  s.fake.say({ t: 'music', v: { on: true, vol: 70, picks: { standby: id } } });
  await expect(s.bgm).toHaveAttribute('data-bgm', 'starlight');
  await expect.poll(() => s.fake.songs.at(-1)).toEqual([]);
});

test('最多 20 首；最長的曲名在 320、375 與桌機都排得好；控台可以試聽這台有的', async ({ context }) => {
  const s = await openStage(context);
  await s.page.mouse.move(600, 300);
  await s.page.mouse.move(640, 340);
  await s.page.getByTestId('stage-song-open').click();
  const { readFileSync } = await import('node:fs');
  const buffer = readFileSync(B);
  const many = (n: number, from: number) => Array.from({ length: n }, (_, i) => ({ name: `二〇二七年度尾牙晚會董事長進場專用主題曲完整版 ${from + i}.mp3`, mimeType: 'audio/mpeg', buffer }));
  await s.page.getByTestId('song-file').setInputFiles(many(21, 1));
  await expect(s.page.getByTestId('song-row')).toHaveCount(20, { timeout: 20_000 });
  await expect(s.page.getByTestId('song-dialog').getByRole('alert')).toContainText('最多 20 首');
  await expect(s.page.getByTestId('song-add')).toBeDisabled();
  await expect.poll(() => (s.fake.songs.at(-1) as Listed).length).toBe(20);
  const listed = (s.fake.songs.at(-1) as Listed).map(([id, name]) => ({ id, name }));
  await s.page.close();
  for (const width of [320, 375, 1366]) {
    const c = await openConsole(context, {}, width);
    c.fake.say({ t: 'songs', v: listed });
    await expect(c.tracks.filter({ hasText: '自己的' })).toHaveCount(20);
    await c.more.click();
    await expect(c.more).toHaveText('自己的音樂（20）');
    await expectMobileLayoutOk(c.page);
    for (const t of (await c.card.locator('.clip-text').all()).slice(0, 2)) expect((await t.boundingBox())!.width).toBeGreaterThan(120);
    await c.tracks.filter({ hasText: '自己的' }).first().scrollIntoViewIfNeeded();
    await shot(c.page, `console-${width}-tracks`);
    await c.card.scrollIntoViewIfNeeded();
    await shot(c.page, `console-${width}-card`);
    await c.card.getByRole('button', { name: /^試聽/ }).first().click();
    await expect(c.card.getByRole('button', { name: /^停止試聽/ })).toHaveCount(1);
    // 審查回歸：和上面的曲目列共用，一次只響一個
    await c.page.getByRole('button', { name: '試聽 星光' }).click();
    await expect(c.page.getByRole('button', { name: '停止試聽 星光' })).toBeVisible();
    // 不重試：等下去短歌自己會放完，就看不出兩首曾經一起響
    expect(await c.page.getByRole('button', { name: /^停止試聽/ }).count()).toBe(1);
    // 審查回歸：舞台視窗還沒開，說得出為什麼選不到
    await expect(c.page.getByTestId('song-hidden')).toHaveCount(0);
    c.fake.say({ t: 'songs', v: [] });
    await expect(c.page.getByTestId('song-hidden')).toContainText('開啟舞台視窗');
    await expectMobileLayoutOk(c.page);
    await c.page.getByTestId('song-hidden').scrollIntoViewIfNeeded();
    await shot(c.page, `console-${width}-hidden`);
    await c.page.close();
  }
});
