import { mkdirSync, readFileSync } from 'node:fs';
import { strToU8, zipSync } from 'fflate';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { addAttendee, createEvent, csvFile, dbAdmin, expectMobileLayoutOk, loginAndCreateOrg, openAdmin, openStationOffline } from './helpers';

// 名單匯入：欄名列、隱藏的列、合併儲存格、顯示不出來的字、已經得獎的人；現場新增：同名確認（線上與離線）。
// 每個畫面都用長姓名、長部門、很多列量 320、375、390、1366 四種寬度。設 SHOTS=資料夾 會存截圖。

const WIDTHS = [320, 375, 390, 1366];
const DEPT = '亞太區企業客戶暨策略夥伴發展事業群第二處';
const LONG = '歐陽上官慕容諸葛司徒夏侯皇甫尉遲公孫令狐';

async function everyWidth(page: Page, name: string, look?: () => Promise<void>, widths = WIDTHS): Promise<void> {
  const before = page.viewportSize();
  for (const width of widths) {
    await page.setViewportSize({ width, height: width < 500 ? 780 : 860 });
    await expectMobileLayoutOk(page);
    await look?.();
    if (process.env.SHOTS) {
      mkdirSync(process.env.SHOTS, { recursive: true });
      // 視窗拉到整頁高再拍：左邊固定的選單會讓整頁截圖接壞
      await page.setViewportSize({ width, height: await page.evaluate(() => document.documentElement.scrollHeight) });
      await page.screenshot({ path: `${process.env.SHOTS}/${name}-${width}.png`, fullPage: true });
    }
  }
  await page.setViewportSize(before!);
}
/** 有字的東西不能被擠成直排 */
const wideEnough = (what: Locator, min: number) => async () => {
  for (const box of await what.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().width))) expect(box).toBeGreaterThanOrEqual(min);
};

