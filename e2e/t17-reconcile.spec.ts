import { expect, test } from '@playwright/test';
import { addAttendee, createEvent, dbAdmin, expectMobileLayoutOk, loginAndCreateOrg, openAdmin } from './helpers';

// T17：後台的離線紀錄對帳（AC-OFF-06）。偵測六種情況由 API 測試（apps/api/test/control-sync.test.ts）逐一模擬；
// 這裡測主辦看到的畫面：白話說明、保留、作廢前再確認、作廢後的結果、已決定的收在後面，以及手機寬度。

const LONG = '歐陽詹姆士.亞歷山大.王大明小明(外包廠商駐點人員,請洽總務)';

test('對帳：沒有事項時不佔版面 → 有事項時逐筆說明 → 保留不動資料 → 作廢先確認、比較晚新增的那位取消報到 → 已決定的收在後面（AC-OFF-06）', async ({ page }) => {
  test.setTimeout(150_000);
  await loginAndCreateOrg(page);
  const name = `對帳 ${Date.now()}`;
  await createEvent(page, name);
  await addAttendee(page, { name: LONG, table: '1' });
  await addAttendee(page, { name: LONG, table: '2' });
  await addAttendee(page, { name: '林小美', table: '3' });
  const ev = (await dbAdmin('select id, org_id from events where name = $1', [name]))[0] as { id: string; org_id: string };
  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');
  // 沒有對帳事項：區塊不出現
  await expect(page.getByTestId('reconcile-panel')).toHaveAttribute('data-open', '0');
  await expect(page.getByTestId('reconcile-panel')).toBeHidden();

  // 兩位同名的都報到了（模擬一台報到站離線時又現場新增了一次）；另有兩筆別種的事項
  const people = await dbAdmin("select id, name from attendees where event_id = $1 and table_label in ('1', '2') order by created_at, id", [ev.id]) as { id: string }[];
  await dbAdmin(`select app.checkin_record($1, a.id, gen_random_uuid(), 'search', null, false) from attendees a where a.event_id = $1`, [ev.id]);
  await dbAdmin(`insert into reconcile_items (org_id, event_id, kind, key, attendee_id, other_attendee_id) values ($1, $2, 'walkin_dup', 'dup', $3, $4)`,
    [ev.org_id, ev.id, people[0]!.id, people[1]!.id]);
  await dbAdmin(`insert into reconcile_items (org_id, event_id, kind, key, device, seq, detail) values ($1, $2, 'chain_gap', 'gap', $3, 7, '{"reason":"hash","kind":"draw"}')`,
    [ev.org_id, ev.id, `c-${'a'.repeat(40)}`]);
  await dbAdmin(`insert into reconcile_items (org_id, event_id, kind, key, device, seq, detail) values ($1, $2, 'chain_gap', 'gap2', $3, 9, '{"reason":"gap"}')`,
    [ev.org_id, ev.id, `c-${'a'.repeat(40)}`]);

  // 控台的連結（/app/#reconcile:<活動>）：重新開啟後台直接進這場活動、捲到這一區
  await page.goto('about:blank');
  await page.goto(`/app/#reconcile:${ev.id}`);
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');
  const panel = page.getByTestId('reconcile-panel');
  await expect(page.getByTestId('nav-live')).toHaveAttribute('aria-current', 'page');
  await expect(panel).toBeVisible();
  await expect(panel).toBeInViewport();
  await expect(panel.getByTestId('reconcile-summary')).toContainText('還有 3 筆要決定');
  const dup = panel.locator('[data-testid="reconcile-item"][data-kind="walkin_dup"]');
  await expect(dup).toContainText('可能重複的現場新增');
  // 標出比較晚新增、作廢時會取消報到的那一位
  await expect(dup).toContainText(`${LONG}（1） 與 ${LONG}（2）［比較晚新增］`);
  const gaps = panel.locator('[data-testid="reconcile-item"][data-kind="chain_gap"]');
  await expect(gaps.first()).toContainText('控台 …aaaa 的第 7 筆（抽獎）：這一筆的內容和它的檢查碼對不上');
  await expect(gaps.nth(1)).toContainText('第 9 筆：前面少了一筆');

  // 手機寬度：長姓名不能撐破畫面，作廢確認的按鈕要看得到
  for (const width of [320, 375]) {
    await page.setViewportSize({ width, height: 640 });
    await expectMobileLayoutOk(page);
  }
  await dup.getByRole('button', { name: '作廢…' }).click();
  await expect(dup.getByTestId('reconcile-confirm')).toContainText(`「${LONG}」（2）取消報到`);
  // 焦點在「先不要」（不會誤按到作廢）
  await expect(dup.getByRole('button', { name: '先不要' })).toBeFocused();
  for (const width of [320, 375]) {
    await page.setViewportSize({ width, height: 640 });
    await expectMobileLayoutOk(page);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  // 先不要：什麼都沒變
  await dup.getByRole('button', { name: '先不要' }).click();
  await expect(dup.getByTestId('reconcile-confirm')).toHaveCount(0);

  // 保留一筆：資料不動，移到已決定
  await gaps.first().getByRole('button', { name: '保留' }).click();
  await expect(panel.getByTestId('reconcile-summary')).toContainText('還有 2 筆要決定，已決定 1 筆');
  // 作廢重複新增：比較晚新增的那位取消報到，名單資料留著
  await dup.getByRole('button', { name: '作廢…' }).click();
  await dup.getByRole('button', { name: '確定作廢' }).click();
  await expect(panel.getByTestId('reconcile-summary')).toContainText('還有 1 筆要決定，已決定 2 筆');
  expect(await dbAdmin(
    `select a.id = $2 as later, exists (select 1 from app.event_checkins($1) c where c.attendee_id = a.id) as here from attendees a where a.event_id = $1 and a.name = $3 order by a.created_at, a.id`,
    [ev.id, people[1]!.id, LONG])).toEqual([{ later: false, here: true }, { later: true, here: false }]);
  expect(await dbAdmin(`select status, decided_by is not null as who from reconcile_items where event_id = $1 order by key`, [ev.id]))
    .toEqual([{ status: 'voided', who: true }, { status: 'kept', who: true }, { status: 'open', who: false }]);
  // 已決定的收在後面，寫明保留或作廢；決定都留操作紀錄
  const done = panel.getByTestId('reconcile-decided');
  await done.locator('summary').click();
  await expect(done.getByTestId('reconcile-done')).toHaveCount(2);
  await expect(done.locator('[data-status="voided"]')).toContainText('（已取消報到）');
  await expect(done.locator('[data-status="kept"]')).toContainText('保留');
  expect(await dbAdmin(`select count(*)::int as n from audit_log where event_id = $1 and action = 'reconcile.decide'`, [ev.id])).toEqual([{ n: 2 }]);

  // 匯入控台備份檔的入口：不是備份檔的檔案講清楚不收（真的備份檔的入帳由 API 測試）
  const imp = page.getByTestId('control-import');
  await openAdmin(page, 'results');
  await imp.locator('summary').click();
  await imp.getByTestId('control-import-file').setInputFiles({ name: 'notes.json', mimeType: 'application/json', buffer: Buffer.from('{"hello":1}') });
  await expect(imp.getByRole('alert')).toContainText('這不是控台的備份檔');
  for (const width of [320, 375]) {
    await page.setViewportSize({ width, height: 640 });
    await expectMobileLayoutOk(page);
  }
});
