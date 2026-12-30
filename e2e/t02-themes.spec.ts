import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { addAttendee, createEvent, expectMobileLayoutOk, loginAndCreateOrg, paintsColor, takeControl, worstTextContrast, openAdmin, OWN_EVENT } from './helpers';

// T02：四種主題（圓桌 roundtable、號外 newspaper、轉播 broadcast、摸彩券 ticket）。切主題後舞台、參加者手機真的換。
// 設 SHOTS=資料夾 會把截圖存下來（舞台 1920×1080 與 1280×720、手機 320 與 375），存完要逐張看過。

const THEMES = ['newspaper', 'broadcast', 'ticket', 'roundtable', 'blank'] as const;
type Theme = (typeof THEMES)[number];
/** 畫面上標的主題：空白借用 LED 牆的排版（data-theme 是 broadcast，另外標 data-blank） */
const mark = (t: Theme): string => (t === 'blank' ? 'broadcast' : t);
const LABEL: Record<Theme, string> = { roundtable: '宴會廳', newspaper: '號外', broadcast: 'LED 牆', ticket: '摸彩箱', blank: '空白' };
/** 每個主題整片的底色，與沒有自己選主色時的預設主色 */
const GROUND: Record<Theme, string> = { roundtable: 'rgb(249, 185, 198)', newspaper: 'rgb(242, 237, 225)', broadcast: 'rgb(13, 15, 19)', ticket: 'rgb(12, 90, 71)', blank: 'rgb(16, 29, 61)' };
const BRAND: Record<Theme, string> = { roundtable: '#d9232e', newspaper: '#c4301b', broadcast: '#ff3b30', ticket: '#c8200f', blank: '#2a5fe8' };
/** 這台電腦關掉立體場景：舞台是平面版，用平面版自己的主色 */
const FLAT: Record<Theme, string> = { ...BRAND, broadcast: '#ffd60a', ticket: '#0c5a47' };

const eventIdOf = async (page: Page) => /\/live\/console\/([0-9a-f-]{36})/.exec((await page.locator('a[href^="/live/console/"]').getAttribute('href'))!)![1]!;
async function shot(page: Page, name: string) {
  if (!process.env.SHOTS) return;
  mkdirSync(process.env.SHOTS, { recursive: true });
  writeFileSync(`${process.env.SHOTS}/${name}.png`, await page.screenshot());
}
/** 這個頁面抓了哪些字型檔（從開始記錄到現在）。 */
function watchFonts(page: Page): string[] {
  const got: string[] = [];
  page.on('request', (r) => { const m = /\/fonts\/([a-z0-9-]+)\.woff2/.exec(r.url()); if (m) got.push(m[1]!); });
  return got;
}
/**
 * 這個頁面的樣式實際用到（開始下載或已經載入）的字型。
 * 不看網路請求：Chrome 會自己猜「上次這一頁用過的字型」先抓起來（那是瀏覽器的行為，而且抓的是已經在快取裡的檔），
 * 這裡要量的是頁面自己有沒有用到。
 */
