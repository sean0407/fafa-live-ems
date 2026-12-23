import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { addAttendee, createEvent, csvFile, dbAdmin, expectMobileLayoutOk, loginAndCreateOrg, openAdmin } from './helpers';

// AC-UXD-06：逐一觸發 15 種常見錯誤，畫面上的訊息要說發生什麼事、該怎麼做，不出現程式的錯誤碼或英文錯誤。
// 其中兩種在別的流程裡觸發：⑩ 作答時間已過（t12-quiz.spec.ts）、⑪ 已在另一支手機開啟（t13-quiz.spec.ts）。

/** 訊息看得懂：有說下一步、沒有英文錯誤碼。 */
async function friendly(box: Locator, say: string): Promise<void> {
  await expect(box).toContainText(say);
  const text = (await box.innerText()).replace(/QR|PIN|Email|Excel|CSV|Chrome|xlsx|csv|A1|E00\d/g, '');
  expect(text, say).toMatch(/請|不用|可以|再試一次/);
  expect(text, say).not.toMatch(/[A-Za-z_]{3,}/);
}
async function phoneOn(browser: Browser, url: string, before?: (page: Page) => Promise<void>): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 320, height: 640 }, isMobile: true });
  const page = await ctx.newPage();
  await before?.(page);
  await page.goto(url);
  return page;
}
async function fillSelf(phone: Page, employeeNo: string, name: string): Promise<void> {
  await phone.getByLabel('員工編號').fill(employeeNo);
  await phone.getByLabel('姓名').fill(name);
  await phone.getByRole('button', { name: '報到', exact: true }).click();
}
async function scan(station: Page, text: string): Promise<void> {
  await station.getByLabel('用掃碼槍，或貼上個人連結').fill(text);
  await station.getByRole('button', { name: '報到', exact: true }).click();
}

test('後台連不上網路：打開時、登入時都說中文並能重試，按鈕不會卡住', async ({ page }) => {
  // 打開後台就沒有網路：說清楚、給重試；網路好了按一下就繼續，不用重新整理
  await page.route('**/api/config', (r) => r.abort());
  await page.goto('/app/');
  await friendly(page.getByRole('alert'), '連不上網路，請確認網路後再試一次。');
  await page.unroute('**/api/config');
  await page.getByRole('button', { name: '再試一次' }).click();
  await expect(page.getByLabel('Email')).toBeVisible();

  // 寄驗證碼時斷線：不怪 Email 打錯，按鈕可以再按
  await page.route('**/auth/v1/**', (r) => r.abort());
  await page.getByLabel('Email').fill('a@example.test');
  await page.getByRole('button', { name: '寄驗證碼給我' }).click();
  await friendly(page.getByRole('alert'), '連不上網路，請確認網路後再試一次。');
  await expect(page.getByRole('button', { name: '寄驗證碼給我' })).toBeEnabled();
});

test('登入過、憑證過期時剛好斷線：不會被當成沒登入；網路好了按再試一次就接上（審查回歸）', async ({ page }) => {
  await loginAndCreateOrg(page);
  // 讓存著的登入憑證過期：重新打開時一定要向登入服務更新
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => /^sb-.*-auth-token$/.test(k))!;
    const v = JSON.parse(localStorage.getItem(key)!) as Record<string, unknown>;
    localStorage.setItem(key, JSON.stringify({ ...v, expires_at: Math.floor(Date.now() / 1000) - 60, expires_in: 0 }));
  });
  await page.route('**/auth/v1/token**', (r) => r.abort());
  await page.reload();
  // 登入服務的套件會自己重試一陣子才放棄
  await expect(page.getByRole('alert')).toHaveText('連不上網路，請確認網路後再試一次。', { timeout: 45_000 });
  await expect(page.getByLabel('Email')).toHaveCount(0);
  await page.unroute('**/auth/v1/token**');
  await page.getByRole('button', { name: '再試一次' }).click();
  await expect(page.getByRole('button', { name: '登出' })).toBeVisible();
});

