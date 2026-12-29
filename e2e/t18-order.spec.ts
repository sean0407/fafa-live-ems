import { expect, test, type Page } from '@playwright/test';
import { createEvent, dayAfterEvent, dbAdmin, expectMobileLayoutOk, login, loginAndCreateOrg, takeControl, uniqueEmail, openAdmin } from './helpers';

// T18：試用 → 選級距與加購下單 → 回報匯款末五碼 → 平台後台確認收款 → 開通（AC-PLT-03、04、12、14）。
// 金額的每種組合、期限到期轉唯讀由 API 測試（apps/api/test/orders.test.ts）負責；這裡測主辦與平台管理員看到的畫面。

const LONG_ORG = '歐陽國際整合行銷活動策劃股份有限公司台北分公司第二事業部';

/** 畫面上的使用期限：活動日（或改期後的日期）後 7 天的最後一分鐘 */
const until = (n: number) => `${dayAfterEvent(n + 7).split('-').map(Number).join('/')} 23:59`;
const MOVED = 42;

/** 重新整理後回到活動列表，再打開這場活動 */
async function reopen(page: Page, name: string): Promise<void> {
  await page.goto('/app/');
  await page.getByRole('listitem').filter({ hasText: name }).getByRole('button', { name: '管理' }).click();
  await expect(page.getByRole('heading', { name })).toBeVisible();
}