const usedFonts = (page: Page) => page.evaluate(async () => {
  await document.fonts.ready;
  return [...document.fonts].filter((f) => f.status !== 'unloaded').map((f) => f.family.replace(/"/g, '')).sort();
});
const FONTS_USED: Record<Theme, string[]> = { roundtable: ['FaFa Sans'], newspaper: ['FaFa Serif'], broadcast: ['FaFa Sans'], ticket: ['FaFa Sans'], blank: ['FaFa Sans'] };

async function saveTheme(page: Page, theme: Theme) {
  await openAdmin(page, 'look');
  await page.getByTestId('theme-picker').getByRole('radio', { name: LABEL[theme] }).check();
  const save = page.getByRole('button', { name: '儲存主題' });
  if (await save.isEnabled()) await save.click();
  // 存好了：「還沒儲存」的提示消失、按鈕不能再按
  await expect(page.getByTestId('theme-unsaved')).toHaveCount(0);
  await expect(save).toBeDisabled();
  await expect(page.getByTestId('preview-stage')).toHaveAttribute('data-theme', mark(theme));
}

test('切換主題：預覽立刻換；存檔後舞台與參加者手機跟著換；主辦主色在四種主題都套得上、字都看得清楚', async ({ page, browser }) => {
  test.setTimeout(150_000);
  await loginAndCreateOrg(page);
  await createEvent(page, '主題測試春酒');
  const eventId = await eventIdOf(page);
  await addAttendee(page, { name: '王小明', table: '第 3 桌' });
  await openAdmin(page, 'roster');
  const link = (await page.getByTestId('personal-link').first().getAttribute('href'))!;

  // 新活動是圓桌；還沒改之前不能按儲存
  const picker = page.getByTestId('theme-picker');
  await openAdmin(page, 'look');
  await expect(picker.getByRole('radio')).toHaveCount(THEMES.length);
  await expect(picker.getByRole('radio', { name: '宴會廳' })).toBeChecked();
  await expect(page.getByRole('button', { name: '儲存主題' })).toBeDisabled();
  await expect(page.getByLabel('色碼')).toHaveValue(BRAND.roundtable);

  // 點一下就先在預覽看到（還沒存）：舞台與手機的預覽都換，色碼跟著這個主題的預設主色
  await picker.getByRole('radio', { name: 'LED 牆' }).check();
  await expect(page.getByTestId('preview-stage')).toHaveAttribute('data-theme', 'broadcast');
  await expect(page.getByTestId('preview-stage')).toHaveCSS('background-color', GROUND.broadcast);
  await expect(page.getByTestId('preview-phone')).toHaveAttribute('data-theme', 'broadcast');
  await expect(page.getByLabel('色碼')).toHaveValue(BRAND.broadcast);
  await expect(page.getByTestId('theme-unsaved')).toContainText('還沒儲存');
  expect(((await (await page.request.get(`/api/look/${eventId}`)).json()) as { look: { theme: string } }).look.theme).toBe('roundtable');

  // 舞台與手機各開一個（之後每換一次主題重新整理來看）
  const ctx = page.context();
  // 這裡量平面版：這台電腦把立體場景關掉（摸彩箱不靠顯示卡，不關就會演）。立體場景在 t36 量
  await ctx.addInitScript(() => localStorage.setItem('fafa.stage.flat', '1'));
  const [consolePage] = await Promise.all([ctx.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const [stage] = await Promise.all([ctx.waitForEvent('page'), consolePage.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  // 還沒存的主題不會出現在舞台上
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-theme', 'roundtable');
  await consolePage.close();
  const phone = await browser.newContext({ viewport: { width: 375, height: 700 }, isMobile: true });
  const phonePage = await phone.newPage();
  const phoneFonts = watchFonts(phonePage);

  for (const theme of THEMES) {
    await saveTheme(page, theme);
    expect(((await (await page.request.get(`/api/look/${eventId}`)).json()) as { look: { theme: string; primary: string } }).look).toMatchObject({ theme, primary: BRAND[theme] });

    // 舞台：重新整理後是新的主題；只抓這個主題的中文字型（兩個大檔不會都抓）
    await stage.setViewportSize({ width: 1920, height: 1080 });
    await stage.reload();
    const scene = stage.getByTestId('stage-scene');
    await expect(scene).toHaveAttribute('data-theme', mark(theme));
    await expect(scene).toHaveCSS('background-color', GROUND[theme]);
    await expect(scene).toHaveAttribute('data-fonts', 'web');
    await expect(stage.getByTestId('stage-panel')).toContainText('主題測試春酒');
    // 空白主題的待機畫面只有底色與字，主色用來調出底色（上面驗過）
    if (theme !== 'blank') await expect.poll(() => paintsColor(scene, FLAT[theme]), `${theme} 的主色`).toBe(true);
    const worst = await worstTextContrast(scene);
    expect(worst.ratio, `${theme}：${JSON.stringify(worst)}`).toBeGreaterThanOrEqual(4.5);
    // 待機畫面的大標用這個主題的中文字型；另一個主題的大檔沒有用到（上一輪的主題還記在這台電腦上，也不會為了它去抓）
    await expect.poll(() => usedFonts(stage), theme).toEqual(FONTS_USED[theme]);
    await stage.waitForLoadState('networkidle');
    await shot(stage, `a-stage-standby-${theme}-1920`);
    await stage.setViewportSize({ width: 1280, height: 720 });
    await shot(stage, `a-stage-standby-${theme}-1280`);

    // 手機：同一個主題；不抓任何字型檔
    await phonePage.goto(link);
    await expect(phonePage.getByTestId('attendee-scene')).toBeVisible();
    await expect(phonePage.getByTestId('attendee-page')).toHaveAttribute('data-theme', mark(theme));
    expect(await paintsColor(phonePage.getByTestId('attendee-page'), BRAND[theme])).toBe(true);
    const phoneWorst = await worstTextContrast(phonePage.getByTestId('attendee-page'));
    expect(phoneWorst.ratio, `${theme} 手機：${JSON.stringify(phoneWorst)}`).toBeGreaterThanOrEqual(4.5);
    await expectMobileLayoutOk(phonePage);
    await shot(phonePage, `a-phone-waiting-${theme}-375`);
  }
  expect(phoneFonts, '參加者手機頁不抓字型檔').toEqual([]);

  // 主辦自己選的主色：換主題不會被改掉，四種主題都套得上
  await openAdmin(page, 'look');
  await page.getByLabel('色碼').fill('#123e9c');
  await page.getByRole('button', { name: '儲存主色' }).click();
  await expect(page.getByRole('button', { name: '儲存主色' })).toBeDisabled();
  for (const theme of THEMES) {
    await saveTheme(page, theme);
    await openAdmin(page, 'look');
    await expect(page.getByLabel('色碼')).toHaveValue('#123e9c');
    await stage.reload();
    await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-theme', mark(theme));
    if (theme === 'blank') await expect(stage.getByTestId('stage-scene'), '空白的底色跟著主辦主色').not.toHaveCSS('background-color', GROUND.blank);
    else expect(await paintsColor(stage.getByTestId('stage-scene'), '#123e9c'), `${theme} 套主辦主色`).toBe(true);
    expect((await worstTextContrast(stage.getByTestId('stage-scene'))).ratio).toBeGreaterThanOrEqual(4.5);
  }

  // 重新整理後台再進這場活動：選的主題還在
  const reopen = async () => { await page.goto('/app/'); await page.getByRole('button', { name: OWN_EVENT }).click(); await openAdmin(page, 'look'); await expect(page.getByTestId('theme-picker')).toBeVisible(); };
  await reopen();
  await expect(page.getByTestId('theme-picker').getByRole('radio', { name: LABEL[THEMES.at(-1)!] })).toBeChecked();
  await saveTheme(page, 'newspaper');
  await reopen();
  await expect(page.getByTestId('theme-picker').getByRole('radio', { name: '號外' })).toBeChecked();
  await expect(page.getByTestId('preview-stage')).toHaveAttribute('data-theme', 'newspaper');
  await phone.close();
  await stage.close();
});

test('舊的舞台存檔沒有主題：當成圓桌，不會壞掉', async ({ page }) => {
  await loginAndCreateOrg(page);
  await createEvent(page, '舊存檔');
  const eventId = await eventIdOf(page);
  const ctx = page.context();
  const [consolePage] = await Promise.all([ctx.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const [stage] = await Promise.all([ctx.waitForEvent('page'), consolePage.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-theme', 'roundtable');
  // 等這次的主視覺讀回來、記到這台電腦上，再改存檔；不然晚到的回應會把下面放進去的蓋掉
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-fonts', 'web');
  // 上一版存在這台電腦的主視覺（沒有 theme）、以及被改成怪值的：重新開舞台、讀不到伺服器時都還是圓桌
  for (const saved of [{ primary: '#000080', onPrimary: '#ffffff', trial: true, rehearsal: false, logo: null, bg: null, bgSmall: null, seatmap: null }, { theme: 'festive', primary: '#000080' }]) {
    await stage.evaluate(([id, look]) => localStorage.setItem(`fafa.look.${id}`, JSON.stringify({ name: '舊存檔', look })), [eventId, saved] as const);
    await stage.route(`**/api/look/${eventId}`, (route) => route.abort());
    await stage.reload();
    await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-theme', 'roundtable');
    await expect(stage.getByTestId('stage-panel')).toContainText('舊存檔');
    // 問不到伺服器（現場沒網路）：確定問不到之後，照記下來的主題用字型
    await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-fonts', 'web');
    expect(await paintsColor(stage.getByTestId('stage-scene'), '#000080')).toBe(true);
    await stage.unroute(`**/api/look/${eventId}`);
  }
  await stage.close();
  await consolePage.close();
});

test('伺服器忙（429、503）不算問到了：舞台先用系統字型，不會為了過期的主題抓字型；問到之後只抓現在主題的', async ({ page }) => {
  await loginAndCreateOrg(page);
  await createEvent(page, '伺服器忙');
  const eventId = await eventIdOf(page);
  await saveTheme(page, 'broadcast');
  const ctx = page.context();
  const [consolePage] = await Promise.all([ctx.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const [stage] = await Promise.all([ctx.waitForEvent('page'), consolePage.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-theme', 'broadcast');
  // 等這次的主視覺讀回來、記到這台電腦上，再改存檔；不然晚到的回應會把下面放進去的蓋掉
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-fonts', 'web');
  // 這台舞台記著的是舊主題（摸彩箱的立體場景）；重開時伺服器回 429、再來 503
  await stage.evaluate(([id]) => localStorage.setItem(`fafa.look.${id}`, JSON.stringify({ name: '伺服器忙', look: { theme: 'ticket', scene: 'box', primary: '#c8200f' } })), [eventId] as const);
  let asked = 0;
  await stage.route(`**/api/look/${eventId}`, (route) => { asked += 1; return route.fulfill({ status: asked === 1 ? 429 : 503, contentType: 'application/json', body: '{"error":"busy"}' }); });
  await stage.reload();
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-theme', 'ticket');
  // 過幾秒會再問一次；兩次都沒問到，這段時間一直是系統字型、也不演舊的場景，沒有用到它的字型檔
  await expect.poll(() => asked, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-fonts', 'system');
  await expect(stage.getByTestId('stage-scene3d')).toHaveCount(0);
  expect(await usedFonts(stage)).toEqual([]);
  // 伺服器恢復：換成現在的主題（轉播），只用到轉播的字型
  await stage.unroute(`**/api/look/${eventId}`);
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-theme', 'broadcast', { timeout: 20_000 });
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-fonts', 'web');
  await expect.poll(() => usedFonts(stage)).toEqual(FONTS_USED.broadcast);
  await stage.close();
  await consolePage.close();
});

test('舞台的字型離線也在：拿過一次就存在這台電腦，沒有網路重開舞台照樣是主題的字型', async ({ page }) => {
  await loginAndCreateOrg(page);
  await createEvent(page, '離線字型');
  await saveTheme(page, 'newspaper');
  const ctx = page.context();
  const [consolePage] = await Promise.all([ctx.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  // 控台準備離線資料時，順便把這場活動主題的字型存下來（舞台還沒開過也有）
  await expect.poll(() => consolePage.evaluate(async () => (await (await caches.open('fafa-live-fonts')).keys()).map((r) => new URL(r.url).pathname)), { timeout: 20_000 }).toContain('/fonts/fafa-serif-900.woff2');
  const [stage] = await Promise.all([ctx.waitForEvent('page'), consolePage.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-theme', 'newspaper');
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-fonts', 'web');
  const loaded = () => stage.evaluate(async () => { await document.fonts.ready; return [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family.replace(/"/g, '')); });
  await expect.poll(loaded).toEqual(['FaFa Serif']);
  // 離線外殼接手之後才算數（第一次開啟時它還在安裝）
  await stage.evaluate(() => navigator.serviceWorker.ready);
  // 字型的回應有說可以留一個星期
  const res = await page.request.get('/fonts/fafa-serif-900.woff2');
  expect(res.headers()['cache-control']).toBe('public, max-age=604800');
  expect(res.headers()['content-type']).toContain('font/woff2');

  await ctx.setOffline(true);
  await stage.reload();
  expect(await stage.evaluate(() => fetch('/api/health').then(() => 'ok', () => 'failed'))).toBe('failed');
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-theme', 'newspaper');
  await expect(stage.getByTestId('stage-panel')).toContainText('離線字型');
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-fonts', 'web');
  await expect.poll(loaded).toEqual(['FaFa Serif']);
  await ctx.setOffline(false);
  await stage.close();
  await consolePage.close();
});
