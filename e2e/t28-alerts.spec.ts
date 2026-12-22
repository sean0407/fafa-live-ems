import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { dbAdmin, expectMobileLayoutOk, loginAndCreateOrg } from './helpers';

// 平台後台的「系統通知」。這裡的伺服器沒有設定通知網址：不會真的送出任何東西；設定好的樣子用假的回應看。

async function openAsPlatformAdmin(page: Page) {
  const email = await loginAndCreateOrg(page);
  await dbAdmin('insert into platform_admins (user_id) select id from auth.users where email = $1 on conflict do nothing', [email]);
}

/** 320 與 375：不能橫向捲動、按鈕手指點得到。設 SHOTS=資料夾 會存圖 */
async function checkPhone(page: Page, name: string) {
  for (const width of [320, 375]) {
    await page.setViewportSize({ width, height: 640 });
    await expectMobileLayoutOk(page);
    const card = page.getByTestId('platform-alerts');
    const box = (await card.getByRole('button', { name: '送一則測試' }).boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(44);
    if (process.env.SHOTS) {
      mkdirSync(process.env.SHOTS, { recursive: true });
      await card.screenshot({ path: `${process.env.SHOTS}/alerts-${width}-${name}.png` });
    }
  }
}

test('平台後台「系統通知」：沒設定時說清楚，也不能送測試', async ({ page }) => {
  await openAsPlatformAdmin(page);
  await page.goto('/app/platform');
  const card = page.getByTestId('platform-alerts');
  await expect(card).toContainText('還沒設定通知');
  await expect(card.getByRole('button', { name: '送一則測試' })).toBeDisabled();
  await checkPhone(page, 'none');
});

test('平台後台「系統通知」：設定好的樣子、送測試、送太多次與送失敗的說明', async ({ page }) => {
  await openAsPlatformAdmin(page);
  let last: unknown = { at: Date.parse('2027-01-22T12:03:00Z'), kind: 'alert', result: 'timeout' };
  let answer: { status: number; json: unknown } = { status: 200, json: { result: 'ok' } };
  await page.route('**/api/platform/alerts', (route) => route.fulfill({ json: { setup: 'ready', service: 'Google Chat', reachable: true, last, checkedAt: Date.parse('2027-01-22T12:04:00Z') } }));
  await page.route('**/api/platform/alerts/test', (route) => {
    if (answer.status === 200) last = { at: Date.parse('2027-01-22T12:05:00Z'), kind: 'test', ...(answer.json as object) };
    return route.fulfill(answer);
  });
  await page.goto('/app/platform');
  const card = page.getByTestId('platform-alerts');
  await expect(card).toContainText('已設定，系統出狀況時會送到 Google Chat');
  await expect(card.getByTestId('alerts-last')).toContainText('1/22 20:03（系統狀況），對方太久沒有回應，不確定有沒有送到');
  await checkPhone(page, 'ready');
  const button = card.getByRole('button', { name: '送一則測試' });
  await button.click();
  await expect(card.getByRole('status')).toContainText('測試已送出');
  await expect(card.getByTestId('alerts-last')).toContainText('20:05（測試），成功');
  answer = { status: 200, json: { result: 'refused' } };
  await button.click();
  await expect(card.getByRole('alert')).toContainText('網址可能已經失效');
  await checkPhone(page, 'failed');
  answer = { status: 429, json: { error: '測試通知送得太頻繁了，請過 10 分鐘再試。', code: 'rate_limited' } };
  await button.click();
  await expect(card.getByRole('alert')).toContainText('太頻繁');
  await expect(card.getByRole('status')).toHaveCount(0);
});
