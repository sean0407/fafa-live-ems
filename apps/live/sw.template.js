// 控台、舞台、報到站的離線外殼（AC-OFF-01）。建置時由 vite.config.ts 填入檔案清單與版本，輸出成 /live/sw.js。
//
// - 程式檔（頁面、JS、CSS、音效）安裝時整批存好，之後一律從本機拿：沒有網路也打得開。
// - 新版不會自己套用：新的這一份裝好後先等著，頁面上按了「更新」才換（活動進行中不能自己換版）。
// - 活動的圖片（主視覺、獎項圖、題目圖、舞台圖片，網址帶指紋、內容不會變）拿過一次就存起來。
// - 主題的字型檔（/fonts/，各主題只會用到自己的）拿過一次就存起來，換版也留著：離線時舞台的字型還在。
// - 其他請求（API、即時連線）不經手。
const VERSION = '__VERSION__';
const FILES = __FILES__;
const SHELL = `fafa-live-shell-${VERSION}`;
const MEDIA = 'fafa-live-media';
const FONTS = 'fafa-live-fonts';
const PAGE = '/live/';
const IMAGE = /^\/api\/look\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[a-z_]+-(?:[0-9a-f-]{36}-)?[0-9a-f]{16}$/;

self.addEventListener('install', (event) => {
  // cache: 'reload'：不要拿到瀏覽器自己快取的舊檔
  event.waitUntil(caches.open(SHELL).then((cache) => cache.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key.startsWith('fafa-live-shell-') && key !== SHELL) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data === 'apply-update') void self.skipWaiting();
  if (event.data === 'let-go') { waiting.abort(); waiting = new AbortController(); }
  if (event.data === 'version') event.source?.postMessage({ t: 'version', version: VERSION });
});

// 還沒回來的請求。瀏覽器要等這一份手上的請求都結束才肯換新版：會場網路卡住時，按「更新」會一直沒反應。
// 所以換版前頁面會先說「放手」，把還在等的都取消（設定檔改用存好的那份）。
let waiting = new AbortController();
// 舊瀏覽器沒有 AbortSignal.any：照一般方式拿，頁面等不到換版會自己重新載入
const net = (request) => fetch(request, AbortSignal.any ? { signal: AbortSignal.any([waiting.signal, request.signal]) } : undefined);

async function fromShell(path, request) {
  const hit = await (await caches.open(SHELL)).match(path);
  return hit ?? net(request);
}

const FONT = /^\/fonts\/[a-z0-9-]+\.woff2$/;

async function keep(request, name) {
  const cache = await caches.open(name);
  const hit = await cache.match(request.url);
  if (hit) return hit;
  const res = await net(request);
  if (res.ok) await cache.put(request.url, res.clone()).catch(() => undefined);
  return res;
}

// 設定（登入用的網址與公開金鑰）：有網路拿新的，沒有就用上次的
async function config(request) {
  const cache = await caches.open(SHELL);
  try {
    const res = await net(request);
    if (res.ok) await cache.put('/api/config', res.clone()).catch(() => undefined);
    return res;
  } catch (e) {
    const hit = await cache.match('/api/config');
    if (hit) return hit;
    throw e;
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    if (url.pathname.startsWith(PAGE)) event.respondWith(fromShell(PAGE, request));
    return;
  }
  if (FILES.includes(url.pathname)) event.respondWith(fromShell(url.pathname, request));
  else if (IMAGE.test(url.pathname)) event.respondWith(keep(request, MEDIA));
  else if (FONT.test(url.pathname)) event.respondWith(keep(request, FONTS));
  else if (url.pathname === '/api/config') event.respondWith(config(request));
});
