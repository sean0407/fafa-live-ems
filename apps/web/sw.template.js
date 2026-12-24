// 後台的程式存在這台電腦上：再次打開時不必等網路，畫面馬上出來。建置時由 scripts/shell-worker.ts 填入檔案清單與版本，輸出成 /app/sw.js。
//
// - 只存程式檔（頁面、JS、CSS），誰來都一樣，不含任何活動或個人資料。
// - 活動資料（/api/）、登入都不經手，每次都問伺服器。
// - 有新版就在背景裝好、馬上換上；要不要重新載入由頁面決定（src/shell.ts）。
// - 上一版的程式多留一份：還開著的舊分頁，點到還沒下載的頁面時照樣打得開。
const VERSION = '__VERSION__';
const FILES = __FILES__;
const PREFIX = 'fafa-app-shell-';
const SHELL = PREFIX + VERSION;
const PAGE = '/app/';

self.addEventListener('install', (event) => {
  // 檔名帶內容指紋的不會變，瀏覽器剛下載過的直接用；頁面本身一定拿新的
  event.waitUntil(caches.open(SHELL)
    .then((cache) => cache.addAll(FILES.map((f) => (f.includes('/assets/') ? f : new Request(f, { cache: 'reload' })))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const old = (await caches.keys()).filter((k) => k.startsWith(PREFIX) && k !== SHELL);
    for (const key of old.slice(0, -1)) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    if (url.pathname.startsWith(PAGE)) event.respondWith(caches.open(SHELL).then((c) => c.match(PAGE)).then((hit) => hit ?? fetch(request)));
  } else if (url.pathname.startsWith(`${PAGE}assets/`)) {
    event.respondWith(caches.match(url.pathname).then((hit) => hit ?? fetch(request)));
  }
});
