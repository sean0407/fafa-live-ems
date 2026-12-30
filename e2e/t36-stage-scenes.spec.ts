import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { createServer, type ViteDevServer } from 'vite';
import { fakeAdmin, serveAdmin } from './fake-admin';
import { expectMobileLayoutOk, openAdmin, worstTextContrast } from './helpers';
import { drawAnyway, neverSlow, SCENE_ON } from './scene-on';
import { measure } from './stage-measure';

// 現場大螢幕的立體場景（宴會廳、摸彩箱、LED 牆）：每一種畫面的版面、揭曉前不露出得獎者、畫不動時退回平面版。
// 不用後端，開 apps/live/gallery 的樣張頁（solid=1）。設 SHOTS=<資料夾> 會存截圖，存完要逐張看過。
test.use(SCENE_ON);

const SHOTS = process.env.SHOTS;
const KINDS = [['roundtable', 'hall'], ['ticket', 'box'], ['broadcast', 'wall']] as const;
const SIZES = [{ width: 1920, height: 1080 }, { width: 1280, height: 720 }] as const;
const INTROS = ['intro-portrait', 'intro-landscape', 'intro-text', 'intro-name', 'intro-long-photo', 'intro-long', 'intro-full', 'intro-rare'];
const STATES = ['own-standby', 'own-welcome', 'own-welcome-qr', 'own-rules', 'own-winners', 'own-cheer', ...INTROS, 'standby', 'standby-long', 'hold', 'welcome-qr', 'welcome-noqr', 'draw-ready', 'draw-ready-bonus', 'draw-one', 'draw-one-four', 'draw-one-long', 'draw-one-void', 'draw-3', 'draw-5', 'draw-10', 'draw-20', 'draw-50', 'long-20', 'long-50', 'winners-long', 'rules-claim'];
/** 字數是一般情況的：名字與獎項一個字都不能少 */
const WHOLE = [...INTROS, 'own-standby', 'own-welcome', 'own-rules', 'own-winners', 'standby', 'hold', 'welcome-qr', 'welcome-noqr', 'draw-ready', 'draw-one', 'draw-one-four', 'draw-one-void', 'draw-3', 'draw-10'];

let server: ViteDevServer;
let base = '';
test.beforeAll(async () => {
  server = await createServer({
    configFile: false, root: resolve('apps/live'), publicDir: resolve('apps/api/public'), plugins: [react()], logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, strictPort: false },
  });
  await server.listen();
  const address = server.httpServer!.address();
  if (!address || typeof address === 'string') throw new Error('樣張頁的伺服器沒有開起來');
  base = `http://127.0.0.1:${address.port}/gallery/index.html`;
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});
test.afterAll(async () => { await server?.close(); });

const frame = (page: Page) => page.locator('.stage-frame').first();
/** 打開一個畫面；回傳過程中的錯誤 */
async function open(page: Page, theme: string, state: string, extra: Record<string, string> = {}): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}?${new URLSearchParams({ theme, state, solid: '1', ...extra })}`);
  await page.evaluate(() => document.fonts.ready);
  return errors;
}

for (const [theme, kind] of KINDS) for (const size of SIZES) test(`立體場景 ${kind} ${size.width}：每個畫面都演得出來，字沒有跑出去、被切掉或擠扁 @layout`, async ({ page }) => {
  test.setTimeout(240_000);
  await drawAnyway(page);
  // 減少動態時直接畫最後的樣子：沒有顯示卡的電腦也量得到
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize(size);
  for (const state of STATES) {
    const errors = await open(page, theme, state);
    await expect(frame(page), `${kind} ${state} 有演`).toHaveAttribute('data-live', kind, { timeout: 30_000 });
    await expect(page.locator('.stage-scene > canvas')).toHaveCount(1);
    await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; }' });
    await page.waitForTimeout(250);
    const m = await measure(page);
    const where = `${kind} ${state} ${size.width}`;
    expect.soft(m.out, `${where}：跑出畫框`).toEqual([]);
    expect.soft(m.clipped, `${where}：字被切到`).toEqual([]);
    expect.soft(m.squeezed, `${where}：擠成直排`).toEqual([]);
    expect.soft(m.outside, `${where}：超出自己那一塊`).toEqual([]);
    // 場景裡畫的招呼（宴會廳的大螢幕）也不能被切掉；自己寫的歡迎牆標題一定有一個地方看得到
    if (state === 'own-standby' && kind === 'hall') expect.soft(Number(await page.locator('.stage-scene > canvas').getAttribute('data-wide')), `${where}：場內螢幕的字`).toBeLessThanOrEqual(93);
    if (state.startsWith('own-welcome')) expect.soft(await frame(page).evaluate((el) => (el as HTMLElement).innerText), where).toContain('歡迎回家辛苦了');
    expect.soft(m.scroll, `${where}：出現捲軸`).toBe(false);
    if (WHOLE.includes(state)) expect.soft([...m.ellipsis, ...m.cutNames], `${where}：字被截掉`).toEqual([]);
    expect.soft(errors, where).toEqual([]);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${kind}-${state}-${size.width}.png` });
  }
});

