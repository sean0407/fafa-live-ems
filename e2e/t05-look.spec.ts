import { expect, test, type Locator, type Page } from '@playwright/test';
import { ASSET_MAX_BYTES, contrast } from '../packages/core/src/color';
import { noisePng, makePng } from '../apps/api/test/png';
import { writeFileSync } from 'node:fs';
import { addAttendee, createEvent, expectMobileLayoutOk, loginAndCreateOrg, paintsColor, takeControl, worstTextContrast, openAdmin, OWN_EVENT } from './helpers';

// T05 主視覺（AC-PLT-09）：主色、logo、背景圖套用到舞台與參加者頁；後台可預覽；文字一定看得清楚；手機用的背景圖 60 KB 以內、晚一點才載入。

const png = (name: string, bytes: Uint8Array) => ({ name, mimeType: 'image/png', buffer: Buffer.from(bytes) });
const toHex = (rgb: string) => {
  const m = /rgba?\((\d+), (\d+), (\d+)/.exec(rgb);
  if (!m) throw new Error(`看不懂的顏色：${rgb}`);
  return `#${[m[1], m[2], m[3]].map((v) => Number(v).toString(16).padStart(2, '0')).join('')}`;
};
const eventIdOf = async (page: Page) => /\/live\/console\/([0-9a-f-]{36})/.exec((await page.locator('a[href^="/live/console/"]').getAttribute('href'))!)![1]!;

async function setColor(page: Page, hex: string) {
  await openAdmin(page, 'look');
  await page.getByLabel('色碼').fill(hex);
  await page.getByRole('button', { name: '儲存主色' }).click();
  await expect(page.getByRole('button', { name: '儲存主色' })).toBeDisabled();
}
async function openStage(page: Page): Promise<Page> {
  const ctx = page.context();
  const [consolePage] = await Promise.all([ctx.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const [stage] = await Promise.all([ctx.waitForEvent('page'), consolePage.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  await consolePage.close();
  return stage;
}

test('主視覺套用到後台預覽、舞台、參加者頁；兩場活動長得不一樣', async ({ page, browser }, testInfo) => {
  await loginAndCreateOrg(page);
  await createEvent(page, '海軍藍尾牙');
  const eventA = await eventIdOf(page);
  const preview = page.getByTestId('preview-stage');

  // 主色：預覽馬上反映，存檔後還在。主色真的畫在預覽上，上面的字都看得清楚
  await setColor(page, '#000080');
  expect(await paintsColor(preview, '#000080')).toBe(true);
  await openAdmin(page, 'look');
  expect((await worstTextContrast(preview)).ratio).toBeGreaterThanOrEqual(4.5);

  // logo 與背景圖。背景用最難壓縮的雜訊圖（2400×1350，約 10 MB）：手機用的小圖還是要壓到 60 KB 以內
  await page.getByLabel('Logo（PNG、JPEG 或 WebP）').setInputFiles(png('logo.png', makePng(600, 200, (x) => (x < 300 ? [220, 30, 30] : [30, 30, 220]))));
  await expect(page.getByAltText('目前的 logo')).toBeVisible();
  await page.getByLabel('背景圖（建議 3840×2160 或 1920×1080）').setInputFiles(png('bg.png', noisePng(2400, 1350)));
  await expect(page.getByAltText('目前的背景圖')).toBeVisible({ timeout: 30_000 });

  const look = ((await (await page.request.get(`/api/look/${eventA}`)).json()) as { look: { logo: string; bg: string; bgSmall: string } }).look;
  const small = await page.request.get(look.bgSmall);
  expect(small.headers()['content-type']).toBe('image/jpeg');
  expect((await small.body()).length).toBeLessThanOrEqual(ASSET_MAX_BYTES.bg_small);
  expect((await small.body()).length).toBeGreaterThan(1000);
  const big = await page.request.get(look.bg);
  expect((await big.body()).length).toBeLessThanOrEqual(ASSET_MAX_BYTES.bg);
  expect(big.headers()['cache-control']).toContain('immutable');
  // 預覽裡的 logo 真的畫得出來
  await expect.poll(() => page.getByTestId('look-preview').locator('.stage-frame img.logo-chip').evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);

  await addAttendee(page, { name: '王小明', table: '第 3 桌' });
  await openAdmin(page, 'roster');
  const link = (await page.getByTestId('personal-link').first().getAttribute('href'))!;

  // 舞台：活動名稱、logo、背景圖、主色底上的白字、試用標示
  const stageA = await openStage(page);
  const panelA = stageA.getByTestId('stage-panel');
  await expect(panelA).toContainText('海軍藍尾牙');
  await expect(stageA.getByTestId('trial-mark')).toHaveText('試用');
  await expect.poll(() => stageA.getByTestId('stage-logo').evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
  await expect(stageA.getByTestId('stage-scene')).toHaveCSS('background-image', new RegExp(`/api/look/${eventA}/bg-[0-9a-f]{16}`));
  expect(await paintsColor(stageA.getByTestId('stage-scene'), '#000080')).toBe(true);
  const stageWorst = await worstTextContrast(stageA.getByTestId('stage-scene'));
  expect(stageWorst.ratio, JSON.stringify(stageWorst)).toBeGreaterThanOrEqual(4.5);
  await stageA.waitForLoadState('networkidle');
  const shotA = await stageA.screenshot();
  await testInfo.attach('舞台－海軍藍尾牙', { body: shotA, contentType: 'image/png' });
  if (process.env.SHOTS) writeFileSync(`${process.env.SHOTS}/stage-a.png`, shotA);

  // 參加者頁：主色的標題區；背景小圖在換到憑證、畫出內容之後才抓
  const phone = await browser.newContext({ viewport: { width: 375, height: 700 }, isMobile: true });
  const phonePage = await phone.newPage();
  const order: string[] = [];
  phonePage.on('request', (r) => {
    const path = new URL(r.url()).pathname;
    if (/\/session$/.test(path)) order.push('session');
    if (/\/bg_small-/.test(path)) order.push('bg_small');
    if (/\/bg-/.test(path)) order.push('bg');
  });
  await phonePage.goto(link);
  await expect(phonePage.getByTestId('attendee-scene')).toBeVisible();
  const band = phonePage.getByTestId('look-band');
  await expect(band).toContainText('海軍藍尾牙');
  expect(await paintsColor(phonePage.getByTestId('attendee-page'), '#000080')).toBe(true);
  const phoneWorst = await worstTextContrast(phonePage.getByTestId('attendee-page'));
  expect(phoneWorst.ratio, JSON.stringify(phoneWorst)).toBeGreaterThanOrEqual(4.5);
  await expect.poll(() => phonePage.evaluate(() => document.body.style.backgroundImage)).toContain('/bg_small-');
  // 手機只抓小圖，不抓大螢幕用的大圖
  expect(order).toEqual(['session', 'bg_small']);
  await testInfo.attach('參加者頁－海軍藍尾牙', { body: await phonePage.screenshot(), contentType: 'image/png' });
  await openAdmin(page, 'look');
  if (process.env.SHOTS) { writeFileSync(`${process.env.SHOTS}/phone-a.png`, await phonePage.screenshot()); await page.setViewportSize({ width: 375, height: 800 }); await page.getByTestId('look-editor').scrollIntoViewIfNeeded(); writeFileSync(`${process.env.SHOTS}/admin-375.png`, await page.screenshot()); await page.setViewportSize({ width: 1280, height: 720 }); }
  await phone.close();
  await stageA.close();

  // 第二場：亮黃色、沒有圖。文字自動變黑；兩場的舞台畫面不一樣
  await page.getByRole('button', { name: '← 回活動列表' }).click();
  await createEvent(page, '亮黃尾牙');
  await setColor(page, '#ffff00');
  const stageB = await openStage(page);
  const panelB = stageB.getByTestId('stage-panel');
  await expect(panelB).toContainText('亮黃尾牙');
  expect(await paintsColor(stageB.getByTestId('stage-scene'), '#ffff00')).toBe(true);
  expect((await worstTextContrast(stageB.getByTestId('stage-scene'))).ratio).toBeGreaterThanOrEqual(4.5);
  await expect(stageB.getByTestId('stage-logo')).toHaveCount(0);
  await expect(stageB.getByTestId('stage-scene')).toHaveCSS('background-image', 'none');
  const shotB = await stageB.screenshot();
  await testInfo.attach('舞台－亮黃尾牙', { body: shotB, contentType: 'image/png' });
  expect(Buffer.compare(shotA, shotB)).not.toBe(0);
  await stageB.close();
});

test('四種主題各 12 種極端主色：畫面上實際量到的文字對比都在 4.5 以上；可以改回預設、移除圖片', async ({ page }) => {
  await loginAndCreateOrg(page);
  await createEvent(page, '對比測試');
  const stage = page.getByTestId('preview-stage');
  const phone = page.getByTestId('preview-phone');
  for (const theme of ['newspaper', 'broadcast', 'ticket', 'roundtable']) {
    // 還沒儲存的主題也即時反映在預覽上
    await openAdmin(page, 'look');
    await page.getByTestId(`theme-${theme}`).locator('input').check();
    await expect(stage).toHaveAttribute('data-theme', theme);
    for (const color of ['#ffffff', '#000000', '#ffff00', '#00ff00', '#ff0000', '#0000ff', '#ff00ff', '#00ffff', '#777777', '#fefefe', '#010101', '#767676']) {
      await openAdmin(page, 'look');
      await page.getByLabel('色碼').fill(color);
      for (const el of [stage, phone]) {
        await expect.poll(() => paintsColor(el, color), `${theme} ${color}`).toBe(true);
        const worst = await worstTextContrast(el);
        expect(worst.ratio, `${theme} ${color}：${JSON.stringify(worst)}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  }
  // 亂打的色碼：提示格式，不能儲存
  await openAdmin(page, 'look');
  await page.getByLabel('色碼').fill('red');
  await expect(page.getByText('色碼請用 #RRGGBB')).toBeVisible();
  await expect(page.getByRole('button', { name: '儲存主色' })).toBeDisabled();

  await setColor(page, '#123456');
  await openAdmin(page, 'look');
  await page.getByRole('button', { name: '改回預設' }).click();
  // 沒有自己選主色時，用目前主題（圓桌）的預設主色
  await expect(page.getByLabel('色碼')).toHaveValue('#d9232e');
  await expect(page.getByRole('button', { name: '改回預設' })).toHaveCount(0);

  // 不是圖片的檔案：說明原因，什麼都不上傳
  await page.getByLabel('Logo（PNG、JPEG 或 WebP）').setInputFiles({ name: 'logo.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') });
  await expect(page.getByRole('alert')).toContainText('請選 PNG、JPEG 或 WebP 圖片。');
  // 副檔名騙人的檔案（其實不是圖）
  await page.getByLabel('Logo（PNG、JPEG 或 WebP）').setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') });
  await expect(page.getByRole('alert')).toContainText('這張圖打不開，請換一張。');

  await page.getByLabel('Logo（PNG、JPEG 或 WebP）').setInputFiles(png('logo.png', makePng(64, 64, () => [0, 120, 60])));
  await expect(page.getByAltText('目前的 logo')).toBeVisible();
  await page.getByLabel('背景圖（建議 3840×2160 或 1920×1080）').setInputFiles(png('bg.png', makePng(320, 180, (x, y) => [x % 256, y % 256, 90])));
  await expect(page.getByAltText('目前的背景圖')).toBeVisible();
  await page.getByRole('button', { name: '移除背景圖' }).click();
  await expect(page.getByAltText('目前的背景圖')).toHaveCount(0);
  await page.getByRole('button', { name: '移除 logo' }).click();
  await expect(page.getByAltText('目前的 logo')).toHaveCount(0);
});

test('100 個字的活動名稱不超出舞台畫框；全黑時仍標示試用；手機先出現內容才抓背景圖；斷線提示有底色', async ({ page, browser }) => {
  await loginAndCreateOrg(page);
  const name = '二〇二七年度全體同仁暨眷屬尾牙晚會與年度績優人員表揚典禮'.padEnd(100, '長');
  expect(name).toHaveLength(100);
  await createEvent(page, name);
  await setColor(page, '#000080');
  await openAdmin(page, 'look');
  await page.getByLabel('背景圖（建議 3840×2160 或 1920×1080）').setInputFiles(png('bg.png', makePng(640, 360, (x, y) => [x % 256, y % 256, 90])));
  await expect(page.getByAltText('目前的背景圖')).toBeVisible();
  await addAttendee(page, { name: '王小明' });
  await openAdmin(page, 'roster');
  const link = (await page.getByTestId('personal-link').first().getAttribute('href'))!;

  /** 標題的每一邊都在畫框裡面，而且整段文字都顯示出來（沒有被裁掉）。 */
  const titleFits = (frame: Locator) => frame.evaluate((f) => {
    const title = f.querySelector('.stage-title')!;
    const a = f.getBoundingClientRect();
    const b = title.getBoundingClientRect();
    return { inside: b.left >= a.left && b.right <= a.right && b.top >= a.top && b.bottom <= a.bottom, chars: (title.textContent ?? '').length, size: title.getAttribute('data-size') };
  });
  // 後台的預覽
  await openAdmin(page, 'look');
  expect(await titleFits(page.getByTestId('look-preview').locator('.stage-frame'))).toEqual({ inside: true, chars: 100, size: 'xl' });

  // 舞台（1280×720 與 4:3 的投影機比例）
  const ctx = page.context();
  const [consolePage] = await Promise.all([ctx.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const [stage] = await Promise.all([ctx.waitForEvent('page'), consolePage.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await expect(stage.getByTestId('stage-panel')).toContainText('長長長');
  for (const size of [{ width: 1280, height: 720 }, { width: 1024, height: 768 }, { width: 800, height: 450 }]) {
    await stage.setViewportSize(size);
    expect(await titleFits(stage.getByTestId('stage-scene')), `${size.width}×${size.height}`).toEqual({ inside: true, chars: 100, size: 'xl' });
  }
  // 全黑：畫面是黑的、沒有活動名稱，但試用標示還在（黑底上看得見）
  await consolePage.getByRole('button', { name: '全黑' }).click();
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'blackout');
  await expect(stage.getByTestId('stage-panel')).toHaveCount(0);
  await expect(stage.getByTestId('trial-mark')).toBeVisible();
  const mark = await stage.getByTestId('trial-mark').evaluate((el) => { const s = getComputedStyle(el); return { color: s.color, border: s.borderTopColor, width: parseFloat(s.borderTopWidth) }; });
  expect(mark.color).toBe('rgb(255, 255, 255)');
  expect(mark.border).toBe('rgb(255, 255, 255)');
  expect(mark.width).toBeGreaterThan(0);
  await stage.close();
  await consolePage.close();

  // 手機：背景小圖的請求先扣住不放。內容（活動名稱、狀態卡）照樣先出現，放行後背景才換上
  const phone = await browser.newContext({ viewport: { width: 375, height: 700 }, isMobile: true });
  const phonePage = await phone.newPage();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let asked = 0;
  await phonePage.route(/\/api\/look\/[0-9a-f-]+\/bg_small-/, async (route) => { asked += 1; await gate; await route.continue(); });
  // 即時連線：測試可以切斷它，並讓重新連線一直失敗
  let blocked = false;
  const sockets: { close: () => Promise<void> }[] = [];
  await phonePage.routeWebSocket(/\/ws\/a\//, (ws) => {
    if (blocked) { void ws.close(); return; }
    ws.connectToServer();
    sockets.push(ws);
  });
  await phonePage.goto(link);
  await expect(phonePage.getByTestId('attendee-scene')).toBeVisible();
  await expect(phonePage.getByTestId('look-band')).toContainText('二〇二七年度');
  await expect.poll(() => asked).toBe(1);
  expect(await phonePage.evaluate(() => document.body.style.backgroundImage)).toBe('');
  release();
  await expect.poll(() => phonePage.evaluate(() => document.body.style.backgroundImage)).toContain('/bg_small-');
  await expectMobileLayoutOk(phonePage);

  // 斷線：提示是一張有底色的卡片，壓在背景圖上也看得清楚
  await expect(phonePage.getByTestId('reconnecting')).toHaveCount(0);
  blocked = true;
  for (const ws of sockets) await ws.close();
  const notice = phonePage.getByTestId('reconnecting');
  await expect(notice).toBeVisible({ timeout: 15_000 });
  const style = await notice.evaluate((el) => { const s = getComputedStyle(el); return { background: s.backgroundColor, text: s.color }; });
  expect(style.background).not.toBe('rgba(0, 0, 0, 0)');
  expect(contrast(toHex(style.background), toHex(style.text))).toBeGreaterThanOrEqual(4.5);
  await expectMobileLayoutOk(phonePage);
  blocked = false;
  await expect(notice).toHaveCount(0, { timeout: 30_000 });
  await phone.close();
});

test('活動頁載入失敗可以重試或返回；晚回來的名單不會把剛存好的主色蓋回去', async ({ page }) => {
  await loginAndCreateOrg(page);
  await createEvent(page, '載入測試');
  const eventId = await eventIdOf(page);
  // 活動頁（GET，總覽先不拿名單）與名單搜尋（POST …/search，搜尋的字不放網址）
  const detail = new RegExp(`/api/events/${eventId}(/search|\\?roster=0)?$`);

  // 名單的回應先扣住：這時候存主色，放行後畫面上還是新的主色
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let mode: 'hold' | 'pass' | 'fail' = 'hold';
  let held = 0;
  await page.route(detail, async (route) => {
    const isSearch = route.request().url().endsWith('/search');
    if ((route.request().method() !== 'GET' && !isSearch) || mode === 'pass') return route.continue();
    if (mode === 'fail') return route.abort();
    // 先向伺服器拿到（改主色之前的）回應，再扣住不交給頁面：這樣晚到的才真的是舊資料
    const stale = await route.fetch();
    // 打開名單那一頁自己也會讀一次：等的是搜尋的那一個
    if (isSearch) held += 1;
    await gate;
    return route.fulfill({ response: stale });
  });
  await openAdmin(page, 'roster');
  await page.getByLabel('搜尋姓名或員工編號').fill('王');
  await page.getByRole('button', { name: '搜尋' }).click();
  await expect.poll(() => held).toBe(1);
  mode = 'pass';
  await openAdmin(page, 'look');
  await page.getByLabel('色碼').fill('#000080');
  const saved = page.waitForResponse((r) => r.url().endsWith(`/api/events/${eventId}/look`) && r.request().method() === 'PUT');
  await page.getByRole('button', { name: '儲存主色' }).click({ force: true });
  await saved;
  release();
  await openAdmin(page, 'roster');
  await expect(page.getByRole('button', { name: '清除' })).toBeVisible();
  await openAdmin(page, 'look');
  await expect(page.getByLabel('色碼')).toHaveValue('#000080');
  expect(await paintsColor(page.getByTestId('preview-stage'), '#000080')).toBe(true);

  // 回列表再進來時讀取失敗：看得到原因，可以重試，也可以回列表
  await page.getByRole('button', { name: '← 回活動列表' }).click();
  mode = 'fail';
  await page.getByRole('button', { name: OWN_EVENT }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByRole('button', { name: '← 回活動列表' })).toBeVisible();
  mode = 'pass';
  await page.getByRole('button', { name: '再試一次' }).click();
  await expect(page.getByRole('heading', { name: '載入測試' })).toBeVisible();
  await openAdmin(page, 'look');
  await expect(page.getByLabel('色碼')).toHaveValue('#000080');
});

test('大螢幕的文字與位置：後台存好，開著的舞台不用重新整理就換；斷網重開還在（AC-CUS-01、05、07）', async ({ page }) => {
  test.setTimeout(240_000);
  await loginAndCreateOrg(page);
  await createEvent(page, '改字尾牙');
  const stage = await openStage(page);
  await expect(stage.getByTestId('stage-panel')).toContainText('改字尾牙');
  await openAdmin(page, 'look');
  await page.getByTestId('look-texts').click();
  await page.getByTestId('text-title').fill('一起走過的這一年');
  await page.getByTestId('text-sub').fill('六點半開席');
  await page.getByTestId('texts-save').click();
  await expect(page.getByTestId('texts-save')).toBeDisabled();
  await page.getByTestId('look-place').click();
  await page.getByTestId('place-own').check();
  await page.getByTestId('place-item-sub').click();
  await page.getByTestId('place-align-r').click();
  await page.getByTestId('place-save').click();
  await expect(page.getByTestId('place-save')).toBeDisabled();
  const at = (p: Page, root: string, k: string) => p.locator(root).evaluate((f, key) => { const o = f.getBoundingClientRect(), r = f.querySelector(`[data-item="${key}"]`)!.getBoundingClientRect(); return [(r.left - o.left) / o.width, (r.top - o.top) / o.height, r.width / o.width].map((n) => n * 100); }, k);
  // 舞台每分鐘重讀一次外觀
  await expect(stage.locator('[data-item="title"]')).toContainText('一起走過的這一年', { timeout: 90_000 });
  await expect(stage.locator('[data-item="sub"]')).toContainText('六點半開席');
  await stage.evaluate(() => document.fonts.ready);
  const same = async () => { for (const k of ['title', 'sub']) { const a = await at(page, '[data-testid="preview-stage"]', k), b = await at(stage, '[data-testid="stage-scene"]', k); if (a.some((n, i) => Math.abs(n - b[i]!) > 1)) return `${k} ${JSON.stringify([a, b])}`; } return 'ok'; };
  await expect.poll(same, { timeout: 20_000 }).toBe('ok');
  // 這台記下來的外觀也有：讀不到伺服器時重開，還是改過的樣子
  await stage.route(/\/api\/look\//, (r) => r.abort());
  await stage.reload();
  await expect(stage.locator('[data-item="title"]')).toContainText('一起走過的這一年');
});
