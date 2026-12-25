import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { createServer, type ViteDevServer } from 'vite';

// T11a：翻牌牆、彩球機（AC-DRW-08）。開 apps/live/gallery 的樣張頁，不用後端。
// - 四種主題、1920×1080 與 1280×720：轉動中與揭曉的畫面沒有東西跑出畫框。
// - 順不順：從轉動到揭曉 50 位，量每一個畫格的間隔（95% 在 20 毫秒內、沒有超過 100 毫秒的停頓）；
//   處理器降速 4 倍時 95% 在 50 毫秒內。
// - 系統設定「減少動態效果」：不轉、不翻，揭曉時第一個畫面就是全部。
// SHOTS=<資料夾> 時存截圖。

const THEMES = ['roundtable', 'newspaper', 'broadcast', 'ticket'] as const;
const STILLS = ['cards-spin-50', 'cards-spin-3', 'balls-spin-10', 'cards-50', 'balls-10'];
const SHOTS = process.env.SHOTS;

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

const open = async (page: Page, query: Record<string, string>) => {
  await page.goto(`${base}?${new URLSearchParams(query)}`);
  await expect(page.locator('.stage-frame').first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
};

/** 畫框外面的東西（動畫的球在機器裡轉，用機器的框量；被切掉看不到的部門不算；其他用元素自己的框）。 */
const outside = (page: Page) => page.evaluate(() => {
  const frame = document.querySelector('.stage-frame')!.getBoundingClientRect();
  return Array.from(document.querySelectorAll('.stage-frame .stage-panel *'))
    .filter((el) => !el.closest('.ball-drum'))
    // 部門放不下時換到被切掉的第二行，看不到：不算
    .filter((el) => { const box = el.closest('.reel-dept'); return !box || box === el || el.getBoundingClientRect().top < box.getBoundingClientRect().bottom - 1; })
    .filter((el) => { const b = el.getBoundingClientRect(); return b.width > 0 && (b.left < frame.left - 1 || b.right > frame.right + 1 || b.top < frame.top - 1 || b.bottom > frame.bottom + 1); })
    .map((el) => `${el.className || el.tagName}`);
});

test('翻牌牆、彩球機：四種主題的轉動與揭曉畫面都在畫框裡', async ({ page }) => {
  for (const size of [{ width: 1920, height: 1080 }, { width: 1280, height: 720 }]) {
    await page.setViewportSize(size);
    for (const theme of THEMES) {
      for (const state of STILLS) {
        await open(page, { theme, state });
        await expect(page.getByTestId('stage-draw')).toHaveAttribute('data-anim', state.startsWith('cards') ? 'cards' : 'balls');
        expect(await outside(page), `${theme} ${state} ${size.width}`).toEqual([]);
        if (state === 'cards-spin-50') await expect(page.getByTestId('flip-wall').locator('li')).toHaveCount(50);
        if (state === 'balls-spin-10') await expect(page.getByTestId('ball-drum').locator('.ball')).not.toHaveCount(0);
        if (SHOTS && size.width === 1920) await page.screenshot({ path: `${SHOTS}/t11-${theme}-${state}.png` });
      }
    }
  }
});

/** 從開頁開始量 ms 毫秒內每個畫格的間隔。 */
const frames = (page: Page, ms: number) => page.evaluate((ms) => new Promise<number[]>((done) => {
  const out: number[] = [];
  let last = performance.now();
  const end = last + ms;
  const step = (t: number) => { out.push(t - last); last = t; if (t < end) requestAnimationFrame(step); else done(out); };
  requestAnimationFrame(step);
}), ms);
const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length * 0.95)]!;

test('從轉動到揭曉 50 位畫面流暢（一般與處理器降速 4 倍）', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1920, height: 1080 });
  const cdp = await page.context().newCDPSession(page);
  for (const [rate, limit] of [[1, 20], [4, 50]] as const) {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate });
    for (const state of ['play-slot-10', 'play-cards-50', 'play-balls-50']) {
      await open(page, { theme: 'ticket', state });
      // 轉動 1.5 秒＋揭曉 50 位一位接一位，量 6 秒
      const xs = (await frames(page, 6000)).slice(2);
      await expect(page.getByTestId('stage-draw')).toHaveAttribute('data-settled', 'true', { timeout: 10_000 });
      expect(p95(xs), `${state} 降速 ${rate} 倍：95% 的畫格 ${p95(xs).toFixed(1)} 毫秒`).toBeLessThanOrEqual(limit);
      if (rate === 1) expect(Math.max(...xs), `${state} 最長的停頓`).toBeLessThanOrEqual(100);
      await expect(page.getByTestId('draw-winner')).toHaveCount(state === 'play-slot-10' ? 10 : 50);
      // 進場動畫跑完就拿掉，換頁時不會再翻一次
      await expect(page.getByTestId('draw-winners')).not.toHaveAttribute('data-enter', /./);
    }
  }
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
});