async function openStage(page: Page): Promise<Page> {
  const ctx = page.context();
  const [consolePage] = await Promise.all([ctx.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const [stage] = await Promise.all([ctx.waitForEvent('page'), consolePage.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  await consolePage.close();
  return stage;
}

test('下單到開通：沒開放的級距請洽詢 → 下單看到匯款資訊 → 回報末五碼 → 平台確認收款 → 試用字樣消失（AC-PLT-04、12、14）', async ({ page, browser }) => {
  test.setTimeout(150_000);
  // 平台只開放 100 與 300 人兩個級距（開的時候要有驗證依據）
  await dbAdmin("update price_tiers set open = (key in ('t100', 't300')), report = case when key in ('t100', 't300') then 'e2e 壓測' end, rehearsal_date = case when key in ('t100', 't300') then date '2026-12-01' end");

  await loginAndCreateOrg(page);
  const name = `下單 ${Date.now()}`;
  await createEvent(page, name);
  const ev = (await dbAdmin('select id, org_id from events where name = $1', [name]))[0] as { id: string; org_id: string };
  await dbAdmin('update orgs set name = $2 where id = $1', [ev.org_id, LONG_ORG]);
  await expect(page.getByTestId('trial-tag')).toBeVisible();

  const panel = page.getByTestId('order-panel');
  await openAdmin(page, 'settings');
  await expect(panel).toContainText('這場活動是試用');
  // 沒開放的級距不能選；超過 300 人寫客製洽談，不顯示價格
  await expect(panel.getByRole('radio', { name: /301 ～ 500 人/ })).toBeDisabled();
  await expect(panel.getByText('301 ～ 500 人｜客製洽談')).toBeVisible();
  await expect(panel.getByTestId('order-submit')).toBeDisabled();
  await panel.getByRole('radio', { name: /101 ～ 300 人/ }).check();
  await panel.getByRole('checkbox', { name: /代客設定/ }).check();
  await expect(panel.getByTestId('order-tentative')).toContainText('暫定價格');
  // 試算：現在在早鳥期間內（2027-03-31 前），場次費 8 折、加購不打折
  const early = Date.now() < Date.parse('2027-04-01T00:00:00+08:00');
  await expect(panel.getByTestId('order-preview')).toContainText(early ? '合計 NT$66,200（含稅）' : '合計 NT$79,000（含稅）');

  // 手機寬度：選級距的畫面。單選與勾選的框和文字在同一行開頭（審查回歸：375 寬度時框和文字被拆成兩行）
  for (const width of [320, 375]) {
    await page.setViewportSize({ width, height: 640 });
    await expectMobileLayoutOk(page);
    await openAdmin(page, 'settings');
    for (const choice of await panel.locator('[data-testid="tier-choice"], [data-testid="addon-choice"]').all()) {
      const box = (await choice.locator('input').boundingBox())!;
      const text = (await choice.locator('span').boundingBox())!;
      expect(text.x, await choice.textContent() ?? '').toBeGreaterThan(box.x + box.width - 1);
      expect(Math.abs(text.y - box.y), await choice.textContent() ?? '').toBeLessThan(box.height);
    }
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  await openAdmin(page, 'settings');
  await panel.getByTestId('order-submit').click();
  await expect(panel.getByTestId('order-total')).toHaveText(early ? '合計 NT$66,200（含稅）' : '合計 NT$79,000（含稅）');
  // 收款帳戶還是範例：只說先不要匯款，不出現「請匯款」（審查回歸：互相矛盾的匯款指示）（U7）
  await expect(panel.getByTestId('transfer-placeholder')).toContainText('請先不要匯款');
  await expect(panel).not.toContainText('請匯款');
  await panel.getByTestId('order-last5').fill('12345');
  await panel.getByRole('button', { name: '回報匯款' }).click();
  await expect(panel.getByTestId('order-reported')).toContainText('末五碼 12345');
  // 已回報匯款：不再顯示匯款資訊，也不能自己取消（審查回歸）
  await expect(panel.getByTestId('transfer-info')).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '取消這張訂單…' })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '更正末五碼' })).toBeVisible();
  for (const width of [320, 375]) {
    await page.setViewportSize({ width, height: 640 });
    await expectMobileLayoutOk(page);
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  // 平台管理員（只能直接在資料庫加）
  const staffEmail = uniqueEmail('platform');
  const staffCtx = await browser.newContext();
  const staff = await staffCtx.newPage();
  await login(staff, staffEmail);
  const [u] = await dbAdmin('select id from auth.users where email = $1', [staffEmail]) as { id: string }[];
  await dbAdmin('insert into platform_admins (user_id, note) values ($1, $2)', [u!.id, 'e2e']);
  await staff.reload();
  await staff.getByTestId('platform-link').click();
  await expect(staff.getByRole('heading', { name: '平台後台' })).toBeVisible();
  const todo = staff.getByTestId('platform-todo');
  const item = todo.getByRole('listitem', { name: `${LONG_ORG} ${name} 的訂單` });
  await expect(item).toContainText('已回報末五碼，末五碼 12345');
  // 清單沒有參加者個資：只有人數
  await expect(staff.getByTestId('platform-events')).toContainText('名單 0 人');
  for (const width of [320, 375]) {
    await staff.setViewportSize({ width, height: 640 });
    await expectMobileLayoutOk(staff);
  }
  await staff.setViewportSize({ width: 1280, height: 800 });
  // 取消訂單也要再按一次，焦點在「先不要」，並提醒主辦已回報匯款（審查回歸）
  await item.getByRole('button', { name: '取消訂單…' }).click();
  await expect(item.getByRole('alertdialog', { name: '確認取消訂單' })).toContainText('主辦已回報匯款（末五碼 12345）');
  await expect(item.getByRole('button', { name: '先不要' })).toBeFocused();
  await item.getByRole('button', { name: '先不要' }).click();
  // 確認收款要再按一次，焦點在「先不要」
  await item.getByRole('button', { name: '確認收款…' }).click();
  await expect(item.getByRole('button', { name: '先不要' })).toBeFocused();
  await item.getByRole('button', { name: '確定已收款並開通' }).click();
  await expect(staff.getByRole('status')).toContainText(`「${name}」已開通`);

  // 開放 500 人級距：要填驗證依據，開了之後價格表與下單頁同時出現
  const t500 = staff.getByTestId('platform-tiers').getByRole('listitem', { name: '301 ～ 500 人' });
  await t500.getByLabel('壓測報告（名稱或連結）').fill('T21 壓測報告（3,000 人）');
  await t500.getByLabel('實機彩排日期（已經做過的）').fill('2026-12-08');
  await t500.getByRole('button', { name: '開放這個級距' }).click();
  await expect(t500).toContainText('已開放');
  await expect(t500).toContainText('依據：T21 壓測報告（3,000 人）・實機彩排 2026-12-08');
  const pricing = await (await page.request.get('/api/pricing')).json() as { tiers: { key: string; open: boolean }[] };
  expect(pricing.tiers.filter((t) => t.open).map((t) => t.key)).toEqual(['t100', 't300', 't500']);
  await staffCtx.close();

  // 主辦：已開通、上限 300、可用期限；試用字樣消失（後台與舞台）
  await reopen(page, name);
  await openAdmin(page, 'settings');
  await expect(page.getByTestId('order-activated')).toContainText('101 ～ 300 人，名單上限 300 人');
  await expect(page.getByTestId('order-until')).toContainText(`可以使用到 ${until(0)}（台北時間）`);
  await expect(page.getByTestId('trial-tag')).toHaveCount(0);
  await openAdmin(page, 'roster');
  await expect(page.getByTestId('usage')).toContainText('上限 300 人');

  // 開通後免費改期一次：先說清楚只有一次與新的期限，確定才改；改完不能再改
  await openAdmin(page, 'settings');
  await page.getByRole('button', { name: '修改活動' }).click();
  const form = page.getByRole('form', { name: '修改活動' });
  await expect(form).toContainText('可以免費往後改期一次');
  await form.getByLabel('修改活動的日期').fill(dayAfterEvent(MOVED));
  await form.getByRole('button', { name: '儲存', exact: true }).click();
  const ask = form.getByRole('alertdialog', { name: '確認改期' });
  await expect(ask).toContainText(`改期只有一次。改到 ${dayAfterEvent(MOVED)} 之後，可以使用到 ${until(MOVED)}（台北時間）`);
  await expect(ask.getByRole('button', { name: '先不要' })).toBeFocused();
  for (const width of [320, 375]) {
    await page.setViewportSize({ width, height: 640 });
    await expectMobileLayoutOk(page);
  }
  await openAdmin(page, 'settings');
  if (process.env.FAFA_SHOT) await form.screenshot({ path: `${process.env.FAFA_SHOT}/t18-reschedule-375.png` });
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.getByTestId('order-until')).toContainText(until(0));
  await ask.getByRole('button', { name: '確定改期' }).click();
  await expect(page.getByText('已改期，使用期限也一起延長了。')).toBeVisible();
  await expect(page.getByTestId('order-until')).toContainText(`可以使用到 ${until(MOVED)}（台北時間）`);
  await page.getByRole('button', { name: '修改活動' }).click();
  await expect(form).toContainText('不能再改期了');
  await form.getByLabel('修改活動的日期').fill('2027-06-30');
  await form.getByRole('button', { name: '儲存', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: '不能再延到使用期限之後' })).toContainText('需要協助請與我們聯絡');
  await form.getByRole('button', { name: '取消' }).click();
  const stage = await openStage(page);
  await expect(stage.getByTestId('stage-panel')).toContainText(name);
  await expect(stage.getByTestId('trial-mark')).toHaveCount(0);
});

test('過了使用期限：活動頁說明只能查看與匯出（AC-PLT-05）', async ({ page }) => {
  await loginAndCreateOrg(page);
  const name = `期限 ${Date.now()}`;
  await createEvent(page, name);
  const ev = (await dbAdmin('select id from events where name = $1', [name]))[0] as { id: string };
  // 直接以管理者身分開通，日期設在很久以前，排程用可調的時鐘跑（不會碰到其他測試的活動）
  await dbAdmin("update events set activated_at = now(), attendee_limit = 100, event_date = '2001-05-01', usable_until = app.usable_until('2001-05-01') where id = $1", [ev.id]);
  expect((await dbAdmin("select app.expire_events('2001-05-09T00:00:00+08:00') as n"))[0]!.n).toBeGreaterThanOrEqual(1);
  await reopen(page, name);
  await expect(page.getByTestId('readonly-banner')).toHaveText('這場活動已過使用期限，現在只能查看與匯出。');
  await openAdmin(page, 'settings');
  await expect(page.getByTestId('order-expired')).toHaveText('使用期限到 2001/5/8 23:59（台北時間）。');
  await expect(page.getByRole('button', { name: '修改活動' })).toHaveCount(0);
});
