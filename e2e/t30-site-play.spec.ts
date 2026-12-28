import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { build } from 'vite';
import { SITE_STYLES, type SiteStyle } from '../packages/core/src/site-style';
import { isListed, quote, TIERS } from '../packages/core/src/pricing';
import { DEMO_QUIZ, DEMO_ROSTER } from '../packages/core/src/demo';
import { keepDates } from '../packages/core/src/keep';
import { RUN_SHEET, runTime } from '../packages/core/src/planner';
import { OFFLINE_SCOPE } from '../packages/core/src/offline-scope';
import { expectMobileLayoutOk } from './helpers';
import { drawAnyway, SCENE_ON } from './scene-on';
import { ARTICLES, articlePage } from '../apps/api/src/site/articles';
import { contactPage } from '../apps/api/src/site/contact-page';
import { guidePage } from '../apps/api/src/site/guide';
import { homePage } from '../apps/api/src/site/home';
import { notFoundPage } from '../apps/api/src/site/layout';
import { dataProcessingPage, privacyPage, termsPage } from '../apps/api/src/site/legal';

// 官網首頁的互動（改版計畫任務 8）：每一段都真的操作一次，並檢查各種寬度的版面。
// 不用後端：網頁用和正式一樣的函式產生，互動程式當場打包到暫存資料夾。和正式一樣的安全標頭在 t20-site 用真的伺服器檢查。
// 設 SHOTS=資料夾 會存截圖，存完要打開看過。

test.use(SCENE_ON);

const SHOTS = process.env.SHOTS;
const root = fileURLToPath(new URL('..', import.meta.url));
const TYPES: Record<string, string> = { '.js': 'text/javascript', '.css': 'text/css', '.webp': 'image/webp', '.woff2': 'font/woff2' };
const STYLES = SITE_STYLES.map((s) => s.key);
const site = (style: SiteStyle) => ({ origin: base, index: true, style });
const PAGES: Record<string, (style: SiteStyle) => unknown> = {
  '/': (s) => homePage({ open: new Set(['t100', 't300']), now: Date.now(), site: site(s) }),
  ...Object.fromEntries(ARTICLES.map((a) => [a.path, (s: SiteStyle) => articlePage(a, site(s))])),
  '/guide': (s) => guidePage(site(s)), '/contact': (s) => contactPage(site(s)), '/contact-done': (s) => contactPage(site(s), { sent: true }),
  // 每一格都寫錯、每一格都塞滿：最長的樣子
  '/contact-wrong': (s) => contactPage(site(s), {
    notice: '系統忙碌，還沒送出。填的內容都還在，請過幾分鐘再按一次「送出」。',
    draft: { name: '歐陽國際整合行銷活動策劃'.repeat(5), company: 'LongCompanyNameWithoutSpaces'.repeat(4), email: `${'long.address.'.repeat(8)}example.test`, phone: '0912345', people: '很多人', date: '2020-01-01', message: '想先問清楚。\n'.repeat(200) },
    errors: { name: '稱呼太長了，請縮短到 60 字以內。', email: 'Email 的格式不對，請檢查有沒有打錯。', phone: '電話的格式不對，請只填數字、空格和 + - ( ) #。', people: '請填大約幾個人（1 到 99,999）。', company: '公司名稱太長了，請縮短到 80 字以內。', date: '這個日期已經過了，請重選，還不確定可以留空。', message: '內容太長了（1200 字），請縮短到 1000 字以內。', agree: '請勾選同意，我們才能留下你的資料。' },
  }),
  '/terms': (s) => termsPage(site(s)), '/privacy': (s) => privacyPage(site(s)), '/data-processing': (s) => dataProcessingPage(site(s)), '/not-found': notFoundPage,
};
let server: Server;
let base = '';
test.beforeAll(async () => {
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  const out = realpathSync(mkdtempSync(join(tmpdir(), 'fafa-site-')));
  await build({ root: resolve(root, 'apps/site'), configFile: resolve(root, 'apps/site/vite.config.ts'), logLevel: 'error', build: { outDir: out } });
  server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    const path = url.pathname;
    const style = (url.searchParams.get('style') ?? 'hall') as SiteStyle;
    const page = PAGES[path];
    if (page) return void (async () => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(String(await page(style))); })();
    const file = path.startsWith('/play/') ? resolve(out, path.slice(6)) : resolve(root, 'apps/api/public', path.slice(1));
    try { const body = readFileSync(file); res.setHeader('content-type', TYPES[extname(file)] ?? 'application/octet-stream'); res.end(body); } catch { res.statusCode = 404; res.end(); }
  });
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(() => { server?.close(); });

/** 打開首頁，等示範都接上。回傳這一頁發出的請求。 */
async function open(page: Page, width = 1280, height = 800, style: SiteStyle = 'hall') {
  const asked: string[] = [];
  const errors: string[] = [];
  page.on('request', (r) => { if (/^http/.test(r.url())) asked.push(`${r.method()} ${r.url().replace(base, '')}`); });
  page.on('pageerror', (e) => errors.push(e.message));
  // 沒有顯示卡的電腦（雲端測試）建不出 3D 場景時，繪圖函式庫會自己印一行；那種情況要收成 data-stage=off，有專門的測試
  page.on('console', (m) => { if (m.type() === 'error' && !/WebGL/.test(m.text())) errors.push(m.text()); });
  await page.setViewportSize({ width, height });
  await page.goto(`${base}/?style=${style}`);
  await expect(page.locator('[data-play="hero"]')).toHaveAttribute('data-on', '');
  return { asked, errors };
}
async function demos(page: Page) {
  await page.locator('#show').scrollIntoViewIfNeeded();
  await expect(page.locator('[data-play="look"]')).toHaveAttribute('data-on', '');
}
const names = DEMO_ROSTER.map((p) => p.name);
const part = async (page: Page, play: string, name: string) => { if (SHOTS) { await page.waitForTimeout(400); await page.locator('section', { has: page.locator(`[data-play="${play}"]`) }).screenshot({ path: `${SHOTS}/${name}.png` }); } };

