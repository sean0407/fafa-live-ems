import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { createEvent, expectMobileLayoutOk, loginAndCreateOrg, worstTextContrast, openAdmin } from './helpers';

// T02e：後台自己的外觀四選一（存在這台裝置）；「?」說明（盤點 #10）。
// 設 SHOTS=資料夾 會把截圖存下來，存完要逐張看過。

const THEMES = ['roundtable', 'newspaper', 'broadcast', 'ticket'] as const;
type Theme = (typeof THEMES)[number];
/** 後台（admin）的底色 */
const BG: Record<Theme, string> = { roundtable: 'rgb(255, 255, 255)', newspaper: 'rgb(242, 237, 225)', broadcast: 'rgb(244, 245, 247)', ticket: 'rgb(243, 236, 217)' };
/** 活動主題是圓桌時，舞台預覽的底色 */
const EVENT_GROUND = 'rgb(249, 185, 198)';

async function shot(page: Page, name: string) {
  if (!process.env.SHOTS) return;
  mkdirSync(process.env.SHOTS, { recursive: true });
  writeFileSync(`${process.env.SHOTS}/${name}.png`, await page.screenshot());
}

test('後台外觀：四選一存在這台裝置、重新整理還在；活動的預覽維持活動自己的主題；字都看得清楚；「?」說明點、移、鍵盤都能開', async ({ page }) => {
  test.setTimeout(150_000);
  await loginAndCreateOrg(page);
  // 沒選過：圓桌
  const html = page.locator('html');
  await expect(html).toHaveAttribute('data-mode', 'admin');
  await expect(html).toHaveAttribute('data-theme', 'roundtable');
  await createEvent(page, '後台外觀測試年終尾牙暨同仁家屬聯歡晚會');
  await page.getByRole('button', { name: '← 回活動列表' }).click();

  for (const theme of THEMES) {
    await page.getByTestId('admin-theme').selectOption(theme);
    await expect(html).toHaveAttribute('data-theme', theme);
    expect(await page.evaluate(() => localStorage.getItem('fafa.admin.theme'))).toBe(theme);
    // 重新整理還是這個外觀（第一個畫面就是，不會先閃預設的）
    await page.reload();
    await expect(html).toHaveAttribute('data-theme', theme);
    await expect(page.locator('body')).toHaveCSS('background-color', BG[theme]);
    await expect(page.getByTestId('admin-theme')).toHaveValue(theme);
    // 頂列在活動列表
    // 外觀選單是可以點的大小（觸控 44px）
    expect((await page.getByTestId('admin-theme').boundingBox())!.height).toBeGreaterThanOrEqual(44);
    const worst = await worstTextContrast(page.getByTestId('admin-top'));
    expect(worst.ratio, `${theme} 頂列：${JSON.stringify(worst)}`).toBeGreaterThanOrEqual(4.5);
    // 活動頁：主視覺預覽還是活動自己的主題（圓桌），不被後台外觀蓋掉
    await page.getByRole('button', { name: /^管理：(?!尾牙test$)/ }).first().click();
    const stage = page.getByTestId('preview-stage');
    await openAdmin(page, 'look');
    await expect(stage).toHaveAttribute('data-theme', 'roundtable');
    await expect(stage).toHaveCSS('background-color', EVENT_GROUND);
    await expect(page.getByTestId('preview-phone')).toHaveAttribute('data-theme', 'roundtable');
    // 審查回歸：後台外觀的圓角規則不滲進活動的預覽（圓桌的手機預覽一律 22px，跟真的參加者頁一樣）
    expect(await page.getByTestId('preview-phone').evaluate((el) => getComputedStyle(el).getPropertyValue('--radius').trim()), theme).toBe('22px');
    for (const width of [320, 375]) {
      await page.setViewportSize({ width, height: 720 });
      await expectMobileLayoutOk(page);
      await page.evaluate(() => scrollTo(0, 0));
      await shot(page, `e-admin-${theme}-${width}`);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await shot(page, `e-admin-${theme}-1280`);
    // 重新整理會留在這場活動，所以回到活動列表
    await page.goto('/app/');
  }

  // 「?」說明：點一下開、再點一下關；Esc 關；滑鼠移上去開；320 寬也不超出畫面右邊
  await page.setViewportSize({ width: 320, height: 720 });
  const help = page.getByRole('button', { name: '外觀說明' });
  await help.click();
  const tip = page.locator('.help').filter({ has: page.getByRole('button', { name: '外觀說明' }) }).getByTestId('help-tip');
  await expect(tip).toBeVisible();
  await expect(help).toHaveAttribute('aria-expanded', 'true');
  const box = (await tip.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(320);
  await shot(page, 'e-help-320');
  // 再點一下關
  await help.click();
  await expect(tip).toBeHidden();
  await help.click();
  await expect(tip).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(tip).toBeHidden();
  // 點別的地方也會收起來
  await help.click();
  await expect(tip).toBeVisible();
  await page.mouse.click(300, 650);
  await expect(tip).toBeHidden();
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.mouse.move(0, 0);
  await help.hover();
  await expect(tip).toBeVisible();
  await page.mouse.move(0, 400);
  await expect(tip).toBeHidden();
  // 鍵盤移到「?」上也會開
  await help.evaluate((el) => (el as HTMLElement).blur());
  await help.focus();
  await expect(tip).toBeVisible();
});
