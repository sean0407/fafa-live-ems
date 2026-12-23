import { gzipSync } from 'node:zlib';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { addAttendee, createEvent, dbAdmin, expectMobileLayoutOk, loginAndCreateOrg, takeControl, openTab, openAdmin } from './helpers';

// T21：參加者頁的體積、慢速網路、斷斷續續的連線（AC-SCL-03）。

const SLOW = { timeout: 25_000 };

/** 參加者頁第一次載入時瀏覽器實際抓的程式與樣式，壓縮後的大小（不含主辦上傳的圖片）。 */
async function firstLoadGzipBytes(browser: Browser, url: string): Promise<{ total: number; files: string[]; text: string }> {
  const ctx = await browser.newContext({ viewport: { width: 375, height: 700 }, isMobile: true });
  const page = await ctx.newPage();
  const bodies: Promise<{ url: string; bytes: number; text: string }>[] = [];
  page.on('response', (res) => {
    const type = res.request().resourceType();
    if (type !== 'document' && type !== 'script' && type !== 'stylesheet' && type !== 'font') return;
    expect(res.ok(), `${res.url()} 載入失敗`).toBe(true);
    bodies.push(res.body().then((b) => ({ url: res.url(), bytes: gzipSync(b, { level: 9 }).length, text: b.toString('latin1') })));
  });
  await page.goto(url, { waitUntil: 'networkidle' });
  const got = await Promise.all(bodies);
  await ctx.close();
  return { total: got.reduce((a, x) => a + x.bytes, 0), files: got.map((x) => x.url), text: got.map((x) => x.text).join('\n') };
}

test('參加者頁第一次載入的程式與樣式壓縮後在 150 KB 以內（AC-SCL-03）', async ({ browser, baseURL }) => {
  const { total, files, text } = await firstLoadGzipBytes(browser, `${baseURL}/a/`);
  expect(files.some((f) => f.endsWith('.js'))).toBe(true);
  // 參加者頁只用手機內建的字型：抓下來的程式與樣式裡沒有字型檔，也沒有字型檔的網址
  expect(files.filter((f) => /\.woff2?$|\/fonts\//.test(f))).toEqual([]);
  expect(text).not.toContain('/fonts/');
  expect(text).not.toContain('@font-face');
  console.log(`參加者頁第一次載入（gzip）：${(total / 1024).toFixed(1)} KB，${files.length} 個檔`);
  expect(total).toBeLessThanOrEqual(150 * 1024);
});

async function makeQuiz(page: Page, name: string, texts: string[]) {
  const panel = page.getByTestId('quiz-panel');
  await openAdmin(page, 'quiz');
  await panel.getByLabel('新題庫的名稱').fill(name);
  await panel.getByRole('button', { name: '新增題庫' }).click();
  const editor = panel.getByTestId('quiz-editor');
  for (const [i, text] of texts.entries()) {
    await openAdmin(page, 'quiz');
    await editor.getByRole('button', { name: '加一題' }).click();
    await editor.getByLabel(`第 ${i + 1} 題的題型`).selectOption('truefalse');
    await editor.getByLabel(`第 ${i + 1} 題的題目`).fill(text);
    await editor.getByLabel(`第 ${i + 1} 題的作答時間`).fill('20');
    await editor.getByLabel(`第 ${i + 1} 題的正確答案是 A`).check();
  }
  await openAdmin(page, 'quiz');
  await editor.getByRole('button', { name: '儲存題目' }).click();
  await expect(editor.getByRole('status')).toContainText(`已儲存 ${texts.length} 題`);
  await editor.getByRole('button', { name: '關閉' }).click();
}

/**
 * 慢速行動網路（AC-SCL-03）：下行 1.6 Mbit/s、上行 750 kbit/s、延遲 150 毫秒，不用快取。
 * 瀏覽器的限速不管即時連線，所以即時連線的每則訊息另外各延遲 150 毫秒。
 * 「可以操作」以收到伺服器的第一個場景（即時連線已連上）為準。
 */
async function slowPhone(browser: Browser, link: string): Promise<{ page: Page; readyMs: number }> {
  const ctx = await browser.newContext({ viewport: { width: 375, height: 700 }, isMobile: true });
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 150, downloadThroughput: (1.6e6 / 8), uploadThroughput: (750e3 / 8) });
  await page.routeWebSocket(/\/ws\//, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => { setTimeout(() => { try { server.send(m); } catch { /* 已關 */ } }, 150); });
    server.onMessage((m) => { setTimeout(() => { try { ws.send(m); } catch { /* 已關 */ } }, 150); });
  });
  const t0 = Date.now();
  await page.goto(link);
  await expect(page.getByTestId('attendee-scene')).toHaveAttribute('data-scene', /.+/, { timeout: 15_000 });
  return { page, readyMs: Date.now() - t0 };
}

