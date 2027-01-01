import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { ROSTER_TEMPLATE } from '../packages/core/src/roster';
import { readXlsx, writeXlsx } from '../packages/core/src/xlsx';
import { createEvent, csvFile, loginAndCreateOrg, paintsColor, openAdmin, OWN_EVENT } from './helpers';

// T05：名單範本、匯入（欄位對應、逐列檢查、預覽、復原）、身分證字號擋下、試用 20 人上限、修改與複製活動、開放報到。
const HEADER = ['員工編號', '姓名', '部門', '桌次', '身分類別'];

async function choose(page: Page, file: Parameters<ReturnType<Page['getByLabel']>['setInputFiles']>[0]) {
  await openAdmin(page, 'roster');
  await page.getByLabel('選擇名單檔案').setInputFiles(file);
}
const rowsOnPage = (page: Page) => page.getByTestId('attendee-row');
const cell = (page: Page, name: string, column: number) => rowsOnPage(page).filter({ hasText: name }).locator('td').nth(column);

test('名單匯入：範本、對應、預覽、套用、重新匯入、復原（AC-CHK-01、AC-PLT-11）', async ({ page }) => {
  await loginAndCreateOrg(page);
  await createEvent(page, '匯入測試尾牙');
  await expect(page.getByTestId('trial-tag')).toBeVisible();
  await openAdmin(page, 'roster');
  await expect(page.getByTestId('usage')).toContainText('名單 0 人／上限 20 人');

  // 範本檔：下載下來是真的 Excel 檔，標題列就是系統認得的欄位
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: '下載名單範本' }).click()]);
  expect(download.suggestedFilename()).toBe('名單範本.xlsx');
  const template = readXlsx(new Uint8Array(await readFile((await download.path())!)));
  expect(template[0]).toEqual(ROSTER_TEMPLATE.header);

  // 有身分證字號的檔案：整份擋下，什麼都不送出
  const uploads: string[] = [];
  page.on('request', (r) => { if (/\/imports/.test(r.url())) uploads.push(`${r.method()} ${new URL(r.url()).pathname}`); });
  await choose(page, csvFile('有證號.csv', [[...HEADER, '身分證字號'], ['00123', '王小明', '業務部', '1', '員工', 'A123456789']]));
  await expect(page.getByRole('alert')).toContainText('「身分證字號」（F 欄）');
  await expect(page.getByRole('alert')).toContainText('系統不收這些號碼');
  await openAdmin(page, 'roster');
  await page.getByRole('button', { name: '選別的檔案' }).click();
  // 標題沒寫、但內容是證號的欄位也擋
  await choose(page, csvFile('偷渡.csv', [[...HEADER, '其他'], ['00123', '王小明', '', '', '', 'A123456789'], ['00124', '李小華', '', '', '', 'B223456782']]));
  await expect(page.getByRole('alert')).toContainText('系統不收這些號碼');
  await openAdmin(page, 'roster');
  await page.getByRole('button', { name: '選別的檔案' }).click();

  // 有問題的檔案：逐列標出，確認前什麼都不寫入
  await choose(page, csvFile('有問題.csv', [HEADER, ['00123', '王小明', '', '', ''], ['00124', '', '', '', ''], ['00123', '李小華', '', '', ''], ['00125', '陳大文', '', '', '董事']]));
  await openAdmin(page, 'roster');
  await expect(page.getByRole('button', { name: '上傳並預覽' })).toBeDisabled();
  const problems = page.getByTestId('row-problems');
  await expect(problems).toContainText('有 3 個問題，還沒有匯入任何資料');
  await expect(problems).toContainText('第 3 列：沒有姓名。');
  await expect(problems).toContainText('第 4 列：員工編號 00123 和第 2 列重複。');
  await expect(problems).toContainText('第 5 列：身分類別「董事」看不懂');
  // 紅框的格子原地改；其中一列不要。改好才能上傳
  await expect(problems.locator('input[aria-invalid]')).toHaveCount(3);
  await page.getByLabel('第 3 列姓名').fill('林小美');
  await page.getByLabel('第 4 列員工編號').fill('00126');
  await page.getByRole('button', { name: '第 5 列不要匯入' }).click();
  await expect(page.locator('input[aria-invalid]')).toHaveCount(0);
  await expect(page.getByLabel('第 3 列姓名')).toHaveValue('林小美');
  await expect(page.getByRole('button', { name: '上傳並預覽' })).toBeEnabled();
  expect(uploads).toEqual([]);
  // 送出去的是改過的內容
  await page.getByRole('button', { name: '上傳並預覽' }).click();
  await expect(page.getByTestId('preview-added')).toHaveText('3');
  await page.getByRole('button', { name: '取消' }).click();
  await expect(rowsOnPage(page)).toHaveCount(0);

  // 第一次匯入：欄位順序和範本不同、標題用別的說法，系統自己對好；也可以手動改對應
  await choose(page, csvFile('名單.csv', [
    ['姓名', '工號', '單位', '桌號', '身份'],
    ['王小明', '00123', '業務部', '01', '員工'],
    ['李小華', '00456', '研發部', '02', ''],
    ['王太太', '', '', '01', '眷屬'],
  ]));
  await expect(page.getByLabel('A 欄是什麼')).toHaveValue('name');
  await expect(page.getByLabel('B 欄是什麼')).toHaveValue('employeeNo');
  await expect(page.getByLabel('C 欄是什麼')).toHaveValue('department');
  // 檔案沒有的欄位先講清楚：重新匯入時這幾項會被改成空白
  await openAdmin(page, 'roster');
  await expect(page.getByTestId('unmapped-fields')).toContainText('這個檔案沒有：抽獎資格、到職日、葷素、標籤、備註');
  await page.getByLabel('C 欄是什麼').selectOption('');
  await expect(page.getByTestId('unmapped-fields')).toContainText('部門');
  await page.getByLabel('C 欄是什麼').selectOption('department');
  await page.getByRole('button', { name: '上傳並預覽' }).click();
  await expect(page.getByTestId('preview-added')).toHaveText('3');
  await expect(rowsOnPage(page)).toHaveCount(0);
  await page.getByRole('button', { name: '確認匯入' }).click();
  await expect(page.getByRole('status')).toContainText('匯入完成：新增 3 人、更新 0 人、移除 0 人。名單現在共 3 人。');
  await expect(rowsOnPage(page)).toHaveCount(3);
  // 員工編號與桌次開頭的 0 都還在；沒有編號的眷屬也進來了
  await expect(cell(page, '王小明', 1)).toHaveText('00123');
  await expect(cell(page, '王小明', 3)).toHaveText('01');
  await expect(cell(page, '王太太', 1)).toHaveText('—');
  await expect(cell(page, '王太太', 4)).toHaveText('眷屬');
  const linkOf = async (name: string) => rowsOnPage(page).filter({ hasText: name }).getByTestId('personal-link').getAttribute('href');
  const mingLink = await linkOf('王小明');
  const wifeLink = await linkOf('王太太');

  // 重新匯入（Excel 檔）：先看到新增、更新、移除各幾筆，選了要不要移除才能確認
  const xlsx = writeXlsx([{ name: '名單', textColumns: [0, 3], rows: [
    HEADER,
    ['00123', '王小明', '業務一部', '05', '員工'],
    ['00789', '陳大文', '財務部', '03', '員工'],
    ['00999', '王太太', '業務部', '01', '員工'],
  ] }]);
  await choose(page, { name: '第二版.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from(xlsx) });
  await openAdmin(page, 'roster');
  await page.getByRole('button', { name: '上傳並預覽' }).click();
  await expect(page.getByTestId('preview-added')).toHaveText('2');
  await expect(page.getByTestId('preview-updated')).toHaveText('1');
  await expect(page.getByTestId('preview-removable')).toHaveText('2');
  await expect(page.getByRole('button', { name: '確認匯入' })).toBeDisabled();
  // 王太太這次有了員工編號、身分也變了：系統對不出來，問主辦是不是同一人
  const ask = page.getByTestId('import-ask');
  await expect(ask).toContainText('第 4 列');
  // 先選了「留在名單上」；接著改「同一人」的選擇會重新預覽，會被移除的人不一樣了，所以要重新選一次
  await page.getByLabel('留在名單上').check();
  await expect(page.getByRole('button', { name: '確認匯入' })).toBeEnabled();
  await ask.getByRole('combobox').selectOption({ index: 1 });
  await expect(page.getByTestId('preview-added')).toHaveText('1');
  await expect(page.getByLabel('留在名單上')).not.toBeChecked();
  await expect(page.getByLabel('從名單移除')).not.toBeChecked();
  await expect(page.getByRole('button', { name: '確認匯入' })).toBeDisabled();
  await expect(page.getByTestId('preview-updated')).toHaveText('2');
  await expect(page.getByTestId('preview-removable')).toHaveText('1');
  await page.getByLabel('從名單移除').check();
  await page.getByRole('button', { name: '確認匯入' }).click();
  await expect(page.getByRole('status')).toContainText('新增 1 人、更新 2 人、移除 1 人。名單現在共 3 人。');
  await expect(rowsOnPage(page).filter({ hasText: '李小華' })).toHaveCount(0);
  await expect(cell(page, '王小明', 2)).toHaveText('業務一部');
  await expect(cell(page, '王太太', 1)).toHaveText('00999');
  // 同一個人的個人連結（QR）不會因為重新匯入而改變
  expect(await linkOf('王小明')).toBe(mingLink);
  expect(await linkOf('王太太')).toBe(wifeLink);

  // 搜尋
  await openAdmin(page, 'roster');
  await page.getByLabel('搜尋姓名或員工編號').fill('789');
  await page.getByRole('button', { name: '搜尋' }).click();
  await expect(rowsOnPage(page)).toHaveCount(1);
  await expect(rowsOnPage(page)).toContainText('陳大文');
  await page.getByRole('button', { name: '清除' }).click();
  await expect(rowsOnPage(page)).toHaveCount(3);

  // 復原最近一次匯入：回到第一次匯入後的樣子
  await expect(page.getByTestId('last-import')).toContainText('新增 1 人、更新 2 人、移除 1 人');
  await page.getByRole('button', { name: '復原這次匯入' }).click();
  await page.getByRole('button', { name: '確定復原' }).click();
  await expect(page.getByRole('status')).toContainText('已復原：移除 1 人、放回 1 人、改回 2 人。名單現在共 3 人。');
  await expect(cell(page, '王小明', 2)).toHaveText('業務部');
  await expect(cell(page, '李小華', 1)).toHaveText('00456');
  await expect(cell(page, '王太太', 1)).toHaveText('—');
  await expect(rowsOnPage(page).filter({ hasText: '陳大文' })).toHaveCount(0);
  expect(await linkOf('王小明')).toBe(mingLink);
  await openAdmin(page, 'roster');
  await expect(page.getByRole('button', { name: '復原這次匯入' })).toHaveCount(0);
});

