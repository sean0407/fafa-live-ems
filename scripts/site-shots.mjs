// 官網用的產品畫面：從舞台樣張頁（apps/live/gallery）與參加者手機頁的實際程式拍下來，轉成 WebP。
// 不需要後端與資料庫：伺服器的回應在這裡假造，姓名、獎項、活動都是虛構的。畫面改版後重跑一次就會更新。
//   node scripts/site-shots.mjs                  寫進 apps/api/public/site/ 與 apps/api/src/site/shots.ts
//   node scripts/site-shots.mjs --out <資料夾>   只存到別的地方看，不動專案裡的檔案（另外存一份 PNG 原圖）
// 檔名帶內容的指紋：內容變了檔名就變，瀏覽器存過的舊圖不會混進來。換下來的舊檔會列出來，要自己刪（測試會擋多餘的檔案）。
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import preact from '@preact/preset-vite';
import react from '@vitejs/plugin-react';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const at = process.argv.indexOf('--out');
const trial = at > 0 ? resolve(process.argv[at + 1]) : null;
const OUT = trial ?? resolve(root, 'apps/api/public/site');
mkdirSync(OUT, { recursive: true });

const EVENT = '2027 春酒晚會';
const EVENT_ID = '00000000-0000-4000-8000-000000000028';
const LOOK = { theme: 'roundtable', primary: '#d9232e', onPrimary: '#ffffff', trial: false, rehearsal: false, logo: null, bg: null, bgSmall: null, seatmap: null, claim: '九點半前到舞台左側服務台領獎' };
/** 假的房間憑證：畫面只讀前半（誰、何時到期），後半是佔位字。 */
const token = () => `${Buffer.from(JSON.stringify({ a: 'attendee-1', x: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.sig`;

const serve = async (app, base, plugins) => {
  const server = await createServer({ configFile: false, root: resolve(root, app), base, publicDir: resolve(root, 'apps/api/public'), plugins, logLevel: 'error', server: { host: '127.0.0.1', port: 0 } });
  await server.listen();
  return { server, url: `http://127.0.0.1:${server.httpServer.address().port}` };
};
const live = await serve('apps/live', '/live/', [react()]);
const phone = await serve('apps/attendee', '/a/', [preact()]);
const browser = await chromium.launch({ channel: 'chrome' });
const open = async (width, height, scale, mobile = false) => (await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale, isMobile: mobile, hasTouch: mobile, locale: 'zh-TW', timezoneId: 'Asia/Taipei' })).newPage();
/** 動畫停在最後的樣子，字型載好才拍。 */
const settle = async (page) => {
  await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
};

/**
 * 倒數停在指定的數字時拍（圖上的秒數要和替代文字一致）。count：只有顯示那個數字時才找得到的元素。
 * 拍完數字已經換了就停下來報錯，重跑一次，不會留下秒數不對的圖。
 */
async function atCount(count, take) {
  await count.waitFor();
  const png = await take();
  if (!(await count.isVisible())) throw new Error('拍的時候倒數剛好換了數字，請再跑一次。');
  return png;
}

/** 舞台：樣張頁的一個畫面。 */
async function stage(state, { theme = 'roundtable' } = {}) {
  const page = await open(1280, 720, 1.25);
  await page.goto(`${live.url}/live/gallery/index.html?${new URLSearchParams({ theme, state })}`);
  await page.locator('.stage-frame').waitFor();
  await settle(page);
  const png = await page.screenshot();
  await page.context().close();
  return png;
}

const PHONE_HEIGHT = 612;
/** 參加者手機：換身分、即時連線、得獎清單都由這裡回答。 */
async function attendee({ prizes = [], scene = 'welcome', quiz = null, ready }) {
  const page = await open(375, PHONE_HEIGHT, 2, true);
  await page.route('**/api/a/demo01/session', (r) => r.fulfill({ json: { token: token(), eventId: EVENT_ID, shard: 0, eventName: EVENT, you: { name: '林志強', table: '12' }, look: LOOK, checkedIn: true, selfCheckin: 'static', checkin: 'open', prizes } }));
  await page.route('**/api/a/prizes', (r) => r.fulfill({ json: { prizes, claim: LOOK.claim } }));
  await page.routeWebSocket(/\/ws\/a\//, (ws) => ws.onMessage((raw) => {
    const m = JSON.parse(String(raw));
    if (m.t === 'hello') ws.send(JSON.stringify({ t: 'welcome', now: Date.now(), seq: 1, scene, quiz }));
    if (m.t === 'time') ws.send(JSON.stringify({ t: 'time', c: m.c, s: Date.now() }));
    if (m.t === 'ping') ws.send(JSON.stringify({ t: 'pong' }));
  }));
  await page.goto(`${phone.url}/a/demo01#t=personal-code-1`);
  await page.getByTestId('attendee-page').waitFor();
  await page.getByTestId(ready).waitFor();
  await settle(page);
  const png = await (quiz ? atCount(page.getByText('14', { exact: true }), () => page.screenshot()) : page.screenshot());
  await page.context().close();
  return png;
}