for (const [theme, kind] of KINDS) test(`立體場景 ${kind}：自訂主色、logo、背景圖、彩排與離線標示都還在 @layout`, async ({ page }) => {
  test.setTimeout(120_000);
  await drawAnyway(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize(SIZES[1]);
  // 黃的有背景圖（紙縮小、標示在紙外面），藍的沒有（標示在畫面裡，不能壓到字）；藍的順便看只有 18 人的場
  for (const [primary, extra] of [['#ffd60a', { bg: '1' }], ['#123e9c', { total: '18' }]] as [string, Record<string, string>][]) for (const state of ['standby', 'intro-portrait', 'intro-text', 'intro-full', 'welcome-qr', 'welcome-noqr', 'draw-ready', 'draw-one', 'draw-one-long', 'draw-10', 'draw-50']) {
    const errors = await open(page, theme, state, { primary, marks: '1', logo: '1', ...extra });
    await expect(frame(page)).toHaveAttribute('data-live', kind, { timeout: 30_000 });
    await expect(page.locator('.stage-marks')).toContainText('彩排');
    await expect(page.locator('.logo-chip').first()).toBeVisible();
    await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; }' });
    // 名牌的字會先縮到放得下才定位：剛打開那一瞬間還沒排好，等它排好再量
    const bad = async () => { const m = await measure(page); return [...m.out, ...m.clipped, ...m.outside]; };
    await expect.poll(bad, { message: `${kind} ${state} ${primary}`, timeout: 5000 }).toEqual([]);
    expect(errors).toEqual([]);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${kind}-${state}-${primary.slice(1)}.png` });
  }
});

for (const [theme, kind] of [...KINDS, ['roundtable', 'flat']] as const) test(`出場 ${kind}：三種類型的進場動畫各不相同，演完字都看得到；減少動態時直接顯示（AC-ENT-04）`, async ({ page }) => {
  await drawAnyway(page);
  await page.setViewportSize(SIZES[1]);
  const extra: Record<string, string> = kind === 'flat' ? { solid: '0' } : {};
  const moves = () => page.locator('.stage-panel.intro').evaluate((el) => [el.querySelector('.stage-card')!, ...el.querySelectorAll('.stage-title, .intro-photo')].map((x) => getComputedStyle(x).animationName).filter((n) => n !== 'none').join());
  const seen = new Set<string>();
  for (const state of ['intro-name', 'intro-landscape', 'intro-text']) {
    const errors = await open(page, theme, state, extra);
    if (kind !== 'flat') await expect(frame(page)).toHaveAttribute('data-live', kind, { timeout: 30_000 });
    seen.add(await moves());
    if (SHOTS) for (const n of [1, 2, 3]) { await page.screenshot({ path: `${SHOTS}/move-${kind}-${state}-${n}.png` }); await page.waitForTimeout(80); }
    await page.locator('.stage-panel.intro').evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
    for (const p of await page.locator('.stage-panel.intro p').all()) expect(await p.evaluate((el) => getComputedStyle(el).transform === 'none' && el.getBoundingClientRect().width > 20)).toBe(true);
    // 場景真的還在演：第一格出錯的話，之後整面都停在那裡
    expect(errors, state).toEqual([]);
  }
  expect(seen).not.toContain('');
  expect(seen.size).toBe(3);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page, theme, 'intro-landscape', extra);
  expect(await moves()).toBe('');
});

// 線上走流程回歸：牌有高度上限，寬度跟著縮，整排停在格子左邊
for (const [theme, kind, solid] of [...KINDS.map(([t, k]) => [t, k, '1'] as const), ...['roundtable', 'newspaper', 'broadcast', 'ticket'].map((t) => [t, `flat-${t}`, '0'] as const)]) test(`翻牌牆 ${kind}：轉動時整排牌置中，不貼著獎項名稱，也不蓋到下面的字 @layout`, async ({ page }) => {
  test.setTimeout(240_000);
  await drawAnyway(page);
  await neverSlow(page);
  await page.setViewportSize({ width: 1280, height: 720 });
  for (const state of ['cards-spin-2', 'cards-spin-3', 'cards-spin-50']) {
    const errors = await open(page, theme, state, { solid });
    if (solid === '1') await expect(frame(page)).toHaveAttribute('data-live', kind, { timeout: 30_000 });
    await expect(page.getByTestId('flip-wall').locator('li').first()).toBeVisible();
    await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; }' });
    await page.waitForTimeout(250);
    const m = await page.evaluate(() => {
      const box = (q: string) => [...document.querySelectorAll(q)].map((e) => e.getBoundingClientRect());
      const cards = box('.flip-wall li'), wall = box('.flip-wall')[0]!, title = box('.draw-prize')[0]!, foot = box('.stage-foot')[0]!;
      const top = Math.min(...cards.map((c) => c.top)), row = cards.filter((c) => Math.abs(c.top - top) < 2);
      return { left: Math.min(...row.map((c) => c.left)) - wall.left, right: wall.right - Math.max(...row.map((c) => c.right)), under: top - title.bottom, beside: Math.min(...cards.map((c) => c.left)) - title.right, foot: foot.top - Math.max(...cards.map((c) => c.bottom)), shape: cards[0]!.width / cards[0]!.height };
    });
    const where = `${kind} ${state}`;
    expect.soft(Math.abs(m.left - m.right), `${where}：左右留白一樣`).toBeLessThanOrEqual(2);
    expect.soft(Math.max(m.under, m.beside), `${where}：和獎項名稱有間隔`).toBeGreaterThanOrEqual(state === 'cards-spin-50' ? 12 : 20);
    // 宴會廳的大螢幕有透視，量到的比例會差一點點
    expect.soft(Math.abs(m.shape - (kind === 'flat-roundtable' ? 1 : 2.5)), `${where}：牌沒有被壓扁`).toBeLessThan(0.2);
    expect.soft(m.foot, `${where}：沒有蓋到下面的字`).toBeGreaterThanOrEqual(0);
    // 量的時候要真的還在演立體版，不能是退回去的平面版
    if (solid === '1') await expect.soft(frame(page), where).toHaveAttribute('data-live', kind, { timeout: 1 });
    expect.soft(errors, where).toEqual([]);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${kind}-${state}.png` });
  }
});