test('首屏：按一下就抽出一位；抽過的在下面留下紀錄，重抽是再加一筆，舊的不變', async ({ page }) => {
  const { asked, errors } = await open(page);
  const plate = page.getByTestId('hero-draw');
  const won = page.getByTestId('hero-won');
  await expect(plate).toContainText('抽一位');
  await expect(won).toHaveText('');
  // 不用捲就看得到、按得到
  await expect(plate).toBeInViewport({ ratio: 0.9 });
  const before = asked.length;
  // 抽獎中再按一次（按下之後 0.1 秒，不受機器快慢影響）：不會多抽一次，也看不到是誰
  await plate.evaluate((b) => b.addEventListener('click', () => setTimeout(() => (b as HTMLElement).click(), 100), { once: true }));
  await plate.click();
  await expect(plate).toContainText('抽獎中');
  await expect(page.getByTestId('log')).not.toContainText('揭曉：');
  await expect(won, '還沒揭曉看不到是誰').toHaveText('');
  await expect(plate).toHaveAttribute('data-phase', 'done');
  const first = (await won.locator('b').textContent())!;
  expect(names).toContain(first);
  const log = page.getByTestId('log').locator('li');
  await expect(log).toHaveCount(2);
  await expect(log.nth(0)).toContainText('結果已經決定，還沒公布');
  await expect(log.nth(1)).toContainText(`揭曉：${first}`);
  const old = await log.allInnerTexts();
  await page.getByTestId('log-redo').click();
  await expect(log).toHaveCount(5);
  expect((await log.allInnerTexts()).slice(0, 2), '原本的紀錄不變').toEqual(old);
  await expect(log.nth(2)).toContainText(`作廢：${first}`);
  await expect(plate).toHaveAttribute('data-phase', 'done');
  const second = (await won.locator('b').textContent())!;
  expect(second, '不會再抽到作廢的人').not.toBe(first);
  // 都在這一頁裡算，沒有送出任何東西（往下捲才會載的圖和示範除外）
  expect(asked.slice(before).filter((x) => !/^GET \/(site|play|fonts)\//.test(x))).toEqual([]);
  expect(errors).toEqual([]);
});

// 只看規則：場景的檔案擋掉、用減少動態打開。場景跟不跟得上由下面「場景」的測試負責
test('審查回歸：18 個人抽完再按重抽，照樣留下作廢那一筆，並說明名單重新開始；原本的紀錄不會不見', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route('**/play/assets/hall-*.js', (r) => r.fulfill({ contentType: 'text/javascript', body: 'export {}' }));
  const { errors } = await open(page);
  const plate = page.getByTestId('hero-draw');
  const won = page.getByTestId('hero-won');
  const log = page.getByTestId('log').locator('li');
  for (let i = 0; i < 18; i += 1) { await plate.click(); await expect(plate).toHaveAttribute('data-phase', 'done', { timeout: 5000 }); }
  const last = (await won.locator('b').textContent())!;
  const kept = (await log.last().innerText());
  await page.getByTestId('log-redo').click();
  await expect(plate).toHaveAttribute('data-phase', 'done', { timeout: 5000 });
  await expect(log).toHaveText([/抽出頭獎|揭曉/, new RegExp(last), new RegExp(`作廢：${last}`), /示範名單重新開始/, /重抽頭獎 1 名.*17 人/, /揭曉/]);
  expect(await log.nth(1).innerText()).toBe(kept);
  expect(names.filter((n) => n !== last)).toContain(await won.locator('b').textContent());
  expect(errors).toEqual([]);
});

test('大螢幕和手機：手機按報到，歡迎牆跟著加一；揭曉前手機不知道，揭曉後才通知；問答答對才加分', async ({ page }) => {
  const { errors } = await open(page);
  await demos(page);
  const stage = page.locator('[data-play="show"] .stage-frame');
  const phone = page.getByTestId('show-phone');
  await expect(stage).toContainText('212');
  await page.getByTestId('phone-checkin').click();
  await expect(stage).toContainText('213');
  await expect(phone).toContainText('已報到');
  await part(page, 'show', 'show-checkin-1280');
  await page.getByTestId('show-next').click();
  await expect(phone.getByRole('button', { name: '報到' })).toBeVisible();

  await page.getByTestId('show-draw').click();
  const next = page.getByTestId('show-next');
  await next.click();
  await expect(next).toHaveText('揭曉');
  await expect(phone).not.toContainText('恭喜中獎');
  await expect(stage).not.toHaveAttribute('aria-label', /林志強/);
  await next.click();
  await expect(phone).toContainText('恭喜中獎');
  await expect(stage).toHaveAttribute('aria-label', /林志強/);
  await part(page, 'show', 'show-draw-1280');

  await page.getByTestId('show-quiz').click();
  const q = DEMO_QUIZ.questions[0]!;
  await expect(stage).toContainText(q.text);
  await phone.getByRole('button', { name: q.options[q.answer]! }).click();
  await expect(phone).toContainText('等主持人公布答案');
  await expect(phone).not.toContainText('答對了');
  await next.click();
  await expect(phone).toContainText('答對了！');
  // 回歸：選項兩行時，大螢幕的「正解」標籤不能蓋到人數
  const gap = await stage.locator('.quiz-opt[data-state="right"]').evaluate((el) => {
    const c = getComputedStyle(el, '::after');
    return el.getBoundingClientRect().bottom - parseFloat(c.bottom) - parseFloat(c.height) - el.querySelector('.quiz-dist')!.getBoundingClientRect().bottom;
  });
  expect(gap, '正解標籤與人數的距離').toBeGreaterThanOrEqual(0);
  await part(page, 'show', 'show-quiz-1280');
  await next.click();
  await phone.getByRole('button', { name: DEMO_QUIZ.questions[1]!.options[0]! }).click();
  await next.click();
  await expect(phone).toContainText('答錯了');
  await next.click();
  await expect(phone.locator('.quiz-button')).toHaveCount(2);
  await next.click();
  await expect(phone).toContainText('沒有作答');
  expect(errors).toEqual([]);
});

test('外觀：換風格、主色、名稱、logo，上面的示範也一起換；圖片不上傳；不是圖片會說明', async ({ page }) => {
  const { asked, errors } = await open(page);
  await demos(page);
  const frames = page.locator('.stage-frame');
  for (const t of ['newspaper', 'broadcast', 'ticket', 'roundtable']) {
    await page.getByTestId(`look-${t}`).check();
    for (const f of [frames.nth(0), frames.nth(1), page.getByTestId('show-phone'), page.getByTestId('look-phone')]) await expect(f).toHaveAttribute('data-theme', t);
    // 回歸：手機預覽不能疊在大螢幕上，會蓋到活動名稱
    const [big, small] = [(await frames.nth(1).boundingBox())!, (await page.getByTestId('look-phone').boundingBox())!];
    expect(small.x, `${t}：手機在大螢幕右邊`).toBeGreaterThanOrEqual(big.x + big.width);
    await part(page, 'look', `look-${t}-1280`);
  }
  await page.getByTestId('color-1c4fb8').check();
  await expect.poll(() => frames.nth(1).evaluate((el) => getComputedStyle(el).getPropertyValue('--primary').trim())).toBe('#1c4fb8');
  await page.getByTestId('look-name').fill('沃克思 2027 春酒');
  await expect(page.getByTestId('show-phone')).toContainText('沃克思 2027 春酒');
  await expect(frames.nth(1)).toContainText('沃克思 2027 春酒');
  await page.waitForLoadState('networkidle');
  const before = asked.length;
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  await page.getByTestId('look-logo').setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: png });
  await expect(page.getByTestId('look-phone').locator('img.logo-chip')).toHaveAttribute('src', /^blob:/);
  expect(asked.slice(before), '選圖片不會送出任何請求').toEqual([]);
  await part(page, 'look', 'look-logo-1280');
  await page.getByTestId('look-logo').setInputFiles({ name: 'a.pdf', mimeType: 'application/pdf', buffer: Buffer.from('x') });
  await expect(page.getByRole('alert')).toContainText('請選 5 MB 以內的 PNG');
  await page.getByRole('button', { name: '拿掉' }).click();
  await expect(page.getByTestId('look-phone').locator('img.logo-chip')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('雲端回歸：還沒抽時的提示字一出現就看得清楚，不從透明淡入', async ({ page }) => {
  // 動畫停在第一格：看得到的樣子就是剛出現的那一刻
  await page.addInitScript(() => { const add = () => { const s = document.createElement('style'); s.textContent = '.log li{animation-play-state:paused!important}'; document.documentElement.append(s); }; if (document.documentElement) add(); else addEventListener('DOMContentLoaded', add); });
  for (const style of STYLES) {
    await page.goto(`${base}/?style=${style}`);
    const hint = page.locator('.log .empty').first();
    await expect(hint).toBeAttached();
    expect(await hint.evaluate((el) => getComputedStyle(el).opacity), style).toBe('1');
  }
});

test('審查回歸：只用鍵盤走完三段示範，按鈕換掉時焦點會接到下一步；公布後的人數加起來和作答人數一樣', async ({ page }) => {
  await open(page);
  await demos(page);
  const focused = () => page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.tagName);
  await page.getByTestId('phone-checkin').focus();
  await page.keyboard.press('Enter');
  await expect.poll(focused).toBe('show-next');
  await page.keyboard.press('Enter');
  await expect.poll(focused).toBe('phone-checkin');
  await page.getByTestId('show-quiz').focus();
  await page.keyboard.press('Enter');
  const stage = page.locator('[data-play="show"] .stage-frame');
  for (const [i, q] of DEMO_QUIZ.questions.entries()) {
    await page.getByTestId('show-phone').locator('.quiz-button').first().focus();
    await page.keyboard.press('Space');
    await expect.poll(focused).toBe('show-next');
    await page.keyboard.press('Enter');
    const people = (await stage.locator('.quiz-dist').allInnerTexts()).map((t) => Number(/(\d+)\s*人/.exec(t)![1]));
    expect(people, q.text).toHaveLength(q.options.length);
    expect(people.reduce((a, b) => a + b, 0), `第 ${i + 1} 題的作答人數`).toBe(187);
    await page.keyboard.press('Enter');
  }
  // 重抽還不能按的時候也留著焦點
  await page.getByTestId('log-redo').focus();
  await page.keyboard.press('Enter');
  expect(await focused()).toBe('log-redo');
  await expect(page.getByTestId('log').locator('li')).toHaveCount(1);
});

test('網路開關、價格、保存日期：和產品用的規則一致', async ({ page }) => {
  const { errors } = await open(page);
  const plug = page.getByTestId('offline-switch');
  const items = page.getByTestId('offline-list').locator('li');
  await expect(items).toHaveCount(OFFLINE_SCOPE.length);
  await expect(page.locator('[data-ok="false"]')).toHaveCount(0);
  await plug.focus();
  await page.keyboard.press('Space');
  await expect(plug).toHaveAttribute('aria-checked', 'false');
  for (const [i, [what, works]] of OFFLINE_SCOPE.entries()) {
    await expect(items.nth(i)).toContainText(what);
    await expect(items.nth(i)).toContainText(works ? '照樣能用' : '等網路恢復');
  }
  await part(page, 'offline', 'offline-cut-1280');
  await plug.click();
  await expect(page.locator('.net')).not.toHaveAttribute('data-cut', '');

  const people = page.getByTestId('price-people');
  const out = page.getByTestId('price-out');
  for (const t of TIERS) for (const n of [t.min, t.max]) {
    await people.fill(String(n));
    if (!isListed(t)) { await expect(out).toContainText('客製洽談'); await expect(out.locator('.btn')).toHaveAttribute('href', /^\/contact\?people=\d+$/); await expect(page.locator('.price-box')).not.toContainText('NT$'); continue; }
    await expect(out.locator('.total')).toHaveText(`NT$${quote({ tier: t.key, addons: [], orgDiscount: 'none', at: Date.now() }).total.toLocaleString('en-US')}`);
    await expect(out).toContainText('可以線上下單');
  }
  await people.fill('3001');
  await expect(out).toContainText('客製洽談');
  // 清空再離開：回到上一個有效的人數，不會變成 0 人或算不出來
  await people.fill('');
  await people.blur();
  await expect(people).toHaveValue('3001');
  await page.getByTestId('price-range').fill('1');
  await expect(people).toHaveValue('10');
  await page.getByTestId('price-range').fill('60');
  await expect(people).toHaveValue('3000');
  await part(page, 'price', 'price-custom-1280');
  // 還沒開放線上下單的級距：看得到暫定價，但要先洽詢
  await page.locator('[data-play="price"]').evaluate((el) => { (el as HTMLElement).dataset.open = 't100'; });
  await people.fill('300');
  await expect(out).toContainText('這個人數目前要先洽詢');
  await expect(out.getByRole('link', { name: '先洽詢' })).toHaveAttribute('href', /^\/contact\?people=\d+$/);
  await people.fill('100');
  await expect(out).toContainText('可以線上下單');
  await people.fill('300');
  await expect(out).toContainText('暫定價格');
  await expect(page.locator('.price-in legend')).toContainText('暫定');
  await page.locator('.addon input').first().check();
  await expect(out).toContainText('加購');
  await part(page, 'price', 'price-1280');

  await page.getByTestId('keep-date').fill('2027-01-22');
  const k = keepDates('2027-01-22')!;
  expect(k).toEqual({ event: '2027-01-22', usable: '2027-01-29', roster: '2027-04-22', winners: '2028-03-31' });
  await expect(page.getByTestId('keep').locator('time')).toHaveText(['2027/1/22', '2027/1/29', '2027/4/22', '2028/3/31']);
  // 審查回歸：一個字一個字打年份，中途會先變成西元 2 年、20 年、202 年，畫面要停在上一個有效的日期
  // （直接填途中的值：日期欄先年還是先月看電腦的語系，用打字的測不準）
  for (const half of ['0002-01-22', '0020-01-22', '0202-01-22']) {
    await page.getByTestId('keep-date').fill(half);
    await expect(page.getByTestId('keep').locator('time'), half).toHaveText(['2027/1/22', '2027/1/29', '2027/4/22', '2028/3/31']);
  }
  await page.getByTestId('keep-date').fill('2028-01-22');
  await expect(page.getByTestId('keep').locator('time').first()).toHaveText('2028/1/22');
  await page.getByTestId('keep-date').fill('2027-01-22');
  await page.getByTestId('keep-date').fill('');
  await expect(page.getByTestId('keep').locator('time').first()).toHaveText('2027/1/22');
  await part(page, 'keep', 'keep-1280');
  expect(errors).toEqual([]);
});

for (const style of STYLES) for (const width of [320, 375, 768, 1280, 1920]) {
  test(`版面 ${style} ${width}：不橫向捲動、字不擠成直排、按鈕夠大、無障礙沒有問題、文字不多 @layout`, async ({ page }) => {
    // 雲端沒有顯示卡，3D 用軟體畫比較慢：只放寬時間
    test.setTimeout(150_000);
    const { errors } = await open(page, width, 800, style);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/first-${style}-${width}.png` });
    await demos(page);
    const check = async (state: string) => {
      const m = await page.evaluate(() => {
        const all = Array.from(document.querySelectorAll<HTMLElement>('body *')).filter((el) => el.getClientRects().length > 0);
        const pic = '.stage-frame, svg';
        return {
          // 總價斷成兩行會看成另一個數字
          total: Array.from(document.querySelectorAll<HTMLElement>('.total:not(.ask)')).some((el) => { const r = document.createRange(); r.selectNodeContents(el); return el.scrollWidth > el.clientWidth + 1 || r.getBoundingClientRect().height > parseFloat(getComputedStyle(el).fontSize) * 1.6; }),
          wide: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          squeezed: all.filter((el) => {
            if (el.closest(pic)) return false;
            const own = Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent ?? '').join('').trim();
            return [...own].length >= 8 && getComputedStyle(el).display !== 'inline' && !el.closest('.sr, .skip') && el.offsetWidth < parseFloat(getComputedStyle(el).fontSize) * 5 && el.offsetHeight > parseFloat(getComputedStyle(el).fontSize) * 3;
          }).map((el) => (el.textContent ?? '').slice(0, 12)),
          // 每一句大標與首屏大字的每一段都在畫面裡，而且沒有在詞的中間斷行
          cut: all.filter((el) => el.matches('.shout span, main h2 span')).filter((el) => { const r = document.createRange(); r.selectNodeContents(el); const b = r.getBoundingClientRect(); return b.left < -1 || b.right > innerWidth + 1 || b.height > parseFloat(getComputedStyle(el).fontSize) * 1.9; }).map((el) => el.textContent),
          // 手機上：四種風格、六個顏色各在同一列，不留一個落單
          rows: ['.themes label', '.colors label'].filter((q) => new Set([...document.querySelectorAll(q)].map((el) => Math.round(el.getBoundingClientRect().top))).size > 1),
          small: all.filter((el) => el.matches('main :is(button, .btn, summary, input:not([type=file]), .themes label, .colors label)') && !el.matches('.addon input, .colors input')).filter((el) => { const b = el.getBoundingClientRect(); return b.height < 43.5 || b.width < 43.5; }).map((el) => `${el.tagName} ${(el.textContent ?? '').slice(0, 10)}`),
        };
      });
      expect(m, state).toEqual({ total: false, wide: 0, squeezed: [], cut: [], rows: [], small: [] });
    };
    await check('一打開');
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    if (width < 500) await expectMobileLayoutOk(page);
    // 看得到的字（收起來的問答、預覽畫面裡的字不算）
    const words = await page.evaluate(() => {
      const main = document.querySelector('main')!;
      let n = 0;
      const walk = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) { const el = walk.currentNode.parentElement!; if (!el.closest('.stage-frame, .look-phone, .sr, details:not([open]) > :not(summary)') && el.getClientRects().length) n += [...(walk.currentNode.textContent ?? '').replace(/\s/g, '')].length; }
      return n;
    });
    expect(words, '首頁看得到的字').toBeLessThanOrEqual(1000);
    await page.getByTestId('phone-checkin').click();
    await check('報到');
    if (width < 800) await part(page, 'show', `show-checkin-${width}`);
    await page.getByTestId('show-draw').click();
    await page.getByTestId('show-next').click();
    await page.getByTestId('show-next').click();
    await check('揭曉');
    if (width < 800) await part(page, 'show', `show-draw-${width}`);
    await page.getByTestId('show-quiz').click();
    await check('問答');
    if (width < 800) await part(page, 'show', `show-quiz-${width}`);
    // 很長的名稱與很多紀錄
    await page.getByTestId('look-name').fill('歐陽國際整合行銷活動策劃股份有限公司二〇二七年度春酒晚會暨年度表揚大會');
    await page.getByTestId('log-draw').click();
    await expect(page.getByTestId('log-redo')).toBeEnabled({ timeout: 5000 });
    await page.getByTestId('log-redo').click();
    await expect(page.getByTestId('log-redo')).toBeEnabled({ timeout: 5000 });
    await page.getByTestId('offline-switch').click();
    await page.getByTestId('price-people').fill('3000');
    for (const box of await page.locator('.addon input').all()) await box.check();
    await check('最貴的總價');
    await page.getByTestId('price-people').fill('99999');
    for (const s of await page.locator('main summary').all()) await s.click();
    await check('都打開');
    // 加購對照表：三種服務一樣寬，每一格的短字與金額都在同一行
    const scope = page.getByTestId('addon-scope');
    expect(await scope.evaluate((t) => {
      const cells = [...t.querySelectorAll<HTMLElement>('tbody td')];
      return { widths: Math.max(...cells.map((c) => c.offsetWidth)) - Math.min(...cells.map((c) => c.offsetWidth)) <= 1,
        broken: cells.filter((c) => { const r = document.createRange(); r.selectNodeContents(c); return new Set([...r.getClientRects()].filter((b) => b.width > 1).map((b) => Math.round(b.top))).size > 1; }).map((c) => c.textContent) };
    }), '加購對照表').toEqual({ widths: true, broken: [] });
    if (SHOTS) await scope.locator('xpath=..').screenshot({ path: `${SHOTS}/scope-${style}-${width}.png` });
    // 捲到不同段落時底色與字色會漸變（0.25 秒）：等停下來再量，量的是看得到的樣子
    await expect.poll(() => page.evaluate(() => document.getAnimations().filter((a) => a instanceof CSSTransition && a.playState === 'running').length), '顏色還在變').toBe(0);
    const axe = await new AxeBuilder({ page }).exclude('.stage-frame').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(axe.violations.map((v) => `${v.id}：${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join('、')}`)).toEqual([]);
    if (SHOTS) { await page.evaluate(() => window.scrollTo(0, 0)); await page.waitForTimeout(300); await page.screenshot({ path: `${SHOTS}/full-${style}-${width}.png`, fullPage: true }); }
    expect(errors).toEqual([]);
  });
}

test('指南的小工具：報到站、計分、流程表、抽獎紀錄都能操作；欄位清空時留著上一個結果', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/guides/check-in`);
  const out = page.getByTestId('stations-out');
  await expect(out).toContainText('2 站');
  await page.getByTestId('stations-people').fill('3000');
  await expect(out).toContainText('17 站');
  await page.getByTestId('stations-minutes').fill('60');
  await expect(out).toContainText('9 站');
  await page.getByTestId('stations-seconds').fill('');
  await expect(out).toContainText('9 站');
  await page.getByTestId('stations-seconds').blur();
  await expect(page.getByTestId('stations-seconds')).toHaveValue('10');
  // 欄位上的數字就是拿來算的數字：超過上限馬上變成上限，0 不收
  await page.getByTestId('stations-minutes').fill('999');
  await expect(page.getByTestId('stations-minutes')).toHaveValue('240');
  await expect(out).toContainText('3 站');
  await page.getByTestId('stations-seconds').fill('0');
  await expect(page.getByTestId('stations-seconds')).toHaveValue('');

  await page.goto(`${base}/guides/quiz`);
  const range = page.getByTestId('score-range');
  // 念出來的名稱就是畫面上那句
  await expect(range).toHaveAccessibleName('20 秒的題目，5 秒答對');
  const score = page.getByTestId('score-out');
  for (const [half, points] of [[0, 1000], [10, 875], [20, 750], [40, 500]] as const) { await range.fill(String(half)); await expect(score).toContainText(`${points} 分`); }
  await range.focus();
  await page.keyboard.press('ArrowLeft');
  await expect(range).toHaveAttribute('aria-valuetext', '19.5 秒');

  await page.goto(`${base}/guides/run-sheet`);
  const times = page.getByTestId('run').locator('tbody th');
  await expect(times).toHaveText(RUN_SHEET.map((r) => runTime('18:00', r.at)!));
  await page.getByTestId('run-start').fill('12:15');
  await expect(times).toHaveText(RUN_SHEET.map((r) => runTime('12:15', r.at)!));
  await page.getByTestId('run-start').fill('');
  await expect(times.first()).toHaveText('11:15');

  await page.goto(`${base}/guides/fair-draw`);
  await page.getByTestId('log-draw').click();
  await expect(page.getByTestId('log-redo')).toBeEnabled({ timeout: 5000 });
  await page.getByTestId('log-redo').click();
  await expect(page.getByTestId('log').locator('li')).toHaveCount(5, { timeout: 5000 });
  await expect(page.getByTestId('log')).toContainText('作廢：');
  expect(errors).toEqual([]);
});

test('指南：各種寬度不橫向捲動、字不擠成直排、欄位夠大、無障礙沒有問題；載不到程式時內容都在 @layout', async ({ page }) => {
  test.setTimeout(120_000);
  for (const plain of [false, true]) {
    if (plain) await page.route('**/play/**', (r) => r.abort());
    for (const a of ARTICLES) for (const width of plain ? [320] : [320, 375, 768, 1280]) {
      const where = `${a.path} ${width}${plain ? ' 沒有程式' : ''}`;
      await page.setViewportSize({ width, height: 800 });
      await page.goto(`${base}${a.path}`);
      const play = page.locator('[data-play]');
      if (plain) { if (await play.count()) expect((await play.innerText()).length, where).toBeGreaterThan(40); } else await expect(play, where).toHaveAttribute('data-on', '');
      // 淡入到一半時量對比會誤判
      await page.evaluate(() => Promise.all(document.getAnimations().map((x) => x.finished)));
      const m = await page.evaluate(() => ({
        wide: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        squeezed: Array.from(document.querySelectorAll<HTMLElement>('main *')).filter((el) => {
          const own = Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent ?? '').join('').trim();
          const size = parseFloat(getComputedStyle(el).fontSize);
          return [...own].length >= 8 && getComputedStyle(el).display !== 'inline' && !el.closest('.sr') && el.offsetWidth < size * 5 && el.offsetHeight > size * 3;
        }).map((el) => (el.textContent ?? '').slice(0, 12)),
        small: Array.from(document.querySelectorAll<HTMLElement>('main :is(button, .btn, input, .also a), footer a')).filter((el) => el.getBoundingClientRect().height < 43.5).map((el) => (el.textContent ?? '').slice(0, 12)),
      }));
      expect(m, where).toEqual({ wide: 0, squeezed: [], small: [] });
      if (width < 500) await expectMobileLayoutOk(page);
      const lefts = await page.locator('.calc .people input').evaluateAll((els) => els.map((x) => Math.round(x.getBoundingClientRect().left)));
      expect(new Set(lefts).size, `${where} 試算的欄位左邊對齊`).toBeLessThanOrEqual(1);
      const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
      expect(axe.violations.map((v) => `${v.id}：${v.nodes[0]!.target.join(' ')}`), where).toEqual([]);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/guide-${a.path.split('/')[2]}-${width}${plain ? '-plain' : ''}.png`, fullPage: true });
    }
  }
});

for (const style of STYLES) test(`快速上手、指南、法務頁與找不到的頁（${style}）：各種寬度都不橫向捲動、無障礙沒有問題 @layout`, async ({ page }) => {
  for (const path of ['/guide', '/contact', '/contact-wrong', '/contact-done', '/terms', '/privacy', '/data-processing', '/not-found', ...(style === 'hall' ? [] : ARTICLES.map((a) => a.path))]) for (const width of [320, 375, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`${base}${path}?style=${style}`);
    if (path.startsWith('/guides/')) await expect(page.locator('[data-play]')).toHaveAttribute('data-on', '');
    await page.evaluate(() => Promise.all(document.getAnimations().map((x) => x.finished)));
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${path} ${width}`).toBe(0);
    const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(axe.violations.map((v) => `${v.id}：${v.nodes[0]!.target.join(' ')}`), `${path} ${width}`).toEqual([]);
    // 寫錯的每一格外框都要變，不能只有字變色；深色風格的日曆圖示要看得見
    if (path === '/contact-wrong') {
      expect(await page.locator('.ask .f > [aria-invalid]').evaluateAll((els) => els.map((e) => getComputedStyle(e).borderTopWidth)), style).toEqual(Array(7).fill('3px'));
      expect(await page.locator('#f-date').evaluate((e) => getComputedStyle(e).colorScheme), style).toBe(style === 'wall' ? 'dark' : 'normal');
    }
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/doc-${style}${path.replaceAll('/', '-')}-${width}.png`, fullPage: path.startsWith('/contact') });
  }
});

for (const style of STYLES) test(`價格 ${style}：價格表每一格都在卡片裡；試用按鈕滑過去還看得見 @layout`, async ({ page }) => {
  for (const width of [320, 375, 1280]) {
    await open(page, width, 800, style);
    await page.locator('.fold > summary').click();
    const out = await page.getByTestId('price-table').evaluate((t) => {
      const wrap = t.closest('.wrap')!.getBoundingClientRect().right;
      return [...t.querySelectorAll('th, td')].filter((c) => { const r = document.createRange(); r.selectNodeContents(c); return r.getBoundingClientRect().right > Math.min(wrap, t.parentElement!.getBoundingClientRect().right) - 2; }).map((c) => c.textContent);
    });
    expect(out, `${style} ${width} 貼到或超出卡片右邊的字`).toEqual([]);
    const go = page.getByTestId('price-out').locator('.btn');
    await go.hover();
    await page.waitForTimeout(250);
    const c = await go.evaluate((b) => [getComputedStyle(b).backgroundColor, getComputedStyle(b).color, getComputedStyle(b.closest('.price-out')!).backgroundColor]);
    expect(new Set(c).size, `${style} ${width} 按鈕、字、卡片三個顏色都不同：${c.join(' ')}`).toBe(3);
  }
});

for (const style of STYLES) for (const width of [375, 1280]) for (const gpu of style === 'box' ? [true] : [true, false]) {
  test(`速度 ${style} ${width}${gpu ? '' : ' 沒有顯示卡'}：示範換上去時版面不跳，首屏很快出現 @layout`, async ({ page }) => {
    if (!gpu) await page.addInitScript(() => {
      const real = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, o?: object) { return /webgl/.test(kind) ? null : real.call(this, kind as '2d', o); } as typeof real;
    });
    await page.addInitScript(() => {
      const w = window as unknown as { cls: number; lcp: number };
      w.cls = 0; w.lcp = 0;
      new PerformanceObserver((l) => { for (const e of l.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) if (!e.hadRecentInput) w.cls += e.value; }).observe({ type: 'layout-shift', buffered: true });
      new PerformanceObserver((l) => { for (const e of l.getEntries()) w.lcp = e.startTime; }).observe({ type: 'largest-contentful-paint', buffered: true });
    });
    // 上面的示範還沒載好就跳到價格：扣住示範的檔案，到了價格才放行，換上去之後價格要還在畫面上
    let release = () => {};
    const held = new Promise<void>((done) => { release = done; });
    await page.route('**/play/assets/demos-*.js', async (r) => { await held; await r.continue(); });
    await open(page, width, 800, style);
    // 點了連結之後瀏覽器就不再記 LCP，先等它記到
    const lcp = () => page.evaluate(() => (window as unknown as { lcp: number }).lcp);
    await expect.poll(lcp, '首屏最大的字出現的時間').toBeGreaterThan(0);
    await page.getByRole('link', { name: '價格', exact: true }).click();
    // 一次在捲動途中放行（最容易停錯地方），一次等捲完才放行
    if (width === 1280) await page.waitForTimeout(150); else await expect(page.locator('#price')).toBeInViewport();
    await expect(page.locator('[data-play="look"]')).not.toHaveAttribute('data-on', '');
    release();
    await expect(page.locator('[data-play="look"]')).toHaveAttribute('data-on', '');
    await page.waitForTimeout(800);
    await expect(page.locator('#price')).toBeInViewport();
    // 回歸：在預覽網址（?style=）按導覽列的「價格」，不能整頁重載變回目前的風格
    await expect(page.locator('html')).toHaveAttribute('data-style', style);
    expect(page.url()).toContain(`?style=${style}`);
    await page.evaluate(async () => { for (let y = 0; y < document.documentElement.scrollHeight; y += 300) { window.scrollTo({ top: y, behavior: 'instant' }); await new Promise((r) => setTimeout(r, 40)); } });
    const m = await page.evaluate(() => { const w = window as unknown as { cls: number; lcp: number }; return { cls: w.cls, lcp: w.lcp }; });
    console.log(`官網 ${style} ${width}：CLS ${m.cls.toFixed(3)}、LCP ${Math.round(m.lcp)} ms`);
    expect(m.cls, 'CLS').toBeLessThanOrEqual(0.1);
    expect(m.lcp, 'LCP').toBeLessThanOrEqual(2500);
  });
}

test('互動程式晚到：首屏一開始就是最後的高度，下面的內容不會往下跳；載不到就把位子收起來 @layout', async ({ page }) => {
  const tall = () => page.locator('.hero').evaluate((el) => Math.round(el.getBoundingClientRect().height));
  for (const style of STYLES) for (const width of [375, 1280]) {
    let release = () => {};
    const held = new Promise<void>((done) => { release = done; });
    await page.route('**/play/site.js', async (r) => { await held; await r.continue(); });
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`${base}/?style=${style}`, { waitUntil: 'commit' });
    await expect(page.locator('footer')).toBeAttached();
    await page.evaluate(() => document.fonts.ready);
    const before = await tall();
    release();
    await expect(page.locator('[data-play="hero"]')).toHaveAttribute('data-on', '');
    expect(Math.abs((await tall()) - before), `${style} ${width} 首屏高度變了多少`).toBeLessThanOrEqual(2);
    await page.unroute('**/play/site.js');
  }
  await page.route('**/play/site.js', (r) => r.abort());
  await page.goto(`${base}/?style=hall`);
  await expect(page.locator('html')).not.toHaveAttribute('data-at', /./);
  expect(await tall(), '沒有場景就不留一整片空白').toBeLessThan(800);
});

for (const style of STYLES) test(`價格 ${style}：手機上最大的金額和「客製洽談」都放得下 @layout`, async ({ page }) => {
  for (const width of [320, 375]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`${base}/?style=${style}`);
    const out = page.getByTestId('price-out');
    await page.getByTestId('price-people').fill('300');
    for (const box of await page.locator('.addon input').all()) await box.check();
    for (const [people, text, name] of [['300', 'NT$', 'max'], ['301', '客製洽談', 'custom']] as const) {
      await page.getByTestId('price-people').fill(people);
      await expect(out).toContainText(text);
      expect(await out.locator('.total').evaluate((el) => el.scrollWidth - el.clientWidth), `${width} ${name}`).toBeLessThanOrEqual(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
      await part(page, 'price', `price-${name}-${style}-${width}`);
    }
  }
});

test('載不到互動程式：每一段都還有文字和圖片，價格看得到，也不橫向捲動', async ({ page }) => {
  await page.route('**/play/**', (r) => r.abort());
  for (const style of STYLES) for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`${base}/?style=${style}`);
    await expect(page.locator('[data-on]')).toHaveCount(0);
    for (const play of ['hero', 'show', 'log', 'look', 'offline', 'price', 'keep']) expect((await page.locator(`[data-play="${play}"]`).innerText()).length + (await page.locator(`[data-play="${play}"] img[alt]`).count()) * 9, play).toBeGreaterThan(8);
    await expect(page.locator('[data-play="price"]')).toContainText(/NT\$34,000 起.*暫定價格/);
    await page.getByRole('link', { name: '看看大螢幕怎麼揭曉' }).click();
    await expect(page.locator('#show')).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    if (SHOTS) { await page.evaluate(async () => { for (const i of Array.from(document.images)) { i.loading = 'eager'; await i.decode().catch(() => undefined); } }); await page.screenshot({ path: `${SHOTS}/plain-${style}-${width}.png`, fullPage: true }); }
  }
});

test('宴會廳 1280：從「斷網」慢慢捲到「價格」，直接寫在場景上的字後面都看得清楚 @layout', async ({ page }) => {
  test.setTimeout(150_000);
  await drawAnyway(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page, 1280, 800, 'hall');
  await expect(page.locator('html')).toHaveAttribute('data-stage', '', { timeout: 30_000 });
  const [from, to] = await page.evaluate(() => ['offline', 'price'].map((s, i) => {
    const b = document.querySelector(`main>[data-scene=${s}]`)!.getBoundingClientRect();
    return Math.round((i ? b.bottom - innerHeight : b.top - innerHeight / 2) + scrollY);
  })) as [number, number];
  const bad: string[] = [];
  for (let y = from; y <= to; y += 100) {
    await page.evaluate((top) => window.scrollTo({ top, behavior: 'instant' }), y);
    await page.waitForTimeout(1_000); // 底色要 0.8 秒換完
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/hall-scroll-${y - from}.png` });
    // 字先藏起來，拍後面的底，再拿字的顏色去比
    const hide = await page.addStyleTag({ content: 'main>[data-scene] .wrap{opacity:0!important}' });
    const png = (await page.screenshot()).toString('base64');
    await hide.evaluate((el) => (el as Element).remove());
    bad.push(...await page.evaluate(async ({ b64, y }) => {
      const img = new Image(); img.src = `data:image/png;base64,${b64}`; await img.decode();
      const c = document.createElement('canvas'); c.width = innerWidth; c.height = innerHeight;
      const g = c.getContext('2d')!; g.drawImage(img, 0, 0, c.width, c.height);
      const light = (r: number, gr: number, b: number) => { const [x, y2, z] = [r, gr, b].map((v) => { const n = v / 255; return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4; }) as [number, number, number]; return 0.2126 * x + 0.7152 * y2 + 0.0722 * z; };
      const out: string[] = [];
      // 只看直接寫在場景上的字；卡片裡的字有自己的底
      for (const el of document.querySelectorAll<HTMLElement>('main>[data-scene=offline] :is(h2 span,.intro p),main>[data-scene=price] :is(h2,.terms p,summary)')) {
        const range = document.createRange(); range.selectNodeContents(el);
        const ink = light(...(getComputedStyle(el).color.match(/[\d.]+/g)!.slice(0, 3).map(Number) as [number, number, number]));
        for (const r of range.getClientRects()) {
          const [x0, y0, x1, y1] = [Math.max(0, r.left), Math.max(0, r.top), Math.min(innerWidth, r.right), Math.min(innerHeight, r.bottom)].map(Math.round) as [number, number, number, number];
          if (x1 - x0 < 8 || y1 - y0 < 8) continue;
          const d = g.getImageData(x0, y0, x1 - x0, y1 - y0).data;
          let low = 0;
          for (let i = 0; i < d.length; i += 4) { const b = light(d[i]!, d[i + 1]!, d[i + 2]!); if ((Math.max(b, ink) + 0.05) / (Math.min(b, ink) + 0.05) < 3) low += 1; }
          const share = Math.round(low / (d.length / 4) * 100);
          if (share > 2) out.push(`捲到 ${y}：「${el.textContent!.trim().slice(0, 12)}」後面 ${share}% 看不清楚`);
        }
      }
      return out;
    }, { b64: png, y }));
  }
  expect(bad).toEqual([]);
});