const question = { game: 'g1', name: '公司小學堂', total: 10, step: 3, phase: 'open', idx: 2, round: 3 };

// 每張圖：怎麼拍、要出哪幾種寬度（像素）、WebP 品質（沒寫是 0.82）。官網上怎麼用、替代文字寫在 apps/api/src/site/home.ts
const SHOTS = {
  'stage-draw': { widths: [750, 1400], quality: 0.88, take: () => stage('draw-one') },
  'stage-draw-ticket': { widths: [750], take: () => stage('draw-one', { theme: 'ticket' }) },
  'stage-draw-newspaper': { widths: [750], take: () => stage('draw-one', { theme: 'newspaper' }) },
  'stage-draw-broadcast': { widths: [750], take: () => stage('draw-one', { theme: 'broadcast' }) },
  'phone-checkin': { widths: [560], take: () => attendee({ ready: 'attendee-table' }) },
  'phone-prize': { widths: [560], take: () => attendee({ ready: 'redeem-qr', scene: 'draw', prizes: [{ id: 'w1', prize: '頭獎 旅遊券', state: 'won', claimedAt: null, code: 'demo-not-a-real-code' }] }) },
  'phone-answer': { widths: [560], take: () => attendee({ ready: 'attendee-page', scene: 'quiz', quiz: { ...question, at: Date.now() - 4_000, end: Date.now() + 16_000, q: { kind: 'single', options: ['十年', '十五年', '二十年', '五年'], limit: 20, points: 'standard' } } }) },
};

/** 分享到 LINE、Facebook 時的預覽圖：官網首屏原樣，拿掉選單和按鈕。1200×630，用 JPEG（有些服務不吃 WebP）。 */
async function share() {
  const { homePage } = await live.server.ssrLoadModule(resolve(root, 'apps/api/src/site/home.ts'));
  const page = await open(1200, 630, 1);
  await page.route('https://share.invalid/**', async (r) => {
    const { pathname } = new URL(r.request().url());
    if (pathname === '/') return r.fulfill({ contentType: 'text/html; charset=utf-8', body: String(await homePage({ open: new Set(), now: Date.now() })) });
    return pathname.startsWith('/fonts/') ? r.fulfill({ path: resolve(root, `apps/api/public${pathname}`) }) : r.abort();
  });
  await page.goto('https://share.invalid/');
  await page.addStyleTag({ content: SHARE_CSS });
  await settle(page);
  const png = await page.screenshot();
  await page.context().close();
  return png;
}
const SHARE_CSS = `
  .skip, .top nav, .hero .go, .hero .plate span { display: none !important; }
  .top { position: absolute; z-index: 1; left: 84px; top: 52px; background: none; } .top .wrap { padding: 0; }
  .top .mark { font-size: 40px !important; white-space: nowrap; }
  .hero { height: 630px; }
  .hero .wrap { height: 630px; max-width: none; box-sizing: border-box; padding: 0 44px 0 64px !important; grid-template-columns: 1fr 560px !important; }
  .hero .pitch { padding-top: 84px; } .hero h1 { font-size: 82px !important; } .hero .lead { font-size: 25px !important; }
  .hero .round { width: 560px; max-width: none; margin: 0 !important; }
`;

/** 用瀏覽器縮圖並轉檔（不必另外裝影像工具）。 */
async function encode(page, png, width, quality, type = 'image/webp') {
  const { data, height } = await page.evaluate(async ({ src, width, quality, type }) => {
    const img = new Image();
    img.src = src;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = Math.round((img.naturalHeight * width) / img.naturalWidth);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return { data: canvas.toDataURL(type, quality).split(',')[1], height: canvas.height };
  }, { src: `data:image/png;base64,${png.toString('base64')}`, width, quality, type });
  return { body: Buffer.from(data, 'base64'), height };
}