test('審查回歸：翻牌牆、彩球機揭曉的第一個畫面就是「還沒翻開」，不會先閃一下全部名字', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  // 在每次畫面變動時（畫出來之前）記下第一個揭曉畫面的樣子
  await page.addInitScript(() => {
    const w = window as unknown as { firstReveal?: { enter: string | null; settled: string | null } };
    new MutationObserver(() => {
      if (w.firstReveal) return;
      const el = document.querySelector('[data-testid="stage-draw"][data-phase="revealed"]');
      if (!el) return;
      w.firstReveal = { enter: el.querySelector('[data-testid="draw-winners"]')?.getAttribute('data-enter') ?? null, settled: el.getAttribute('data-settled') };
    }).observe(document, { subtree: true, childList: true, attributes: true });
  });
  for (const [state, anim] of [['play-cards-50', 'cards'], ['play-balls-50', 'balls']] as const) {
    await open(page, { theme: 'ticket', state });
    await expect(page.getByTestId('stage-draw')).toHaveAttribute('data-settled', 'true', { timeout: 15_000 });
    expect(await page.evaluate(() => (window as unknown as { firstReveal?: unknown }).firstReveal), state).toEqual({ enter: anim, settled: 'false' });
  }
});

test('系統設定「減少動態效果」：不轉、不翻，揭曉時直接顯示全部', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1280, height: 720 });
  for (const a of ['cards', 'balls']) {
    await open(page, { theme: 'broadcast', state: `play-${a}-50` });
    await expect(page.getByTestId('stage-draw')).toHaveAttribute('data-anim', 'none');
    await expect(page.getByTestId('stage-draw')).toContainText('抽獎中⋯');
    await expect(page.getByTestId('flip-wall')).toHaveCount(0);
    await expect(page.getByTestId('ball-drum')).toHaveCount(0);
    await expect(page.getByTestId('draw-winner')).toHaveCount(50, { timeout: 5000 });
    // 第一個揭曉的畫面就是全部（沒有一位接一位）
    await expect(page.getByTestId('stage-draw')).toHaveAttribute('data-settled', 'true');
    await expect(page.getByTestId('draw-winners')).not.toHaveAttribute('data-enter', /./);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/t11-reduced-${a}.png` });
  }
});

// T11b：得獎者顯示格式（AC-DRW-12）：部門、員工編號末三碼、遮名；很長的名字加上部門與末三碼也不跑出畫框。
const SHOWS = ['show-no-10', 'show-mask-10', 'show-name-3', 'show-mask-one', 'show-x-20', 'show-x-one'];
test('得獎者顯示格式：末三碼、遮名、只有姓名；長名字也在畫框裡', async ({ page }) => {
  for (const size of [{ width: 1920, height: 1080 }, { width: 1280, height: 720 }]) {
    await page.setViewportSize(size);
    for (const theme of THEMES) {
      for (const state of SHOWS) {
        await open(page, { theme, state });
        await expect(page.getByTestId('stage-draw')).toHaveAttribute('data-settled', 'true');
        expect(await outside(page), `${theme} ${state} ${size.width}`).toEqual([]);
        if (SHOTS && size.width === 1920) await page.screenshot({ path: `${SHOTS}/t11b-${theme}-${state}.png` });
      }
    }
  }
  const winner = (page: Page) => page.getByTestId('draw-winner');
  await open(page, { theme: 'ticket', state: 'show-no-10' });
  await expect(winner(page).first().locator('span')).toHaveText('王小明');
  await expect(winner(page).first().locator('small')).toHaveText(['業務部', '100']);
  await open(page, { theme: 'ticket', state: 'show-mask-10' });
  await expect(winner(page).first().locator('span')).toHaveText('王○明');
  await expect(winner(page).first().locator('small')).toHaveText(['100']); // 只要姓名＋末三碼：沒有部門
  // 名字很長：末三碼（分辨同名用）一定完整看得到，名字自己縮
  for (const theme of THEMES) {
    await open(page, { theme, state: 'show-x-20' });
    const clipped = await page.getByTestId('winner-no').evaluateAll((els) => els.filter((el) => el.getBoundingClientRect().width < 4 || el.scrollWidth > el.clientWidth + 1).length);
    expect(clipped, theme).toBe(0);
    await expect(page.getByTestId('winner-no')).toHaveCount(20);
  }
  await open(page, { theme: 'ticket', state: 'show-x-one' });
  await expect(winner(page).locator('small')).toContainText('・100');
  await open(page, { theme: 'ticket', state: 'show-name-3' });
  await expect(winner(page).locator('small')).toHaveCount(0);
  await open(page, { theme: 'ticket', state: 'show-mask-one' });
  await expect(winner(page).first().locator('span')).not.toContainText('Alexander');
});

// T11c：抽獎規則與得獎者總覽（AC-DRW-13）
const BOARDS = ['rules-auto', 'rules-mixed', 'rules-x', 'winners-200', 'winners-3', 'winners-x-20', 'winners-empty'];
test('抽獎規則、得獎者總覽：四種主題、兩種尺寸都在畫框裡；200 位自動分頁輪播', async ({ page }) => {
  for (const size of [{ width: 1920, height: 1080 }, { width: 1280, height: 720 }]) {
    await page.setViewportSize(size);
    for (const theme of THEMES) {
      for (const state of BOARDS) {
        await open(page, { theme, state });
        const panel = page.locator(state.startsWith('rules') ? '[data-testid="stage-rules"]' : '[data-testid="stage-winners"]');
        await expect(panel).toBeVisible();
        expect(await outside(page), `${theme} ${state} ${size.width}`).toEqual([]);
        // 規則：每一則都整句看得到（沒有被切掉）
        if (state.startsWith('rules')) {
          const cut = await page.locator('[data-testid="rules-list"]').evaluate((ol) => ol.scrollHeight > ol.clientHeight + 1);
          expect(cut, `${theme} ${state} ${size.width} 規則被切掉`).toBe(false);
          // 換一種上下留白比較高的字型（例如沒有蘋果字型的 Windows、Linux 會用到的 Noto Sans CJK）也不能切到
          await page.addStyleTag({ content: '@font-face{font-family:"Tall";src:url("/fonts/fafa-sans-900.woff2");ascent-override:116%;descent-override:29%} .stage-frame .rules-list{font-family:"Tall"!important}' });
          await page.evaluate(() => document.fonts.load('900 20px Tall', '規則'));
          const tall = await page.locator('[data-testid="rules-list"]').evaluate((ol) => ({ cut: ol.scrollHeight > ol.clientHeight + 1, font: document.fonts.check('900 20px Tall', '規則') }));
          expect(tall, `${theme} ${state} ${size.width} 換字型`).toEqual({ cut: false, font: true });
          expect(await outside(page), `${theme} ${state} ${size.width} 換字型`).toEqual([]);
        }
        await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)));
        if (SHOTS) await page.screenshot({ path: `${SHOTS}/t11c-${theme}-${state}-${size.width}.png` });
      }
    }
  }
  // 200 位：頭獎 1 頁、普獎 120 位 6 頁、三獎 79 位 4 頁，共 11 頁輪播（一頁 20 位，名字與部門才放得完整）
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.clock.install();
  await open(page, { theme: 'ticket', state: 'winners-200' });
  await expect(page.getByTestId('stage-winners')).toHaveAttribute('data-pages', '11');
  await expect(page.getByTestId('winners-prize')).toHaveText('頭獎 雙人來回機票');
  await expect(page.getByTestId('board-winner')).toHaveCount(1);
  await expect(page.getByTestId('winners-page')).toContainText('第 1／11 頁');
  await page.clock.runFor(8_000);
  await expect(page.getByTestId('winners-page')).toContainText('第 2／11 頁');
  await expect(page.getByTestId('board-winner')).toHaveCount(20);
  await expect(page.getByTestId('stage-winners')).toContainText('（1／6）');
  for (let i = 0; i < 9; i++) await page.clock.runFor(8_000);
  await expect(page.getByTestId('winners-page')).toContainText('第 11／11 頁');
  await expect(page.getByTestId('board-winner')).toHaveCount(19);
  await page.clock.runFor(8_000);
  await expect(page.getByTestId('winners-page')).toContainText('第 1／11 頁');
  // 遮名照活動設定
  await open(page, { theme: 'ticket', state: 'winners-3' });
  await expect(page.getByTestId('board-winner').first().locator('span')).toHaveText('王○明');
  await open(page, { theme: 'ticket', state: 'winners-empty' });
  await expect(page.getByTestId('winners-empty')).toHaveText('還沒有揭曉的得獎者');
});
