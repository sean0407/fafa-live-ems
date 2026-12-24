import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { FAKE_ADMIN_EVENT, fakeAdmin, serveAdmin } from './fake-admin';

// 後台打開的速度：第一次少下載、該一起問的一起問；第二次以後不必等網路。

const PUBLIC = join(process.cwd(), 'apps/api/public');
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.webp': 'image/webp' };
let server: Server;
let base = '';
let sw = '';
/** 網頁與程式檔的網路：每個檔案晚多久才回；null 是斷網 */
let slow: number | null = 0;
/** 換版的那一刻：頁面已經是下一版 */
let mixed = false;
/** 退回沒有離線外殼的舊版：/app/sw.js 拿到的是網頁 */
let gone = false;
let csp = '';

test.beforeAll(async () => {
  sw = readFileSync(join(PUBLIC, 'app/sw.js'), 'utf8');
  server = createServer((req, res) => {
    const path = req.url!.split('?')[0]!;
    if (slow === null) { req.socket.destroy(); return; }
    setTimeout(() => {
      if (path === '/api/config') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"supabaseUrl":"http://127.0.0.1:1","supabasePublishableKey":"k"}'); return; }
      if (path === '/app/sw.js' && !gone) { res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-cache' }); res.end(sw); return; }
      const file = /^\/app\/(?:platform|sw\.js|cards\/.*)?$/.test(path) ? join(PUBLIC, 'app/index.html') : join(PUBLIC, path);
      if (!existsSync(file)) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', ...(csp ? { 'content-security-policy': csp } : {}), ...(path.includes('/assets/') ? { 'cache-control': 'public, max-age=31536000, immutable' } : {}) });
      res.end(mixed && file.endsWith('index.html') ? readFileSync(file, 'utf8').replace(/index-[^".]+\.js/, 'index-NEXTNEXT.js') : readFileSync(file));
    }, slow);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(() => { server.closeAllConnections(); server.close(); });
test.beforeEach(() => { slow = 0; mixed = false; gone = false; csp = ''; });

const login = (page: Page) => page.getByRole('heading', { name: '發發互動 後台登入' });
const version = () => /VERSION = '([^']+)'/.exec(sw)![1]!;
/** 這一版裝好、而且完全接手了（剛接手的那一瞬間就換頁，瀏覽器可能還沒把它記下來） */
const installed = async (page: Page, v: string) => {
  // 換版時頁面會自己重新載入：那一刻問不到就再問
  await expect.poll(() => page.evaluate(async (k) => {
    const reg = await navigator.serviceWorker.getRegistration('/app/');
    return !!navigator.serviceWorker.controller && reg?.active?.state === 'activated' && !reg.installing && !reg.waiting && (await caches.keys()).includes(k);
  }, `fafa-app-shell-${v}`).catch(() => false), { timeout: 20_000 }).toBe(true);
  await page.waitForTimeout(500);
};

test('@layout 後台第一次只下載需要的：壓縮後不超過 125 KB，活動頁與立體場景另外放', () => {
  const html = readFileSync(join(PUBLIC, 'app/index.html'), 'utf8');
  const first = [...html.matchAll(/(?:src|href)="(\/app\/assets\/[^"]+\.js)"/g)].map((m) => readFileSync(join(PUBLIC, m[1]!)));
  expect(first.length).toBeGreaterThan(0);
  expect(first.reduce((n, f) => n + gzipSync(f).length, 0)).toBeLessThan(125_000);
  expect(sw).not.toMatch(/stage-hall|xlsx|license/);
  expect(sw).toMatch(/EventDetail/);
});

test('@layout 第二次以後打開不等網路：網路很慢、甚至斷線，畫面都在 0.5 秒內出來', async ({ page }) => {
  await page.goto(`${base}/app/`);
  await expect(login(page)).toBeVisible();
  await installed(page, version());
  for (const net of [2000, null] as const) {
    slow = net;
    await page.goto(`${base}/app/`, { waitUntil: 'commit' });
    await page.waitForFunction(() => performance.getEntriesByName('first-contentful-paint').length > 0);
    expect(await page.evaluate(() => performance.getEntriesByName('first-contentful-paint')[0]!.startTime), `${net}`).toBeLessThan(500);
  }
});

test('@layout 有新版：還沒碰過的頁面自己換；已經在操作的不打斷，下次打開才換', async ({ page }) => {
  await page.goto(`${base}/app/`);
  await expect(login(page)).toBeVisible();
  await installed(page, version());
  const loads: string[] = [];
  page.on('load', () => loads.push('load'));

  sw = sw.replace(version(), 'aaaaaaaaaaaaaaaa');
  await page.goto(`${base}/app/`);
  await installed(page, version());
  await expect.poll(() => loads.length).toBe(2);

  sw = sw.replace(version(), 'bbbbbbbbbbbbbbbb');
  await page.getByLabel('Email').click();
  await page.keyboard.type('ming');
  await page.evaluate(() => navigator.serviceWorker.getRegistration('/app/').then((r) => r!.update()));
  await installed(page, version());
  await page.waitForTimeout(800);
  expect(loads.length).toBe(2);
  await expect(page.getByLabel('Email')).toHaveValue('ming');
  // 上一版的程式還留一份給這個分頁，更早的清掉
  expect((await page.evaluate(() => caches.keys())).filter((k) => k.startsWith('fafa-app-shell-'))).toEqual(['fafa-app-shell-aaaaaaaaaaaaaaaa', 'fafa-app-shell-bbbbbbbbbbbbbbbb']);
});

test('@layout 審查回歸：伺服器退回沒有離線外殼的舊版：這台存的也丟掉，不會停在被退掉的那一版', async ({ page }) => {
  await page.goto(`${base}/app/`);
  await installed(page, version());
  gone = true;
  await page.goto(`${base}/app/`);
  await expect.poll(() => page.evaluate(async () => !(await navigator.serviceWorker.getRegistration('/app/')) && (await caches.keys()).length === 0).catch(() => false)).toBe(true);
  await expect(login(page)).toBeVisible();
});

test('@layout 審查回歸：只改了安全標頭：下次打開就是新的', async ({ page }) => {
  await page.goto(`${base}/app/`);
  await installed(page, version());
  csp = "default-src 'self'; img-src *";
  await page.goto(`${base}/app/`);
  await page.waitForTimeout(800);
  expect((await page.goto(`${base}/app/`))!.headers()['content-security-policy']).toBe(csp);
});

test('@layout 審查回歸：剛好在換版（頁面是下一版、程式檔是這一版）就不裝，也不留半套；原本的照樣斷網打得開', async ({ page }) => {
  await page.goto(`${base}/app/`);
  await installed(page, version());
  const good = version();
  const before = sw;
  sw = sw.replace(good, 'cccccccccccccccc');
  mixed = true;
  await page.evaluate(() => navigator.serviceWorker.getRegistration('/app/').then((r) => r!.update()).catch(() => undefined));
  await page.waitForTimeout(2500);
  expect((await page.evaluate(() => caches.keys())).filter((k) => k.startsWith('fafa-app-shell-'))).toEqual([`fafa-app-shell-${good}`]);
  slow = null;
  await page.goto(`${base}/app/`);
  // 沒有網路，拿不到登入設定：程式打得開、說得出原因就對了
  await expect(page.getByRole('button', { name: '再試一次' })).toBeVisible();
  mixed = false;
  sw = before;
});

test.describe('資料', () => {
  let vite: ViteDevServer;
  let dev = '';
  test.beforeAll(async () => { ({ server: vite, base: dev } = await serveAdmin()); });
  test.afterAll(async () => { await vite.close(); });

  for (const [name, hash, path] of [['活動列表', '', '/api/events'], ['活動', `#event:${FAKE_ADMIN_EVENT}:home`, `/api/events/${FAKE_ADMIN_EVENT}`]] as const) {
    test(`@layout 再次打開${name}：「我是誰」還沒回來就先去要內容，而且只要一次`, async ({ page }) => {
      await fakeAdmin(page);
      await page.goto(`${base}/app/`);
      await expect(page.getByTestId('org-name')).toBeVisible();
      const order: string[] = [];
      page.on('request', (r) => { const p = new URL(r.url()).pathname; if (p === path) order.push('內容'); });
      await page.route('**/api/me*', async (r) => { await new Promise((ok) => setTimeout(ok, 1000)); order.push('身分'); await r.fallback(); });
      await page.goto('about:blank');
      order.length = 0;
      await page.goto(`${base}/app/${hash}`);
      await expect(hash ? page.getByTestId('event-status') : page.getByTestId('org-name')).toBeVisible();
      await page.waitForTimeout(300);
      expect(order).toEqual(['內容', '身分']);
    });
  }

  test('@layout 審查回歸：先要的內容拖太久才回來，就不用它，重新問一次', async ({ page }) => {
    await fakeAdmin(page);
    await page.goto(`${base}/app/`);
    await expect(page.getByTestId('org-name')).toBeVisible();
    await installed(page, version());
    let asked = 0;
    await page.route('**/api/events', async (r) => { asked += 1; if (asked === 1) await new Promise((ok) => setTimeout(ok, 9000)); await r.fallback().catch(() => undefined); });
    await page.goto('about:blank');
    await page.goto(`${base}/app/`);
    await expect(page.getByTestId('org-name')).toBeVisible();
    await page.waitForTimeout(2000);
    expect(asked).toBe(1);
    await expect.poll(() => asked, { timeout: 6000 }).toBe(2);
  });

  test('@layout 活動頁的程式沒有下載成功：說清楚並給重新整理，不是整頁空白', async ({ page }) => {
    await fakeAdmin(page);
    await page.route('**/src/EventDetail.tsx*', (r) => r.abort());
    await page.goto(`${dev}/app/#event:${FAKE_ADMIN_EVENT}:home`);
    await expect(page.getByTestId('page-failed')).toBeVisible();
    await page.unroute('**/src/EventDetail.tsx*');
    await page.getByRole('button', { name: '重新整理' }).click();
    await expect(page.getByTestId('event-status')).toBeVisible();
  });
});
