import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

// T20（AC-PLT-10、AC-PLT-14）：關掉 JavaScript 也讀得到官網；價格表開放的級距和下單頁讀的是同一份。
test('官網：關閉 JavaScript 讀得到介紹與價格，開放的級距和價格 API 一致，法務頁標草稿，試用連到登入', async ({ browser, request }) => {
  const ctx = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 375, height: 800 } });
  const page = await ctx.newPage();
  // 官網的級距最多晚 10 秒更新，所以整段重試
  await expect(async () => {
    const { tiers } = (await (await request.get('/api/pricing')).json()) as { tiers: { key: string; max: number; price: number; open: boolean }[] };
    expect(tiers.length).toBeGreaterThan(0);
    await page.goto('/');
    await expect(page.locator('[data-tier="custom"]')).toContainText('客製洽談', { timeout: 1000 });
    for (const t of tiers.filter((x) => x.max <= 300)) {
      const row = page.locator(`[data-tier="${t.key}"]`);
      await expect(row).toContainText(`NT$${t.price.toLocaleString('en-US')}`, { timeout: 1000 });
      await expect(row).toContainText(t.open ? '線上下單' : '請洽詢', { timeout: 1000 });
    }
  }).toPass({ timeout: 30_000 });
  await expect(page.getByRole('heading', { level: 1 })).toContainText('尾牙報到');
  // 價格表收在「看全部價格」裡：不用程式也打得開
  await page.getByText('看全部價格').click();
  await expect(page.getByTestId('price-table')).toBeVisible();
  await expect(page.getByTestId('addon-scope')).toBeVisible();
  await page.getByText('賓客要裝 App 或加好友嗎？').click();
  await expect(page.getByText('都不用。掃個人 QR')).toBeVisible();
  for (const [name, path] of [['服務條款', '/terms'], ['隱私權政策', '/privacy'], ['個資委託處理說明', '/data-processing']] as const) {
    await page.getByRole('navigation', { name: '頁尾' }).getByRole('link', { name }).click();
    await expect(page).toHaveURL(path);
    await expect(page.getByTestId('legal-draft')).toBeVisible();
  }
  await page.goto('/');
  await expect(page.getByRole('link', { name: '免費試用' }).first()).toHaveAttribute('href', '/app/');
  // 不存在的網址不會變成首頁
  expect((await request.get('/no-such-page')).status()).toBe(404);
  await ctx.close();
});

// INQ-1、INQ-2：不開 JavaScript 也能填、能送；填錯不用重填
test('線上洽詢：關閉 JavaScript 從價格表和頁尾都到得了；填錯說得出哪裡，改好送得出去', async ({ browser }) => {
  const ctx = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 375, height: 800 } });
  const page = await ctx.newPage();
  await page.goto('/');
  await expect(page.locator('[data-tier="custom"] a')).toHaveAttribute('href', '/contact');
  await page.getByRole('contentinfo').getByRole('link', { name: '線上洽詢' }).click();
  await expect(page).toHaveURL('/contact');
  await page.goto('/contact?people=350');
  await expect(page.getByLabel('大約幾個人')).toHaveValue('350');
  await page.getByLabel('怎麼稱呼你').fill('瀏覽器測試');
  await page.getByLabel('想問的事').fill('第一行\n第二行');
  await page.waitForTimeout(2_100);
  await page.getByTestId('contact-send').click();
  await expect(page.getByTestId('contact-wrong')).toContainText('還有 2 個地方要改，還沒送出');
  await expect(page.getByText('Email 和電話請至少填一個')).toBeVisible();
  await expect(page.getByLabel('怎麼稱呼你')).toHaveValue('瀏覽器測試');
  await expect(page.getByLabel('想問的事')).toHaveValue('第一行\n第二行');
  await page.getByLabel('電話').fill('0900-000-000');
  await page.getByLabel('我同意').check();
  await page.waitForTimeout(2_100);
  await page.getByTestId('contact-send').click();
  await expect(page).toHaveURL('/contact?sent=1');
  await expect(page.getByTestId('contact-done')).toHaveText('我們會盡快聯絡你。');
  await ctx.close();
});