/** Excel 檔：可以指定隱藏的列與合併的範圍（writeXlsx 不會寫這兩種） */
function excel(name: string, rows: string[][], hidden: number[], merges: string[]) {
  const cells = (r: string[], n: number) => r.map((v, i) => (v === '' ? '' : `<c r="${String.fromCharCode(65 + i)}${n}" t="inlineStr"><is><t>${v}</t></is></c>`)).join('');
  const sheet = rows.map((r, i) => `<row r="${i + 1}"${hidden.includes(i + 1) ? ' hidden="1"' : ''}>${cells(r, i + 1)}</row>`).join('');
  const buffer = Buffer.from(zipSync({
    'xl/workbook.xml': strToU8('<workbook xmlns:r="x"><sheets><sheet name="名單" sheetId="1" r:id="rId7"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8('<Relationships><Relationship Id="rId7" Type="t" Target="worksheets/data.xml"/></Relationships>'),
    'xl/worksheets/data.xml': strToU8(`<worksheet><sheetData>${sheet}</sheetData><mergeCells>${merges.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells></worksheet>`),
  }));
  return { name, mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer };
}
const rowsOnPage = (page: Page) => page.getByTestId('attendee-row');

test('名單匯入：大標題下面才是欄名、隱藏的列預設不匯入、合併的部門每一列都有、造字列為提醒、要移除的人標出得獎', async ({ page }) => {
  test.setTimeout(240_000);
  await loginAndCreateOrg(page);
  await createEvent(page, '名單整理測試');
  const eventId = (await dbAdmin("select id from events where name = '名單整理測試' order by created_at desc limit 1"))[0]!.id as string;
  await dbAdmin('update events set activated_at = now(), attendee_limit = 500 where id = $1', [eventId]);
  await openAdmin(page, 'roster');

  const people = Array.from({ length: 40 }, (_, i) => [`E${String(i + 1).padStart(3, '0')}`, `${LONG}${i + 1}`, i % 4 === 0 ? DEPT : '', `舞台左側貴賓區第 ${i + 1} 桌`]);
  const table = [['2027 年度全體同仁暨眷屬尾牙晚會參加者名單', '', '', ''], ['員工編號', '姓名', '部門', '桌次'], ...people];
  people[2]![1] = '王\ue000明';
  // 第 7、8 列隱藏；每四個人合併一格部門
  await page.getByLabel('選擇名單檔案').setInputFiles(excel('名單.xlsx', table, [7, 8], ['A1:D1', ...Array.from({ length: 10 }, (_, i) => `C${3 + i * 4}:C${6 + i * 4}`)]));
  await expect(page.getByTestId('header-row')).toContainText('第 2 列是欄名，上面的不匯入。');
  await expect(page.getByLabel('B 欄是什麼')).toHaveValue('name');
  await expect(page.getByTestId('hidden-rows')).toContainText('有 2 列在 Excel 是隱藏的，沒有匯入。');
  await expect(page.getByTestId('row-notices')).toContainText('第 5 列有顯示不出來的字');
  await expect(page.getByLabel('第 5 列部門')).toHaveValue(DEPT);
  await everyWidth(page, 'import-map', wideEnough(page.locator('.sheet-edit .why td > span'), 160));
  const more = page.getByTestId('hidden-rows').getByLabel('也要匯入');
  await more.check();
  await expect(page.getByTestId('hidden-rows')).toHaveText(/有 2 列在 Excel 是隱藏的。/);
  await more.uncheck();
  // 提醒不擋；改掉就不再提醒
  await expect(page.getByRole('button', { name: '上傳並預覽' })).toBeEnabled();
  await page.getByLabel('第 5 列姓名').fill('王堃明');
  await expect(page.getByTestId('row-notices')).toHaveCount(0);
  await page.getByRole('button', { name: '上傳並預覽' }).click();
  await expect(page.getByTestId('preview-added')).toHaveText('38');
  await expect(page.getByTestId('hidden-out')).toHaveText('Excel 裡隱藏的 2 列沒有匯入。');
  await page.getByRole('button', { name: '確認匯入' }).click();
  await expect(rowsOnPage(page)).toHaveCount(38);
  await expect(rowsOnPage(page).filter({ hasText: '王堃明' }).locator('td').nth(2)).toHaveText(DEPT);
  await expect(rowsOnPage(page).filter({ hasText: '姓名' })).toHaveCount(0);

  // 改用第 1 列當欄名：欄名那一列照樣不會變成參加者
  await page.getByLabel('選擇名單檔案').setInputFiles(csvFile('名單.csv', [['尾牙名單', ''], ['姓名', '部門'], ['甲', '業務部']]));
  await page.getByRole('button', { name: '改用第 1 列' }).click();
  await page.getByLabel('A 欄是什麼').selectOption('name');
  await expect(page.getByTestId('repeated-headers')).toHaveText('第 2 列也是欄名，沒有匯入。');
  await expect(page.getByLabel('第 3 列姓名')).toHaveValue('甲');
  await expect(page.getByLabel('第 2 列姓名')).toHaveCount(0);

  // 兩位已經得獎（直接寫進資料庫：抽獎本身由 t08 檢查），重新匯入時不在檔案裡
  const rules = JSON.stringify({ requireEligible: false, requireCheckedIn: false, excludeWinners: true, categories: [], departments: [], tags: [], hiredOnOrBefore: null });
  await dbAdmin("insert into prizes (event_id, org_id, name, quantity, per_draw, rules) select id, org_id, '頭獎', 2, 2, $2 from events where id = $1", [eventId, rules]);
  await dbAdmin(`insert into draws (event_id, org_id, prize_id, round, request_id, count, pool_size, pool_hash, rules, rng, control_epoch)
    select event_id, org_id, id, 1, gen_random_uuid(), 2, 38, repeat('0', 64), rules, 'test', 0 from prizes where event_id = $1`, [eventId]);
  await dbAdmin(`insert into winners (draw_id, event_id, org_id, prize_id, attendee_id, position, name)
    select d.id, d.event_id, d.org_id, d.prize_id, a.id, row_number() over (order by a.short_id), a.name
    from draws d, lateral (select * from attendees where event_id = d.event_id order by short_id desc limit 2) a where d.event_id = $1`, [eventId]);
  await dbAdmin("insert into draw_actions (draw_id, event_id, org_id, action, control_epoch) select id, event_id, org_id, 'reveal', 0 from draws where event_id = $1", [eventId]);
  await page.getByRole('button', { name: '選別的檔案' }).click();
  await page.getByLabel('選擇名單檔案').setInputFiles(csvFile('第二版.csv', [['員工編號', '姓名'], ['E001', `${LONG}1`]]));
  await page.getByRole('button', { name: '上傳並預覽' }).click();
  await expect(page.getByTestId('removable-winners')).toContainText('其中 2 位已經得獎。');
  await expect(page.getByTestId('removable-names')).toContainText(new RegExp(`^${LONG}39（已得獎）、${LONG}40（已得獎）、[^（]*…?`));
  await everyWidth(page, 'import-winners');
});

test('現場新增：名單上有同名的人先選是不是同一位；離線時用這台的名單一樣先問；同名的分得出新增時間', async ({ page }) => {
  test.setTimeout(240_000);
  await loginAndCreateOrg(page);
  await createEvent(page, '同名確認測試');
  const [ev] = await dbAdmin("select id, org_id from events where name = '同名確認測試' order by created_at desc limit 1");
  const count = async (name: string) => (await dbAdmin('select count(*)::int as n from attendees where event_id = $1 and name = $2', [ev!.id, name]))[0]!.n;
  await dbAdmin('update events set activated_at = now(), attendee_limit = 500 where id = $1', [ev!.id]);
  await dbAdmin(`select app.attendee_insert($1, $2, jsonb_build_object('name', $3::text, 'department', $4::text || i, 'table_label', '舞台左側貴賓區第 ' || i || ' 桌', 'employee_no', 'LONGEMPLOYEENUMBER' || i), 'manual', null, null)
    from generate_series(1, 12) i`, [ev!.org_id, ev!.id, LONG, DEPT]);
  await dbAdmin(`select app.attendee_insert($1, $2, '{"name":"王小明","department":"業務部","table_label":"A1"}', 'manual', null, null)`, [ev!.org_id, ev!.id]);
  await page.reload();
  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');
  await page.getByLabel('站別名稱').fill('入口');
  await page.getByRole('button', { name: '建立連結' }).click();
  const url = await page.getByTestId('new-link-url').inputValue();
  const pin = (await page.getByTestId('new-link-pin').textContent())!;

  const ctx = await page.context().browser()!.newContext({ viewport: { width: 375, height: 780 } });
  const s = await ctx.newPage();
  await s.goto(url);
  await s.getByLabel('這台裝置的名稱').fill('手機 A');
  await s.getByLabel('PIN（6 位數字）').fill(pin);
  await s.getByRole('button', { name: '進入報到站' }).click();
  await expect(s.getByTestId('station-header')).toBeVisible();
  const add = async (name: string) => {
    await s.getByRole('button', { name: '現場新增', exact: true }).click();
    const next = s.getByRole('button', { name: '新增下一位' });
    if (await next.isVisible()) await next.click();
    await s.getByLabel('姓名').fill(name);
    await s.getByRole('button', { name: '新增並報到' }).click();
  };
  const same = s.getByTestId('same-name');
  const rows = s.getByTestId('same-name-row');

  // 很多位同名、長姓名長部門
  await add(LONG);
  await expect(rows).toHaveCount(12);
  await expect(same).toContainText('還沒新增');
  await expect(rows.first()).toContainText(`${DEPT}1`);
  await everyWidth(s, 'walkin-same-name', wideEnough(rows.locator('.list-main'), 120));
  expect(await count(LONG)).toBe(12);
  // 改了姓名就收起來
  await s.getByLabel('姓名').fill('王 小明');
  await expect(same).toHaveCount(0);

  // 就是這位：幫他報到，沒有多一個人
  await s.getByRole('button', { name: '新增並報到' }).click();
  await expect(rows).toHaveCount(1);
  await rows.getByRole('button', { name: '就是這位，幫他報到' }).click();
  await expect(s.getByTestId('result')).toHaveAttribute('data-kind', 'ok');
  await expect(s.getByTestId('result')).toContainText('王小明');
  expect(await count('王小明')).toBe(1);

  // 不是同一人：另外新增，拿得到個人 QR
  for (const n of [1, 2]) {
    await add('王小明');
    await expect(rows).toHaveCount(n);
    await expect(rows.first()).toContainText('已報到');
    await s.getByRole('button', { name: '不是同一人，另外新增' }).click();
    await expect(s.getByTestId('qr')).toBeVisible();
  }
  expect(await count('王小明')).toBe(3);
  await s.getByRole('button', { name: '搜尋', exact: true }).first().click();
  await s.getByLabel('姓名、員工編號或部門').fill('王小明');
  await s.getByRole('search').getByRole('button', { name: '搜尋' }).click();
  const found = s.getByTestId('search-row');
  await expect(found).toHaveCount(3);
  await expect(found.nth(0)).not.toContainText('現場新增');
  await expect(found.nth(1)).toContainText(/現場新增 \d\d:\d\d/);
  await expect(found.nth(2)).toContainText(/現場新增 \d\d:\d\d/);
  await everyWidth(s, 'search-same-name', wideEnough(found.locator('.list-main'), 90));

  // 離線：用這台下載的名單比對，包含這台剛記下的
  await openStationOffline(s);
  await s.getByTestId('station-download').click();
  await s.getByTestId('station-download-confirm').click();
  await expect(s.getByTestId('station-offline')).toHaveAttribute('data-ready', 'true');
  await ctx.setOffline(true);
  await add('王小明');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(1)).toContainText(/現場新增 \d\d:\d\d/);
  await s.getByRole('button', { name: '不是同一人，另外新增' }).click();
  await expect(s.getByTestId('walkin-offline')).toBeVisible();
  await add('王小明');
  await expect(rows).toHaveCount(4);
  await everyWidth(s, 'walkin-same-name-offline');
  await rows.first().getByRole('button', { name: '就是這位' }).click();
  await expect(s.getByTestId('result')).toHaveAttribute('data-kind', 'duplicate');
  // 只有看不見的字：當成沒填
  await add('\u3164');
  await expect(s.getByTestId('result')).toContainText('請輸入姓名');
  await ctx.setOffline(false);
  await expect.poll(() => count('王小明'), { timeout: 60_000 }).toBe(4);
  await ctx.close();
});

