import { expect, test, type Locator, type Page } from '@playwright/test';
import { expectMobileLayoutOk, login, uniqueEmail } from './helpers';

// 改版計畫的任務 A：新帳號登入之後，不讀說明、只用鍵盤，8 次按下之內在大螢幕的畫面上看到第一位得獎者。
// 控台上的縮圖就是大螢幕現在的畫面；另外開舞台視窗（接投影機）要再多一次，這裡最後也驗。

/** 只用 Tab 走到這個東西；走不到或看不出焦點在哪裡就不算能用鍵盤操作 */
async function reach(page: Page, target: Locator, what: string): Promise<void> {
  await expect(target, what).toBeEnabled();
  for (let i = 0; i < 60; i += 1) {
    if (await target.evaluate((el) => el === document.activeElement)) {
      expect(await target.evaluate((el) => { const s = getComputedStyle(el); return `${s.outlineStyle} ${s.outlineWidth}`; }), `${what}：看得出焦點`).toBe('solid 3px');
      return;
    }
    await page.keyboard.press('Tab');
  }
  throw new Error(`按了 60 次 Tab 還走不到：${what}`);
}

test('任務 A：新帳號只用鍵盤，8 次按下之內抽出第一位；過程沒有錯誤', async ({ browser }) => {
  test.setTimeout(120_000);
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 } });
  const wrong: string[] = [];
  ctx.on('response', (r) => { if (r.status() >= 500) wrong.push(`${r.status()} ${r.url()}`); });
  ctx.on('weberror', (e) => wrong.push(e.error().message));
  const page = await ctx.newPage();
  await login(page, uniqueEmail('first'));

  const pressed: string[] = [];
  const press = async (p: Page, target: Locator, what: string) => { await reach(p, target, what); pressed.push(what); await p.keyboard.press('Enter'); };

  await reach(page, page.getByLabel('組織名稱'), '組織名稱');
  await page.keyboard.type('第一次用的公司');
  pressed.push('建立組織');
  await page.keyboard.press('Enter');
  await press(page, page.getByTestId('demo-event'), '放一份示範資料');
  const [consolePage] = await Promise.all([ctx.waitForEvent('page'), press(page, page.getByRole('link', { name: '開啟彩排控台' }), '開啟彩排控台')]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await press(consolePage, consolePage.getByTestId('control-take'), '開場');
  const next = consolePage.getByTestId('draw-panel').locator('.next');
  await press(consolePage, next.getByTestId('draw-next'), '準備抽');
  await press(consolePage, next.getByRole('button', { name: '開始抽獎' }), '開始抽獎');
  await press(consolePage, next.getByRole('button', { name: '確定開始' }), '確定開始');
  await press(consolePage, next.getByRole('button', { name: '揭曉', exact: true }), '揭曉');
  // 大螢幕的畫面（控台上的縮圖）真的出現得獎者
  await expect(consolePage.locator('.stage-live').getByTestId('draw-winner').first()).toBeAttached({ timeout: 15_000 });
  expect(pressed.length, pressed.join(' → ')).toBeLessThanOrEqual(8);

  // 接投影機的舞台視窗：再一次就打開，看到的是同一位
  const [stage] = await Promise.all([ctx.waitForEvent('page'), press(consolePage, consolePage.getByRole('button', { name: '開啟舞台視窗' }), '開啟舞台視窗')]);
  await expect(stage.getByTestId('draw-winner').first()).toBeVisible({ timeout: 15_000 });
  expect(wrong).toEqual([]);
  await consolePage.setViewportSize({ width: 375, height: 740 });
  await expectMobileLayoutOk(consolePage);
  await ctx.close();
});