test('慢速行動網路下 5 秒內可以操作；連線每幾秒斷一次仍能完成作答（AC-SCL-03）', async ({ browser }) => {
  test.setTimeout(180_000);
  const organizer = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await organizer.newPage();
  await loginAndCreateOrg(page);
  await createEvent(page, `弱網 ${Date.now()}`);
  await addAttendee(page, { name: '王小明', employeeNo: 'N001' });
  await addAttendee(page, { name: '李小華', employeeNo: 'N002' });
  await openAdmin(page, 'roster');
  const links = await page.getByTestId('personal-link').evaluateAll((els) => els.map((e) => (e as HTMLAnchorElement).href));
  await makeQuiz(page, '弱網題', ['第一題', '第二題', '第三題']);

  // 慢速網路：從打開連結到看到畫面（可以操作）
  const slow = await slowPhone(browser, links[0]!);
  console.log(`慢速網路下可以操作：${slow.readyMs} ms`);
  expect(slow.readyMs).toBeLessThanOrEqual(5_000);

  // 斷斷續續：每 3 秒把這支手機的即時連線切斷一次
  const flakyCtx = await browser.newContext({ viewport: { width: 375, height: 700 }, isMobile: true });
  const flaky = await flakyCtx.newPage();
  const cuts: (() => void)[] = [];
  await flaky.routeWebSocket(/\/ws\//, (ws) => {
    const server = ws.connectToServer();
    cuts.push(() => { try { server.close(); ws.close({ code: 1006 }); } catch { /* 已關 */ } });
  });
  await flaky.goto(links[1]!);
  await expect(flaky.getByTestId('attendee-scene')).toBeVisible();
  const chop = setInterval(() => cuts.at(-1)?.(), 3_000);
  let forcedCuts = 0;

  try {
    await openAdmin(page, 'live');
    await page.getByRole('button', { name: '開放報到' }).click();
    await page.getByRole('button', { name: '確定開放報到' }).click();
    const [consolePage] = await Promise.all([organizer.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
    await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
    await takeControl(consolePage);
    await openTab(consolePage, 'quiz');
    const qc = consolePage.getByTestId('quiz-console');
    await qc.getByRole('button', { name: '開始問答' }).click();
    for (let q = 0; q < 3; q += 1) {
      await qc.getByTestId('quiz-main').click(); // 出題
      await slow.page.getByTestId('quiz-option').first().click(SLOW);
      // 斷斷續續的手機：按下答案的同一刻就斷線，答案要在重連後補送、最後仍算收到
      await flaky.getByTestId('quiz-option').first().click(SLOW);
      cuts.at(-1)?.();
      forcedCuts += 1;
      for (const p of [slow.page, flaky]) await expect(p.getByTestId('quiz-chosen')).toHaveAttribute('data-state', 'ok', SLOW);
      await qc.getByRole('button', { name: '提前結束本題' }).click();
      await expect(qc.getByTestId('quiz-phase')).toHaveText('已截止', SLOW);
      await qc.getByTestId('quiz-main').click(); // 公布答案
      for (const p of [slow.page, flaky]) await expect(p.getByTestId('quiz-result')).toHaveAttribute('data-ok', 'true', SLOW);
      if (q < 2) await qc.getByTestId('quiz-main').click(); // 排行榜
    }
    expect(forcedCuts).toBe(3); // 三題都在送出答案時斷過
    expect(cuts.length).toBeGreaterThan(3); // 每次斷線都有重連
  } finally {
    clearInterval(chop);
  }
  await slow.page.context().close();
  await flakyCtx.close();
  await organizer.close();
});

test('整個會場同時斷線、換憑證被限流時：手機沿用手上的憑證馬上連回來；個人碼已經失效的，之後換憑證時會發現（AC-SCL-05）', async ({ browser }) => {
  test.setTimeout(150_000);
  const organizer = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await organizer.newPage();
  await loginAndCreateOrg(page);
  await createEvent(page, `同時斷線 ${Date.now()}`);
  await addAttendee(page, { name: '王小明', employeeNo: 'N001' });
  await openAdmin(page, 'roster');
  const link = (await page.getByTestId('personal-link').first().getAttribute('href'))!;
  const eventCode = /\/a\/([a-z0-9]+)/.exec(link)![1]!;

  const ctx = await browser.newContext({ viewport: { width: 375, height: 700 }, isMobile: true });
  const phone = await ctx.newPage();
  let opened = 0;
  let cut = () => {};
  await phone.routeWebSocket(/\/ws\//, (ws) => {
    const server = ws.connectToServer();
    opened += 1;
    cut = () => { server.close(); ws.close({ code: 1006 }); };
  });
  await phone.goto(link);
  await expect(phone.getByTestId('attendee-scene')).toHaveAttribute('data-scene', /.+/);
  await expect.poll(() => opened).toBe(1);

  let limited = 0;
  await phone.route('**/session', (route) => { limited += 1; return route.fulfill({ status: 429, headers: { 'retry-after': '5' }, json: { error: '現在人數較多，請稍等幾秒，畫面會自動重試。', code: 'rate_limited' } }); });
  cut();
  await expect.poll(() => opened, { timeout: 8_000 }).toBe(2);
  // 連回來之後才在背景換；被擋也不影響連線，只照實說領獎狀態可能不是最新的
  await expect(phone.getByTestId('prize-stale')).toBeVisible({ timeout: 8_000 });
  expect(limited).toBeGreaterThan(0);
  await expect(phone.getByTestId('reconnecting')).toHaveCount(0);
  await expectMobileLayoutOk(phone);

  // 換到了：提示自動收起來。斷線前送出、卡住的舊請求（還沒報到）先回來，連回來後的新請求（已報到）後回來，要以新的為準
  let releaseOld = () => {};
  let releaseNew = () => {};
  const heldOld = new Promise<void>((r) => { releaseOld = r; });
  const heldNew = new Promise<void>((r) => { releaseNew = r; });
  let asks = 0;
  await phone.unroute('**/session');
  await phone.route('**/session', async (route) => {
    asks += 1;
    const n = asks;
    const res = await route.fetch();
    const body = await res.json() as Record<string, unknown>;
    if (n === 2) await heldOld;
    if (n === 3) await heldNew;
    await route.fulfill({ response: res, json: { ...body, checkedIn: n === 3, ...(n === 2 ? { you: { ...(body.you as object), table: '舊的桌次' } } : {}) } }).catch(() => undefined);
  });
  await expect(phone.getByTestId('prize-stale')).toHaveCount(0, { timeout: 40_000 });
  await phone.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
  await expect.poll(() => asks).toBe(2);
  cut();
  await expect.poll(() => asks, { timeout: 15_000 }).toBe(3);
  releaseOld();
  await expect(phone.getByTestId('attendee-table')).toHaveText('舊的桌次'); // 頁面已經處理完舊的回應
  releaseNew();
  await expect(phone.getByTestId('attendee-checkin')).toHaveAttribute('data-checked', 'true');

  await dbAdmin('update attendees set code_version = code_version + 1 where event_id = (select id from events where code = $1)', [eventCode]);
  await phone.unroute('**/session');
  cut();
  await expect(phone.getByText('這支手機原本的 QR 已經失效，請重新報到。')).toBeVisible({ timeout: 40_000 });
  await ctx.close();
  await organizer.close();
});
