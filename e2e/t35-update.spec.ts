import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join } from 'node:path';
import { expect, test } from '@playwright/test';

// 換版：會場網路差、舊程式手上還有沒回來的請求時，按「更新」也要換得掉（瀏覽器要等舊的那份手上沒有請求才肯換）。
// 不用後端：現場頁面的檔案直接從建置結果給，設定檔的請求故意一直不回。

const PUBLIC = join(process.cwd(), 'apps/api/public');
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };
let server: Server;
let base = '';
let sw = '';

test.beforeAll(async () => {
  sw = readFileSync(join(PUBLIC, 'live/sw.js'), 'utf8');
  server = createServer((req, res) => {
    const path = req.url!.split('?')[0]!;
    if (path.startsWith('/api/')) return; // 一直不回
    if (path === '/fonts/stuck.woff2') { res.writeHead(200, { 'content-type': 'font/woff2', 'content-length': '100000' }); res.write('x'.repeat(1000)); return; } // 下載到一半卡住
    if (path === '/live/sw.js') { res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-cache' }); res.end(sw); return; }
    const file = path === '/live/' || path === '/live/x' ? join(PUBLIC, 'live/index.html') : join(PUBLIC, path);
    if (!existsSync(file)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(() => { server.closeAllConnections(); server.close(); });

test('@layout 還有請求卡著沒回來時，按「更新」照樣換成新版；換版後沒有網路也打得開', async ({ page, context }) => {
  await page.goto(`${base}/live/x`);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  const old = /VERSION = '([^']+)'/.exec(sw)![1]!;
  sw = sw.replaceAll(old, 'feedfacefeedface');
  await page.evaluate(() => navigator.serviceWorker.getRegistration('/live/').then((r) => r!.update()));
  const bar = page.getByTestId('update-bar');
  await expect(bar).toBeVisible();
  const stuck = page.waitForRequest('**/api/config?again');
  await page.evaluate(() => { fetch('/api/config?again').catch(() => undefined); fetch('/fonts/stuck.woff2').then((r) => r.text()).catch(() => undefined); });
  await stuck;
  await page.waitForTimeout(300);

  const start = Date.now();
  // 換版後這一頁會自己重新載入；比「等不到就重新載入」的 5 秒早，才是真的換掉了
  const loaded = page.waitForEvent('load', { timeout: 15_000 }).then(() => Date.now() - start);
  await bar.getByRole('button', { name: '更新' }).click();
  expect(await loaded).toBeLessThan(4_500);
  await expect(bar).toHaveCount(0);
  expect(await page.evaluate(() => new Promise<string>((resolve) => {
    navigator.serviceWorker.addEventListener('message', (e) => resolve((e.data as { version: string }).version), { once: true });
    navigator.serviceWorker.controller!.postMessage('version');
  }))).toBe('feedfacefeedface');

  await context.setOffline(true);
  await page.reload();
  await expect(page.getByText('網址不正確，請從後台開啟控台。')).toBeVisible();
});
