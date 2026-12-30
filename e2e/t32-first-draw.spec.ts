import { expect, test, type Locator, type Page } from '@playwright/test';
import { expectMobileLayoutOk, login, loginAndCreateOrg, openTab, takeControl, uniqueEmail } from './helpers';

// 改版計畫的任務 A：新帳號登入之後，不讀說明、只用鍵盤，9 次按下之內在大螢幕的畫面上看到第一位得獎者。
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

test('任務 A：新帳號只用鍵盤，9 次按下之內抽出第一位；過程沒有錯誤', async ({ browser }) => {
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
  await press(page, page.getByRole('button', { name: '管理：尾牙test' }), '管理尾牙test');
  const [consolePage] = await Promise.all([ctx.waitForEvent('page'), press(page, page.getByTestId('demo-run').getByRole('link', { name: '開啟彩排控台' }), '開啟彩排控台')]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await press(consolePage, consolePage.getByTestId('control-take'), '開場');
  const next = consolePage.getByTestId('draw-panel').locator('.next');
  // 預覽照流程先排歡迎牆；要直接抽獎，點流程裡的獎項
  await press(consolePage, consolePage.getByTestId('flow-row').filter({ hasText: '三獎' }).getByRole('button').first(), '選三獎');
  await press(consolePage, next.getByTestId('draw-next'), '準備抽');
  await press(consolePage, next.getByRole('button', { name: '開始抽獎' }), '開始抽獎');
  await press(consolePage, next.getByRole('button', { name: '確定開始' }), '確定開始');
  await press(consolePage, next.getByRole('button', { name: '揭曉', exact: true }), '揭曉');
  // 大螢幕的畫面（控台上的縮圖）真的出現得獎者
  await expect(consolePage.locator('.stage-live').getByTestId('draw-winner').first()).toBeAttached({ timeout: 15_000 });
  expect(pressed.length, pressed.join(' → ')).toBeLessThanOrEqual(9);

  // 接投影機的舞台視窗：再一次就打開，看到的是同一位
  const [stage] = await Promise.all([ctx.waitForEvent('page'), press(consolePage, consolePage.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }), '開啟舞台視窗')]);
  await expect(stage.getByTestId('draw-winner').first()).toBeVisible({ timeout: 15_000 });
  expect(wrong).toEqual([]);
  await consolePage.setViewportSize({ width: 375, height: 740 });
  await expectMobileLayoutOk(consolePage);
  await ctx.close();
});

