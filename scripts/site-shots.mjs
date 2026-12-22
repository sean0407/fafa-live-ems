// 官網用的產品畫面：從舞台樣張頁（apps/live/gallery）、參加者手機頁與控台的實際程式拍下來，轉成 WebP。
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
const LOOK = { theme: 'ticket', primary: '#0c5a47', onPrimary: '#ffffff', trial: false, rehearsal: false, logo: null, bg: null, bgSmall: null, seatmap: null, claim: '九點半前到舞台左側服務台領獎' };
const PROGRAM = `data:image/jpeg;base64,${readFileSync(resolve(root, 'scripts/rehearsal/stage-program.jpg')).toString('base64')}`;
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

/** 舞台：樣張頁的一個畫面。picture：把樣張裡的測試圖換成真的節目表。 */
async function stage(state, { theme = 'ticket', clip, picture } = {}) {
  const page = await open(1280, 720, 1.25);
  await page.goto(`${live.url}/live/gallery/index.html?${new URLSearchParams({ theme, state })}`);
  await page.locator('.stage-frame').waitFor();
  if (picture) await page.evaluate((src) => { for (const img of document.querySelectorAll('.stage-frame img')) img.src = src; }, picture);
  await settle(page);
  const png = await page.screenshot({ clip });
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

/** 控台：用假的登入與伺服器回應開真的控台，拍其中一塊。welcome：連上時房間說的現在狀態；pick：要拍哪一塊；count：畫面上有倒數時，要停在哪個數字。 */
async function controls({ width, welcome, pick, count }) {
  const page = await open(width, 900, 2);
  const answers = {
    control: { epoch: 1, holder: 'me', status: 'open', at: new Date().toISOString(), offline: null, rehearsal: false },
    connections: { attendees: 243, partial: false },
    'draw/board': { epoch: 1, status: 'open', pending: welcome.draw ? 'd1' : null, prizes: [{ ...GRAND, perDraw: 1, rounds: 0, next: 1, version: 1, vacant: 0, autoReveal: 8 }] },
    'quiz/board': { epoch: 1, status: 'open', tables: 20, depts: 5, games: [], quizzes: [{ id: 'q1', name: '公司小學堂', count: 10 }] },
    'stage/images': { images: [{ id: 'i1', ref: PICTURE_REF, name: '節目表', image: PROGRAM }] },
    'stage/list': { stages: [] },
  };
  // supabase-js 把登入狀態放在 sb-<專案>-auth-token；值都是佔位字
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), ['sb-demo-auth-token', JSON.stringify({ access_token: 'demo', refresh_token: 'demo', token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: 'demo', aud: 'authenticated', role: 'authenticated', email: 'demo@example.test', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' } })]);
  await page.route('**/api/**', (r) => {
    const path = new URL(r.request().url()).pathname;
    if (path === '/api/config') return r.fulfill({ json: { supabaseUrl: 'https://demo.example.test', supabasePublishableKey: 'demo' } });
    if (path === `/api/look/${EVENT_ID}`) return r.fulfill({ json: { name: EVENT, look: LOOK } });
    if (path.endsWith('/room-token')) return r.fulfill({ json: { token: token() } });
    if (path.endsWith(`/stage-${PICTURE_REF}`)) return r.fulfill({ body: Buffer.from(PROGRAM.split(',')[1], 'base64'), contentType: 'image/jpeg' });
    const hit = answers[path.split(`/api/live/${EVENT_ID}/`)[1]];
    return hit ? r.fulfill({ json: hit }) : r.fulfill({ status: 404, json: { error: '示範沒有這一項' } });
  });
  await page.routeWebSocket(/\/ws\/r\//, (ws) => ws.onMessage((raw) => {
    const m = JSON.parse(String(raw));
    if (m.t !== 'hello') return ws.send(JSON.stringify({ t: 'pong' }));
    const draw = welcome.draw && { ...welcome.draw, auto: { s: 8, epoch: 1, at: Date.now() + 8_000 } };
    return ws.send(JSON.stringify({ t: 'welcome', now: Date.now(), seq: 1, drawLast: draw ? 1 : 0, ...welcome, ...(draw ? { draw } : {}) }));
  }));
  await page.goto(`${live.url}/live/console/${EVENT_ID}`);
  const part = await pick(page);
  // 卡片自己的框線與圓角拿掉：官網的外框會再畫一次
  await part.evaluate((el) => { el.style.border = '0'; el.style.borderRadius = '0'; });
  const png = await (count ? atCount(count(page), () => part.screenshot()) : part.screenshot());
  await page.context().close();
  return png;
}

const GRAND = { id: 'p1', name: '頭獎 旅遊券', animation: 'slot', image: null, quantity: 1, left: 1, kind: 'normal', provider: null };
const PICTURE_REF = '00000000-0000-4000-8000-000000000001-0123456789abcdef';
const question = { game: 'g1', name: '公司小學堂', total: 10, step: 3, phase: 'open', idx: 2, round: 3 };

// 每張圖：怎麼拍、要出哪幾種寬度（像素）、WebP 品質（沒寫是 0.82）。官網上怎麼用、替代文字寫在 apps/api/src/site/home.ts
const SHOTS = {
  'stage-draw': { widths: [750, 1400], quality: 0.88, take: () => stage('draw-one') },
  'stage-draw-newspaper': { widths: [750], take: () => stage('draw-one', { theme: 'newspaper' }) },
  'stage-draw-broadcast': { widths: [750], take: () => stage('draw-one', { theme: 'broadcast' }) },
  'stage-answer': { widths: [750, 1200], take: () => stage('quiz-reveal') },
  // 名次的字在大螢幕上不大：裁掉四周的空白，手機上才看得清楚
  'stage-tables': { widths: [900], take: () => stage('quiz-tables', { clip: { x: 40, y: 94, width: 1070, height: 554 } }) },
  'stage-award': { widths: [900], take: () => stage('draw-contest-3', { clip: { x: 74, y: 124, width: 1132, height: 586 } }) },
  'stage-program': { widths: [900], take: () => stage('image-wide', { picture: PROGRAM }) },
  'phone-checkin': { widths: [560], take: () => attendee({ ready: 'attendee-table' }) },
  'phone-prize': { widths: [560], take: () => attendee({ ready: 'redeem-qr', scene: 'draw', prizes: [{ id: 'w1', prize: '頭獎 旅遊券', state: 'won', claimedAt: null, code: 'demo-not-a-real-code' }] }) },
  'phone-answer': { widths: [560], take: () => attendee({ ready: 'attendee-page', scene: 'quiz', quiz: { ...question, at: Date.now() - 4_000, end: Date.now() + 16_000, q: { kind: 'single', options: ['十年', '十五年', '二十年', '五年'], limit: 20, points: 'standard' } } }) },
  'console-draw': {
    widths: [840],
    take: () => controls({
      width: 456, welcome: { scene: 'draw', draw: { phase: 'spinning', prize: GRAND, count: 1, id: 'd1', seq: 1, round: 1, sample: [] } },
      pick: async (page) => {
        await page.getByTestId('draw-auto-left').waitFor();
        await settle(page);
        return page.getByTestId('draw-panel');
      },
      count: (page) => page.getByTestId('draw-auto-left').filter({ hasText: /^5$/ }),
    }),
  },
  'console-scenes': {
    widths: [840],
    take: () => controls({
      width: 456, welcome: { scene: 'image', i: PICTURE_REF },
      pick: async (page) => {
        await page.getByTestId('stage-mini-image').waitFor();
        await settle(page);
        return page.locator('section').filter({ has: page.getByTestId('stage-mini') });
      },
    }),
  },
};

/** 用瀏覽器縮圖並轉成 WebP（不必另外裝影像工具）。 */
async function toWebp(page, png, width, quality) {
  const { data, height } = await page.evaluate(async ({ src, width, quality }) => {
    const img = new Image();
    img.src = src;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = Math.round((img.naturalHeight * width) / img.naturalWidth);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return { data: canvas.toDataURL('image/webp', quality).split(',')[1], height: canvas.height };
  }, { src: `data:image/png;base64,${png.toString('base64')}`, width, quality });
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
    let { body, height } = await toWebp(page, png, width, quality);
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
console.log(`共 ${(total / 1024).toFixed(1)} KB`);
await browser.close();
await Promise.all([live.server.close(), phone.server.close()]);

if (!trial) {
  const rows = Object.entries(made).map(([name, files]) => `  '${name}': [${files.map((f) => `{ file: '${f.file}', width: ${f.width}, height: ${f.height} }`).join(', ')}],`);
  writeFileSync(resolve(root, 'apps/api/src/site/shots.ts'), `// 官網的產品畫面（由 scripts/site-shots.mjs 產生，不要手動改）。每張圖由小到大列出各種寬度；檔案在 apps/api/public/site/。
export const SHOTS = {
${rows.join('\n')}
} as const;
`);
  const used = new Set(Object.values(made).flat().map((f) => f.file));
  const old = readdirSync(OUT).filter((f) => !used.has(f));
  if (old.length) console.log(`用不到的舊檔，請刪掉：\n${old.map((f) => resolve(OUT, f)).join('\n')}`);
}