// 互動程式在真的伺服器上（和正式一樣的安全標頭）載得到、跑得動；每一段的操作在 t30-site-play 檢查
test('官網：示範載得到、能操作，沒有被安全標頭擋下，也沒有外部連線', async ({ page, request, baseURL }) => {
  const errors: string[] = [];
  const outside: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('request', (r) => { if (/^http/.test(r.url()) && new URL(r.url()).origin !== new URL(baseURL!).origin) outside.push(r.url()); });
  await page.goto('/');
  await page.getByTestId('hero-draw').click();
  await expect(page.getByTestId('hero-draw')).toHaveAttribute('data-phase', 'done');
  await page.locator('#show').scrollIntoViewIfNeeded();
  await page.getByTestId('phone-checkin').click();
  await expect(page.getByTestId('show-phone')).toContainText('已報到');
  expect(errors).toEqual([]);
  expect(outside).toEqual([]);
  // 入口檔名固定，每次都要問有沒有新版；分段檔帶指紋，可以留著
  expect((await request.get('/play/site.js')).headers()['cache-control'] ?? '').not.toContain('604800');
  const chunk = /assets\/demos-[\w-]+\.js/.exec(await (await request.get('/play/site.js')).text())![0];
  expect((await request.get(`/play/${chunk}`)).headers()['cache-control']).toBe('public, max-age=31536000, immutable');
  // 審查回歸：剛換版時可能問到還沒換好的主機，「找不到」不准留在瀏覽器裡
  for (const p of ['/app/assets/none-123.js', '/live/assets/none-123.js', '/a/assets/none-123.js', '/play/assets/none-123.js', '/fonts/none.woff2', '/site/none.webp']) {
    const none = await request.get(p);
    expect(none.status(), p).toBe(404);
    expect(none.headers()['cache-control'], p).toBe('no-store');
  }
  // 審查回歸：授權聲明不能被當成活動代碼、換成賓客頁
  for (const p of ['/a/license.md', '/app/license.md', '/live/license.md']) expect((await request.get(p)).headers()['content-type'], p).toContain('text/markdown');
  // 網頁不進程式，直接給：安全標頭要和進程式的一樣，也不給搜尋引擎收錄
  const same = (await request.get('/api/health')).headers();
  for (const p of ['/app/', '/app/platform', '/app/cards/x', '/app/sw.js', '/live/', '/live/console/x', '/live/stage/x', '/live/station/x', '/a/', '/a/abcdefgh', '/app/nothing']) {
    const res = await request.get(p);
    expect(res.status(), p).toBe(200);
    for (const k of ['content-security-policy', 'x-content-type-options', 'referrer-policy', 'permissions-policy']) expect(res.headers()[k], `${p} ${k}`).toBe(same[k]);
    expect(res.headers()['x-robots-tag'], p).toBe('noindex');
  }
});

// T28：產品畫面都載得到、不變形，各種寬度不能橫向捲動；整頁只連自己的網站。設 SHOTS=資料夾 會存整頁截圖，存完要打開看過。
test('官網：320 到 1920 寬度都不橫向捲動，圖片都載得到、不變形、可以留在瀏覽器裡，沒有外部連線 @layout', async ({ browser, request, baseURL }) => {
  test.setTimeout(120_000);
  for (const width of [320, 375, 768, 1280, 1920]) {
    for (const path of ['/', '/guide', '/guides/check-in']) {
      const ctx = await browser.newContext({ viewport: { width, height: 800 }, isMobile: width < 700 });
      const page = await ctx.newPage();
      // 這裡看的是載不到互動程式時的網頁；換上互動之後的版面在 t30-site-play
      await page.route('**/play/**', (r) => r.abort());
      const outside: string[] = [];
      page.on('request', (r) => { if (/^http/.test(r.url()) && new URL(r.url()).origin !== new URL(baseURL!).origin) outside.push(r.url()); });
      await page.goto(path);
      // 首屏以外的圖捲到才載：一路捲到底
      const broken = await page.evaluate(async () => {
        for (let y = 0; y < document.documentElement.scrollHeight; y += 400) { window.scrollTo({ top: y, behavior: 'instant' }); await new Promise((r) => setTimeout(r, 30)); }
        window.scrollTo({ top: 0, behavior: 'instant' });
        const bad: string[] = [];
        for (const img of Array.from(document.images)) {
          await img.decode().catch(() => bad.push(`${img.src} 載不到`));
          if (Math.abs(img.clientWidth / img.clientHeight - img.naturalWidth / img.naturalHeight) > 0.02) bad.push(`${img.src} 變形了`);
        }
        return bad;
      });
      expect(broken, `${path} ${width}`).toEqual([]);
      const { scroll, client, squeezed } = await page.evaluate(() => ({
        scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth,
        // 一行只剩兩三個字的長條
        squeezed: Array.from(document.querySelectorAll('main *')).filter((el) => {
          const own = Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent ?? '').join('').trim();
          const b = el.getBoundingClientRect();
          const size = parseFloat(getComputedStyle(el).fontSize);
          return [...own].length >= 8 && b.width > 0 && getComputedStyle(el).display !== 'inline' && b.width < size * 5;
        }).map((el) => (el.textContent ?? '').slice(0, 12)),
      }));
      expect(scroll, `${path} ${width}：不能橫向捲動`).toBeLessThanOrEqual(client);
      expect(squeezed, `${path} ${width}：字被擠成直排`).toEqual([]);
      expect(outside, `${path} ${width}：連到別的網站`).toEqual([]);
      if (process.env.SHOTS) {
        mkdirSync(process.env.SHOTS, { recursive: true });
        writeFileSync(`${process.env.SHOTS}/site-${path.slice(1).replace('/', '-') || 'home'}-${width}.png`, await page.screenshot({ fullPage: true }));
      }
      if (path === '/' && width === 1280) {
        const srcs = await page.evaluate(() => Array.from(document.images).map((i) => new URL(i.currentSrc).pathname));
        expect(srcs).toHaveLength(7);
        for (const src of srcs) {
          const res = await request.get(src);
          expect(res.status(), src).toBe(200);
          expect(res.headers()['content-type'], src).toBe('image/webp');
          expect(res.headers()['cache-control'], src).toBe('public, max-age=604800');
        }
      }
      await ctx.close();
    }
  }
});
