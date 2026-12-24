import { expect, test, type Locator, type Page } from '@playwright/test';
import jsQR from 'jsqr';
import { DEFAULT_RULES } from '@fafa/core';
import { writeXlsx } from '../packages/core/src/xlsx';
import { makePng } from '../apps/api/test/png';
import { createEvent, dbAdmin, expectMobileLayoutOk, loginAndCreateOrg, openStationOffline, paintsColor, takeControl, openTab, openAdmin, OWN_EVENT } from './helpers';

// T26：驗收對照時發現「功能有、測試沒量到」的幾條，補上直接的斷言。

const shot = async (page: Page, name: string) => { if (process.env.FAFA_SHOT) await page.screenshot({ path: `${process.env.FAFA_SHOT}/${name}.png` }); };
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** 把文字編成 Big5（舊版 Excel 存的 CSV）。Node 只會解碼：先把整張碼表解出來再倒著查。 */
function big5(text: string): Buffer {
  const decode = new TextDecoder('big5');
  const table = new Map<string, number[]>();
  for (let hi = 0xa1; hi <= 0xf9; hi++) {
    for (let lo = 0x40; lo <= 0xfe; lo++) {
      if (lo > 0x7e && lo < 0xa1) continue;
      const ch = decode.decode(Uint8Array.of(hi, lo));
      if (ch.length === 1 && ch !== '\ufffd' && !table.has(ch)) table.set(ch, [hi, lo]);
    }
  }
  return Buffer.from([...text].flatMap((ch) => (ch.charCodeAt(0) < 0x80 ? [ch.charCodeAt(0)] : table.get(ch) ?? (() => { throw new Error(`Big5 沒有「${ch}」`); })())));
}

/** 重新整理後回到活動清單：再點進唯一的那一場 */
async function reopenEvent(page: Page): Promise<void> {
  await page.goto('/app/');
  await page.getByRole('button', { name: OWN_EVENT }).click();
  await expect(page.getByTestId('event-status')).toBeVisible();
}