// 線上走流程回歸：抽 2～5 位時左右留白被歸零，名字貼著邊，圓桌的圓角還會切到字
for (const theme of ['roundtable', 'broadcast']) test(`平面版 ${theme}：滾動的名字不貼邊、不被圓角切到 @layout`, async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  for (const state of ['slot-spin-2', 'slot-spin-6', 'slot-spin-20']) {
    await open(page, theme, state, { solid: '0' });
    await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; }' });
    const inset = await page.locator('.reel.spinning').evaluateAll((all) => all.map((el) => el.querySelector('span')!.getBoundingClientRect().left - el.getBoundingClientRect().left));
    expect(inset.length, state).toBeGreaterThan(1);
    expect.soft(Math.min(...inset), `${theme} ${state}`).toBeGreaterThanOrEqual(theme === 'roundtable' ? 24 : 12);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${theme}-${state}.png` });
  }
});

for (const [theme, kind] of KINDS) test(`立體場景 ${kind}：轉動時頁面上找不到得獎者，揭曉後才出現`, async ({ page }) => {
  await drawAnyway(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page, theme, 'play-slot-1', { ms: '20000' });
  await expect(page.locator('.stage-panel.draw')).toHaveAttribute('data-phase', 'spinning');
  await expect(frame(page)).toHaveAttribute('data-live', kind, { timeout: 15_000 });
  expect(await page.content()).not.toContain('王小明');
  await expect(page.locator('.stage-panel.draw')).toHaveAttribute('data-phase', 'revealed', { timeout: 30_000 });
  await expect(page.locator('.reel').first()).toContainText('王小明');
});

/** 平面版真的看得到：場景收掉、名字與獎項都在畫面上 */
async function seenFlat(page: Page, theme: string) {
  await expect(frame(page)).not.toHaveAttribute('data-live', /.+/);
  await expect(frame(page)).toHaveAttribute('data-theme', theme);
  // 主辦沒自己選主色：換回平面版原本的配色，字才夠清楚
  await expect.poll(() => frame(page).evaluate((el) => (el as HTMLElement).style.getPropertyValue('--primary'))).toBe({ roundtable: '#d9232e', broadcast: '#ffd60a', ticket: '#0c5a47' }[theme]);
  await expect(page.locator('.reel').first()).toBeVisible();
  expect(await page.locator('.reel span').first().evaluate((el) => { const s = getComputedStyle(el), b = el.getBoundingClientRect(); return s.visibility === 'visible' && Number(s.opacity) === 1 && b.width > 40; }), '名字看得到').toBe(true);
}

test('顯示卡不能用、省流量：一開始就是平面版，名字照樣看得到', async ({ page }) => {
  await page.addInitScript(() => {
    if (new URLSearchParams(location.search).get('theme') === 'ticket') Object.defineProperty(navigator, 'connection', { value: { saveData: true }, configurable: true });
    const real = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, o?: object) { return /webgl/.test(kind) ? null : real.call(this, kind as '2d', o); } as typeof real;
  });
  for (const [theme] of KINDS) {
    const errors = await open(page, theme, 'draw-one');
    await page.waitForTimeout(1_200);
    await seenFlat(page, theme);
    expect(errors, theme).toEqual([]);
  }
});

for (const [theme, kind] of [KINDS[0], KINDS[2]]) test(`立體場景 ${kind}：顯示卡中途把畫面收走，先自己重來一次；第二次就留在平面版`, async ({ page }) => {
  await drawAnyway(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page, theme, 'draw-one');
  const lose = () => page.locator('.stage-scene > canvas').evaluate((el: HTMLCanvasElement) => { el.dataset.lost = '1'; (el.getContext('webgl2') ?? el.getContext('webgl'))!.getExtension('WEBGL_lose_context')!.loseContext(); });
  await expect(frame(page)).toHaveAttribute('data-live', kind, { timeout: 30_000 });
  await lose();
  await expect(page.locator('.stage-scene > canvas:not([data-lost])'), '換了一張新的畫布').toHaveCount(1, { timeout: 30_000 });
  await expect(frame(page)).toHaveAttribute('data-live', kind, { timeout: 30_000 });
  await lose();
  await expect(page.locator('.stage-scene > canvas')).toHaveCount(0);
  await seenFlat(page, theme);
});

for (const width of [320, 375, 1366] as const) test(`後台外觀（${width} 寬）：選場景、大預覽當場演出來；關掉立體場景就換回平面版；沒存之前不送出 @layout`, async ({ page }) => {
  test.setTimeout(120_000);
  const admin = await serveAdmin();
  try {
    await drawAnyway(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width, height: 768 });
    const sent: unknown[] = [];
    page.on('request', (r) => { if (r.method() === 'PUT' && r.url().endsWith('/look')) sent.push(r.postDataJSON()); });
    await fakeAdmin(page, { people: 30, prizes: 3 });
    await page.goto(`${admin.base}/app/`);
    await page.getByRole('button', { name: '管理' }).click();
    await expect(page.getByTestId('overview')).toHaveAttribute('data-ready', 'yes');
    await openAdmin(page, 'look');
    const stage = page.getByTestId('preview-stage'), picker = page.getByTestId('theme-picker');
    for (const [theme, kind, label] of [['roundtable', 'hall', '宴會廳'], ['ticket', 'box', '摸彩箱'], ['broadcast', 'wall', 'LED 牆']] as const) {
      await picker.getByRole('radio', { name: label }).check();
      await expect(stage, label).toHaveAttribute('data-live', kind, { timeout: 30_000 });
      await expectMobileLayoutOk(page);
      if (SHOTS) { await stage.scrollIntoViewIfNeeded(); await page.waitForTimeout(700); await page.screenshot({ path: `${SHOTS}/admin-${kind}-${width}.png`, fullPage: true }); }
    }
    // 得獎者那一頁也是同一個場景
    await openAdmin(page, 'winner');
    await expect(stage).toHaveAttribute('data-live', 'wall', { timeout: 30_000 });
    if (SHOTS) { await page.waitForTimeout(700); await page.screenshot({ path: `${SHOTS}/admin-winner-${width}.png` }); }
    await openAdmin(page, 'look');
    // 號外沒有立體場景：開關收起來
    await picker.getByRole('radio', { name: '號外' }).check();
    await expect(page.getByTestId('scene-on')).toHaveCount(0);
    await expect(stage).not.toHaveAttribute('data-live', /.+/);
    // 關掉：換回平面版與它的預設主色，名稱也跟著換；還沒存就不送
    await picker.getByRole('radio', { name: '摸彩箱' }).check();
    await expect(page.getByLabel('色碼')).toHaveValue('#c8200f');
    await page.getByTestId('scene-on').uncheck();
    await expect(stage).toHaveAttribute('data-theme', 'ticket');
    await expect(stage).not.toHaveAttribute('data-live', /.+/);
    await expect(page.locator('.stage-scene')).toHaveCount(0);
    await expect(page.getByLabel('色碼')).toHaveValue('#0c5a47');
    await expect(page.getByTestId('theme-unsaved')).toContainText('摸彩券');
    expect((await worstTextContrast(stage)).ratio).toBeGreaterThanOrEqual(4.5);
    await expectMobileLayoutOk(page);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/admin-flat-${width}.png`, fullPage: true });
    expect(sent).toEqual([]);
    await page.getByRole('button', { name: '儲存主題' }).click();
    await expect.poll(() => sent).toEqual([{ theme: 'ticket', flat: true }]);
  } finally { await admin.server.close(); }
});