test('名單匯入：標籤照原本的大小寫、有不同寫法時提醒；換了欄名列，驗證碼那一欄還是遮住、不能當成別的欄位', async ({ page }) => {
  test.setTimeout(180_000);
  await loginAndCreateOrg(page);
  await createEvent(page, '標籤與驗證碼測試');
  await openAdmin(page, 'roster');
  const file = page.getByLabel('選擇名單檔案');
  const cases = page.getByTestId('tag-cases');
  await file.setInputFiles(csvFile('標籤.csv', [['姓名', '部門', '標籤'],
    ...Array.from({ length: 12 }, (_, i) => [`${LONG}${i + 1}`, DEPT, i === 9 ? 'vip' : i === 10 ? 'Vip、LongServiceAward' : 'VIP、longserviceaward'])]));
  await expect(cases).toContainText('標籤大小寫不同，會當成不同的標籤：「VIP」「vip」「Vip」、「longserviceaward」「LongServiceAward」。');
  await expect(page.getByLabel('第 11 列標籤')).toHaveValue('vip');
  await everyWidth(page, 'import-tag-cases');
  // 說明框在每種寬度下各自打開（開著改視窗寬度時，框要等瀏覽器通知才重新定位，那一瞬間量不準）
  const help = cases.getByRole('button', { name: '標籤大小寫說明' });
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: width < 500 ? 780 : 860 });
    await help.click();
    await expect(cases.getByTestId('help-tip')).toContainText('「vip」在第 11 列');
    await everyWidth(page, 'import-tag-cases-help', undefined, [width]);
    await page.keyboard.press('Escape');
  }
  await expect(page.getByRole('button', { name: '上傳並預覽' })).toBeEnabled();
  // 改成同一種寫法就不再提醒
  await page.getByLabel('第 11 列標籤').fill('VIP');
  await page.getByLabel('第 12 列標籤').fill('VIP、longserviceaward');
  await expect(cases).toHaveCount(0);

  await page.getByRole('button', { name: '選別的檔案' }).click();
  await file.setInputFiles(csvFile('驗證碼.csv', [['尾牙名單', ''], ['姓名', '驗證碼'], ['甲', 'TREE88'], ['乙', 'LAKE77']]));
  await expect(page.getByLabel('B 欄是什麼')).toHaveValue('verifyCode');
  await page.getByRole('button', { name: '改用第 1 列' }).click();
  await page.getByLabel('A 欄是什麼').selectOption('name');
  await expect(page.locator('body')).not.toContainText('TREE88');
  await page.getByLabel('B 欄是什麼').selectOption('note');
  await expect(page.getByText('不能當成「備註」')).toBeVisible();
  await expect(page.getByRole('button', { name: '上傳並預覽' })).toBeDisabled();
  expect(await page.locator('input').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value).join())).not.toContain('TREE88');
  await everyWidth(page, 'import-secret-column');
});

