import { readFile } from 'node:fs/promises';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { addAttendee, createEvent, dbAdmin, expectMobileLayoutOk, loginAndCreateOrg, takeControl, openTab, openAdmin } from './helpers';

const shot = async (page: Page, name: string) => { if (process.env.FAFA_SHOT) await page.screenshot({ path: `${process.env.FAFA_SHOT}/${name}.png` }); };

// T13：手機重新整理、斷線、換手機後回到進度（AC-QUZ-05）、頒獎台依序揭曉、成績匯出（AC-QUZ-07）、舞台模式（AC-QUZ-08）。

const SLOW = { timeout: 25_000 };
/** 重連後要在這個時間內回到進度（AC-QUZ-05）。 */
const BACK = { timeout: 3_000 };

async function inFrame(stage: Page, selector: string): Promise<boolean> {
  return stage.evaluate((sel) => {
    const frame = document.querySelector('.stage-frame')!.getBoundingClientRect();
    const els = Array.from(document.querySelectorAll(sel));
    return els.length > 0 && els.every((el) => {
      const b = el.getBoundingClientRect();
      return b.top >= frame.top - 1 && b.bottom <= frame.bottom + 1 && b.left >= frame.left - 1 && b.right <= frame.right + 1;
    });
  }, selector);
}

/** 後台新增一份題庫：每題是非題、5 秒、正解 A（對）。 */
async function makeQuiz(page: Page, name: string, texts: string[], limit = '5') {
  const panel = page.getByTestId('quiz-panel');
  await openAdmin(page, 'quiz');
  await panel.getByLabel('新題庫的名稱').fill(name);
  await panel.getByRole('button', { name: '新增題庫' }).click();
  const editor = panel.getByTestId('quiz-editor');
  for (const [i, text] of texts.entries()) {
    await openAdmin(page, 'quiz');
    await editor.getByRole('button', { name: '加一題' }).click();
    await editor.getByLabel(`第 ${i + 1} 題的題型`).selectOption('truefalse');
    await editor.getByLabel(`第 ${i + 1} 題的題目`).fill(text);
    await editor.getByLabel(`第 ${i + 1} 題的作答時間`).fill(limit);
    await editor.getByLabel(`第 ${i + 1} 題的正確答案是 A`).check();
  }
  await openAdmin(page, 'quiz');
  await editor.getByRole('button', { name: '儲存題目' }).click();
  await expect(editor.getByRole('status')).toContainText(`已儲存 ${texts.length} 題`);
  await editor.getByRole('button', { name: '關閉' }).click();
}

async function openLive(page: Page) {
  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  const ctx = page.context();
  const [consolePage] = await Promise.all([ctx.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const [stagePage] = await Promise.all([ctx.waitForEvent('page'), consolePage.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await stagePage.setViewportSize({ width: 1920, height: 1080 });
  await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  return { consolePage, stagePage };
}

/** cut：拿到之後可以把這支手機目前的即時連線切斷（模擬網路斷掉）。 */
type Cut = { now?: () => void; opened?: number; block?: boolean };
async function phone(browser: Browser, link: string, width = 375, cut?: Cut): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width, height: 700 }, isMobile: true });
  const p = await ctx.newPage();
  if (cut) {
    await p.routeWebSocket(/\/ws\//, (ws) => {
      // block：模擬這支手機一直沒有網路（重連都失敗）
      if (cut.block) { ws.close({ code: 1006 }); return; }
      const server = ws.connectToServer();
      cut.opened = (cut.opened ?? 0) + 1;
      cut.now = () => { server.close(); ws.close({ code: 1006 }); };
    });
  }
  await p.goto(link);
  await expect(p.getByTestId('attendee-scene')).toBeVisible();
  return p;
}

/** 後台下載某一場的成績 CSV，回傳每一行。 */
async function exportLines(page: Page, label: string): Promise<string[]> {
  const games = page.getByTestId('quiz-games');
  await openAdmin(page, 'quiz');
  await games.getByRole('button', { name: '重新整理' }).click();
  const [download] = await Promise.all([page.waitForEvent('download'), games.getByRole('button', { name: `匯出成績：${label}` }).first().click()]);
  const text = await readFile((await download.path())!, 'utf8');
  return text.replace(/^﻿/, '').trim().split(/\r?\n/);
}

