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
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(SHELL);
      await cache.addAll(FILES.map((f) => (f.includes('/assets/') ? f : new Request(f, { cache: 'reload' }))));
      // 剛好在換版：頁面已經是下一版、程式檔還是這一版。存起來會打不開，這次不裝，下次打開再裝
      const html = await (await cache.match(PAGE)).text();
      if (!(html.match(/\/app\/assets\/[^"]+/g) ?? []).every((f) => FILES.includes(f))) throw new Error('頁面和程式檔不是同一版');
    } catch (e) {
      // 沒裝成的不留：留著會被當成「上一版」，真正的上一版反而被清掉
      await caches.delete(SHELL);
      throw e;
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const old = (await caches.keys()).filter((k) => k.startsWith(PREFIX) && k !== SHELL);
    for (const key of old.slice(0, -1)) await caches.delete(key);
    await self.clients.claim();
  })());
});

// 頁面內容沒變、只改了安全標頭（或登入服務的網址）時，版本不會變：每次打開都在背景把標頭換成新的，下次就用新的
async function freshen() {
  const cache = await caches.open(SHELL);
  const [hit, res] = await Promise.all([cache.match(PAGE), fetch(PAGE, { cache: 'no-store' })]);
  if (hit && res.ok && (await hit.text()) === (await res.clone().text())) await cache.put(PAGE, res);
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    if (!url.pathname.startsWith(PAGE)) return;
    event.respondWith(caches.open(SHELL).then((c) => c.match(PAGE)).then((hit) => hit ?? fetch(request)));
    event.waitUntil(freshen().catch(() => undefined));
  } else if (url.pathname.startsWith(`${PAGE}assets/`)) {
    event.respondWith(caches.match(url.pathname).then((hit) => hit ?? fetch(request)));
  }
});
