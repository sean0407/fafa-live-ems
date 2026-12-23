import { expect, test } from '@playwright/test';
import { addAttendee, createEvent, dbAdmin, expectMobileLayoutOk, loginAndCreateOrg, openAdmin } from './helpers';

// T19：資料保存與刪除、支援模式（AC-PLT-06、07、08）。到期自動刪除的每種情況由 API 測試（apps/api/test/retention.test.ts）負責；
// 這裡測主辦看到的畫面：保存期限、試用刪除提醒、兩步確認的提早刪除、支援模式開關、刪除紀錄下載。

const LONG = '歐陽國際整合行銷活動策劃股份有限公司二〇二七年度全體同仁尾牙暨績優表揚晚會';

test('保存期限與提早刪除：先列出會刪什麼，再打活動名稱確認；刪完名單清空、活動只能看（AC-PLT-06）', async ({ page }) => {
  test.setTimeout(120_000);
  await loginAndCreateOrg(page);
  await createEvent(page, LONG);
  const [ev] = await dbAdmin('select id from events where name = $1 order by created_at desc limit 1', [LONG]) as { id: string }[];
  await dbAdmin("update events set activated_at = now(), attendee_limit = 300, usable_until = now() + interval '30 days', event_date = '2027-01-22' where id = $1", [ev!.id]);
  await page.goto('/app/');
  await page.getByRole('listitem').filter({ hasText: LONG }).getByRole('button', { name: '管理' }).click();
  await addAttendee(page, { name: '王小明', employeeNo: 'E001' });

  const panel = page.getByTestId('data-panel');
  await openAdmin(page, 'settings');
  await expect(panel).toContainText('保存到 2027/4/22');
  await expect(panel).toContainText('中獎清冊（報稅用）的姓名保存到 2028/3/31');
  await panel.getByTestId('delete-start').click();
  await expect(panel.getByTestId('delete-confirm')).toContainText('中獎清冊上的姓名');
  for (const width of [320, 375]) {
    await page.setViewportSize({ width, height: 640 });
    await panel.getByTestId('delete-confirm').scrollIntoViewIfNeeded();
    await expectMobileLayoutOk(page);
  }
  await panel.getByRole('button', { name: '我了解，下一步' }).click();
  await expect(panel.getByTestId('delete-go')).toBeDisabled();
  await panel.getByTestId('delete-name').fill('歐陽國際');
  await expect(panel.getByTestId('delete-go')).toBeDisabled();
  await panel.getByTestId('delete-name').fill(LONG);
  for (const width of [320, 375]) {
    await page.setViewportSize({ width, height: 640 });
    await panel.getByTestId('delete-go').scrollIntoViewIfNeeded();
    await expectMobileLayoutOk(page);
  }
  await panel.getByTestId('delete-go').click();
  await expect(panel.getByTestId('purged')).toBeVisible();
  await expect(page.getByTestId('readonly-banner')).toBeVisible();
  expect(await dbAdmin('select 1 from attendees where event_id = $1', [ev!.id])).toHaveLength(0);

  // 刪除紀錄 CSV
  await page.goto('/app/');
  await page.getByRole('button', { name: '操作紀錄' }).click();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('deletions-export').click()]);
  expect(download.suggestedFilename()).toBe('刪除紀錄.csv');
});

test('試用活動：到期前 7 天列表與活動頁都提醒；提早刪除整場消失', async ({ page }) => {
  await loginAndCreateOrg(page);
  const name = `試用 ${Date.now()}`;
  await createEvent(page, name);
  const [ev] = await dbAdmin('select id from events where name = $1', [name]) as { id: string }[];
  await dbAdmin("update events set created_at = now() - interval '25 days' where id = $1", [ev!.id]);
  await page.goto('/app/');
  await expect(page.getByRole('listitem').filter({ hasText: name }).getByTestId('trial-delete-soon')).toBeVisible();
  await page.getByRole('listitem').filter({ hasText: name }).getByRole('button', { name: '管理' }).click();
  // 一打開就提醒，不用自己找到「活動設定」
  await expect(page.getByTestId('event-trial-soon')).toBeVisible();
  const panel = page.getByTestId('data-panel');
  await openAdmin(page, 'settings');
  await expect(panel.getByTestId('trial-delete')).toHaveClass(/warn/);
  await panel.getByTestId('delete-start').click();
  await expect(panel).toContainText('整場刪除');
  await panel.getByRole('button', { name: '我了解，下一步' }).click();
  await panel.getByTestId('delete-name').fill(name);
  await panel.getByTestId('delete-go').click();
  await expect(page.getByTestId('data-panel')).toHaveCount(0);
  await expect.poll(async () => (await dbAdmin('select 1 from events where id = $1', [ev!.id])).length).toBe(0);
  await page.reload();
  await expect(page.getByRole('button', { name: '操作紀錄' })).toBeVisible();
  await expect(page.getByRole('listitem').filter({ hasText: name })).toHaveCount(0);
});

test('支援模式：開啟 24 小時、提早關閉，操作紀錄看得到（AC-PLT-07、08）', async ({ page }) => {
  await loginAndCreateOrg(page);
  const name = `支援 ${Date.now()}`;
  await createEvent(page, name);
  const support = page.getByTestId('support-panel');
  await openAdmin(page, 'settings');
  await support.getByTestId('support-open').click();
  await expect(support.getByTestId('support-on')).toBeVisible();
  await expectMobileLayoutOk(page);
  await support.getByRole('button', { name: '現在關閉' }).click();
  await expect(support.getByTestId('support-open')).toBeVisible();
  await page.goto('/app/');
  await page.getByRole('button', { name: '操作紀錄' }).click();
  await expect(page.getByTestId('audit-row').filter({ hasText: '開啟支援模式' })).toBeVisible();
  await expect(page.getByTestId('audit-row').filter({ hasText: '關閉支援模式' })).toBeVisible();
});

test('平台看名單：主辦授權到期，已經打開的名單自己收掉（審查回歸）', async ({ page }) => {
  const email = await loginAndCreateOrg(page);
  const name = `平台支援 ${Date.now()}`;
  await createEvent(page, name);
  await addAttendee(page, { name: '林小美' });
  const [ev] = await dbAdmin('select e.id, e.org_id, u.id as user_id from events e join org_members m on m.org_id = e.org_id join auth.users u on u.id = m.user_id where e.name = $1 and u.email = $2', [name, email]) as { id: string; org_id: string; user_id: string }[];
  await dbAdmin('insert into platform_admins (user_id) values ($1) on conflict do nothing', [ev!.user_id]);
  await dbAdmin("insert into support_grants (org_id, event_id, opened_by, expires_at) values ($1, $2, $3, now() + interval '6 seconds')", [ev!.org_id, ev!.id, ev!.user_id]);
  await page.goto('/app/platform');
  const row = page.getByTestId('platform-events').getByRole('listitem').filter({ hasText: name });
  await row.getByTestId('support-view').click();
  await expect(row.getByTestId('support-data')).toContainText('林小美');
  await expect(row.getByTestId('support-data')).toHaveCount(0, { timeout: 15_000 });
});