test('顯示卡隔很久又收走一次：不算連續失敗，照樣自己重來', async ({ page }) => {
  test.setTimeout(120_000);
  await drawAnyway(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  // 「穩定演了十分鐘」縮成一秒，其他計時照常
  await page.addInitScript(() => { const real = window.setTimeout; window.setTimeout = ((f: () => void, ms?: number, ...rest: []) => real(f, ms === 600_000 ? 1_000 : ms, ...rest)) as typeof window.setTimeout; });
  await open(page, 'broadcast', 'standby');
  const lose = () => page.locator('.stage-scene > canvas').evaluate((el: HTMLCanvasElement) => { el.dataset.lost = '1'; (el.getContext('webgl2') ?? el.getContext('webgl'))!.getExtension('WEBGL_lose_context')!.loseContext(); });
  for (let i = 0; i < 3; i += 1) {
    await expect(page.locator('.stage-scene > canvas:not([data-lost])'), `第 ${i + 1} 次`).toHaveCount(1, { timeout: 30_000 });
    await expect(frame(page)).toHaveAttribute('data-live', 'wall', { timeout: 30_000 });
    await page.waitForTimeout(1_500);
    if (i < 2) await lose();
  }
});

test('摸彩箱：先開小視窗再放到全螢幕，券照新的大小重新倒一箱', async ({ page }) => {
  test.setTimeout(120_000);
  await drawAnyway(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 800, height: 450 });
  const errors = await open(page, 'ticket', 'standby');
  await expect(frame(page)).toHaveAttribute('data-live', 'box', { timeout: 30_000 });
  await page.locator('.stage-scene > canvas').evaluate((el: HTMLCanvasElement) => { el.dataset.old = '1'; });
  await page.setViewportSize({ width: 1920, height: 1080 });
  await expect(page.locator('.stage-scene > canvas:not([data-old])')).toHaveCount(1);
  await expect(page.locator('.stage-scene > canvas')).toHaveCount(1);
  await page.waitForTimeout(1_500);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/box-resized.png` });
  expect(errors).toEqual([]);
});