test('名單匯入：舊版 CSV（Big5）裡公司自己造的字會變成別的字，列出來請主辦確認，不擋匯入；超過購買人數時請主辦聯絡', async ({ page }) => {
  test.setTimeout(180_000);
  await loginAndCreateOrg(page);
  await createEvent(page, '造字與人數測試');
  const eventId = (await dbAdmin("select id from events where name = '造字與人數測試' order by created_at desc limit 1"))[0]!.id as string;
  await openAdmin(page, 'roster');
  const file = page.getByLabel('選擇名單檔案');
  // 姓名,部門 / 王〔造字〕明,A / 王小明,A
  await file.setInputFiles({ name: '舊版.csv', mimeType: 'text/csv', buffer: Buffer.from([0xa9, 0x6d, 0xa6, 0x57, 0x2c, 0xb3, 0xa1, 0xaa, 0xf9, 0x0a, 0xa4, 0xfd, 0xfa, 0x40, 0xa9, 0xfa, 0x2c, 0x41, 0x0a, 0xa4, 0xfd, 0xa4, 0x70, 0xa9, 0xfa, 0x2c, 0x41, 0x0a]) });
  await expect(page.getByTestId('replaced-chars')).toContainText('第 2 列有舊系統的造字，可能變成別的字');
  await expect(page.getByLabel('第 2 列姓名')).toHaveValue('王\u{20547}明');
  await expect(page.getByText('第 2 列：姓名有舊系統的造字')).toBeVisible();
  await expect(page.getByRole('button', { name: '上傳並預覽' })).toBeEnabled();
  await everyWidth(page, 'import-replaced-chars');
  await page.getByLabel('第 2 列姓名').fill('王大明');
  await expect(page.getByTestId('replaced-chars')).toHaveCount(0);

  await dbAdmin('update events set activated_at = now(), attendee_limit = 1 where id = $1', [eventId]);
  await page.getByRole('button', { name: '上傳並預覽' }).click();
  await expect(page.getByTestId('over-limit')).toContainText('請減少名單；要提高上限，請與我們聯絡。');
  await everyWidth(page, 'import-over-limit');
});