for (const style of STYLES) test(`場景 ${style}：畫得出來，抽獎、斷網、換人數、捲到最後都不出錯；減少動態時也有畫面；場景擋不到按鈕 @layout`, async ({ page }) => {
  test.setTimeout(90_000);
  await drawAnyway(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  // 抽獎的時候場景還沒載好：等一下載好要接上結果
  let release = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  await page.route(`**/play/assets/${style}-*.js`, async (r) => { await gate; await r.continue(); });
  const { errors } = await open(page, 1280, 720, style);
  const root = page.locator('html');
  const plate = page.getByTestId('hero-draw');
  /** 場景現在畫出來的字，和紀錄裡最後揭曉的人 */
  const says = page.locator('canvas.scene').first();
  const revealed = async () => (await page.getByTestId('log').locator('li').last().innerText()).match(/揭曉：(\S+)/)![1]!;
  await plate.click();
  await expect(plate).toHaveAttribute('data-phase', 'done', { timeout: 10_000 });
  await seenWithoutScene(page, style);
  release();
  await expect(root).toHaveAttribute('data-stage', '', { timeout: 30_000 });
  await expect(says, '載好後接上已經揭曉的人').toHaveAttribute('data-says', await revealed(), { timeout: 10_000 });
  /** 畫面上有幾種成片的顏色：沒畫出場景時只有底色、字和按鈕那幾種 */
  const drawn = async (where: string) => {
    const png = (await page.screenshot()).toString('base64');
    const colors = await page.evaluate(async (b64) => {
      const img = new Image(); img.src = `data:image/png;base64,${b64}`; await img.decode();
      const c = document.createElement('canvas'); c.width = 320; c.height = 180;
      const g = c.getContext('2d')!; g.imageSmoothingEnabled = false; g.drawImage(img, 0, 0, 320, 180);
      const d = g.getImageData(0, 0, 320, 180).data; const n = new Map<number, number>();
      for (let i = 0; i < d.length; i += 4) { const k = (d[i]! >> 4 << 8) | (d[i + 1]! >> 4 << 4) | (d[i + 2]! >> 4); n.set(k, (n.get(k) ?? 0) + 1); }
      return [...n.values()].filter((x) => x > 58).length;
    }, png);
    if (SHOTS) console.log(style, where, '佔千分之一以上的顏色', colors);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/scene-${style}-${where}.png` });
    expect.soft(colors, where).toBeGreaterThan(8);
  };
  await page.waitForTimeout(500);
  await drawn('hero');
  // 不做動畫時，揭曉前場景上不能停在任何一個人的名字。在網頁裡把開始抽之後出現過的字都記下來，電腦多慢都不會漏看
  await page.evaluate(() => {
    const plate = document.querySelector('[data-testid="hero-draw"]')!, scene = document.querySelector('canvas.scene')!;
    const w = window as unknown as { said: string[] };
    w.said = [];
    // 從按下去的那一刻開始記：場景的字比按鈕的狀態早換
    let spun = false;
    plate.addEventListener('click', () => { spun = true; }, { capture: true, once: true });
    const watch = new MutationObserver(() => { if (spun) w.said.push(scene.getAttribute('data-says') ?? ''); });
    watch.observe(scene, { attributes: true, attributeFilter: ['data-says'] });
  });
  await plate.click();
  await expect(plate).toHaveAttribute('data-phase', 'done', { timeout: 10_000 });
  await expect(says, '場景上的人和紀錄是同一位').toHaveAttribute('data-says', await revealed(), { timeout: 10_000 });
  const winner = await revealed();
  expect((await page.evaluate(() => (window as unknown as { said: string[] }).said)).filter((x) => x !== winner && names.includes(x)), '揭曉前出現的名字').toEqual([]);
  await page.waitForTimeout(500);
  await drawn('won');
  // 首屏看不到的時候在紀錄那一段重抽
  await page.getByTestId('log-redo').scrollIntoViewIfNeeded();
  await page.getByTestId('log-redo').click();
  await expect(plate).toHaveAttribute('data-phase', 'done', { timeout: 10_000 });
  await page.waitForTimeout(2000);
  await page.getByTestId('offline-switch').click();
  await expect(root).toHaveAttribute('data-cut', '');
  await page.getByTestId('price-people').fill('3000');
  await page.getByTestId('price-people').fill('1');
  await page.locator('#try').scrollIntoViewIfNeeded();
  await expect(root).toHaveAttribute('data-at', 'end');
  await page.waitForTimeout(500);
  await drawn('end');
  // 每一顆按鈕的中心點，點下去是它自己（沒有被畫布蓋住）
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await expect(says, '看過別段再回首屏，還是最後揭曉的那一位').toHaveAttribute('data-says', await revealed(), { timeout: 10_000 });
  await page.waitForTimeout(300);
  await drawn('back');
  // 只改視窗高度：畫布的比例要跟著變，不能把畫拉長
  await page.setViewportSize({ width: 1280, height: 560 });
  await expect.poll(() => says.evaluate((el: HTMLCanvasElement) => Math.abs(el.width / el.height - el.clientWidth / el.clientHeight) < 0.02)).toBe(true);
  expect(await page.locator('.go a, .go button').evaluateAll((els) => els.filter((el) => { const b = el.getBoundingClientRect(); return !el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)); }).length)).toBe(0);
  // 顯示卡把場景收走：退回文字，不留一片空白
  if (style !== 'box') {
    await says.evaluate((el: HTMLCanvasElement) => (el.getContext('webgl2') ?? el.getContext('webgl'))!.getExtension('WEBGL_lose_context')!.loseContext());
    await expect(root).toHaveAttribute('data-stage', 'off');
    await expect(page.locator('canvas.scene')).toHaveCount(0);
    await seenWithoutScene(page, style);
  }
  expect(errors).toEqual([]);
});

/** 沒有場景的首屏：抽完之後大字、標題和得獎的人都要真的看得到 */
async function seenWithoutScene(page: Page, where: string) {
  await expect.poll(() => page.locator('.shout, .pitch h1, .lead').evaluateAll((els) => els.map((el) => { const s = getComputedStyle(el), b = el.getBoundingClientRect(); return Number(s.opacity) === 1 && s.visibility === 'visible' && b.width > 60 && b.height > 12; })), { message: `${where} 的字` }).toEqual([true, true, true]);
  expect(await page.getByTestId('hero-won').locator('b').evaluate((el) => { const b = el.getBoundingClientRect(), p = el.parentElement!.getBoundingClientRect(); return p.width > 60 && p.height > 20 && b.width > 40; }), `${where} 得獎的人`).toBe(true);
}

test('場景畫不出來時（顯示卡不能用、省流量）：留給場景的空位收起來，抽獎照樣能用 @layout', async ({ page }) => {
  await page.addInitScript(() => {
    const real = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, o?: object) { return /webgl/.test(kind) ? null : real.call(this, kind as '2d', o); } as typeof real;
  });
  for (const style of STYLES) for (const width of [320, 375, 1280]) {
    // 摸彩箱不用顯示卡，用省流量模式
    if (style === 'box') await page.addInitScript(() => Object.defineProperty(navigator, 'connection', { value: { saveData: true }, configurable: true }));
    await open(page, width, 800, style);
    await expect(page.locator('html')).toHaveAttribute('data-stage', 'off', { timeout: 10_000 });
    await expect(page.locator('canvas.scene')).toHaveCount(0);
    // 首屏的大字看得到；每一段場景區沒有大片空白
    await expect(page.locator('.shout')).toBeVisible();
    const empty = await page.locator('main > [data-scene]').evaluateAll((els) => els.slice(1).map((el) => (el.querySelector('h2')!.getBoundingClientRect().top - el.getBoundingClientRect().top)));
    for (const px of empty) expect(px, `${style} ${width}`).toBeLessThan(160);
    await page.getByTestId('hero-draw').click();
    await expect(page.getByTestId('hero-won').locator('b')).not.toHaveText('', { timeout: 10_000 });
    await seenWithoutScene(page, `${style} ${width}`);
    await expectMobileLayoutOk(page);
    // 結尾沒有場景可以看，就不留一整個螢幕
    expect(await page.locator('.end').evaluate((el) => el.getBoundingClientRect().height), `${style} ${width} 結尾`).toBeLessThan(560);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/off-${style}-${width}.png`, fullPage: true });
  }
});