test('常見錯誤逐一觸發：訊息都說發生什麼事與該怎麼做（AC-UXD-06）', async ({ page, browser }) => {
  test.setTimeout(150_000);
  const eventName = `錯誤訊息 ${Date.now()}`;
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  await addAttendee(page, { name: '王小明', employeeNo: 'E001', table: 'A1' });
  await openAdmin(page, 'roster');
  const link = (await page.getByTestId('personal-link').first().getAttribute('href'))!;
  await openAdmin(page, 'live');
  const eventLink = (await page.getByTestId('self-link').getByRole('link').getAttribute('href'))!;
  const eventId = (await dbAdmin('select id from events where name = $1', [eventName]))[0]!.id as string;

  await test.step('① 網路斷線：後台存東西時', async () => {
    await page.route('**/api/events/**', (r) => r.abort());
    await openAdmin(page, 'live');
    await page.getByLabel('站別名稱').fill('入口');
    await page.getByRole('button', { name: '建立連結' }).click();
    await friendly(page.getByRole('alert').filter({ hasText: '網路' }).first(), '連不上網路，請確認網路後再試一次。');
    await page.unroute('**/api/events/**');
  });

  await test.step('⑫ 匯入檔格式不對、缺欄位', async () => {
    await openAdmin(page, 'roster');
    await page.getByLabel('選擇名單檔案').setInputFiles({ name: '名單.xlsx', mimeType: 'application/octet-stream', buffer: Buffer.from('PK\u0003\u0004 壞掉的檔案') });
    await friendly(page.getByRole('alert').filter({ hasText: '這個檔案' }), '這個檔案打不開。請確認是 Excel 的 .xlsx 檔或 .csv 檔。');
    await openAdmin(page, 'roster');
    await page.getByLabel('選擇名單檔案').setInputFiles(csvFile('沒有姓名.csv', [['編號', '單位'], ['1', '業務部']]));
    await expect(page.getByText('請選擇「姓名」在哪一欄。')).toBeVisible();
    await page.getByRole('button', { name: '選別的檔案' }).or(page.getByRole('button', { name: '取消' })).first().click();
  });

  await test.step('⑬ 名單超過人數上限', async () => {
    const people = Array.from({ length: 21 }, (_, i) => [`T${i + 1}`, `試用員工${i + 1}`]);
    await openAdmin(page, 'roster');
    await page.getByLabel('選擇名單檔案').setInputFiles(csvFile('21人.csv', [['員工編號', '姓名'], ...people]));
    await page.getByRole('button', { name: '上傳並預覽' }).click();
    await friendly(page.getByTestId('over-limit'), '請減少名單，或先開通活動。');
    await page.getByRole('button', { name: '取消' }).click();
  });

  // 報到站連結
  await openAdmin(page, 'live');
  await page.getByLabel('站別名稱').fill('入口');
  await page.getByRole('button', { name: '建立連結' }).click();
  await expect(page.getByTestId('new-link')).toContainText('入口');
  const url = await page.getByTestId('new-link-url').inputValue();
  const pin = (await page.getByTestId('new-link-pin').textContent())!;

  await test.step('⑧ 活動還沒開放報到', async () => {
    const phone = await phoneOn(browser, eventLink);
    await friendly(phone.getByTestId('self-blocked'), '活動還沒開放報到，請稍後再試。');
    await expectMobileLayoutOk(phone);
    await phone.context().close();
  });
  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');

  await test.step('② 重新連線中：手機第一次就連不上，說正在重連，網路好了自己接上', async () => {
    const phone = await phoneOn(browser, link, async (p) => { await p.route('**/api/a/*/session', (r) => r.abort()); });
    const box = phone.getByTestId('attendee-waiting');
    await expect(box).toHaveText('網路不穩，正在重新連線，請稍候。');
    await phone.unroute('**/api/a/*/session');
    await expect(phone.getByTestId('attendee-pass')).toBeVisible({ timeout: 25_000 });
    await phone.context().close();
  });

  await test.step('③ 員工編號或姓名對不上、④ 嘗試太多次', async () => {
    const phone = await phoneOn(browser, eventLink);
    await fillSelf(phone, 'E001', '王大明');
    await friendly(phone.getByRole('alert'), '員工編號或姓名不符，請再確認一次。還是不行的話，請到報到站請工作人員協助。');
    await expect(async () => {
      await phone.getByRole('button', { name: '報到', exact: true }).click({ timeout: 1000 });
      await expect(phone.getByRole('alert')).toContainText('試太多次了', { timeout: 1000 });
    }).toPass({ timeout: 30_000 });
    await friendly(phone.getByRole('alert'), '或直接到報到站請工作人員協助。');
    await expectMobileLayoutOk(phone);
    await phone.context().close();
  });

  await test.step('⑤ QR 已過期（動態 QR 的截圖或舊的）', async () => {
    await openAdmin(page, 'live');
    await page.getByLabel('參加者自己用手機報到').selectOption('dynamic');
    await page.getByRole('button', { name: '儲存自助報到設定' }).click();
    await expect.poll(async () => (await dbAdmin('select self_checkin from events where id = $1', [eventId]))[0]!.self_checkin).toBe('dynamic');
    const phone = await phoneOn(browser, `${eventLink}#k=1700000000-abcdefghijklmnop`);
    await friendly(phone.getByTestId('self-blocked'), '請用手機的相機掃描現場大螢幕上的 QR 再報到（截圖或舊的 QR 不能用）。');
    await phone.context().close();
  });

  await test.step('⑦ 個人 QR 無效或已重新產生（手機）', async () => {
    const phone = await phoneOn(browser, link.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')));
    await friendly(phone.locator('main'), '這支手機原本的 QR 已經失效，請重新報到。');
    await phone.context().close();
  });

  const station = await phoneOn(browser, url);
  await test.step('⑭ PIN 錯誤', async () => {
    await station.getByLabel('這台裝置的名稱').fill('1 號機');
    await station.getByLabel('PIN（6 位數字）').fill(pin === '000000' ? '000001' : '000000');
    await station.getByRole('button', { name: '進入報到站' }).click();
    await friendly(station.getByRole('alert'), '忘記的話請問主辦。');
    await station.getByLabel('PIN（6 位數字）').fill(pin);
    await station.getByRole('button', { name: '進入報到站' }).click();
    await expect(station.getByTestId('station-header')).toBeVisible();
  });

  await test.step('⑮ 相機打不開', async () => {
    // 測試用的瀏覽器沒有相機
    await friendly(station.getByTestId('scanner-blocked'), '相機打不開。請在瀏覽器允許這個網頁使用相機');
    await expectMobileLayoutOk(station);
    // 在 LINE 裡打開：說明要改用其他瀏覽器（AC-UXD-07）
    await station.evaluate(() => Object.defineProperty(navigator, 'userAgent', { configurable: true, get: () => 'Mozilla/5.0 (iPhone) Safari Line/14.9.0' }));
    await station.getByTestId('scanner-blocked').getByRole('button', { name: '再試一次' }).click();
    await friendly(station.getByTestId('scanner-blocked'), '改用 Chrome 或手機原本的瀏覽器');
    await expectMobileLayoutOk(station);
  });

  await test.step('⑥ 已經報到過、⑦ 個人 QR 無效（報到站）', async () => {
    await scan(station, link);
    await expect(station.getByTestId('result')).toHaveAttribute('data-kind', 'ok');
    await scan(station, link);
    await expect(station.getByTestId('result')).toHaveAttribute('data-kind', 'duplicate');
    await friendly(station.getByTestId('result'), '不用再報到');
    await scan(station, link.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')));
    await expect(station.getByTestId('result')).toHaveAttribute('data-kind', 'not_found');
    await friendly(station.getByTestId('result'), '可以改用「搜尋」找人。');
  });

  await test.step('⑭ 連結已失效：停用後回到登入畫面，說明找主辦', async () => {
    await openAdmin(page, 'live');
    await page.getByRole('button', { name: '我記下來了' }).click();
    await page.getByTestId('link-row').getByRole('button', { name: '停用' }).click();
    await page.getByRole('button', { name: '確定停用' }).click();
    await expect(page.getByTestId('link-row')).toContainText('已停用');
    await scan(station, link);
    await friendly(station.locator('main'), '請向主辦');
    await station.context().close();
  });

  await test.step('⑨ 活動已結束', async () => {
    await dbAdmin("update events set status = 'ended' where id = $1", [eventId]);
    const phone = await phoneOn(browser, eventLink);
    await friendly(phone.getByTestId('self-blocked'), '活動已經結束，不能再報到。有問題請洽現場工作人員。');
    await phone.context().close();
  });
});