test('尾牙test 跑完整場：開場、手機報到、三個獎抽完、三題問答、得獎清冊，再重新開始', async ({ browser }) => {
  test.setTimeout(300_000);
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 } });
  const wrong: string[] = [];
  const watch = (c: typeof ctx) => { c.on('response', (r) => { if (r.status() >= 500) wrong.push(`${r.status()} ${r.url()}`); }); c.on('weberror', (e) => wrong.push(e.error().message)); };
  watch(ctx);
  const page = await ctx.newPage();
  await loginAndCreateOrg(page);
  await page.getByRole('button', { name: '管理：尾牙test' }).click();
  const run = page.getByTestId('demo-run');
  await expect(run.getByTestId('demo-count')).toHaveText('已報到 12／18 人');

  // 1 開場
  const [desk] = await Promise.all([ctx.waitForEvent('page'), run.getByRole('link', { name: '開啟彩排控台' }).click()]);
  await expect(desk.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(desk);
  const [stage] = await Promise.all([ctx.waitForEvent('page'), desk.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await stage.setViewportSize({ width: 1920, height: 1080 });
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');

  // 2 報到：照卡片上的第一位輸入
  const [no, name] = (await run.getByRole('list', { name: '還沒報到的人' }).getByRole('listitem').first().innerText()).trim().split(/\s+/) as [string, string];
  const link = (await run.getByTestId('demo-link').getAttribute('href'))!;
  const phoneCtx = await browser.newContext({ viewport: { width: 375, height: 700 }, isMobile: true });
  watch(phoneCtx);
  const phone = await phoneCtx.newPage();
  await phone.goto(link);
  await phone.getByLabel('員工編號').fill(no);
  await phone.getByLabel('姓名').fill(name);
  await phone.getByTestId('self-form').getByRole('button', { name: '報到', exact: true }).click();
  await expect(phone.getByTestId('attendee-checkin')).toHaveAttribute('data-checked', 'true', { timeout: 15_000 });
  await expect(run.getByTestId('demo-count')).toHaveText('已報到 13／18 人');
  await expect(run.getByRole('list', { name: '還沒報到的人' })).not.toContainText(no);

  // 3 抽獎：先「準備抽」，之後每一步都是那顆最大的按鈕；三個獎共 6 個名額，抽到沒有獎為止
  const next = desk.getByTestId('draw-panel').locator('.next');
  const rounds = [3, 1, 1, 1];
  for (const [i, n] of rounds.entries()) {
    // 預覽平常照流程排下一項；點「抽獎」分頁就是準備還沒抽完的獎
    await openTab(desk, 'draw');
    // 「準備抽」「這個獎項再抽一輪」「下一個獎」：都是當時最大的那一顆
    const big = next.locator('button.primary');
    await expect(big).toHaveCount(1);
    await big.click({ timeout: 15_000 });
    await next.getByRole('button', { name: '開始抽獎' }).click({ timeout: 15_000 });
    await next.getByRole('button', { name: '確定開始' }).click({ timeout: 15_000 });
    await next.getByRole('button', { name: '揭曉', exact: true }).click({ timeout: 15_000 });
    await expect(stage.getByTestId('draw-winner'), `第 ${i + 1} 輪`).toHaveCount(n, { timeout: 20_000 });
  }

  // 三個獎都抽完了，沒有下一個
  await openTab(desk, 'draw');
  await expect(next.getByTestId('draw-next')).toHaveText('獎項都抽完了');
  await expect(next.getByTestId('draw-next')).toBeDisabled();

  // 4 問答：三題都用手機作答，一路按大按鈕到結束
  await openTab(desk, 'quiz');
  const quiz = desk.getByTestId('quiz-console');
  await quiz.getByTestId('quiz-start').click();
  /** 現在走到哪一步：按鈕的字一起算（頒獎時同一個階段會按好幾次） */
  const step = () => desk.getByTestId('air').evaluate((el) => {
    if (!el.querySelector('[data-testid="quiz-now"]')) return 'done';
    const text = (at: string) => el.querySelector(at)?.textContent ?? '';
    return `${text('.next-head strong')} ${el.querySelector('[data-testid="quiz-now"]')?.getAttribute('data-phase')} ${text('.next-btn')}`;
  });
  let answered = 0;
  const until = Date.now() + 180_000;
  await expect(quiz.getByTestId('quiz-now')).toBeVisible();
  for (let at = await step(); at !== 'done'; at = await step()) {
    expect(Date.now(), `問答停在：${at}`).toBeLessThan(until);
    if (at.includes(' open ')) {
      await phone.getByTestId('quiz-option').first().click({ timeout: 20_000 });
      await expect(phone.getByTestId('quiz-chosen')).toHaveAttribute('data-state', 'ok');
      answered += 1;
    }
    // 倒數、收答案中：不按（按了是取消倒數），等它自己走到下一步
    if (!at.includes(' ready ') && !at.includes(' closing ')) await quiz.getByTestId('quiz-main').click();
    await expect.poll(step, { timeout: 45_000, message: `離開：${at}` }).not.toBe(at);
  }
  expect(answered).toBe(3);
  await openTab(desk, 'quiz');
  await expect(quiz.getByTestId('quiz-start')).toBeEnabled();

  // 5 結果：6 位得獎者都在清冊上
  await run.getByRole('button', { name: '看得獎清冊' }).click();
  await expect(page.getByTestId('winners-panel').getByTestId('winner-row')).toHaveCount(6);

  // 重新開始：又是 12 位，QR 換成新的；舊的控台停住
  await page.getByRole('button', { name: '回正式活動' }).click();
  await page.getByTestId('nav-home').click();
  await run.getByRole('button', { name: '重新開始…' }).click();
  await run.getByRole('button', { name: '確定重新開始' }).click();
  await expect(run.getByTestId('demo-link')).not.toHaveAttribute('href', link, { timeout: 20_000 });
  await expect(run.getByTestId('demo-count')).toHaveText('已報到 12／18 人');
  expect(wrong).toEqual([]);
  await phoneCtx.close();
  await ctx.close();
});
