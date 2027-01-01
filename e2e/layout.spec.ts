import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { addAttendee, createEvent, csvFile, dbAdmin, expectMobileLayoutOk, loginAndCreateOrg, openDesk, takeControl, openStationOffline, openTab, openAdmin, OWN_EVENT, openPrize, putScene, openImages } from './helpers';
import { makePng } from '../apps/api/test/png';

// AC-UXD-02 的自動版面檢查。新頁面都要加進來。 @layout
const LONG_NAME = '歐陽菲菲菲菲・Alexandria Montgomery-Wellington 三世';

for (const width of [320, 375]) {
  test(`${width} 寬度：登入、後台、控台、舞台、參加者頁、座位卡、報到站不能橫向捲動 @layout`, async ({ browser }) => {
    // 這一條把每個畫面都走一遍，隨功能越加越長：一分鐘不夠（每一步自己的等待上限不變）
    test.setTimeout(180_000);
    const ctx = await browser.newContext({ viewport: { width, height: 640 }, isMobile: true });
    const page = await ctx.newPage();

    // 官網與法務頁（T20）
    for (const path of ['/', '/guide', '/terms', '/privacy', '/data-processing']) {
      await page.goto(path);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await expectMobileLayoutOk(page);
      await shot(page.locator('body'), `layout-${width}-site-${path.slice(1) || 'home'}`);
    }

    await page.goto('/app/');
    await expect(page.getByRole('heading', { name: '發發互動 後台登入' })).toBeVisible();
    await expectMobileLayoutOk(page);

    const email = await loginAndCreateOrg(page);
    await expectMobileLayoutOk(page);

    // 成員與操作紀錄（T04）
    await page.getByRole('button', { name: '成員', exact: true }).click();
    for (let i = 0; i < 8; i++) {
      await page.getByLabel('對方的 Email').fill(`a.very.long.email.address.for.layout.checking.number${i}@subdomain.example-company-name.test`);
      await page.getByRole('button', { name: '邀請', exact: true }).click();
      await expect(page.getByTestId('invite-row')).toHaveCount(i + 1);
    }
    await expectMobileLayoutOk(page);
    await page.getByRole('button', { name: '移除' }).or(page.getByRole('button', { name: '撤回' })).first().scrollIntoViewIfNeeded();
    await page.getByRole('button', { name: '操作紀錄' }).click();
    await expect(page.getByTestId('audit-row').filter({ hasText: '邀請成員' })).toHaveCount(8);
    await expect(page.getByTestId('audit-row').filter({ hasText: '建立組織' })).toHaveCount(1);
    await expectMobileLayoutOk(page);
    await page.getByRole('button', { name: '活動', exact: true }).click();
    // 每一輪用自己的活動名稱：之後用名稱查資料庫時不會拿到另一個寬度那一輪的活動
    const EVENT_NAME = `超長活動名稱測試：2027 年度全體同仁暨眷屬尾牙晚會與年度績優表揚典禮 ${width}-${Date.now()}`;
    await createEvent(page, EVENT_NAME);
    for (let i = 0; i < 12; i++) {
      await addAttendee(page, { name: `${LONG_NAME}${i}`, employeeNo: `E${String(i).padStart(9, '0')}`, table: `第 ${i + 1} 桌靠舞台左側貴賓區`, ...(i === 3 ? { verifyCode: 'LAYOUT88' } : {}) });
    }
    await expectMobileLayoutOk(page);
    await shot(page.locator('body'), `layout-${width}-event`);
    // 名單的表格要左右捲著看：欄位不能被擠成一行一個字
    const cells = page.getByTestId('attendee-row').nth(3).locator('td');
    await openAdmin(page, 'roster');
    for (const i of [1, 3]) expect((await cells.nth(i).boundingBox())!.width, `名單第 ${i + 1} 欄被擠扁`).toBeGreaterThanOrEqual(100);
    await cells.nth(3).scrollIntoViewIfNeeded();
    await page.locator('.table-wrap').evaluateAll((els) => els.forEach((el) => { el.scrollLeft = 420; }));
    await shot(page.locator('.table-wrap').last(), `layout-${width}-roster`);
    await page.locator('.table-wrap').evaluateAll((els) => els.forEach((el) => { el.scrollLeft = 0; }));
    await openAdmin(page, 'roster');
    const link = (await page.getByTestId('personal-link').first().getAttribute('href'))!;

    // 名單匯入的每一步（T05）：欄位對應、逐列問題、預覽
    await openAdmin(page, 'settings');
    await page.getByRole('button', { name: '修改活動' }).click();
    await expectMobileLayoutOk(page);
    await page.getByRole('button', { name: '取消' }).click();
    const header = ['員工編號', '姓名', '部門', '桌次', '身分類別', '抽獎資格', '到職日', '葷素', '標籤', '備註', '驗證碼'];
    const person = (i: number, name = `${LONG_NAME}${i}`, verifyCode = '') => [`LONGEMPLOYEENUMBER${i}`, name, '亞太區企業客戶暨策略夥伴發展事業群第二處', '舞台左側貴賓區第 12 桌', '員工', '是', '2020/1/5', '不吃牛也不吃海鮮', '主管,資深,十年以上', '需要輪椅動線，請安排靠走道的位置並通知現場工作人員協助', verifyCode];
    await openAdmin(page, 'roster');
    await page.getByLabel('選擇名單檔案').setInputFiles(csvFile('超長檔名的名單檔案－2027 年度全體同仁暨眷屬尾牙晚會（最終版）（確認版）v3.csv', [header, ...[1, 2, 3].map((i) => person(i, i === 2 ? '' : undefined)), person(1), person(4, undefined, 'AB-1')]));
    await expect(page.getByRole('button', { name: '上傳並預覽' })).toBeVisible();
    await expectMobileLayoutOk(page);
    // 一欄只有一個意思：備註那一欄改成驗證碼，原本的驗證碼那一欄就讓出來，兩者不會撞在一起
    await page.getByLabel('J 欄是什麼').selectOption('verifyCode');
    await expect(page.getByLabel('K 欄是什麼')).toHaveValue('');
    await expectMobileLayoutOk(page);
    await shot(page.getByTestId('roster-import'), `layout-${width}-import-conflict`);
    await page.getByLabel('K 欄是什麼').selectOption('verifyCode');
    await page.getByLabel('J 欄是什麼').selectOption('note');
    await expect(page.getByRole('button', { name: '上傳並預覽' })).toBeDisabled();
    await expect(page.getByTestId('row-problems')).toBeVisible();
    await expectMobileLayoutOk(page);
    await shot(page.getByTestId('roster-import'), `layout-${width}-import-problems`);
    await openAdmin(page, 'roster');
    await page.getByRole('button', { name: '選別的檔案' }).click();
    // 和名單上的人同名：預覽會逐列問是不是同一人
    await page.getByLabel('選擇名單檔案').setInputFiles(csvFile('ok.csv', [header, ...[0, 1, 2, 3].map((i) => person(i, undefined, i === 3 ? 'LAYOUT88' : ''))]));
    await page.getByRole('button', { name: '上傳並預覽' }).click();
    await expect(page.getByTestId('import-preview')).toBeVisible();
    await expect(page.getByTestId('import-ask')).toBeVisible();
    // 和名單上的人同名、驗證碼也一樣
    await expect(page.getByTestId('code-clashes')).toBeVisible();
    await expectMobileLayoutOk(page);
    await shot(page.getByTestId('roster-import'), `layout-${width}-import-preview`);
    await openAdmin(page, 'roster');
    await page.getByRole('button', { name: '確認匯入' }).scrollIntoViewIfNeeded();
    await page.getByRole('button', { name: '取消' }).click();
    await expect(page.getByLabel('選擇名單檔案')).toBeVisible();

    // 主視覺設定與預覽（T05）：有 logo、有背景圖、活動名稱很長
    await openAdmin(page, 'look');
    await page.getByLabel('色碼').fill('#000080');
    await page.getByRole('button', { name: '儲存主色' }).click();
    await page.getByLabel('Logo（PNG、JPEG 或 WebP）').setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: Buffer.from(makePng(900, 120, () => [200, 30, 30])) });
    await expect(page.getByAltText('目前的 logo')).toBeVisible();
    await page.getByLabel('背景圖（建議 3840×2160 或 1920×1080）').setInputFiles({ name: 'bg.png', mimeType: 'image/png', buffer: Buffer.from(makePng(640, 360, (x, y) => [x % 256, y % 256, 120])) });
    await expect(page.getByAltText('目前的背景圖')).toBeVisible();
    await page.getByTestId('look-editor').scrollIntoViewIfNeeded();
    await expectMobileLayoutOk(page);
    // 全螢幕圖片（AC-LIV-01）：滿 10 張、名稱塞到 40 個字；刪除確認與改名表單
    const pictures = page.getByTestId('stage-images');
    for (let i = 0; i < 10; i++) {
      const [w, h] = ([[320, 180], [180, 320], [640, 80]] as const)[i % 3]!;
      await openAdmin(page, 'look');
      await pictures.getByLabel('新增全螢幕圖片（PNG、JPEG 或 WebP）').setInputFiles({ name: `第${i + 1}張 贊助商感謝名單暨晚宴菜單與節目流程總表最終確認版請勿再更改謝謝大家的配合辛苦了.png`, mimeType: 'image/png', buffer: Buffer.from(makePng(w, h, (x, y) => [x % 256, y % 256, i * 20])) });
      await expect(pictures.getByTestId('stage-image-row')).toHaveCount(i + 1);
    }
    await openAdmin(page, 'look');
    await expect(pictures.getByText('已經 10 張了，要換請先刪除一張。')).toBeVisible();
    await pictures.getByRole('button', { name: /^刪除 第1張/ }).click();
    await expectMobileLayoutOk(page);
    await pictures.getByRole('button', { name: /^改名 第2張/ }).click();
    await expect(pictures.getByLabel('圖片名稱')).toBeVisible();
    await expectMobileLayoutOk(page);
    await shot(pictures, `layout-${width}-stage-images`);
    await openAdmin(page, 'look');
    await pictures.getByRole('button', { name: '取消' }).click();
    // 舞台上的得獎者顯示與名單字型檢查（T11b）：選最長的格式、遮名，跑一次檢查
    await openAdmin(page, 'winner');
    await page.getByTestId('winner-show').selectOption('name_dept_no');
    await page.getByTestId('winner-mask').check();
    await page.getByTestId('font-check-run').click();
    await expect(page.getByTestId('font-check-result')).toBeVisible();
    await page.getByTestId('winner-display').scrollIntoViewIfNeeded();
    await expectMobileLayoutOk(page);
    await shot(page.getByTestId('winner-display'), `layout-${width}-winner-display`);
    await openAdmin(page, 'look');
    await shot(page.getByTestId('font-check'), `layout-${width}-font-check`);
    // 舞台的抽獎規則（T11c）：自己寫、塞滿 8 行長句
    await openAdmin(page, 'rules');
    await page.getByTestId('rules-mode-custom').check();
    await page.getByTestId('rules-text').fill(Array.from({ length: 8 }, (_, i) => `第${i + 1}條：得獎者請於活動結束前到服務台出示領獎QR並簽名`).join('\n'));
    await page.getByTestId('rules-editor').scrollIntoViewIfNeeded();
    await expectMobileLayoutOk(page);
    await shot(page.getByTestId('rules-editor'), `layout-${width}-rules-editor`);

    // 手機寬度：控台從總覽開
    await openAdmin(page, 'home');
    const [consolePage] = await Promise.all([ctx.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
    await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
    await takeControl(consolePage);
    await expect(consolePage.getByTestId('scene-image')).toHaveCount(10);
    await expectMobileLayoutOk(consolePage);

    const [stagePage] = await Promise.all([ctx.waitForEvent('page'), consolePage.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
    await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
    await expectMobileLayoutOk(stagePage);
    // 切到全螢幕圖片：控台的小預覽（縮圖加長名稱）與舞台都不超出畫面
    await openImages(consolePage);
    await consolePage.getByTestId('scene-image').nth(1).click();
    await expect(stagePage.getByTestId('stage-picture')).toBeVisible();
    await expect(consolePage.getByTestId('stage-mini-image')).toBeVisible();
    await expectMobileLayoutOk(consolePage);
    await expectMobileLayoutOk(stagePage);
    await shot(consolePage, `layout-${width}-console`);
    await shot(consolePage.getByTestId('stage-mini'), `layout-${width}-stage-mini`);

    const phone = await browser.newContext({ viewport: { width, height: 640 }, isMobile: true });
    const phonePage = await phone.newPage();
    await phonePage.goto(link);
    await expect(phonePage.getByTestId('attendee-scene')).toBeVisible();
    await expectMobileLayoutOk(phonePage);

    // 報到（T06）：後台的報到面板、報到站連結（連結與 PIN 的提示框）、座位卡分批清單與座位卡頁
    await openAdmin(page, 'live');
    await page.getByLabel('站別名稱').fill('一樓大廳正門入口靠近電梯的那一張報到桌（左邊）');
    await page.getByRole('button', { name: '建立連結' }).click();
    await expect(page.getByTestId('new-link')).toBeVisible();
    const stationUrl = await page.getByTestId('new-link-url').inputValue();
    const pin = (await page.getByTestId('new-link-pin').textContent())!;
    await page.getByTestId('checkin-panel').scrollIntoViewIfNeeded();
    await expectMobileLayoutOk(page);
    await page.getByTestId('link-row').getByRole('button', { name: '停用' }).click();
    await expect(page.getByRole('button', { name: '確定停用' })).toBeVisible();
    await expectMobileLayoutOk(page);
    await page.getByRole('button', { name: '先不要' }).click();
    await page.getByRole('button', { name: '列出座位卡' }).click();
    await expect(page.getByTestId('card-batches').getByRole('link').first()).toBeVisible();
    await page.getByRole('button', { name: '重新產生全部個人 QR' }).click();
    await expectMobileLayoutOk(page);
    await page.getByRole('button', { name: '先不要' }).click();
    const [cardsPage] = await Promise.all([ctx.waitForEvent('page'), page.getByTestId('card-batches').getByRole('link').first().click()]);
    await expect(cardsPage.getByTestId('seat-card').first()).toBeVisible();
    await expectMobileLayoutOk(cardsPage);
    await page.getByRole('button', { name: '開放報到' }).click();
    await page.getByRole('button', { name: '確定開放報到' }).click();
    await expect(page.getByTestId('event-status')).toHaveText('已開放報到');

    // 報到站（T06）：登入、掃描結果大卡片、搜尋結果與取消確認、現場新增後的 QR
    const station = await phone.newPage();
    await station.goto(stationUrl);
    await expect(station.getByLabel('PIN（6 位數字）')).toBeVisible();
    await expectMobileLayoutOk(station);
    await station.getByLabel('這台裝置的名稱').fill('入口左側第一台很舊的那支備用手機（螢幕有裂）');
    await station.getByLabel('PIN（6 位數字）').fill(pin);
    await station.getByRole('button', { name: '進入報到站' }).click();
    await expect(station.getByTestId('station-header')).toBeVisible();
    await expectMobileLayoutOk(station);
    await station.getByLabel('用掃碼槍，或貼上個人連結').fill(link);
    await station.getByRole('button', { name: '報到', exact: true }).click();
    await expect(station.getByTestId('result')).toHaveAttribute('data-kind', 'ok');
    await expectMobileLayoutOk(station);
    await station.getByRole('button', { name: '搜尋', exact: true }).click();
    await station.getByLabel('姓名、員工編號或部門').fill('歐陽');
    await station.getByRole('search').getByRole('button', { name: '搜尋' }).click();
    await expect(station.getByTestId('search-row').first()).toBeVisible();
    await expectMobileLayoutOk(station);
    await station.getByRole('button', { name: '取消報到' }).first().click();
    await expect(station.getByRole('button', { name: '確定取消報到' })).toBeVisible();
    await expectMobileLayoutOk(station);
    await station.getByRole('button', { name: '現場新增' }).click();
    await expectMobileLayoutOk(station);
    await station.getByLabel('姓名').fill(`${LONG_NAME}的大學同學兼前同事`);
    await station.getByLabel('桌次（選填）').fill('舞台右側臨時加開的第三桌');
    await station.getByRole('button', { name: '新增並報到' }).click();
    await expect(station.getByTestId('qr')).toBeVisible();
    await expectMobileLayoutOk(station);
    await station.getByRole('button', { name: '新增下一位' }).scrollIntoViewIfNeeded();

    // 離線報到站（T15）：下載名單的確認、離線區塊、同步碼的 QR 與文字、清除確認、重新開啟時的 PIN 鎖
    await openStationOffline(station);
    await station.getByTestId('station-download').click();
    await expect(station.getByRole('alertdialog', { name: '確認下載離線名單' })).toBeVisible();
    await expectMobileLayoutOk(station);
    await station.getByTestId('station-download-confirm').click();
    await expect(station.getByTestId('station-offline')).toHaveAttribute('data-ready', 'true');
    await expectMobileLayoutOk(station);
    await openStationOffline(station);
    await station.getByTestId('station-sync-code').click();
    await expect(station.getByTestId('sync-code')).toBeVisible();
    await expectMobileLayoutOk(station);
    await station.getByRole('button', { name: '收起來' }).scrollIntoViewIfNeeded();
    await openStationOffline(station);
    await station.getByTestId('station-clear').click();
    await expect(station.getByTestId('station-clear-confirm')).toBeVisible();
    await expectMobileLayoutOk(station);
    await station.getByRole('alertdialog', { name: '確認清除這台裝置的資料' }).getByRole('button', { name: '先不要' }).click();
    const locked = await phone.newPage();
    await locked.goto(stationUrl.split('#')[0]!);
    await expect(locked.getByTestId('station-lock')).toBeVisible();
    await expectMobileLayoutOk(locked);
    await locked.getByTestId('lock-clear').click();
    await expect(locked.getByTestId('lock-clear-confirm')).toBeVisible();
    await expectMobileLayoutOk(locked);
    await locked.close();
    // 這台的儲存空間讀不出來：不能當成沒有名單（那樣會跳過 PIN），停在說明與「再試一次」
    const broken = await phone.newPage();
    await broken.addInitScript(() => {
      const real = indexedDB.open.bind(indexedDB);
      indexedDB.open = ((name: string, version?: number) => { if (name === 'fafa-station') throw new DOMException('blocked', 'SecurityError'); return real(name, version); }) as typeof indexedDB.open;
    });
    await broken.goto(stationUrl.split('#')[0]!);
    await expect(broken.getByTestId('station-store-error')).toBeVisible();
    await expect(broken.getByTestId('station-lock')).toHaveCount(0);
    await expectMobileLayoutOk(broken);
    await broken.close();

    // 自助報到與歡迎牆（T07）：後台設定與活動 QR、座位圖；手機的報到表單與錯誤訊息；已有身分的手機；控台看板；舞台歡迎牆
    await openAdmin(page, 'live');
    await page.getByLabel(/^會場平面圖/).setInputFiles({ name: 'seats.png', mimeType: 'image/png', buffer: Buffer.from(makePng(900, 1400, (x, y) => [x % 256, y % 256, 60])) });
    await expect(page.getByAltText('目前的平面圖')).toBeVisible();
    await openAdmin(page, 'live');
    await page.getByTestId('self-options').scrollIntoViewIfNeeded();
    await expectMobileLayoutOk(page);
    const eventLink = (await page.getByTestId('self-link').getByRole('link').getAttribute('href'))!;
    const fresh = await browser.newContext({ viewport: { width, height: 640 }, isMobile: true });
    const selfPage = await fresh.newPage();
    await selfPage.goto(eventLink);
    await expect(selfPage.getByTestId('self-form')).toBeVisible();
    await expectMobileLayoutOk(selfPage);
    await selfPage.getByLabel('員工編號').fill('LONGEMPLOYEENUMBER-000000000000000000001');
    await selfPage.getByLabel('姓名').fill(`${LONG_NAME}的大學同學兼前同事`);
    await selfPage.getByRole('button', { name: '報到', exact: true }).click();
    await expect(selfPage.getByRole('alert')).toBeVisible();
    await expectMobileLayoutOk(selfPage);
    // 這場有人設了驗證碼：可以換成用驗證碼報到
    await shot(selfPage.locator('body'), `layout-${width}-self-form`);
    await selfPage.getByRole('button', { name: '用驗證碼報到' }).click();
    await selfPage.getByLabel('員工編號').fill('');
    await selfPage.getByLabel('驗證碼').fill('WWWWWWWWWWWWWWWWWWWW');
    await expectMobileLayoutOk(selfPage);
    await selfPage.getByRole('button', { name: '報到', exact: true }).click();
    await expect(selfPage.getByRole('alert')).toHaveText('資料不符，請再確認一次。還是不行的話，請到報到站請工作人員協助。');
    await expectMobileLayoutOk(selfPage);
    await shot(selfPage.locator('body'), `layout-${width}-self-verify`);
    await selfPage.getByRole('button', { name: '用員工編號＋姓名報到' }).click();
    await selfPage.getByLabel('員工編號').fill('E000000003');
    await selfPage.getByLabel('姓名').fill(`${LONG_NAME}3`);
    await selfPage.getByRole('button', { name: '報到', exact: true }).click();
    await expect(selfPage.getByTestId('attendee-checkin')).toHaveAttribute('data-checked', 'true');
    await expect(selfPage.getByTestId('seatmap')).toBeVisible();
    await expectMobileLayoutOk(selfPage);
    await phonePage.reload();
    await expect(phonePage.getByTestId('attendee-checkin')).toBeVisible();
    await expect(phonePage.getByTestId('seatmap')).toBeVisible();
    await expectMobileLayoutOk(phonePage);
    await openTab(consolePage, 'checkin');
    await expect(consolePage.getByTestId('board-missing')).toBeVisible();
    await expectMobileLayoutOk(consolePage);
    await putScene(consolePage, '歡迎牆');
    await expect(stagePage.getByTestId('welcome-qr')).toBeVisible({ timeout: 8000 });
    await expect(stagePage.getByTestId('welcome-recent')).toBeVisible();
    await expectMobileLayoutOk(stagePage);

    // 抽獎（T08）：後台的獎項設定與表單、控台的抽獎面板（選獎項、確認、還沒揭曉、得獎名單）、舞台的抽獎畫面
    const prizes = page.getByTestId('prizes-panel');
    await openAdmin(page, 'prizes');
    await prizes.scrollIntoViewIfNeeded();
    for (let i = 0; i < 3; i++) {
      await prizes.getByRole('button', { name: '新增獎項' }).click();
      if (i === 0) await expectMobileLayoutOk(page);
      await prizes.getByTestId('prize-form').getByLabel('獎項名稱').fill(`第 ${i + 1} 獎：超長獎項名稱－雙人來回機票與五星級飯店住宿券（含稅）`);
      await prizes.getByTestId('prize-form').getByLabel('數量').fill('12');
      await prizes.getByTestId('prize-form').getByLabel('每次抽幾位').fill('12');
      await prizes.getByTestId('prize-form').getByLabel('提供者（選填）').fill('亞太區企業客戶暨策略夥伴發展事業群總經理室');
      await prizes.getByTestId('prize-form').getByLabel('價值（元，選填）').fill('12345678');
      await prizes.getByTestId('prize-form').getByLabel('要已報到（人在現場）才能抽').uncheck();
      await prizes.getByRole('button', { name: '新增這個獎項' }).click();
      await expect(prizes.getByTestId('prize-row')).toHaveCount(i + 1);
    }
    await expectMobileLayoutOk(page);
    await prizes.getByRole('button', { name: /^刪除 第 1 獎/ }).click();
    await expectMobileLayoutOk(page);
    await prizes.getByRole('button', { name: '先不要' }).click();
    await consolePage.reload();
    await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
    await openDesk(consolePage);
    const drawPanel = consolePage.getByTestId('draw-panel');
    await openTab(consolePage, 'draw');
    await expect(drawPanel.getByTestId('draw-prizes').locator('li')).toHaveCount(3);
    await expectMobileLayoutOk(consolePage);
    await openPrize(drawPanel, /第 1 獎/);
    await expect(stagePage.getByTestId('stage-draw')).toHaveAttribute('data-phase', 'ready');
    await expectMobileLayoutOk(consolePage);
    await expectMobileLayoutOk(stagePage);
    await drawPanel.getByRole('button', { name: '開始抽獎' }).click();
    await expectMobileLayoutOk(consolePage);
    await drawPanel.getByRole('button', { name: '確定開始' }).click();
    await expect(stagePage.getByTestId('stage-draw')).toHaveAttribute('data-phase', 'spinning');
    await expectMobileLayoutOk(consolePage);
    await expectMobileLayoutOk(stagePage);
    await drawPanel.getByRole('button', { name: '揭曉' }).click();
    await expect(stagePage.getByTestId('stage-draw')).toHaveAttribute('data-settled', 'true');
    await expect(drawPanel.getByTestId('draw-winners')).toBeVisible();
    await expectMobileLayoutOk(consolePage);
    await expectMobileLayoutOk(stagePage);
    await drawPanel.getByRole('button', { name: '收起抽獎畫面' }).scrollIntoViewIfNeeded();

    // 作廢、重抽、整輪取消、現場加碼、指定頒獎（T09）
    await drawPanel.getByTestId('draw-winners').getByRole('button', { name: '作廢' }).first().click();
    await expect(drawPanel.getByTestId('draw-void-form')).toBeVisible();
    await expectMobileLayoutOk(consolePage);
    // 名單上的人都中獎了：選「操作錯誤」並放回獎池，重抽才有人可以抽
    await drawPanel.getByTestId('draw-void-form').getByRole('combobox').selectOption('mistake');
    await drawPanel.getByTestId('draw-void-form').getByRole('checkbox').check();
    await drawPanel.getByRole('button', { name: /^只作廢/ }).click();
    await expect(stagePage.locator('[data-testid="draw-winner"][data-voided="true"]')).toHaveCount(1);
    await expectMobileLayoutOk(consolePage);
    await expectMobileLayoutOk(stagePage);
    await drawPanel.getByTestId('draw-redraw').click();
    await expect(stagePage.getByTestId('draw-label')).toHaveText('重抽');
    await expectMobileLayoutOk(consolePage);
    await expectMobileLayoutOk(stagePage);
    await drawPanel.getByRole('button', { name: '開始重抽' }).click();
    await drawPanel.getByRole('button', { name: '確定開始' }).click();
    await expect(stagePage.getByTestId('stage-draw')).toHaveAttribute('data-phase', 'spinning');
    await expectMobileLayoutOk(stagePage);
    await drawPanel.getByTestId('draw-cancel').click();
    await expect(drawPanel.getByTestId('draw-cancel-confirm')).toBeVisible();
    await expectMobileLayoutOk(consolePage);
    await drawPanel.getByRole('button', { name: '確定取消這一輪' }).click();
    await expect(stagePage.getByTestId('stage-draw')).toHaveAttribute('data-phase', 'ready');
    await drawPanel.getByRole('button', { name: '得獎者／作廢' }).first().click();
    await expect(drawPanel.getByTestId('draw-history')).toBeVisible();
    await expectMobileLayoutOk(consolePage);
    await drawPanel.getByTestId('draw-bonus-open').click();
    await drawPanel.getByTestId('draw-bonus-form').getByLabel('獎項名稱').fill('董事長臨時加碼：超長獎項名稱－雙人來回機票與五星級飯店住宿券（含稅）');
    await drawPanel.getByTestId('draw-bonus-form').getByLabel('數量').fill('3');
    await drawPanel.getByTestId('draw-bonus-form').getByLabel('提供者（可不填）').fill('亞太區企業客戶暨策略夥伴發展事業群總經理室');
    await expectMobileLayoutOk(consolePage);
    await drawPanel.getByRole('button', { name: '加碼並顯示在舞台' }).click();
    await expect(stagePage.getByTestId('stage-draw')).toHaveAttribute('data-kind', 'bonus');
    await expect(stagePage.getByTestId('draw-provider')).toBeVisible();
    await expectMobileLayoutOk(consolePage);
    await expectMobileLayoutOk(stagePage);
    await drawPanel.getByTestId('draw-assign-open').click();
    const assignForm = drawPanel.getByTestId('draw-assign-form');
    await assignForm.getByLabel('獎項名稱').fill('年度特別貢獻獎：超長獎項名稱－雙人來回機票與五星級飯店住宿券（含稅）');
    await assignForm.getByLabel('提供者（可不填）').fill('亞太區企業客戶暨策略夥伴發展事業群總經理室');
    await assignForm.getByLabel('頒給誰（姓名、員工編號或部門）').fill('歐陽');
    await assignForm.getByRole('button', { name: '搜尋' }).click();
    await expect(assignForm.getByTestId('draw-assign-people').locator('li')).toHaveCount(10);
    await assignForm.getByTestId('draw-assign-people').getByRole('button').first().click();
    await expect(assignForm.getByTestId('draw-assign-picked')).toBeVisible();
    await expectMobileLayoutOk(consolePage);
    await assignForm.getByRole('button', { name: '確定頒獎並顯示在舞台' }).scrollIntoViewIfNeeded();
    await assignForm.getByRole('button', { name: '確定頒獎並顯示在舞台' }).click();
    await expect(stagePage.getByTestId('stage-draw')).toHaveAttribute('data-kind', 'assigned');
    await expect(stagePage.getByTestId('draw-label')).toHaveText('指定頒獎');
    await expectMobileLayoutOk(consolePage);
    await expectMobileLayoutOk(stagePage);
    // 後台的獎項清單多了一個標示「加碼」的獎項
    await page.goto('/app/');
    await page.getByRole('button', { name: OWN_EVENT }).click();
    await openAdmin(page, 'prizes');
    await expect(page.getByTestId('prize-bonus')).toBeVisible();
    await page.getByTestId('prize-bonus').scrollIntoViewIfNeeded();
    await expectMobileLayoutOk(page);
    // 中獎通知、領獎、得獎清冊（T10）：後台的得獎清冊、報到站的領獎分頁（結果卡片、名單、取消確認）、手機的中獎卡片與兌獎 QR
    const winnersPanel = page.getByTestId('winners-panel');
    await openAdmin(page, 'results');
    await winnersPanel.scrollIntoViewIfNeeded();
    await expect(winnersPanel.getByTestId('winner-row').first()).toBeVisible();
    await expectMobileLayoutOk(page);
    // 活動成果與抽獎說明（T49）：另開的一頁，長獎項名與長部門名
    const [summary] = await Promise.all([ctx.waitForEvent('page'), page.getByTestId('report-panel').getByRole('link', { name: '看活動成果' }).click()]);
    await expect(summary.getByTestId('stat-prizes')).toBeVisible();
    await expectMobileLayoutOk(summary);
    await summary.getByTestId('summary-draws').click();
    await expect(summary.getByTestId('summary-round').first()).toBeVisible();
    await expectMobileLayoutOk(summary);
    await summary.close();
    await station.getByRole('button', { name: '領獎', exact: true }).click();
    await expectMobileLayoutOk(station);
    await station.getByLabel(/得獎者的姓名、員工編號或部門/).fill('歐陽');
    await station.getByRole('search').getByRole('button', { name: '搜尋' }).click();
    await expect(station.getByTestId('claim-row').first()).toBeVisible();
    await expectMobileLayoutOk(station);
    // 留下指定頒獎的那一位（獎項名稱最長）不領，等一下看他手機上的中獎卡片
    const [longest] = await dbAdmin(
      `select w.id, w.event_id, p.name as prize, e.code, app.personal_code(a.event_id, a.short_id, a.code_version) as pc
       from winners w join draws d on d.id = w.draw_id join prizes p on p.id = w.prize_id join attendees a on a.id = w.attendee_id join events e on e.id = w.event_id
       where w.event_id = (select id from events where name = $1 order by created_at desc limit 1)
         and d.kind = 'assigned' and not app.winner_voided(w.id)
       order by length(p.name) desc limit 1`, [EVENT_NAME]) as { id: string; event_id: string; prize: string; code: string; pc: string }[];
    expect(longest!.prize.length).toBeGreaterThan(30);
    await station.locator(`[data-testid="claim-row"][data-state="won"]`).filter({ hasNotText: longest!.prize }).first().getByRole('button', { name: /^標示已領取/ }).click();
    await expect(station.getByTestId('claim-result')).toHaveAttribute('data-claim', 'claimed');
    await expectMobileLayoutOk(station);
    await station.getByRole('button', { name: /^取消領取/ }).first().click();
    await expect(station.getByRole('button', { name: '確定取消領取' })).toBeVisible();
    await expectMobileLayoutOk(station);
    // 打開那一位的手機：中獎卡片（超長獎項名稱）與兌獎 QR
    const lucky = longest;
    const luckyCtx = await browser.newContext({ viewport: { width, height: 640 }, isMobile: true });
    const luckyPage = await luckyCtx.newPage();
    await luckyPage.goto(`/a/${lucky!.code}#t=${lucky!.pc}`);
    await expect(luckyPage.getByTestId('redeem-qr').first()).toBeVisible();
    // 這個人可能不只得一個獎：找獎項名稱最長的那一張卡片
    await expect(luckyPage.getByTestId('attendee-prize').filter({ hasText: longest!.prize })).toBeVisible();
    await expectMobileLayoutOk(luckyPage);
    await luckyCtx.close();
    // 連續輸錯被暫停時的畫面（錯誤訊息＋倒數的按鈕）
    const lockedPage = await fresh.newPage();
    await lockedPage.goto(eventLink);
    await lockedPage.evaluate(() => localStorage.clear());
    await lockedPage.reload();
    for (let i = 0; i < 5; i++) {
      await lockedPage.getByLabel('員工編號').fill(`NOPE-${i}`);
      await lockedPage.getByLabel('姓名').fill(`${LONG_NAME}${i}`);
      await lockedPage.getByRole('button', { name: '報到', exact: true }).click();
      await expect(lockedPage.getByRole('alert')).toContainText(i < 4 ? '不符' : '試太多次了');
    }
    await expect(lockedPage.getByRole('button', { name: /^請等 \d+ 秒$/ })).toBeDisabled();
    await expectMobileLayoutOk(lockedPage);
    await fresh.close();

    // 離線進行時控台的操作區（T16）：備份、舞台模式問答、離線抽獎面板、領獎核銷（超長姓名與獎項名稱）
    await openTab(consolePage, 'gear');
    await consolePage.getByTestId('offline-card').getByTestId('offline-enter').click();
    await consolePage.getByText(/全部名單都算已到/).click();
    await consolePage.getByTestId('offline-confirm').click();
    const offlineArea = consolePage.getByTestId('offline-area');
    await openTab(consolePage, 'draw');
    await expect(offlineArea.getByTestId('draw-prizes')).toBeVisible({ timeout: 20_000 });
    await expect(offlineArea.getByTestId('offline-backup')).toBeVisible();
    await openTab(consolePage, 'quiz');
    await expect(offlineArea.getByTestId('offline-team')).toBeVisible();
    await expectMobileLayoutOk(consolePage);
    await openTab(consolePage, 'claim');
    await offlineArea.getByTestId('offline-claim-q').fill('歐陽');
    // 切過去之後離線資料會再下載一次：下載完清單自己更新（審查回歸）
    await expect(offlineArea.getByTestId('offline-claim-rows').locator('li').first()).toBeVisible({ timeout: 20_000 });
    await offlineArea.getByTestId('offline-claims').scrollIntoViewIfNeeded();
    await expectMobileLayoutOk(consolePage);
    await openTab(consolePage, 'draw');
    await offlineArea.getByTestId('draw-prizes').getByRole('button').first().scrollIntoViewIfNeeded();
    await expectMobileLayoutOk(consolePage);
    await openTab(consolePage, 'gear');
    await consolePage.getByTestId('offline-card').getByTestId('offline-leave').click();
    await expect(consolePage.getByTestId('console-offline')).toHaveCount(0);
    await expectMobileLayoutOk(consolePage);

    // 平台後台（T18）：超長的組織與活動名稱、一張待確認的訂單、打開確認收款
    const [mine] = await dbAdmin('select e.id, e.org_id, u.id as user_id from events e join org_members m on m.org_id = e.org_id join auth.users u on u.id = m.user_id where e.name = $1 and u.email = $2', [EVENT_NAME, email]) as { id: string; org_id: string; user_id: string }[];
    await dbAdmin('update orgs set name = $2 where id = $1', [mine!.org_id, '歐陽國際整合行銷活動策劃股份有限公司台北分公司第二事業部暨亞太區企業客戶服務中心']);
    await dbAdmin("insert into orders (org_id, event_id, tier, people, addons, base_price, discount, rate, session_fee, addon_total, total, status, transfer_last5, created_by) values ($1, $2, 't3000', 3000, '{setup,remote,onsite}', 58800, 'early', 0.8, 47040, 24000, 71040, 'reported', '12345', $3)", [mine!.org_id, mine!.id, mine!.user_id]);
    await dbAdmin('insert into platform_admins (user_id) values ($1) on conflict do nothing', [mine!.user_id]);
    // 今日活動（T23）：今天的活動、最長的錯誤訊息
    await dbAdmin("update events set event_date = (now() at time zone 'Asia/Taipei')::date where id = $1", [mine!.id]);
    await dbAdmin("insert into error_events (source, path, name, code, message, event_id) values ('room', '/api/events/:id/attendees/import/very/long/path/segment/that/keeps/going/and/going', 'DatabaseConnectionTimeoutError', '57014', left(repeat('canceling-statement-due-to-timeout', 6), 200), $1)", [mine!.id]);
    await page.goto('/app/platform');
    await expect(page.getByTestId('platform-todo').getByRole('listitem').first()).toBeVisible();
    // 伺服器會等各場的房間最多 5 秒（AC-PLT），測試要等得比它久
    await expect(page.getByTestId('today-event').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('platform-alerts')).toContainText('系統通知');
    await page.getByTestId('platform-errors').locator('summary').click();
    await expectMobileLayoutOk(page);
    await page.getByTestId('platform-todo').getByRole('button', { name: '確認收款…' }).first().click();
    await expectMobileLayoutOk(page);
    await page.getByTestId('platform-todo').getByRole('button', { name: '先不要' }).first().click();
    await page.getByTestId('platform-events').scrollIntoViewIfNeeded();
    await expectMobileLayoutOk(page);
    // 支援模式（T19）：主辦開了之後平台看名單的表格
    await dbAdmin("insert into support_grants (org_id, event_id, opened_by, expires_at) values ($1, $2, $3, now() + interval '1 day')", [mine!.org_id, mine!.id, mine!.user_id]);
    await page.reload();
    await page.getByTestId('platform-events').getByTestId('support-view').first().click();
    await expect(page.getByTestId('support-data')).toBeVisible();
    await page.getByTestId('support-data').scrollIntoViewIfNeeded();
    await expectMobileLayoutOk(page);

    await phone.close();
    await ctx.close();
  });
}

// 四種主題（T02）：會跟著主題換樣子的畫面，每個主題、每個寬度各走一遍。
// 設 SHOTS=資料夾 會把每個畫面存成圖（存完要逐張看：自動檢查量不出欄位被擠扁、對不齊）。
async function shot(target: Page | Locator, name: string) {
  if (!process.env.SHOTS) return;
  mkdirSync(process.env.SHOTS, { recursive: true });
  writeFileSync(`${process.env.SHOTS}/${name}.png`, await target.screenshot());
}
for (const width of [320, 375]) {
  for (const theme of [['newspaper', '號外'], ['broadcast', 'LED 牆'], ['ticket', '摸彩箱'], ['roundtable', '宴會廳']] as const) {
    test(`${width} 寬度・${theme[1]}主題：後台主視覺、舞台、參加者頁不能橫向捲動 @layout`, async ({ browser }) => {
      test.setTimeout(120_000);
      const ctx = await browser.newContext({ viewport: { width, height: 640 }, isMobile: true });
      const page = await ctx.newPage();
      await loginAndCreateOrg(page);
      await createEvent(page, `主題版面：2027 年度全體同仁暨眷屬尾牙晚會與年度績優表揚典禮 ${width}`);
      await addAttendee(page, { name: LONG_NAME, employeeNo: 'E000000001', table: '第 12 桌靠舞台左側貴賓區' });
      await openAdmin(page, 'roster');
      const link = (await page.getByTestId('personal-link').first().getAttribute('href'))!;

      // 後台：主題三選一與預覽
      await openAdmin(page, 'look');
      await page.getByTestId('theme-picker').getByRole('radio', { name: theme[1] }).check();
      await page.getByTestId('theme-picker').scrollIntoViewIfNeeded();
      await expectMobileLayoutOk(page);
      // 版面檢查會捲回頂端，所以整塊主視覺設定另外拍（比一個畫面高也拍得完整）
      await shot(page.getByTestId('look-editor'), `layout-${width}-${theme[0]}-admin-picker`);
      const save = page.getByRole('button', { name: '儲存主題' });
      await openAdmin(page, 'look');
      if (await save.isEnabled()) await save.click();
      await expect(page.getByTestId('theme-unsaved')).toHaveCount(0);
      await expect(save).toBeDisabled();
      await page.getByLabel('Logo（PNG、JPEG 或 WebP）').setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: Buffer.from(makePng(900, 120, () => [200, 30, 30])) });
      await expect(page.getByAltText('目前的 logo')).toBeVisible();
      await expect(page.getByTestId('preview-stage')).toHaveAttribute('data-theme', theme[0]);
      await page.getByTestId('look-preview').scrollIntoViewIfNeeded();
      await expectMobileLayoutOk(page);
      await shot(page.getByTestId('look-editor'), `layout-${width}-${theme[0]}-admin-look`);

      // 舞台（手機寬度也不能橫向捲動）
      // 手機寬度：控台從總覽開
      await openAdmin(page, 'home');
      const [consolePage] = await Promise.all([ctx.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
      await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
      await takeControl(consolePage);
      await expectMobileLayoutOk(consolePage);
      const [stagePage] = await Promise.all([ctx.waitForEvent('page'), consolePage.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
      await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-theme', theme[0]);
      await expect(stagePage.getByTestId('stage-panel')).toBeVisible();
      await expectMobileLayoutOk(stagePage);
      await shot(stagePage, `layout-${width}-${theme[0]}-stage`);

      // 參加者頁
      const phone = await browser.newContext({ viewport: { width, height: 640 }, isMobile: true });
      const phonePage = await phone.newPage();
      await phonePage.goto(link);
      await expect(phonePage.getByTestId('attendee-scene')).toBeVisible();
      await expect(phonePage.getByTestId('attendee-page')).toHaveAttribute('data-theme', theme[0]);
      await expectMobileLayoutOk(phonePage);
      await shot(phonePage, `layout-${width}-${theme[0]}-phone`);

      await phone.close();
      await ctx.close();
    });
  }
}