test('個人模式：重新整理、斷線、換手機都回到進度；頒獎台第 3、2、1 名依序揭曉；匯出成績', async ({ browser }) => {
  test.setTimeout(180_000);
  const organizer = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await organizer.newPage();
  const eventName = `問答二 ${Date.now()}`;
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  await addAttendee(page, { name: '王小明', employeeNo: 'R001' });
  await addAttendee(page, { name: '李小華', employeeNo: 'R002' });
  await addAttendee(page, { name: '張三豐', employeeNo: 'R003' });
  await openAdmin(page, 'roster');
  const links = await page.getByTestId('personal-link').evaluateAll((els) => els.map((e) => (e as HTMLAnchorElement).href));
  const [ev] = await dbAdmin('select id, org_id from events where name = $1', [eventName]);
  const eventId = ev!.id as string;
  // 作答時間給 30 秒：這一題要在作答中做完重新整理、斷線、換手機，最後由控台「提前結束本題」；
  // 只給 5 秒的話，電腦一忙就先自動截止，按鈕不見（假失敗）
  await makeQuiz(page, '重連題', ['尾牙在晚上舉行'], '30');
  const { consolePage, stagePage } = await openLive(page);
  const p1 = await phone(browser, links[0]!, 320);
  const cut: Cut = {};
  const p2 = await phone(browser, links[1]!, 375, cut);

  await openTab(consolePage, 'quiz');
  const qc = consolePage.getByTestId('quiz-console');
  await expect(qc.getByTestId('quiz-top')).toHaveValue('5'); // 排行榜預設前 5 名
  await qc.getByTestId('quiz-start').click();
  await qc.getByTestId('quiz-main').click();
  await expect(stagePage.getByTestId('stage-quiz')).toHaveAttribute('data-phase', 'open', SLOW);
  await p1.getByTestId('quiz-option').first().click(); // 對
  await p2.getByTestId('quiz-option').nth(1).click(); // 錯
  for (const p of [p1, p2]) await expect(p.getByTestId('quiz-chosen')).toHaveAttribute('data-state', 'ok');

  // 審查回歸：同一個分頁改開別人的連結，不會沿用上一位選的答案；再開回來，伺服器說已經選了
  await p1.goto(links[2]!);
  await expect(p1.getByTestId('quiz-option')).toHaveCount(2, BACK);
  await expect(p1.getByTestId('quiz-chosen')).toHaveCount(0);
  await p1.goto(links[0]!);
  await expect(p1.getByTestId('quiz-chosen')).toHaveAttribute('data-state', 'ok', BACK);
  // 重新整理（連這支手機記的也清掉，只靠伺服器）：3 秒內回到「已收到你的答案」
  await p1.evaluate(() => sessionStorage.clear());
  await p1.reload();
  await expect(p1.getByTestId('quiz-chosen')).toHaveAttribute('data-state', 'ok', BACK);
  await expect(p1.getByTestId('quiz-option')).toHaveCount(0);
  // 斷線再連上：回到已選的答案
  await p2.evaluate(() => sessionStorage.clear());
  const opened = cut.opened ?? 0;
  cut.now!();
  await expect.poll(() => cut.opened, BACK).toBeGreaterThan(opened); // 真的重新連上了
  await expect(p2.getByTestId('quiz-chosen')).toHaveAttribute('data-state', 'ok', BACK);
  await expect(p2.getByTestId('reconnecting')).toHaveCount(0, BACK);
  // 審查回歸：手機斷網時同一人在新手機登入，舊手機網路恢復後自己重連，不能把新手機踢掉
  cut.block = true;
  cut.now!();
  const p2b = await phone(browser, links[1]!);
  await expect(p2b.getByTestId('quiz-chosen')).toHaveAttribute('data-state', 'ok', BACK);
  cut.block = false;
  await expect(p2.getByTestId('attendee-elsewhere')).toBeVisible(SLOW);
  await expect(p2b.getByTestId('attendee-elsewhere')).toHaveCount(0);
  await expect(p2b.getByTestId('quiz-chosen')).toHaveAttribute('data-state', 'ok');

  // 另外兩位答得更好（直接寫進資料庫），頒獎台才有第 1、2、3 名
  const [game] = await dbAdmin('select id from quiz_games where event_id = $1', [eventId]);
  for (const [i, pts] of [1900, 1500].entries()) {
    const [a] = await dbAdmin('insert into attendees (org_id, event_id, short_id, name) values ($1, $2, $3, $4) returning id', [ev!.org_id, eventId, 950 + i, `高分者${i + 1}`]);
    await dbAdmin(`insert into quiz_answers (game_id, org_id, event_id, idx, attendee_id, choice, time_ms, reported_ms, observed_ms, correct, points)
      values ($1, $2, $3, 0, $4, 0, 300, 300, 300, true, $5)`, [game!.id, ev!.org_id, eventId, a!.id, pts]);
  }
  await qc.getByRole('button', { name: '提前結束本題' }).click();
  await expect(qc.getByTestId('quiz-phase')).toHaveText('已截止', SLOW);
  await qc.getByTestId('quiz-main').click(); // 公布答案
  await expect(p1.getByTestId('quiz-result')).toHaveAttribute('data-ok', 'true');
  const score = await p1.getByTestId('quiz-score').textContent();

  // 換一支手機開同一個連結：新手機 3 秒內看到這題的結果與分數；舊手機說已在另一支手機開啟，不會一直互踢
  const p1b = await phone(browser, links[0]!);
  await expect(p1b.getByTestId('quiz-result')).toHaveAttribute('data-ok', 'true', BACK);
  await expect(p1b.getByTestId('quiz-score')).toHaveText(score!);
  await expect(p1.getByTestId('attendee-elsewhere')).toBeVisible();
  // AC-UXD-06 ⑪：說清楚發生什麼事，並給「改用這支手機」
  await expect(p1.getByTestId('attendee-elsewhere')).toContainText('你已經在另一支手機開啟了。');
  await expect(p1.getByRole('button', { name: '改用這支手機' })).toBeVisible();
  await expectMobileLayoutOk(p1);
  await shot(p1, 't13-phone-elsewhere-320');
  await p1.waitForTimeout(2_000);
  await expect(p1b.getByTestId('attendee-elsewhere')).toHaveCount(0);
  // 舊手機按「改用這支手機」：換回來，另一支變成提示
  await p1.getByRole('button', { name: '改用這支手機' }).click();
  await expect(p1.getByTestId('quiz-result')).toHaveAttribute('data-ok', 'true', BACK);
  await expect(p1b.getByTestId('attendee-elsewhere')).toBeVisible();

  // 排行榜 → 頒獎台：第 3、2、1 名一個一個出來
  await qc.getByTestId('quiz-main').click();
  await expect(stagePage.getByTestId('stage-quiz-board').locator('li')).toHaveCount(3);
  await qc.getByTestId('quiz-main').click(); // 頒獎台
  await expect(stagePage.getByTestId('stage-quiz')).toHaveAttribute('data-phase', 'podium');
  await expect(stagePage.getByTestId('stage-quiz-podium-wait')).toBeVisible();
  for (const [n, rank] of [3, 2, 1].entries()) {
    await expect(qc.getByTestId('quiz-main')).toHaveText(`揭曉第 ${rank} 名`);
    await qc.getByTestId('quiz-main').click();
    await expect(stagePage.getByTestId('stage-quiz-podium').locator('li')).toHaveCount(n + 1);
    await expect(stagePage.getByTestId('stage-quiz-podium').locator('li').first()).toHaveAttribute('data-rank', String(rank));
  }
  await expect(stagePage.getByTestId('stage-quiz-podium').locator('li').last()).toContainText('王');
  expect(await inFrame(stagePage, '.stage-panel.quiz, .quiz-heading, .quiz-podium li')).toBe(true);
  await shot(stagePage, 't13-stage-podium');
  await expect(qc.getByTestId('quiz-main')).toHaveText('結束問答');
  await qc.getByTestId('quiz-main').click();
  await expect.poll(async () => (await dbAdmin('select status from quiz_games where event_id = $1', [eventId]))[0]!.status, SLOW).toBe('ended');

  // 後台匯出：完整名次、每題選了什麼與得分
  const lines = await exportLines(page, '重連題');
  expect(lines[0]).toBe('名次,姓名,員工編號,部門,桌次,總分,答對題數,答對題目的作答秒數合計,第 1 題選擇（正解 A）,第 1 題得分');
  expect(lines.slice(1, 5).map((l) => l.split(',').slice(0, 2).join(','))).toEqual(['1,高分者1', '2,高分者2', '3,王小明', '4,李小華']);
  expect(lines[4]).toContain(',B,0');
  expect((await dbAdmin("select count(*)::int as n from audit_log where event_id = $1 and action = 'quiz.export'", [eventId]))[0]!.n).toBe(1);
  await page.setViewportSize({ width: 320, height: 700 });
  await openAdmin(page, 'quiz');
  await expect(page.getByTestId('quiz-game-row')).toHaveCount(1);
  await expectMobileLayoutOk(page);
  for (const p of [p1, p1b, p2, p2b]) await p.context().close();
  await organizer.close();
});

