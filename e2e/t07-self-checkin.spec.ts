import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { accessToken, addAttendee, createEvent, csvFile, dbAdmin, loginAndCreateOrg, takeControl, openAdmin, putScene } from './helpers';
import { makePng } from '../apps/api/test/png';

// T07：自助報到（員工編號＋姓名、掃過座位卡的人按「我到了」、動態 QR）、桌次與座位圖、控台報到看板、舞台歡迎牆。

async function phoneOn(browser: Browser, url: string): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 375, height: 740 }, isMobile: true });
  const page = await ctx.newPage();
  await page.goto(url);
  return page;
}
async function fillSelf(phone: Page, employeeNo: string, name: string): Promise<void> {
  await phone.getByLabel('員工編號').fill(employeeNo);
  await phone.getByLabel('姓名').fill(name);
  await phone.getByRole('button', { name: '報到', exact: true }).click();
}
async function openConsoleAndStage(ctx: BrowserContext, page: Page): Promise<{ consolePage: Page; stagePage: Page }> {
  const [consolePage] = await Promise.all([ctx.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const [stagePage] = await Promise.all([ctx.waitForEvent('page'), consolePage.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  await putScene(consolePage, '歡迎牆');
  await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'welcome');
  return { consolePage, stagePage };
}
async function openCheckin(page: Page): Promise<void> {
  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');
}

test('自助報到：開放前擋下、輸入錯誤、成功後顯示桌次；歡迎牆 2 秒內更新人數；控台看板；工作人員掃碼後手機自己變成已報到（AC-CHK-04、06）', async ({ browser }) => {
  const organizer = await browser.newContext();
  const page = await organizer.newPage();
  const eventName = `自助報到 ${Date.now()}`;
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  await addAttendee(page, { name: '王小明', employeeNo: 'E001', table: 'A1' });
  await addAttendee(page, { name: '李小華', employeeNo: 'E002', table: 'A2' });
  await addAttendee(page, { name: '陳大文', employeeNo: 'E003', table: 'B1' });
  await openAdmin(page, 'roster');
  const links = await page.getByTestId('personal-link').evaluateAll((els) => els.map((el) => (el as HTMLAnchorElement).href));
  const rows = await page.getByTestId('attendee-row').allTextContents();
  const linkOf = (name: string) => links[rows.findIndex((r) => r.includes(name))]!;
  const eventId = (await dbAdmin('select id from events where name = $1', [eventName]))[0]!.id as string;

  // 後台：預設是固定 QR，看得到可以印在海報上的活動 QR 與連結（帶 LINE 改用外部瀏覽器的參數）
  await openAdmin(page, 'live');
  const eventLink = (await page.getByTestId('self-link').getByRole('link').getAttribute('href'))!;
  expect(eventLink).toMatch(/\/a\/[a-z0-9]+\?openExternalBrowser=1$/);
  await expect(page.getByTestId('self-link').getByTestId('qr')).toBeVisible();

  // 座位圖：上傳後參加者的手機看得到
  await page.getByLabel(/^會場平面圖/).setInputFiles({ name: 'seats.png', mimeType: 'image/png', buffer: Buffer.from(makePng(800, 500, (x, y) => [x % 256, y % 256, 90])) });
  await expect(page.getByAltText('目前的平面圖')).toBeVisible();

  const { consolePage, stagePage } = await openConsoleAndStage(organizer, page);
  // 還沒開放：歡迎牆不顯示 QR；手機打開活動連結看到「還沒開放」
  await expect(stagePage.getByText('報到即將開始')).toBeVisible();
  await expect(stagePage.getByTestId('welcome-qr')).toHaveCount(0);
  await expect(stagePage.getByTestId('welcome-count')).toContainText('0');
  const phoneA = await phoneOn(browser, eventLink);
  await expect(phoneA.getByTestId('self-blocked')).toContainText('活動還沒開放報到');
  // 之後這支手機送出的每個請求都記下網址：員工編號、姓名、個人碼、手機識別碼都不能出現在網址裡
  const urls: string[] = [];
  phoneA.on('request', (r) => urls.push(decodeURIComponent(r.url())));
  phoneA.on('websocket', (ws) => urls.push(decodeURIComponent(ws.url())));
  // 掃過座位卡、提早到的人：開放前看到「還沒開放」
  const phoneB = await phoneOn(browser, linkOf('李小華'));
  await expect(phoneB.getByTestId('attendee-checkin')).toContainText('活動還沒開放報到');

  // 開放的當下：掃過座位卡的手機不用重新整理就出現「我到了」，也沒有再向伺服器換一次身分
  const asked: string[] = [];
  phoneB.on('request', (r) => asked.push(new URL(r.url()).pathname));
  await openCheckin(page);
  await expect(phoneB.getByRole('button', { name: '我到了，報到' })).toBeVisible({ timeout: 3000 });
  expect(asked.filter((p) => p.endsWith('/session'))).toEqual([]);
  await expect(stagePage.getByTestId('welcome-qr')).toBeVisible({ timeout: 8000 });
  expect(await stagePage.getByTestId('welcome-qr').getAttribute('data-url')).toBe(eventLink);

  // 手機：重新整理後出現表單；輸入錯誤只有一般性的提示
  await phoneA.getByRole('button', { name: '重新整理' }).click();
  await fillSelf(phoneA, 'E001', '王大明');
  await expect(phoneA.getByRole('alert')).toHaveText('員工編號或姓名不符，請再確認一次。還是不行的話，請到報到站請工作人員協助。');
  // 全形、小寫、多打空白都算對。按下去到歡迎牆更新人數，2 秒內
  await phoneA.getByLabel('員工編號').fill(' ｅ００１ ');
  await phoneA.getByLabel('姓名').fill('王 小明');
  const t0 = Date.now();
  await phoneA.getByRole('button', { name: '報到', exact: true }).click();
  await expect(stagePage.getByTestId('welcome-count')).toContainText('已報到 1', { timeout: 2000 });
  expect(Date.now() - t0).toBeLessThan(2000);
  await expect(stagePage.getByTestId('welcome-recent')).toHaveText('王○明');
  await expect(phoneA.getByRole('heading', { name: '王小明，你好' })).toBeVisible();
  await expect(phoneA.getByTestId('attendee-checkin')).toHaveText('✓ 已報到');
  await expect(phoneA.getByTestId('attendee-table')).toHaveText('A1');
  await expect(phoneA.getByTestId('seatmap')).toBeVisible();
  expect(await phoneA.getByAltText('平面圖（點一下放大）').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  // 員工編號、姓名、個人碼、手機識別碼不在任何請求的網址裡（含即時連線）
  const secrets = await phoneA.evaluate(() => ({ dev: localStorage.getItem('fafa:dev')!, code: Object.keys(localStorage).filter((k) => k.startsWith('fafa:pc:')).map((k) => localStorage.getItem(k)!)[0]! }));
  expect(secrets.dev).toMatch(/^[0-9a-f]{32}$/);
  expect(secrets.code).toMatch(/^\d+-[A-Za-z0-9_-]{12}$/);
  expect(urls.some((u) => u.includes('/self-checkin'))).toBe(true);
  expect(urls.some((u) => u.startsWith('ws'))).toBe(true);
  // 個人碼的後半段本身可能有「-」（甚至以它開頭），所以從第一個「-」之後整段取，不用 split
  const codeSecret = secrets.code.slice(secrets.code.indexOf('-') + 1);
  expect(codeSecret).toHaveLength(12);
  for (const u of urls) for (const bad of ['E001', 'ｅ００１', '王', '小明', secrets.dev, secrets.code, codeSecret]) expect(u, `網址裡不能有 ${bad}`).not.toContain(bad);
  expect(phoneA.url()).not.toMatch(/E001|%E7%8E%8B/);
  // 重新整理不必再輸入
  await phoneA.reload();
  await expect(phoneA.getByTestId('attendee-checkin')).toHaveText('✓ 已報到');

  // 控台看板：人數、未到名單
  await expect(consolePage.getByTestId('board-total')).toContainText('1 ／ 3 位（33%）');
  await expect(consolePage.getByTestId('board-missing')).toContainText('李小華');
  await expect(consolePage.getByTestId('board-missing')).toContainText('陳大文');
  await expect(consolePage.getByTestId('board-missing')).not.toContainText('王小明');
  await expect(consolePage.getByTestId('board-missing-total')).toContainText('共 2 位還沒到');

  // 掃過座位卡的人：畫面上有「我到了」，按了就報到
  // 他開放前就開著頁面：開放時已經自己出現按鈕，不必重新整理也不必重新掃
  await expect(phoneB.getByRole('heading', { name: '李小華，你好' })).toBeVisible();
  await expect(phoneB.getByRole('button', { name: '重新整理' })).toHaveCount(0);
  await phoneB.getByRole('button', { name: '我到了，報到' }).click();
  await expect(phoneB.getByTestId('attendee-checkin')).toHaveText('✓ 已報到');
  await expect(stagePage.getByTestId('welcome-count')).toContainText('已報到 2', { timeout: 2000 });
  await expect(stagePage.getByTestId('welcome-recent').locator('li').first()).toHaveText('李○華');
  await expect(consolePage.getByTestId('board-total')).toContainText('2 ／ 3 位');

  // 工作人員在報到站掃第三位：他的手機不用重新整理就變成已報到
  const phoneC = await phoneOn(browser, linkOf('陳大文'));
  await expect(phoneC.getByRole('button', { name: '我到了，報到' })).toBeVisible();
  await openAdmin(page, 'live');
  await page.getByLabel('站別名稱').fill('入口');
  await page.getByRole('button', { name: '建立連結' }).click();
  const stationUrl = await page.getByTestId('new-link-url').inputValue();
  const pin = (await page.getByTestId('new-link-pin').textContent())!;
  const code = /\/live\/station\/([a-z0-9]+)/.exec(stationUrl)![1]!;
  const login = await page.request.post(`/api/station/${code}/login`, { data: { key: stationUrl.split('#k=')[1], pin, name: '測試機' } });
  const station = { authorization: `Station ${((await login.json()) as { token: string }).token}` };
  const scanned = await page.request.post('/api/station/checkin', { headers: station, data: { id: crypto.randomUUID(), code: linkOf('陳大文') } });
  expect(((await scanned.json()) as { result: string }).result).toBe('ok');
  await expect(phoneC.getByTestId('attendee-checkin')).toHaveText('✓ 已報到', { timeout: 2000 });
  await expect(stagePage.getByTestId('welcome-count')).toContainText('已報到 3');
  await expect(consolePage.getByText('都到了。')).toBeVisible();
  // 取消報到：手機回到還沒報到
  const attendee = (await dbAdmin("select id from attendees where event_id = $1 and name = '陳大文'", [eventId]))[0]!.id as string;
  await page.request.post('/api/station/cancel', { headers: station, data: { id: crypto.randomUUID(), attendee } });
  await expect(phoneC.getByRole('button', { name: '我到了，報到' })).toBeVisible({ timeout: 2000 });
  await expect(stagePage.getByTestId('welcome-count')).toContainText('已報到 2');
  expect((await dbAdmin("select method from checkin_events where event_id = $1 and kind = 'checkin' order by seq", [eventId])).map((r) => r.method)).toEqual(['self', 'self', 'qr']);

  // 主辦改成不顯示姓名：歡迎牆馬上只剩人數；關閉自助報到：QR 收起來，手機的表單換成請到報到站
  await page.getByTestId('names-off').check();
  await page.getByTestId('self-off').check();
  await page.getByTestId('self-options').getByRole('button', { name: '儲存自助報到設定' }).click();
  await expect(page.getByTestId('self-options').getByRole('status')).toHaveText('已儲存。');
  await expect(stagePage.getByTestId('welcome-recent')).toHaveCount(0, { timeout: 3000 });
  await expect(stagePage.getByTestId('welcome-count')).toContainText('已報到 2');
  await expect(stagePage.getByTestId('welcome-qr')).toHaveCount(0, { timeout: 12_000 });
  await expect(page.getByTestId('self-link')).toHaveCount(0);
  const phoneD = await phoneOn(browser, eventLink);
  await expect(phoneD.getByTestId('self-blocked')).toContainText('到報到站請工作人員協助');
  await phoneC.reload();
  await expect(phoneC.getByTestId('attendee-checkin')).toContainText('請到報到站出示座位卡上的 QR');
  await organizer.close();
});

test('自助報到：連續輸錯 5 次暫停 1 分鐘，清掉手機資料再試也一樣；時間到了可以再試（AC-CHK-04）', async ({ page, browser }) => {
  const eventName = `自助報到鎖定 ${Date.now()}`;
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  await addAttendee(page, { name: '王小明', employeeNo: 'E001', table: 'A1' });
  await openAdmin(page, 'live');
  const eventLink = (await page.getByTestId('self-link').getByRole('link').getAttribute('href'))!;
  await openCheckin(page);
  const eventId = (await dbAdmin('select id from events where name = $1', [eventName]))[0]!.id as string;

  const phone = await phoneOn(browser, eventLink);
  for (let i = 1; i <= 4; i++) {
    await fillSelf(phone, 'E001', `猜${i}`);
    await expect(phone.getByRole('alert')).toContainText('員工編號或姓名不符');
    await expect(phone.getByRole('button', { name: '報到', exact: true })).toBeEnabled();
  }
  await fillSelf(phone, 'E001', '猜5');
  await expect(phone.getByRole('alert')).toContainText('試太多次了，請 60 秒後再試');
  await expect(phone.getByRole('button', { name: /^請等 \d+ 秒$/ })).toBeDisabled();

  // 清掉這支手機的資料（換一個識別碼）再試：這個員工編號還是暫停中，正確的姓名也不收
  await phone.evaluate(() => localStorage.clear());
  await phone.reload();
  await fillSelf(phone, 'E001', '王小明');
  await expect(phone.getByRole('alert')).toContainText('試太多次了');
  expect(await dbAdmin('select 1 from checkin_events where event_id = $1', [eventId])).toHaveLength(0);

  // 一分鐘過了
  await dbAdmin("update self_checkin_failures set locked_until = now() - interval '1 second' where event_id = $1", [eventId]);
  await phone.reload();
  await fillSelf(phone, 'E001', '王小明');
  await expect(phone.getByTestId('attendee-checkin')).toHaveText('✓ 已報到');
  await phone.context().close();
});

test('動態 QR：歡迎牆上的 QR 帶短碼；掃了才看得到表單並能報到，直接開活動連結的人會被請去掃大螢幕（AC-CHK-04）', async ({ browser }) => {
  const organizer = await browser.newContext();
  const page = await organizer.newPage();
  await loginAndCreateOrg(page);
  await createEvent(page, `動態 QR ${Date.now()}`);
  await addAttendee(page, { name: '王小明', employeeNo: 'E001', table: 'A1' });
  await addAttendee(page, { name: '李小華', employeeNo: 'E002', table: 'A2' });
  await openAdmin(page, 'roster');
  const personal = await page.getByTestId('personal-link').evaluateAll((els) => els.map((el) => (el as HTMLAnchorElement).href));
  const rows = await page.getByTestId('attendee-row').allTextContents();
  await openAdmin(page, 'live');
  const eventLink = (await page.getByTestId('self-link').getByRole('link').getAttribute('href'))!;
  await page.getByTestId('self-dynamic').check();
  await page.getByTestId('self-options').getByRole('button', { name: '儲存自助報到設定' }).click();
  await expect(page.getByTestId('self-options').getByRole('status')).toHaveText('已儲存。');
  // 動態 QR 只在大螢幕上，後台不提供可以印的固定連結
  await expect(page.getByTestId('self-link')).toHaveCount(0);
  await openCheckin(page);
  const { stagePage } = await openConsoleAndStage(organizer, page);
  await expect(stagePage.getByTestId('welcome-qr')).toBeVisible({ timeout: 8000 });
  const scanned = (await stagePage.getByTestId('welcome-qr').getAttribute('data-url'))!;
  expect(scanned).toMatch(new RegExp(`^${eventLink.replace('?', '\\?')}#k=[A-Za-z0-9_-]{10}$`));

  // 沒掃大螢幕（例如別人轉傳的連結）：請他去掃
  const outsider = await phoneOn(browser, eventLink);
  await expect(outsider.getByTestId('self-blocked')).toContainText('掃描現場大螢幕上的 QR');
  await expect(outsider.getByTestId('self-form')).toHaveCount(0);
  // 掃過座位卡、人還沒到會場的：也不能按「我到了」
  const seatOnly = await phoneOn(browser, personal[rows.findIndex((r) => r.includes('李小華'))]!);
  await expect(seatOnly.getByTestId('attendee-checkin')).toContainText('掃描大螢幕上的 QR 就能報到');
  await expect(seatOnly.getByRole('button', { name: '我到了，報到' })).toHaveCount(0);

  // 掃了大螢幕：短碼讀進來後從網址拿掉，可以慢慢填資料
  const phone = await phoneOn(browser, scanned);
  await expect(phone.getByTestId('self-form')).toBeVisible();
  expect(phone.url()).not.toContain('#k=');
  await fillSelf(phone, 'E001', '王小明');
  await expect(phone.getByTestId('attendee-checkin')).toHaveText('✓ 已報到');
  // 同一支手機原本就有座位卡的身分：掃大螢幕之後出現「我到了」
  // 同一個分頁再掃一次（瀏覽器只換 # 之後的部分，不會自己重新載入）：頁面要自己處理，短碼也要從網址拿掉
  await seatOnly.evaluate((url) => { location.href = url; }, scanned);
  await expect(seatOnly.getByRole('button', { name: '我到了，報到' })).toBeVisible();
  expect(seatOnly.url()).not.toContain('#k=');
  await seatOnly.getByRole('button', { name: '我到了，報到' }).click();
  await expect(seatOnly.getByTestId('attendee-checkin')).toHaveText('✓ 已報到');
  await organizer.close();
});

test('驗證碼：匯入沒有員工編號的名單，手機用姓名＋驗證碼報到；錯誤只有一般提示；後台與網址都看不到驗證碼（AC-CHK-04）', async ({ browser }) => {
  const organizer = await browser.newContext();
  const page = await organizer.newPage();
  await loginAndCreateOrg(page);
  await createEvent(page, `驗證碼報到 ${Date.now()}`);
  await openAdmin(page, 'live');
  const eventLink = (await page.getByTestId('self-link').getByRole('link').getAttribute('href'))!;

  await openAdmin(page, 'roster');
  await page.getByLabel('選擇名單檔案').setInputFiles(csvFile('名單.csv', [
    ['姓名', '桌次', '驗證碼'], ['王小明', 'A1', 'Tree0088'], ['陳怡君', 'B1', '00112233'], ['陳怡君', 'B2', 'moon22'], ['李小華', 'C1', ''],
  ]));
  await expect(page.getByLabel('C 欄是什麼')).toHaveValue('verifyCode');
  await expect(page.getByTestId('unmapped-fields')).not.toContainText('驗證碼');
  await page.getByRole('button', { name: '上傳並預覽' }).click();
  await expect(page.getByTestId('preview-added')).toHaveText('4');
  await page.getByRole('button', { name: '確認匯入' }).click();
  await expect(page.getByTestId('attendee-row')).toHaveCount(4);
  // 後台只看得到有沒有設
  await expect(page.getByRole('columnheader', { name: '驗證碼' })).toBeVisible();
  expect(await page.getByTestId('attendee-row').evaluateAll((els) => els.map((el) => el.querySelectorAll('td')[5]!.textContent))).toEqual(['有', '有', '有', '—']);
  expect(await page.content()).not.toMatch(/tree0088|00112233|moon22/i);
  await openCheckin(page);

  const phone = await phoneOn(browser, eventLink);
  const urls: string[] = [];
  phone.on('request', (r) => urls.push(decodeURIComponent(r.url())));
  // 預設還是員工編號＋姓名；按了才換
  await expect(phone.getByTestId('self-form')).toBeVisible();
  await expect(phone.getByLabel('驗證碼')).toHaveCount(0);
  await phone.getByRole('button', { name: '用驗證碼報到' }).click();
  await expect(phone.getByTestId('self-form')).toContainText('員工編號和姓名填其中一項就可以；兩項都填的話，兩項都要對。');
  const submit = phone.getByRole('button', { name: '報到', exact: true });
  for (const [name, code] of [['王小明', 'moon22'], ['沒有這個人', 'moon22'], ['李小華', 'moon22']] as const) {
    await phone.getByLabel('姓名').fill(name);
    await phone.getByLabel('驗證碼').fill(code);
    // 先把請求攔住：上一輪的提示要已經收起來，之後看到的才是這一次的
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await phone.route('**/self-checkin', async (route) => { await held; await route.continue(); }, { times: 1 });
    await submit.click();
    await expect(phone.getByRole('button', { name: '報到中…' })).toBeVisible();
    await expect(phone.getByRole('alert')).toHaveCount(0);
    const answered = phone.waitForResponse((r) => r.url().endsWith('/self-checkin'));
    release();
    expect((await answered).status()).toBe(401);
    await expect(phone.getByRole('alert')).toHaveText('資料不符，請再確認一次。還是不行的話，請到報到站請工作人員協助。');
    await expect(submit).toBeEnabled();
  }
  // 同名的兩個人，用驗證碼分得出來；大小寫與空白不計
  await phone.getByLabel('姓名').fill('陳 怡君');
  await phone.getByLabel('驗證碼').fill(' MOON 22');
  await submit.click();
  await expect(phone.getByRole('heading', { name: '陳怡君，你好' })).toBeVisible();
  await expect(phone.getByTestId('attendee-table')).toHaveText('B2');
  await expect(phone.getByTestId('attendee-checkin')).toHaveText('✓ 已報到');
  for (const u of urls) for (const bad of ['MOON', 'moon22', '怡君']) expect(u, `網址裡不能有 ${bad}`).not.toContain(bad);
  expect(await phone.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toMatch(/moon/i);
  await organizer.close();
});

test('沒有人設驗證碼的活動：手機上沒有「用驗證碼報到」', async ({ page, browser }) => {
  await loginAndCreateOrg(page);
  await createEvent(page, `一般報到 ${Date.now()}`);
  await addAttendee(page, { name: '王小明', employeeNo: 'E001', table: 'A1' });
  await openAdmin(page, 'live');
  const eventLink = (await page.getByTestId('self-link').getByRole('link').getAttribute('href'))!;
  await openCheckin(page);
  const phone = await phoneOn(browser, eventLink);
  await expect(phone.getByTestId('self-form')).toBeVisible();
  await expect(phone.getByRole('button')).toHaveText(['報到']);
  await expect(phone.getByRole('textbox')).toHaveCount(2);
  await expect(phone.getByText('驗證碼')).toHaveCount(0);
  await fillSelf(phone, 'E001', '王小明');
  await expect(phone.getByTestId('attendee-checkin')).toHaveText('✓ 已報到');
});

test('歡迎牆原本顯示全名、主辦在沒有人連線時改成不顯示：之後連上的舞台第一個訊息裡沒有任何姓名', async ({ page }) => {
  const eventName = `歡迎牆姓名 ${Date.now()}`;
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  await addAttendee(page, { name: '王小明', employeeNo: 'E001', table: 'A1' });
  await openAdmin(page, 'live');
  const eventLink = (await page.getByTestId('self-link').getByRole('link').getAttribute('href'))!;
  const code = /\/a\/([a-z0-9]+)/.exec(eventLink)![1]!;
  const eventId = (await dbAdmin('select id from events where name = $1', [eventName]))[0]!.id as string;
  await page.getByTestId('names-full').check();
  await page.getByTestId('self-options').getByRole('button', { name: '儲存自助報到設定' }).click();
  await expect(page.getByTestId('self-options').getByRole('status')).toHaveText('已儲存。');
  await openCheckin(page);
  const bearer = { authorization: `Bearer ${await accessToken(page)}`, 'x-org-id': (await dbAdmin('select org_id from events where id = $1', [eventId]))[0]!.org_id as string };
  // 審查回歸：登入後呼叫不存在的功能（舊分頁、打錯）回 404，不是 500；而且真的是靠近資料庫的那一份答的
  const none = await page.request.get('/api/events/nothing/here/at-all', { headers: bearer });
  expect([none.status(), none.headers()['x-fafa-near']]).toEqual([404, '1']);
  const token = async () => ((await (await page.request.post(`/api/events/${eventId}/room-token`, { headers: bearer, data: { role: 'stage' } })).json()) as { token: string }).token;
  /** 連上房間，回傳收到的前幾個訊息（原樣）。 */
  const listen = async (ms: number) => page.evaluate(async ({ path, tk, ms }) => new Promise<{ t: string; checkin?: { recent: string[] }; recent?: string[] }[]>((resolve) => {
    const got: { t: string }[] = [];
    const ws = new WebSocket(`ws://${location.host}${path}`);
    ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', v: 1, tk }));
    ws.onmessage = (ev) => got.push(JSON.parse(ev.data));
    setTimeout(() => { ws.close(); resolve(got); }, ms);
  }), { path: `/ws/r/${eventId}`, tk: await token(), ms });

  // 有人報到，舞台連著：房間記住了全名
  const first = listen(2500);
  await page.waitForTimeout(300);
  const res = await page.request.post(`/api/a/${code}/self-checkin`, { data: { id: crypto.randomUUID(), device: 'd'.repeat(32), employeeNo: 'E001', name: '王小明' } });
  expect(res.status()).toBe(200);
  expect((await first).some((m) => m.t === 'checkin.count' && m.recent?.includes('王小明'))).toBe(true);

  // 沒有任何控台或舞台連著時，主辦改成不顯示姓名
  await openAdmin(page, 'live');
  await page.getByTestId('names-off').check();
  await page.getByTestId('self-options').getByRole('button', { name: '儲存自助報到設定' }).click();
  await expect(page.getByTestId('self-options').getByRole('status')).toHaveText('已儲存。');
  const later = await listen(2000);
  expect(later[0]!.t).toBe('welcome');
  expect(JSON.stringify(later)).not.toContain('王小明');
  expect(later.find((m) => m.t === 'checkin.count')).toMatchObject({ n: 1, recent: [] });
});
