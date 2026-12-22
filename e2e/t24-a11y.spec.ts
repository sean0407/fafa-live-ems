import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { addAttendee, createEvent, dbAdmin, loginAndCreateOrg, takeControl } from './helpers';

// T24：全站自動無障礙檢查（AC-UXD-05，axe，WCAG 2.1 A／AA）。
// 色彩對比（color-contrast）先不檢查：暫定主題的主色按鈕對比不足是已知問題，等 T02 視覺定案一起量（AC-UXD-03）。

/** 色彩對比的問題只記下來（T02 視覺定案時一起修），不讓測試失敗 */
const contrast: string[] = [];

async function axe(page: Page, where: string): Promise<string[]> {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  for (const v of r.violations.filter((x) => x.id === "color-contrast")) contrast.push(`${where}：${v.nodes.length} 處 ${v.nodes.slice(0, 4).map((n) => `${n.target.join(" ")} ${(n.any[0]?.data as { contrastRatio?: number } | undefined)?.contrastRatio ?? ""}`).join("、")}`);
  return r.violations.filter((v) => v.id !== 'color-contrast')
    .map((v) => `${where}｜${v.id}（${v.impact}）：${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join('、')}`);
}

test('全站無障礙檢查：登入、後台、平台、參加者、控台、舞台、報到站（AC-UXD-05）', async ({ browser }) => {
  test.setTimeout(180_000);
  const found: string[] = [];
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  for (const path of ['/', '/guide', '/terms', '/privacy', '/data-processing']) {
    await page.goto(path);
    found.push(...await axe(page, `官網 ${path}`));
  }
  // 官網的顏色已經定案，對比也要過
  expect(contrast, '官網的色彩對比').toEqual([]);
  await page.goto('/app/');
  await expect(page.getByLabel('Email')).toBeVisible();
  found.push(...await axe(page, '登入'));

  const email = await loginAndCreateOrg(page);
  found.push(...await axe(page, '活動清單'));
  const name = `無障礙 ${Date.now()}`;
  await createEvent(page, name);
  await addAttendee(page, { name: '王小明', employeeNo: 'A001' });
  found.push(...await axe(page, '活動頁'));
  const link = await page.getByTestId('personal-link').first().evaluate((e) => (e as HTMLAnchorElement).href);

  await page.getByLabel('站別名稱').fill('入口');
  await page.getByRole('button', { name: '建立連結' }).click();
  const stationUrl = await page.getByTestId('new-link-url').inputValue();
  const pin = (await page.getByTestId('new-link-pin').textContent())!;

  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  const [consolePage] = await Promise.all([ctx.waitForEvent('page'), page.getByRole('button', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  found.push(...await axe(consolePage, '控台'));
  const [stagePage] = await Promise.all([ctx.waitForEvent('page'), consolePage.getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  found.push(...await axe(stagePage, '舞台'));

  const phoneCtx = await browser.newContext({ viewport: { width: 375, height: 700 }, isMobile: true });
  const phone = await phoneCtx.newPage();
  await phone.goto(link);
  await expect(phone.getByTestId('attendee-scene')).toBeVisible();
  found.push(...await axe(phone, '參加者頁'));

  const stationCtx = await browser.newContext({ viewport: { width: 375, height: 720 } });
  const station = await stationCtx.newPage();
  await station.goto(stationUrl);
  found.push(...await axe(station, '報到站登入'));
  await station.getByLabel('這台裝置的名稱').fill('一號機');
  await station.getByLabel('PIN（6 位數字）').fill(pin);
  await station.getByRole('button', { name: '進入報到站' }).click();
  await expect(station.getByTestId('station-header')).toBeVisible();
  found.push(...await axe(station, '報到站'));

  const [u] = await dbAdmin('select id from auth.users where email = $1', [email]) as { id: string }[];
  await dbAdmin('insert into platform_admins (user_id) values ($1) on conflict do nothing', [u!.id]);
  await page.goto('/app/platform');
  await expect(page.getByTestId('platform-today')).toBeVisible();
  found.push(...await axe(page, '平台'));

  console.log(found.length ? found.join('\n') : '沒有無障礙問題（色彩對比除外）');
  console.log(`色彩對比待 T02 處理：${contrast.join('；') || '沒有'}`);
  expect(found).toEqual([]);
  for (const c of [ctx, phoneCtx, stationCtx]) await c.close();
});