/** 建一場開放報到的活動與報到站連結，回傳開站的方法 */
async function withStation(page: Page, name: string, people: string[]) {
  await loginAndCreateOrg(page);
  await createEvent(page, name);
  for (const n of people) await addAttendee(page, { name: n });
  const eventId = (await dbAdmin('select id from events where name = $1 order by created_at desc limit 1', [name]))[0]!.id as string;
  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');
  const link = async (label: string) => {
    await page.getByLabel('站別名稱').fill(label);
    await page.getByRole('button', { name: '建立連結' }).click();
    await expect(page.getByTestId('new-link')).toContainText(`「${label}」`);
    return { url: await page.getByTestId('new-link-url').inputValue(), pin: (await page.getByTestId('new-link-pin').textContent())! };
  };
  const enter = async (s: Page, l: { url: string; pin: string }) => {
    await s.goto(l.url);
    await s.getByLabel('這台裝置的名稱').fill('手機 A');
    await s.getByLabel('PIN（6 位數字）').fill(l.pin);
    await s.getByRole('button', { name: '進入報到站' }).click();
    await expect(s.getByTestId('station-header')).toBeVisible();
  };
  return { eventId, link, enter };
}

test('現場新增：送出期間欄位鎖住；「另外新增」用的是被問的那一份，改了任何一欄就重問', async ({ page }) => {
  test.setTimeout(180_000);
  const { eventId, link, enter } = await withStation(page, '現場新增鎖欄測試', ['王小明']);
  const ctx = await page.context().browser()!.newContext({ viewport: { width: 375, height: 780 } });
  const s = await ctx.newPage();
  await enter(s, await link('入口'));
  await s.getByRole('button', { name: '現場新增', exact: true }).click();
  let release = () => {};
  const held = new Promise<void>((ok) => { release = ok; });
  await s.route('**/walk-in', async (route) => { await held; await route.continue(); });
  await s.getByLabel('姓名').fill('王小明');
  await s.getByLabel('桌次（選填）').fill('A1');
  await s.getByRole('button', { name: '新增並報到' }).click();
  await expect(s.getByLabel('姓名')).toBeDisabled();
  await expect(s.getByLabel('身分類別')).toBeDisabled();
  await expect(s.getByLabel('桌次（選填）')).toBeDisabled();
  await everyWidth(s, 'walkin-locked');
  release();
  const same = s.getByTestId('same-name');
  await expect(same).toContainText('名單上有同名的「王小明」');
  await expect(s.getByLabel('姓名')).toBeEnabled();
  // 改桌次也重問
  await s.getByLabel('桌次（選填）').fill('B2');
  await expect(same).toHaveCount(0);
  await s.getByRole('button', { name: '新增並報到' }).click();
  await s.getByRole('button', { name: '不是同一人，另外新增' }).click();
  await expect(s.getByTestId('qr')).toBeVisible();
  expect(await dbAdmin("select name, table_label from attendees where event_id = $1 and source = 'walk_in'", [eventId])).toEqual([{ name: '王小明', table_label: 'B2' }]);
  await ctx.close();
});