/** 像手機相機一樣讀畫面上的 QR：把那張圖畫到畫布上再解碼 */
async function readQr(qr: Locator): Promise<string> {
  const shotOf = await qr.evaluate(async (el) => {
    const svg = el.cloneNode(true) as SVGElement;
    const size = 480;
    svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    const img = new Image();
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(svg))}`;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const g = canvas.getContext('2d')!;
    g.fillStyle = '#fff';
    g.fillRect(0, 0, size, size);
    g.drawImage(img, 0, 0, size, size);
    return { size, data: Array.from(g.getImageData(0, 0, size, size).data) };
  });
  const hit = jsQR(Uint8ClampedArray.from(shotOf.data), shotOf.size, shotOf.size);
  if (!hit) throw new Error('報到站的 QR 讀不出來');
  return hit.data;
}

/** 確認框或彈出的區塊：捲過去之後，最後一顆按鈕真的在畫面裡、點得到（沒有被別的東西蓋住） */
async function expectLastButtonReachable(page: Page, box: Locator): Promise<void> {
  const last = box.getByRole('button').last();
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport({ ratio: 1 });
  expect(await last.evaluate((el) => {
    const b = el.getBoundingClientRect();
    const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return hit === el || el.contains(hit);
  }), '最後一顆按鈕被蓋住了').toBe(true);
  await expectMobileLayoutOk(page);
}

test('名單：Excel 與 Big5 的 CSV 從畫面匯入；3,000 列從選檔到匯入完成在 30 秒內（AC-CHK-01）', async ({ page }) => {
  test.setTimeout(150_000);
  await loginAndCreateOrg(page);
  const name = `大名單 ${Date.now()}`;
  await createEvent(page, name);
  await dbAdmin('update events set activated_at = now(), attendee_limit = 3000 where name = $1', [name]);
  await reopenEvent(page);
  const file = page.getByLabel('選擇名單檔案');

  // 舊版 Excel 存的 CSV：中文與開頭的 0 都對
  await openAdmin(page, 'roster');
  await file.setInputFiles({ name: '舊版.csv', mimeType: 'text/csv', buffer: big5('員工編號,姓名,部門,桌次\r\n00123,王小明,業務部,01\r\n00456,李小華,研發部,02\r\n') });
  await page.getByRole('button', { name: '上傳並預覽' }).click();
  await expect(page.getByTestId('preview-added')).toHaveText('2');
  await page.getByRole('button', { name: '確認匯入' }).click();
  await expect(page.getByRole('status')).toContainText('名單現在共 2 人');
  await expect(page.getByTestId('attendee-row').filter({ hasText: '王小明' })).toContainText('00123');
  await expect(page.getByTestId('attendee-row').filter({ hasText: '李小華' })).toContainText('研發部');

  // 3,000 列的 Excel 檔：含瀏覽器解析、逐列檢查、分批上傳、比對、寫入
  const rows = Array.from({ length: 3000 }, (_, i) => [String(i + 1).padStart(5, '0'), `員工${i + 1}`, `第${(i % 40) + 1}部門`, String((i % 300) + 1), '員工', i % 5 === 0 ? '素' : '葷']);
  const xlsx = writeXlsx([{ name: '名單', textColumns: [0], rows: [['員工編號', '姓名', '部門', '桌次', '身分類別', '葷素'], ...rows] }]);
  const t0 = Date.now();
  await file.setInputFiles({ name: '三千人.xlsx', mimeType: XLSX, buffer: Buffer.from(xlsx) });
  await page.getByRole('button', { name: '上傳並預覽' }).click();
  await expect(page.getByTestId('preview-added')).toHaveText(/^(2998|3000)$/, { timeout: 30_000 });
  const removable = page.getByLabel('從名單移除');
  if (await removable.count()) await removable.check();
  await page.getByRole('button', { name: '確認匯入' }).click();
  await expect(page.getByRole('status')).toContainText('名單現在共 3000 人', { timeout: 30_000 });
  const took = Date.now() - t0;
  console.log(`3,000 列匯入：${took} 毫秒`);
  expect(took).toBeLessThan(30_000);
});

test('報到站：主辦的 logo 與主色、掃碼 1 秒內有結果、歡迎牆 2 秒內更新；現場來賓用自己的手機玩問答、收中獎通知（AC-PLT-09、CHK-03、05、06）', async ({ browser }) => {
  test.setTimeout(150_000);
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  await loginAndCreateOrg(page);
  const name = `現場 ${Date.now()}`;
  await createEvent(page, name);
  const eventId = (await dbAdmin('select id from events where name = $1', [name]))[0]!.id as string;
  await openAdmin(page, 'look');
  await page.getByLabel('Logo（PNG、JPEG 或 WebP）').setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: Buffer.from(makePng(300, 100, () => [20, 90, 200])) });
  await expect(page.getByAltText('目前的 logo')).toBeVisible();
  await page.getByLabel('色碼').fill('#0a5c36');
  await page.getByRole('button', { name: '儲存主色' }).click();
  await expect(page.getByRole('button', { name: '儲存主色' })).toBeDisabled();
  await openAdmin(page, 'live');
  await page.getByLabel('現場新增的來賓可以參加抽獎').check();
  await page.getByRole('button', { name: '儲存報到設定' }).click();
  await expect.poll(async () => (await dbAdmin('select walk_in_lottery as v from events where id = $1', [eventId]))[0]!.v).toBe(true);
  // 名單 3 人、一個獎（2 位）、一份一題的題庫
  const quizId = (await dbAdmin(`with e as (select id, org_id from events where id = $1),
    a as (insert into attendees (org_id, event_id, short_id, employee_no, name, source) select org_id, id, g, 'E00' || g, '同仁' || g, 'manual' from e, generate_series(1, 3) g),
    s as (update events set short_id_seq = 3 where id = $1),
    p as (insert into prizes (org_id, event_id, name, quantity, per_draw, rules) select org_id, id, '普獎', 4, 4, $2::jsonb from e),
    z as (insert into quizzes (org_id, event_id, name, position) select org_id, id, '暖場題', 1 from e returning id, org_id, event_id),
    x as (insert into questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points) select org_id, event_id, id, 1, 'truefalse', '尾牙在晚上', '["對","錯"]'::jsonb, 0, 30, 'standard' from z)
    select id from z`, [eventId, JSON.stringify(DEFAULT_RULES)]))[0]!.id as string;
  expect(quizId).toBeTruthy();
  await page.getByLabel('站別名稱').fill('入口');
  await page.getByRole('button', { name: '建立連結' }).click();
  const stationUrl = await page.getByTestId('new-link-url').inputValue();
  const pin = (await page.getByTestId('new-link-pin').textContent())!;
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');

  const [consolePage] = await Promise.all([ctx.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const [stage] = await Promise.all([ctx.waitForEvent('page'), consolePage.getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await consolePage.getByRole('button', { name: '歡迎牆' }).click();
  await expect(stage.getByTestId('welcome-count')).toContainText('已報到 0');

  // 報到站：活動名稱、logo 真的載入、主色真的畫出來，手機寬度不超出
  const stationCtx = await browser.newContext({ viewport: { width: 320, height: 640 } });
  const station = await stationCtx.newPage();
  await station.goto(stationUrl);
  await station.getByLabel('這台裝置的名稱').fill('一號機');
  await station.getByLabel('PIN（6 位數字）').fill(pin);
  await station.getByRole('button', { name: '進入報到站' }).click();
  const header = station.getByTestId('station-header');
  await expect(header).toContainText(name);
  await expect(header.locator('img.logo-chip')).toBeVisible();
  await expect.poll(() => header.locator('img.logo-chip').evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(300);
  expect(await paintsColor(station.locator('body'), '#0a5c36'), '主辦的主色有畫出來').toBe(true);
  for (const width of [320, 375]) {
    await station.setViewportSize({ width, height: 640 });
    await expectMobileLayoutOk(station);
    await shot(station, `t26-station-logo-${width}`);
  }

  // 掃碼：1 秒內有結果；歡迎牆 2 秒內更新人數
  await reopenEvent(page);
  await openAdmin(page, 'roster');
  const linkOf = async (who: string) => page.getByTestId('attendee-row').filter({ hasText: who }).getByTestId('personal-link').evaluate((e) => (e as HTMLAnchorElement).href);
  const first = await linkOf('同仁1');
  await station.getByLabel('用掃碼槍，或貼上個人連結').fill(first);
  const t0 = Date.now();
  await station.getByRole('button', { name: '報到', exact: true }).click();
  const [resultMs, wallMs] = await Promise.all([
    expect(station.getByTestId('result')).toHaveAttribute('data-kind', 'ok').then(() => Date.now() - t0),
    expect(stage.getByTestId('welcome-count')).toContainText('已報到 1').then(() => Date.now() - t0),
  ]);
  console.log(`報到站：結果 ${resultMs} 毫秒、歡迎牆 ${wallMs} 毫秒`);
  expect(resultMs, '掃碼到出現結果').toBeLessThan(1000);
  expect(wallMs, '掃碼到歡迎牆更新').toBeLessThan(2000);

  // 現場新增的來賓：掃報到站顯示的個人 QR，手機上就是他自己的頁面
  await station.getByRole('button', { name: '現場新增' }).click();
  await station.getByLabel('姓名').fill('臨時來賓');
  await station.getByRole('button', { name: '新增並報到' }).click();
  await expect(station.getByTestId('qr')).toBeVisible();
  const scanned = await readQr(station.getByTestId('qr'));
  const phoneCtx = await browser.newContext({ viewport: { width: 375, height: 700 }, isMobile: true });
  const phone = await phoneCtx.newPage();
  await phone.goto(scanned);
  await expect(phone.getByRole('heading', { name: '臨時來賓，你好' })).toBeVisible();

  // 問答：來賓的手機出現選項，按了算數
  await openTab(consolePage, 'quiz');
  const qc = consolePage.getByTestId('quiz-console');
  await qc.getByRole('button', { name: '開始問答' }).click();
  await qc.getByTestId('quiz-main').click();
  await expect(phone.getByTestId('quiz-option')).toHaveCount(2, { timeout: 15_000 });
  for (const b of await phone.getByTestId('quiz-option').all()) expect((await b.boundingBox())!.height, '作答按鈕至少 56 像素（AC-UXD-05）').toBeGreaterThanOrEqual(56);
  await phone.getByTestId('quiz-option').first().click();
  await expect(phone.getByTestId('quiz-chosen')).toHaveAttribute('data-state', 'ok');
  await qc.getByTestId('quiz-main').click(); // 提前結束本題
  await expect.poll(async () => (await dbAdmin('select count(*)::int as n from quiz_answers a join attendees p on p.id = a.attendee_id where p.event_id = $1 and p.name = $2 and a.correct', [eventId, '臨時來賓']))[0]!.n, { timeout: 15_000 }).toBe(1);

  // 抽獎：到場的 2 位都抽中，來賓的手機收到中獎通知與兌獎 QR
  await openTab(consolePage, 'draw');
  const draw = consolePage.getByTestId('draw-panel');
  await draw.getByTestId('draw-prizes').getByRole('button', { name: /普獎/ }).click();
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await draw.getByRole('button', { name: '確定開始' }).click();
  await draw.getByRole('button', { name: '揭曉' }).click();
  await expect(phone.getByTestId('attendee-prize')).toContainText('普獎', { timeout: 5000 });
  await expect(phone.getByTestId('redeem-qr')).toBeVisible();
  for (const c of [ctx, stationCtx, phoneCtx]) await c.close();
});

test('手機寬度：控台上下排列、舞台等比例縮小、確認框捲得到最後一顆按鈕（AC-UXD-02）', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  await loginAndCreateOrg(page);
  await createEvent(page, `手機控台 ${Date.now()}`);
  await openAdmin(page, 'live');
  await page.getByLabel('站別名稱').fill('入口');
  await page.getByRole('button', { name: '建立連結' }).click();
  const stationUrl = await page.getByTestId('new-link-url').inputValue();
  const pin = (await page.getByTestId('new-link-pin').textContent())!;
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  const [consolePage] = await Promise.all([ctx.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const [stage] = await Promise.all([ctx.waitForEvent('page'), consolePage.getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  // 測試用的瀏覽器不一定肯長期保存資料，不等「離線就緒」；活動資料存好、可以按切換就行
  await openTab(consolePage, 'gear');
  await expect(consolePage.getByTestId('offline-saved')).toBeVisible({ timeout: 30_000 });
  const stationCtx = await browser.newContext({ viewport: { width: 320, height: 480 } });
  const station = await stationCtx.newPage();
  await station.goto(stationUrl);
  await station.getByLabel('這台裝置的名稱').fill('一號機');
  await station.getByLabel('PIN（6 位數字）').fill(pin);
  await station.getByRole('button', { name: '進入報到站' }).click();
  await expect(station.getByTestId('station-header')).toBeVisible();

  for (const width of [320, 375]) {
    // 控台：每一塊都靠同一條左邊、一塊接一塊往下，不並排
    await consolePage.setViewportSize({ width, height: 480 });
    for (const tab of ['draw', 'quiz', 'checkin', 'gear'] as const) {
      await openTab(consolePage, tab);
      const blocks = await consolePage.locator('.con > header, .con-scenes, .work-tabs, .stage-mini, .panel:not([hidden]) > *').evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).filter((b) => b.width > 0 && b.height > 0).map((b) => ({ left: b.left, top: b.top, bottom: b.bottom })));
      expect(blocks.length, tab).toBeGreaterThan(3);
      for (const [i, b] of blocks.entries()) {
        expect(Math.abs(b.left - blocks[0]!.left), `${tab} 第 ${i + 1} 塊的左邊`).toBeLessThanOrEqual(1);
        if (i > 0) expect(b.top, `${tab} 第 ${i + 1} 塊在上一塊下面`).toBeGreaterThanOrEqual(blocks[i - 1]!.bottom - 1);
      }
    }
    // 舞台：維持 16:9、整個在畫面裡
    await stage.setViewportSize({ width, height: 640 });
    const frame = await stage.locator('.stage-frame').evaluate((e) => { const b = e.getBoundingClientRect(); return { left: b.left, right: b.right, ratio: b.width / b.height, width: b.width }; });
    expect(frame.ratio).toBeCloseTo(16 / 9, 1);
    expect(frame.left).toBeGreaterThanOrEqual(-1);
    expect(frame.right).toBeLessThanOrEqual(width + 1);
    expect(frame.width).toBeGreaterThan(width * 0.9);

    // 確認框（畫面只有 480 高，裝不下）：捲得到最後一顆按鈕
    await openTab(consolePage, 'gear');
    await consolePage.getByTestId('offline-enter').click();
    await expectLastButtonReachable(consolePage, consolePage.getByRole('alertdialog', { name: '確認切換離線' }));
    await shot(consolePage, `t26-console-dialog-${width}`);
    await consolePage.getByRole('alertdialog', { name: '確認切換離線' }).getByRole('button', { name: /取消|先不要/ }).click();

    await station.setViewportSize({ width, height: 480 });
    await openStationOffline(station);
    await station.getByRole('button', { name: /^下載離線名單/ }).click();
    const box = station.getByRole('alertdialog', { name: '確認下載離線名單' });
    await expectLastButtonReachable(station, box);
    await shot(station, `t26-station-dialog-${width}`);
    await box.getByRole('button', { name: /取消|先不要/ }).click();
  }
  for (const c of [ctx, stationCtx]) await c.close();
});
