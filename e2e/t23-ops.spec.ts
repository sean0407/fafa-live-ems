import { expect, test } from '@playwright/test';
import { addAttendee, createEvent, dbAdmin, expectMobileLayoutOk, loginAndCreateOrg, openAdmin } from './helpers';

// T23：平台的「今日活動」與錯誤紀錄（AC-OPS-04）；名單搜尋的字不放網址（存取紀錄裡不留姓名）。

test('今日活動：今天的活動列出連線與近 24 小時錯誤數，下面列最近的錯誤（AC-OPS-04）', async ({ page }) => {
  const email = await loginAndCreateOrg(page);
  const name = `今日活動 ${Date.now()}`;
  await createEvent(page, name);
  const [ev] = await dbAdmin('select e.id, u.id as user_id from events e join org_members m on m.org_id = e.org_id join auth.users u on u.id = m.user_id where e.name = $1 and u.email = $2', [name, email]) as { id: string; user_id: string }[];
  // 整套測試會留下很多今天的活動（清單上限 200 場，進行中的排前面）：這場設成進行中
  await dbAdmin("update events set event_date = (now() at time zone 'Asia/Taipei')::date, status = 'live' where id = $1", [ev!.id]);
  await dbAdmin("insert into error_events (source, path, name, code, message, event_id) values ('api', '/api/events/:id/checkin', 'DatabaseError', '57014', 'canceling statement due to statement timeout', $1)", [ev!.id]);
  await dbAdmin('insert into platform_admins (user_id) values ($1) on conflict do nothing', [ev!.user_id]);
  await page.goto('/app/platform');
  const row = page.getByTestId('platform-today').getByTestId('today-event').filter({ hasText: name });
  await expect(row.getByTestId('today-errors')).toContainText('近 24 小時錯誤 1 筆');
  await expect(row.getByTestId('today-connections')).toContainText('連線：參加者 0 人');
  await page.getByTestId('platform-errors').locator('summary').click();
  await expect(page.getByTestId('platform-errors')).toContainText('/api/events/:id/checkin');
  for (const width of [320, 375]) {
    await page.setViewportSize({ width, height: 640 });
    await expectMobileLayoutOk(page);
  }
});

test('名單搜尋：搜尋的字放在請求內容，網址上沒有姓名', async ({ page }) => {
  await loginAndCreateOrg(page);
  await createEvent(page, `搜尋 ${Date.now()}`);
  await addAttendee(page, { name: '王小明', employeeNo: 'E001' });
  await addAttendee(page, { name: '林小美', employeeNo: 'E002' });
  const urls: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/api/')) urls.push(decodeURIComponent(r.url())); });
  await openAdmin(page, 'roster');
  await page.getByLabel('搜尋姓名或員工編號').fill('小美');
  await page.getByRole('button', { name: '搜尋', exact: true }).click();
  await expect(page.getByTestId('attendee-row')).toHaveCount(1);
  await expect(page.getByTestId('attendee-row')).toContainText('林小美');
  expect(urls.some((u) => u.includes('小美'))).toBe(false);
});