test('報到站連結停用時還有沒上傳的：名單馬上清掉、說還有幾筆、不用登入就匯得出來；用新連結登入會補傳並整份清掉', async ({ page }) => {
  test.setTimeout(240_000);
  const { eventId, link, enter } = await withStation(page, '停用連結測試', ['王小明', '李小華']);
  const ctx = await page.context().browser()!.newContext({ viewport: { width: 375, height: 780 }, acceptDownloads: true });
  const s = await ctx.newPage();
  const stored = () => s.evaluate(() => new Promise<string>((resolve) => {
    const open = indexedDB.open('fafa-station');
    open.onsuccess = () => {
      const t = open.result.transaction(['packs', 'log']);
      const out: unknown[] = [];
      for (const n of ['packs', 'log']) t.objectStore(n).getAll().onsuccess = (e) => { out.push(...(e.target as IDBRequest<unknown[]>).result); };
      t.oncomplete = () => { open.result.close(); resolve(JSON.stringify(out)); };
    };
  }));
  await enter(s, await link('入口'));
  await openStationOffline(s);
  await s.getByTestId('station-download').click();
  await s.getByTestId('station-download-confirm').click();
  await expect(s.getByTestId('station-offline')).toHaveAttribute('data-ready', 'true');
  await ctx.setOffline(true);
  await s.getByRole('button', { name: '搜尋', exact: true }).first().click();
  await s.getByLabel('姓名、員工編號或部門').fill('王小明');
  await s.getByRole('search').getByRole('button', { name: '搜尋' }).click();
  await s.getByTestId('search-row').getByRole('button', { name: '報到' }).click();
  await expect(s.getByTestId('station-offline')).toHaveAttribute('data-pending', '1');
  await s.getByRole('button', { name: '現場新增', exact: true }).click();
  await s.getByLabel('姓名').fill('周來賓');
  await s.getByRole('button', { name: '新增並報到' }).click();
  await expect(s.getByTestId('station-offline')).toHaveAttribute('data-pending', '2');

  await page.getByTestId('link-row').getByRole('button', { name: '停用' }).click();
  await page.getByRole('button', { name: '確定停用' }).click();
  await expect(page.getByTestId('link-row')).toContainText('已停用');
  await ctx.setOffline(false);
  const rest = s.getByTestId('station-leftover');
  await expect(rest).toContainText('還有 2 筆報到沒上傳', { timeout: 40_000 });
  await expect(rest).toContainText('請主辦再給一個報到站連結');
  await expect(s.getByText('這台裝置上的名單已經清除')).toBeVisible();
  expect(await stored()).not.toMatch(/王小明|李小華/);
  await rest.getByText('同步檔可以做什麼？').click();
  await everyWidth(s, 'station-revoked-leftover');
  const [file] = await Promise.all([s.waitForEvent('download'), rest.getByRole('button', { name: '匯出同步檔' }).click()]);
  const text = readFileSync((await file.path())!, 'utf8');
  expect(JSON.parse(text)).toMatchObject({ kind: 'station', gone: [], walkIns: [{ name: '周來賓' }] });
  expect((JSON.parse(text) as { ids: number[] }).ids).toHaveLength(1);
  expect(text).not.toMatch(/王小明|李小華/);
  await everyWidth(s, 'station-revoked-exported');
  // 關掉再開（沒有連結）也看得到
  await s.goto(s.url().split('#')[0]!);
  await expect(rest).toContainText('還有 2 筆報到沒上傳');

  await enter(s, await link('入口二'));
  await expect.poll(async () => (await dbAdmin('select count(*)::int as n from checkin_events where event_id = $1', [eventId]))[0]!.n, { timeout: 40_000 }).toBe(2);
  await expect.poll(stored).toBe('[]');
  await expect(rest).toHaveCount(0);
  // 清完就回到一般的報到站，可以重新下載名單
  await openStationOffline(s);
  await expect(s.getByTestId('station-download')).toBeEnabled();
  await ctx.close();
});

