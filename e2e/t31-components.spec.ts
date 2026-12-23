import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { createServer, type ViteDevServer } from 'vite';

// 元件總覽（改版計畫第 9 片）：後台、控台、報到站共用的元件，每種狀態都要看得出來。
// 不用後端：開 apps/web/gallery 的樣張頁。設 SHOTS=資料夾 會存截圖。

const SHOTS = process.env.SHOTS;
const LOOKS = [['roundtable', 'admin'], ['newspaper', 'admin'], ['broadcast', 'admin'], ['ticket', 'admin'], ['roundtable', 'tool'], ['broadcast', 'tool'], ['newspaper', 'tool'], ['ticket', 'tool']] as const;
let server: ViteDevServer;
let base = '';
test.beforeAll(async () => {
  server = await createServer({ configFile: false, root: resolve('apps/web'), publicDir: resolve('apps/api/public'), plugins: [react()], logLevel: 'error', server: { host: '127.0.0.1', port: 0, strictPort: false } });
  await server.listen();
  const a = server.httpServer!.address();
  if (!a || typeof a === 'string') throw new Error('樣張頁的伺服器沒有開起來');
  base = `http://127.0.0.1:${a.port}/gallery/index.html`;
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});
test.afterAll(async () => { await server?.close(); });

/** 把 data-force 寫的狀態（滑過、按下、鍵盤焦點）真的打開，和使用者操作時套到的樣式一樣 */
async function forceStates(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('DOM.enable');
  await cdp.send('CSS.enable');
  const { root } = await cdp.send('DOM.getDocument', { depth: -1 });
  for (const state of ['hover', 'active', 'focus-visible']) {
    const { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: `[data-force="${state}"]` });
    expect(nodeIds.length, state).toBeGreaterThan(0);
    for (const nodeId of nodeIds) await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: state === 'focus-visible' ? ['focus', 'focus-visible'] : [state] });
  }
}

for (const [theme, mode] of LOOKS) {
  test(`元件・${theme}・${mode}：每種狀態看得出差別、字讀得清楚、按得到 @layout`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${base}?theme=${theme}&mode=${mode}`);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await forceStates(page);
    await page.waitForTimeout(600);

    const looks = await page.locator('[data-kind]').evaluateAll((rows) => rows.map((row) => ({
      kind: row.getAttribute('data-kind')!,
      states: Object.fromEntries([...row.querySelectorAll('[data-state-name]')].map((cell) => {
        const b = cell.querySelector('button')!; const s = getComputedStyle(b); const line = getComputedStyle(b, '::after');
        return [cell.getAttribute('data-state-name')!, { filter: s.filter, tint: s.backgroundImage !== 'none' || (s.backgroundColor !== 'rgba(0, 0, 0, 0)' && ['primary', 'danger'].includes(row.getAttribute('data-kind')!)), transform: s.transform, outline: `${s.outlineStyle} ${s.outlineWidth}`, opacity: Number(s.opacity), line: Number(line.opacity) * (line.content === 'none' ? 0 : 1) }];
      })),
    })));
    expect(looks.map((l) => l.kind)).toEqual(['primary', 'button', 'danger', 'quiet', 'seg']);
    for (const { kind, states: s } of looks) {
      expect(s.hover!.filter, `${kind} 滑過`).not.toBe(s.normal!.filter);
      // 透明或很淡的底，只調亮度肉眼看不出來：要真的多墊一層顏色
      expect(s.hover!.tint, `${kind} 滑過看得到`).toBe(true);
      expect(s.active!.transform, `${kind} 按下`).toMatch(/^matrix\(0\.97/);
      expect(s['focus-visible']!.outline, `${kind} 焦點`).toBe('solid 3px');
      expect(s.disabled!.opacity, `${kind} 停用`).toBeLessThan(1);
      expect(s.busy!.line, `${kind} 處理中的短線`).toBe(1);
      expect(s.disabled!.line, `${kind} 停用沒有短線`).toBe(0);
    }

    // 沒寫顏色的東西會露出瀏覽器預設的藍色；欄位的停用、填錯要看得出來，同一列不互相拉高
    const parts = await page.evaluate(() => {
      const css = (q: string) => getComputedStyle(document.querySelector(q)!);
      const field = (name: string) => [...document.querySelectorAll('.fields label')].find((l) => l.textContent!.startsWith(name))!.querySelector('input, select, textarea') as HTMLElement;
      return {
        link: css('a.tap').color === css('[data-block="按鈕"]').color, bar: css('progress').accentColor !== 'auto',
        off: Number(getComputedStyle(field('停用')).opacity) < 1, wrong: getComputedStyle(field('填錯了')).borderColor !== getComputedStyle(field('活動名稱')).borderColor && getComputedStyle(field('填錯了')).boxShadow !== 'none',
        area: getComputedStyle(field('多行')).backgroundColor === getComputedStyle(field('活動名稱')).backgroundColor, level: field('選單').offsetHeight === field('活動名稱').offsetHeight,
      };
    });
    expect(parts).toEqual({ link: true, bar: true, off: true, wrong: true, area: true, level: true });

    // 占滿整排的大按鈕按下只縮一點點；選項卡片裡的單選鈕是藏起來的，停用時也不能浮出來蓋住字
    expect(await page.locator('.next-btn').evaluate((el) => getComputedStyle(el).transform)).toMatch(/^matrix\(0\.985/);
    for (const which of ['on', 'off']) expect(await page.locator(`[data-choices="${which}"] input`).evaluateAll((els) => els.map((el) => getComputedStyle(el).opacity)), which).toEqual(Array(7).fill('0'));

    expect(await page.locator('[data-choices="off"] .pick').first().evaluate((el) => Number(getComputedStyle(el).opacity)), '停用的選項卡片看得出來').toBeLessThan(1);

    const small = await page.locator('button, a, select, textarea, input:not([type="checkbox"], [type="radio"], .sr-only), label.check').evaluateAll((els) => els.filter((el) => (el as HTMLElement).offsetHeight < 44 || (el as HTMLElement).offsetWidth < 44).map((el) => el.outerHTML.slice(0, 80)));
    expect(small, '按得到的都要 44 以上').toEqual([]);
    const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(axe.violations.map((v) => `${v.id}：${v.nodes.map((n) => n.target.join(' ')).join('、')}`)).toEqual([]);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/parts-${theme}-${mode}.png`, fullPage: true });

    for (const width of [320, 375]) {
      await page.setViewportSize({ width, height: 800 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${width} 橫向捲動`).toBeLessThanOrEqual(0);
      if (SHOTS && theme === 'roundtable' && mode === 'admin') await page.screenshot({ path: `${SHOTS}/parts-${theme}-${width}.png`, fullPage: true });
    }
  });
}

test('處理中：按下去還在等時標在那一顆，結束就拿掉；系統開了減少動態，短線不跑但看得到', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${base}?theme=roundtable`);
  const send = page.getByTestId('real-wait');
  await send.click();
  await expect(send).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('[aria-busy="true"]:not([data-kind] *)')).toHaveCount(1);
  await expect.poll(() => send.evaluate((el) => getComputedStyle(el, '::after').opacity)).toBe('1');
  expect(await send.evaluate((el) => getComputedStyle(el, '::after').animationName)).toBe('wait-show');
  await expect(send).not.toHaveAttribute('aria-busy', /./, { timeout: 4000 });
  await expect(send).toBeEnabled();
});