/**
 * 同一個畫面每次拍，字的邊緣會有肉眼看不出的差別。和現有的檔案比，沒有一個點差超過 SAME（0～255）、
 * 平均差也不到 SAME_MEAN（底色小改會超過）就沿用舊檔，重跑才不會整批換檔名。
 */
const SAME = 40;
const SAME_MEAN = 0.6;
async function sameAs(page, a, b) {
  return page.evaluate(async ({ urls, limit, mean }) => {
    const [x, y] = await Promise.all(urls.map(async (src) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0);
      return ctx.getImageData(0, 0, canvas.width, canvas.height);
    }));
    if (x.width !== y.width || x.height !== y.height) return false;
    let sum = 0;
    for (let i = 0; i < x.data.length; i++) {
      const diff = Math.abs(x.data[i] - y.data[i]);
      if (diff > limit) return false;
      sum += diff;
    }
    return sum / x.data.length <= mean;
  }, { urls: [a, b].map((f) => `data:image/webp;base64,${f.toString('base64')}`), limit: SAME, mean: SAME_MEAN });
}

const page = await open(800, 600, 1);
const before = readdirSync(OUT);
const made = {};
let total = 0;
for (const [name, { widths, take, quality = 0.82 }] of Object.entries(SHOTS)) {
  const png = await take();
  if (trial) writeFileSync(`${OUT}/${name}.png`, png);
  made[name] = [];
  for (const width of widths) {
    let { body, height } = await encode(page, png, width, quality);
    let file = `${name}-${width}-${createHash('sha256').update(body).digest('hex').slice(0, 8)}.webp`;
    for (const old of before.filter((f) => f.startsWith(`${name}-${width}-`))) {
      const kept = readFileSync(resolve(OUT, old));
      if (await sameAs(page, kept, body)) { file = old; body = kept; break; }
    }
    writeFileSync(`${OUT}/${file}`, body);
    made[name].push({ file, width, height });
    total += body.length;
    console.log(`${file}  ${width}×${height}  ${(body.length / 1024).toFixed(1)} KB`);
  }
}
const wide = await share();
if (trial) writeFileSync(`${OUT}/share.png`, wide);
let card = (await encode(page, wide, 1200, 0.86, 'image/jpeg')).body;
let cardFile = `share-1200-${createHash('sha256').update(card).digest('hex').slice(0, 8)}.jpg`;
for (const old of before.filter((f) => f.startsWith('share-1200-'))) {
  const kept = readFileSync(resolve(OUT, old));
  if (await sameAs(page, kept, card)) { cardFile = old; card = kept; break; }
}
writeFileSync(`${OUT}/${cardFile}`, card);
console.log(`${cardFile}  1200×630  ${(card.length / 1024).toFixed(1)} KB`);
console.log(`共 ${(total / 1024).toFixed(1)} KB`);
await browser.close();
await Promise.all([live.server.close(), phone.server.close()]);

if (!trial) {
  const rows = Object.entries(made).map(([name, files]) => `  '${name}': [${files.map((f) => `{ file: '${f.file}', width: ${f.width}, height: ${f.height} }`).join(', ')}],`);
  writeFileSync(resolve(root, 'apps/api/src/site/shots.ts'), `// 官網的產品畫面（由 scripts/site-shots.mjs 產生，不要手動改）。每張圖由小到大列出各種寬度；檔案在 apps/api/public/site/。
export const SHOTS = {
${rows.join('\n')}
} as const;
/** 分享到聊天軟體與社群時的預覽圖 */
export const SHARE = { file: '${cardFile}', width: 1200, height: 630, alt: '發發互動：尾牙報到、抽獎、問答，一次辦好' } as const;
`);
  const used = new Set([...Object.values(made).flat().map((f) => f.file), cardFile, 'icon.svg']);
  const old = readdirSync(OUT).filter((f) => !used.has(f));
  if (old.length) console.log(`用不到的舊檔，請刪掉：\n${old.map((f) => resolve(OUT, f)).join('\n')}`);
}