test('舞台模式：依桌次分隊、出題、公布、勾選答對的隊伍計分、加減分、重新計分、總成績、匯出', async ({ browser }) => {
  test.setTimeout(180_000);
  const organizer = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await organizer.newPage();
  const eventName = `舞台問答 ${Date.now()}`;
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  for (const [i, table] of ['10', '2', '1', '2'].entries()) await addAttendee(page, { name: `賓客${i + 1}`, table });
  const eventId = (await dbAdmin('select id from events where name = $1', [eventName]))[0]!.id as string;
  await makeQuiz(page, '桌次賽', ['第一題：尾牙在晚上', '第二題：今年有抽獎']);
  const { consolePage, stagePage } = await openLive(page);

  await openTab(consolePage, 'quiz');
  const qc = consolePage.getByTestId('quiz-console');
  await qc.getByTestId('quiz-mode-stage').check();
  await expect(qc.getByText('依桌次（名單上有 3 桌）')).toBeVisible();
  await qc.getByTestId('quiz-start').click();
  const st = stagePage.getByTestId('stage-team');
  await expect(st).toHaveAttribute('data-phase', 'lobby');
  await expect(st).toContainText('3 隊');

  const main = qc.getByTestId('team-main');
  await expect(main).toHaveText('出第 1 題');
  await main.dblclick(); // 連點兩下只出一題
  await expect(st).toHaveAttribute('data-phase', 'question');
  await expect(stagePage.getByTestId('stage-team-text')).toHaveText('第一題：尾牙在晚上');
  await expect(stagePage.getByTestId('stage-team-right')).toHaveCount(0); // 舞台還沒有正解
  await expect(qc.getByTestId('team-answer')).toHaveCount(1); // 控台有
  expect(await inFrame(stagePage, '.stage-panel.quiz, .quiz-opt')).toBe(true);
  await shot(stagePage, 't13-stage-team-question');
  await main.click(); // 公布答案
  await expect(stagePage.getByTestId('stage-team-right')).toContainText('對');
  await expect(main).toHaveText('計分');
  await qc.getByLabel('第 1 桌 答對', { exact: true }).check();
  await qc.getByLabel('第 10 桌 答對', { exact: true }).check();
  await main.click(); // 計分
  await expect(st).toHaveAttribute('data-phase', 'scores');
  await expect(stagePage.getByTestId('stage-team-board').locator('li')).toHaveCount(3);
  await expect(stagePage.getByTestId('stage-team-board').locator('li').first()).toContainText('10');
  // 加減分、重新計分（第 10 桌其實答錯）
  // 審查回歸：連按兩次加分，兩次都算（不會因為步驟編號還沒更新被擋）
  await qc.getByRole('button', { name: '第 2 桌 加 5 分' }).click();
  await expect(qc.getByRole('button', { name: '第 2 桌 加 5 分' })).toBeEnabled();
  await qc.getByRole('button', { name: '第 2 桌 加 5 分' }).click();
  await expect(qc.getByTestId('team-row').nth(1)).toContainText('10 分');
  await expect(qc.getByRole('alert')).toHaveCount(0);
  await qc.getByRole('button', { name: '第 2 桌 減 5 分' }).click();
  await expect(qc.getByTestId('team-row').nth(1)).toContainText('5 分');
  await qc.getByLabel('第 10 桌 答對', { exact: true }).uncheck();
  // 審查回歸：改了勾選還沒重新計分時，不能直接出下一題（修改會不見）
  await expect(main).toHaveCount(0);
  await qc.getByTestId('team-rescore-cancel').click();
  await expect(qc.getByLabel('第 10 桌 答對', { exact: true })).toBeChecked();
  await expect(main).toHaveText('出第 2 題');
  await qc.getByLabel('第 10 桌 答對', { exact: true }).uncheck();
  await qc.getByTestId('team-rescore').click();
  await expect(qc.getByTestId('team-rescore')).toHaveCount(0);
  await expect(qc.getByTestId('team-row').nth(2)).toContainText('0 分');
  // 控台在手機寬度也能操作
  for (const width of [320, 375]) {
    await consolePage.setViewportSize({ width, height: 700 });
    await expectMobileLayoutOk(consolePage);
  }
  await shot(consolePage, 't13-console-team-375');
  await consolePage.setViewportSize({ width: 1280, height: 800 });

  await expect(main).toHaveText('出第 2 題');
  await main.click();
  await expect(stagePage.getByTestId('stage-team-text')).toHaveText('第二題：今年有抽獎');
  await main.click(); // 公布答案
  await qc.getByLabel('第 2 桌 答對', { exact: true }).check();
  await main.click(); // 計分
  await expect(main).toHaveText('看總成績');
  await main.click();
  await expect(st).toHaveAttribute('data-phase', 'final');
  await expect(stagePage.getByTestId('stage-team-board').locator('li').first()).toContainText('第 2 桌');
  await shot(stagePage, 't13-stage-team-final');
  await expect(main).toHaveText('結束問答');
  await main.click();
  await expect(st).toHaveAttribute('data-phase', 'ended');
  await expect.poll(async () => (await dbAdmin('select status from quiz_games where event_id = $1', [eventId]))[0]!.status, SLOW).toBe('ended');

  const lines = await exportLines(page, '桌次賽');
  expect(lines).toEqual([
    '名次,隊伍,總分,加減分,第 1 題得分,第 2 題得分',
    '1,第 2 桌,15,5,0,10',
    '2,第 1 桌,10,0,10,0',
    '3,第 10 桌,0,0,0,0',
  ]);

  // 自訂隊名、隊伍很多（40 隊、名字很長）：控台清單在手機寬度不超出、舞台分數板放得進畫框
  const many = Array.from({ length: 40 }, (_, i) => `很長很長的隊伍名字第${String(i + 1).padStart(2, '0')}隊喔`);
  await openTab(consolePage, 'quiz');
  await qc.getByTestId('quiz-mode-stage').check();
  await qc.getByTestId('quiz-teams-custom').check();
  await qc.getByTestId('quiz-team-names').fill(many.join('\n'));
  await qc.getByTestId('quiz-start').click();
  await expect(st).toHaveAttribute('data-phase', 'lobby');
  await main.click();
  await main.click();
  await qc.getByLabel(`${many[39]} 答對`, { exact: true }).check();
  await main.click();
  await expect(st).toHaveAttribute('data-phase', 'scores');
  await expect(stagePage.getByTestId('stage-team-board').locator('li')).toHaveCount(12);
  await expect(stagePage.getByTestId('stage-team-more')).toHaveText('還有 28 隊');
  expect(await inFrame(stagePage, '.stage-panel.quiz, .quiz-heading, .quiz-rows li')).toBe(true);
  await shot(stagePage, 't13-stage-team-many');
  for (const width of [320, 375]) {
    await consolePage.setViewportSize({ width, height: 700 });
    await expectMobileLayoutOk(consolePage);
    // 清單自己捲，最後一隊的加分按鈕捲得到
    await qc.getByRole('button', { name: `${many[39]} 加 5 分` }).scrollIntoViewIfNeeded();
    await expect(qc.getByRole('button', { name: `${many[39]} 加 5 分` })).toBeInViewport();
  }
  await organizer.close();
});