test('活動日過了還有沒上傳的：離線備援寫幾筆、可以匯出；連不上時重新開啟也看得到，登出前先問', async ({ page }) => {
  test.setTimeout(180_000);
  const { link, enter } = await withStation(page, '到期未上傳測試', ['王小明']);
  const ctx = await page.context().browser()!.newContext({ viewport: { width: 375, height: 780 } });
  const s = await ctx.newPage();
  const l = await link('入口');
  await enter(s, l);
  await openStationOffline(s);
  await s.getByTestId('station-download').click();
  await s.getByTestId('station-download-confirm').click();
  await expect(s.getByTestId('station-offline')).toHaveAttribute('data-ready', 'true');
  await s.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await ctx.setOffline(true);
  await s.getByRole('button', { name: '現場新增', exact: true }).click();
  await s.getByLabel('姓名').fill('周來賓');
  await s.getByRole('button', { name: '新增並報到' }).click();
  await expect(s.getByTestId('station-offline')).toHaveAttribute('data-pending', '1');
  // 這台存的活動日改成三天前
  await s.evaluate(() => new Promise<void>((resolve) => {
    const open = indexedDB.open('fafa-station');
    open.onsuccess = () => {
      const t = open.result.transaction('packs', 'readwrite');
      const all = t.objectStore('packs').getAll();
      all.onsuccess = () => { for (const p of all.result) { p.pack.event.date = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10); t.objectStore('packs').put(p); } };
      t.oncomplete = () => { open.result.close(); resolve(); };
    };
  }));
  await s.goto(l.url.split('#')[0]!);
  await s.getByLabel('PIN（6 位數字）').fill(l.pin);
  await s.getByRole('button', { name: '解鎖' }).click();
  const rest = s.getByTestId('station-leftover');
  await expect(rest).toContainText('還有 1 筆報到沒上傳');
  await expect(rest.getByRole('button', { name: '匯出同步檔' })).toBeEnabled();
  await everyWidth(s, 'station-expired-offline');
  await s.getByRole('button', { name: '登出這台裝置' }).click();
  await expect(s.getByTestId('station-foot')).toContainText('還有 1 筆報到沒上傳，登出後就找不回來');
  await everyWidth(s, 'station-expired-logout');
  await s.getByRole('button', { name: '先不要' }).click();
  await ctx.close();
});