test('試用活動 20 人上限、修改與複製活動、開放報到（AC-PLT-03、AC-PLT-13）', async ({ page }) => {
  await loginAndCreateOrg(page);
  await createEvent(page, '試用上限測試');
  const people = (n: number) => Array.from({ length: n }, (_, i) => [`T${String(i + 1).padStart(3, '0')}`, `試用員工${i + 1}`, '', '', '']);

  // 21 人的檔案：預覽就說明原因，不能確認
  await choose(page, csvFile('21人.csv', [HEADER, ...people(21)]));
  await openAdmin(page, 'roster');
  await page.getByRole('button', { name: '上傳並預覽' }).click();
  // 上傳是分批送的，機器忙時超過 5 秒
  await expect(page.getByTestId('over-limit')).toContainText('試用活動最多 20 人，匯入後會有 21 人', { timeout: 15_000 });
  await expect(page.getByRole('button', { name: '確認匯入' })).toBeDisabled();
  await page.getByRole('button', { name: '取消' }).click();

  // 20 人可以；第 21 位個別新增被擋並說明原因
  await choose(page, csvFile('20人.csv', [HEADER, ...people(20)]));
  await openAdmin(page, 'roster');
  await page.getByRole('button', { name: '上傳並預覽' }).click();
  await page.getByRole('button', { name: '確認匯入' }).click();
  await expect(page.getByTestId('usage')).toContainText('名單 20 人／上限 20 人');
  await page.getByLabel('姓名', { exact: true }).fill('第 21 位');
  await page.getByRole('button', { name: '新增', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('試用活動最多 20 人');
  await expect(page.getByTestId('usage')).toContainText('名單 20 人');

  // 修改活動：名稱、日期、開始時間（台北時間）
  await openAdmin(page, 'settings');
  await page.getByRole('button', { name: '修改活動' }).click();
  await page.getByLabel('修改活動的名稱').fill('改名後的尾牙');
  await page.getByLabel('修改活動的日期').fill('2027-02-05');
  await page.getByLabel('開始時間（台北時間，選填）').fill('18:30');
  // 活動頁還有「得獎者顯示」「抽獎規則」各自的儲存鈕：只按修改活動的那一個
  await page.getByRole('form', { name: '修改活動' }).getByRole('button', { name: '儲存', exact: true }).click();
  await expect(page.getByRole('heading', { name: '改名後的尾牙' })).toBeVisible();
  await expect(page.getByText('2027-02-05 18:30 開始')).toBeVisible();
  await page.goto('/app/');
  await page.getByRole('button', { name: OWN_EVENT }).click();
  await openAdmin(page, 'settings');
  await expect(page.getByText('2027-02-05 18:30 開始')).toBeVisible();

  await openAdmin(page, 'look');
  await page.getByLabel('色碼').fill('#008040');
  await page.getByRole('button', { name: '儲存主色' }).click();
  await expect(page.getByRole('button', { name: '改回預設' })).toBeVisible();

  // 複製活動：設定與主視覺帶走，名單不帶，新活動是試用的草稿
  await openAdmin(page, 'settings');
  await page.getByRole('button', { name: '複製活動' }).click();
  await page.getByLabel('複製成新的活動的名稱').fill('明年的尾牙');
  await page.getByLabel('複製成新的活動的日期').fill('2028-01-21');
  await page.getByRole('button', { name: '複製', exact: true }).click();
  await expect(page.getByRole('heading', { name: '明年的尾牙' })).toBeVisible();
  await openAdmin(page, 'roster');
  await expect(page.getByTestId('usage')).toContainText('名單 0 人／上限 20 人');
  await expect(page.getByTestId('event-status')).toHaveText('準備中');
  await expect(page.getByTestId('trial-tag')).toBeVisible();
  await expect(rowsOnPage(page)).toHaveCount(0);
  // 主視覺跟著複製過來
  await openAdmin(page, 'look');
  await expect(page.getByLabel('色碼')).toHaveValue('#008040');
  expect(await paintsColor(page.getByTestId('preview-stage'), '#008040')).toBe(true);

  // 開放報到：要再確認一次；開放後按鈕消失，仍然可以加人
  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  // 名單是空的：說明原因，還是準備中（AC-ONE-04）
  await page.getByRole('button', { name: '確定開放報到' }).click();
  await expect(page.getByRole('alert')).toContainText('名單');
  await expect(page.getByTestId('event-status')).toHaveText('準備中');
  await openAdmin(page, 'roster');
  await page.getByLabel('姓名', { exact: true }).fill('第一位');
  await page.getByRole('button', { name: '新增', exact: true }).click();
  await expect(rowsOnPage(page)).toHaveCount(1);
  await openAdmin(page, 'live');
  const sure = page.getByRole('button', { name: '確定開放報到' });
  if (!(await sure.isVisible())) await page.getByRole('button', { name: '開放報到', exact: true }).click();
  await sure.click();
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');
  await expect(page.getByRole('button', { name: '開放報到' })).toHaveCount(0);
  await openAdmin(page, 'roster');
  await page.getByLabel('姓名', { exact: true }).fill('開放後才加的人');
  await page.getByRole('button', { name: '新增', exact: true }).click();
  await expect(rowsOnPage(page)).toHaveCount(2);

  await page.getByRole('button', { name: '← 回活動列表' }).click();
  await expect(page.getByText('明年的尾牙')).toBeVisible();
  await expect(page.getByText('改名後的尾牙')).toBeVisible();
});

test('驗證碼和備註對應到同一欄：說明原因、不能上傳，什麼都沒送出（AC-CHK-04）', async ({ page }) => {
  await loginAndCreateOrg(page);
  await createEvent(page, '欄位重複對應');
  const uploads: string[] = [];
  page.on('request', (r) => { if (/\/imports/.test(r.url())) uploads.push(r.url()); });
  await choose(page, csvFile('名單.csv', [['姓名', '驗證碼', '備註'], ['王小明', 'TREE88', '坐輪椅']]));
  const upload = page.getByRole('button', { name: '上傳並預覽' });
  await openAdmin(page, 'roster');
  await expect(upload).toBeEnabled();
  // 一欄只能選一個意思：把驗證碼那一欄當成備註，等於兩個對到同一欄
  await page.getByLabel('B 欄是什麼').selectOption({ label: '備註' });
  await expect(page.getByTestId('verify-conflict')).toContainText('B 欄的標題是驗證碼或密碼，不能當成「備註」');
  await expect(page.getByTestId('roster-import')).not.toContainText('TREE88');
  expect(await page.getByTestId('roster-import').locator('input').evaluateAll((els) => els.map((x) => (x as HTMLInputElement).value))).not.toContain('TREE88');
  await expect(upload).toBeDisabled();
  expect(uploads).toEqual([]);
  await page.getByLabel('B 欄是什麼').selectOption({ label: '驗證碼' });
  await page.getByLabel('C 欄是什麼').selectOption({ label: '備註' });
  await expect(page.getByTestId('verify-conflict')).toHaveCount(0);
  await upload.click();
  await expect(page.getByTestId('preview-added')).toHaveText('1');
});
