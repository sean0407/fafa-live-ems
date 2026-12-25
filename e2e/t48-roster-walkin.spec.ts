import { mkdirSync } from 'node:fs';
import { strToU8, zipSync } from 'fflate';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { createEvent, csvFile, dbAdmin, expectMobileLayoutOk, loginAndCreateOrg, openAdmin, openStationOffline } from './helpers';

// 名單匯入：欄名列、隱藏的列、合併儲存格、顯示不出來的字、已經得獎的人；現場新增：同名確認（線上與離線）。
// 每個畫面都用長姓名、長部門、很多列量 320、375、390、1366 四種寬度。設 SHOTS=資料夾 會存截圖。

const WIDTHS = [320, 375, 390, 1366];
const DEPT = '亞太區企業客戶暨策略夥伴發展事業群第二處';
const LONG = '歐陽上官慕容諸葛司徒夏侯皇甫尉遲公孫令狐';

async function everyWidth(page: Page, name: string, look?: () => Promise<void>): Promise<void> {
  const before = page.viewportSize();
  for (const width of WIDTHS) {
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
