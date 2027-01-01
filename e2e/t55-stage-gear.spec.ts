import { mkdirSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { FAKE_EVENT, fakeConsole, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk, openTab, seePane } from './helpers';

// 控台遙控舞台的音量、靜音、立體場景；舞台開場前有準備用的設定列，開場後不出現（AC-CON-08、09）。設 SHOTS=資料夾 會存截圖。

const SHOTS = process.env.SHOTS;
let server: ViteDevServer;
let base = '';
test.beforeAll(async () => { ({ server, base } = await serveConsole()); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await server?.close(); });
const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` }); };
async function open(context: BrowserContext, what: 'console' | 'stage', o: FakeOptions = {}) {
  const page = await context.newPage();
  const fake = await fakeConsole(page, o);
  await page.goto(`${base}/live/${what}/${FAKE_EVENT}`);
  if (what === 'stage') await expect(page.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  else await expect(page.getByTestId('console-status')).toHaveText('已連線');
  return { page, fake };
}

for (const width of [1366, 375, 320]) {
  test(`控台（${width} 寬）：最上面調音量、靜音，「設備」關立體場景，照舞台回報的顯示`, async ({ context }) => {
    const { page, fake } = await open(context, 'console', { solid: true, stages: [{ s: 'standby', snd: 'on', vol: 70, solid: true }] });
    await page.setViewportSize({ width, height: 768 });
    await seePane(page, 'air');
    const range = page.getByTestId('stage-vol-range');
    const mute = page.getByTestId('stage-mute');
    await expect(range).toHaveValue('70');
    await expectMobileLayoutOk(page);
    await shot(page, `gear-${width}`);
    await range.fill('40');
    await expect.poll(() => fake.gears).toEqual([{ on: true, vol: 40 }]);
    await mute.click();
    await expect(mute).toHaveText('靜音中');
    await expect.poll(() => fake.gears.at(-1)).toEqual({ on: false, vol: 40 });
    // 舞台回報的和手上的不一樣：過一下照舞台的
    fake.say({ t: 'stages', v: [{ s: 'standby', snd: 'off', vol: 35, solid: true }] });
    await expect(range).toHaveValue('35', { timeout: 5000 });
    await expect(page.getByTestId('stage-alert')).toContainText('大螢幕靜音中');
    await mute.click();
    await expect.poll(() => fake.gears.at(-1)).toEqual({ on: true, vol: 35 });
    await openTab(page, 'gear');
    await page.getByTestId('gear-solid').click();
    await expect.poll(() => fake.gears.at(-1)).toEqual({ solid: false });
    fake.say({ t: 'stages', v: [{ s: 'standby', snd: 'on', vol: 35, solid: false, flat: true }] });
    await expect(page.getByTestId('gear-solid')).not.toBeChecked();
    await expectMobileLayoutOk(page);
  });
}

test('舞台還沒有聲音：控台按「打開聲音」就重新載入由這台打開的舞台；靜音時同一顆直接打開', async ({ context }) => {
  const { page, fake } = await open(context, 'console', { stages: [{ s: 'standby', snd: 'on', vol: 70 }] });
  const [stage] = await Promise.all([context.waitForEvent('page'), page.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await stage.waitForURL(/\/live\/stage\//);
  fake.say({ t: 'stages', v: [{ s: 'standby', snd: 'wait', vol: 70 }] });
  for (const at of ['stage-wake', 'stage-alert-wake']) {
    const again = stage.waitForRequest((r) => r.isNavigationRequest() && /\/live\/stage\/[^?]+\?r=\d+/.test(r.url()));
    await page.getByTestId(at).click();
    await again;
  }
  // 視窗關了、提示也按過「知道了」：再按上面那顆，說明要出現
  await page.getByTestId('stage-alert').getByRole('button', { name: '知道了' }).click();
  await stage.close();
  await page.getByTestId('stage-wake').click();
  await expect(page.getByTestId('stage-alert')).toContainText('要在舞台那台電腦的畫面上點一下');
  await page.getByTestId('stage-alert').getByRole('button', { name: '知道了' }).click();
  await page.getByTestId('stage-wake').click();
  await expect(page.getByTestId('stage-alert')).toBeVisible();
  // 放影片時不重新載入
  fake.say({ t: 'stages', v: [{ s: 'standby', snd: 'wait', vol: 70, video: 1000 }] });
  await expect(page.getByTestId('stage-wake')).toBeDisabled();
  fake.say({ t: 'stages', v: [{ s: 'standby', snd: 'on', vol: 70 }] });
  await expect(page.getByTestId('stage-wake')).toHaveCount(0);
  await expect(page.getByTestId('stage-alert')).toHaveCount(0);
  fake.say({ t: 'stages', v: [{ s: 'standby', snd: 'off', vol: 70 }] });
  await page.getByTestId('stage-alert-wake').click();
  await expect.poll(() => fake.gears.at(-1)).toEqual({ on: true, vol: 70 });
});

test('沒有舞台、舊版的舞台、只能看的控台：按不動', async ({ context }) => {
  const { page, fake } = await open(context, 'console', { stages: [] });
  await expect(page.getByTestId('stage-vol-range')).toBeDisabled();
  await expect(page.getByTestId('stage-vol')).toHaveAttribute('title', '大螢幕還沒連上');
  fake.say({ t: 'stages', v: [{ s: 'standby', snd: 'on' }] });
  await expect(page.getByTestId('stage-vol')).toHaveAttribute('title', /版本太舊/);
  const other = await open(context, 'console', { holder: 'other', stages: [{ s: 'standby', snd: 'on', vol: 70 }] });
  await expect(other.page.getByTestId('stage-vol-range')).toHaveValue('70');
  await expect(other.page.getByTestId('stage-mute')).toBeDisabled();
});

test('舞台照做並回報，重新整理還記得；斷線時同一台電腦的控台照樣調得到', async ({ context }) => {
  const stage = await open(context, 'stage', { report: true, solid: true });
  const sound = stage.page.getByTestId('stage-sound');
  const last = () => stage.fake.shown.at(-1);
  await expect.poll(last).toMatchObject({ vol: 70, solid: true });
  stage.fake.say({ t: 'gear', v: { on: true, vol: 25 } });
  await expect.poll(last).toMatchObject({ vol: 25 });
  stage.fake.say({ t: 'gear', v: { on: false, vol: 25 } });
  await expect(sound).toHaveAttribute('data-on', 'false');
  await expect.poll(last).toMatchObject({ snd: 'off' });
  stage.fake.say({ t: 'gear', v: { solid: false } });
  await expect.poll(last).toMatchObject({ solid: false, flat: true });
  await stage.page.reload();
  await expect.poll(last).toMatchObject({ snd: 'off', vol: 25, solid: false });
  // 控台斷線：用這台存的設定，直接告訴舞台視窗
  const desk = await open(context, 'console', { solid: true });
  desk.fake.drop();
  await expect(desk.page.getByTestId('stage-vol-range')).toHaveValue('25');
  await expect(desk.page.getByTestId('stage-mute')).toHaveText('靜音中');
  await desk.page.getByTestId('stage-mute').click();
  await expect(sound).toHaveAttribute('data-on', 'true');
  await desk.page.getByTestId('stage-vol-range').fill('60');
  await expect.poll(last).toMatchObject({ snd: expect.stringMatching(/on|wait/), vol: 60 });
  await openTab(desk.page, 'gear');
  await desk.page.getByTestId('gear-solid').click();
  await expect.poll(last).toMatchObject({ solid: true });
});

test('舞台：還沒開場時設定列一直在、選得到檔案；開場後滑鼠怎麼動都不出現，按 S 才叫得出來', async ({ context }) => {
  const { page, fake } = await open(context, 'stage', { report: true, solid: true, idle: true, intros: 2 });
  await page.setViewportSize({ width: 1280, height: 720 });
  const panel = page.getByTestId('stage-sound-panel');
  await expect(page.getByTestId('stage-prep')).toContainText('開場前準備');
  await expect(panel).toHaveCSS('opacity', '1');
  for (const id of ['stage-rescue-open', 'stage-clip-open', 'stage-song-open', 'stage-sound-volume', 'stage-solid-toggle']) await expect(page.getByTestId(id)).toBeVisible();
  await page.waitForTimeout(4500);
  await expect(panel).toHaveCSS('opacity', '1');
  await shot(page, 'prep-1280');
  await page.setViewportSize({ width: 320, height: 640 });
  await expectMobileLayoutOk(page);
  await shot(page, 'prep-320');
  await page.setViewportSize({ width: 1280, height: 720 });
  fake.say({ t: 'control', epoch: 1 });
  await expect(page.getByTestId('stage-prep')).toHaveCount(0);
  await expect(panel).toHaveCSS('opacity', '0');
  for (const [x, y] of [[100, 100], [900, 500], [1200, 690]] as const) await page.mouse.move(x, y, { steps: 4 });
  await page.mouse.click(600, 300);
  await expect(panel).toHaveCSS('opacity', '0');
  await expect(page.getByTestId('stage-sound-unlock')).toHaveCount(0);
  await page.keyboard.press('Control+KeyS').catch(() => undefined);
  await expect(panel).not.toHaveAttribute('data-shown', 'true');
  await page.keyboard.press('KeyS');
  await expect(panel).toHaveCSS('opacity', '1');
  await expect(panel).toHaveCSS('opacity', '0', { timeout: 8000 });
});

test('審查回歸：音量 0 時按「靜音中」真的會有聲音；兩台舞台時，自己關掉聲音的那台不會被打開；斷線時說明只管這台', async ({ context }) => {
  const { page, fake } = await open(context, 'console', { stages: [{ s: 'standby', snd: 'off', vol: 0 }] });
  await page.getByTestId('stage-mute').click();
  await expect.poll(() => fake.gears.at(-1)).toEqual({ on: true, vol: 40 });
  const pair = (a: string) => fake.say({ t: 'stages', v: [{ s: 'standby', snd: a, vol: 50 }, { s: 'standby', snd: 'off', vol: 70 }] });
  pair('on');
  await expect(page.getByTestId('stage-vol-range')).toHaveValue('50', { timeout: 5000 });
  await page.getByTestId('stage-vol-range').fill('65');
  await expect.poll(() => fake.gears.at(-1)).toEqual({ on: true, vol: 65, keep: true });
  await page.getByTestId('stage-mute').click();
  await expect.poll(() => fake.gears.at(-1)).toEqual({ on: false, vol: 65 });
  await page.getByTestId('stage-mute').click();
  await expect.poll(() => fake.gears.at(-1)).toEqual({ on: true, vol: 65, keep: true });
  fake.drop();
  await expect(page.getByTestId('stage-vol-here')).toHaveText('只管這台電腦');
  // 舞台這一邊：自己按掉的留著關；控台關的，控台打得開
  const stage = await open(context, 'stage', { report: true });
  const on = stage.page.getByTestId('stage-sound');
  await stage.page.keyboard.press('KeyS');
  await stage.page.getByTestId('stage-sound-toggle').click();
  await expect(on).toHaveAttribute('data-on', 'false');
  stage.fake.say({ t: 'gear', v: { on: true, vol: 30, keep: true } });
  await expect.poll(() => stage.fake.shown.at(-1)).toMatchObject({ snd: 'off', vol: 30 });
  stage.fake.say({ t: 'gear', v: { on: true, vol: 30 } });
  await expect(on).toHaveAttribute('data-on', 'true');
  stage.fake.say({ t: 'gear', v: { on: false, vol: 30 } });
  await expect(on).toHaveAttribute('data-on', 'false');
  stage.fake.say({ t: 'gear', v: { on: true, vol: 30, keep: true } });
  await expect(on).toHaveAttribute('data-on', 'true');
});
