import { expect, test, type Page } from '@playwright/test';
import { addAttendee, createEvent, dbAdmin, expectMobileLayoutOk, loginAndCreateOrg, takeControl, openTab, openAdmin, OWN_EVENT, openPrize } from './helpers';

const shot = async (page: Page, name: string) => { if (process.env.FAFA_SHOT) await page.screenshot({ path: `${process.env.FAFA_SHOT}/${name}.png`, fullPage: true }); };

// T27a（AC-QUZ-09）：個人模式問答 → 舞台切各桌平均再切回 → 結束後把獎頒給前 2 名 → 手機收到 → 清冊寫競賽。

const SLOW = { timeout: 25_000 };

test('問答頒獎：舞台切各桌平均再切回，結束後頒給前 2 名，手機收到通知，清冊的抽出方式是競賽', async ({ browser }) => {
  test.setTimeout(180_000);
  const organizer = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await organizer.newPage();
  const eventName = `問答頒獎 ${Date.now()}`;
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  // 1 和 01 是同一桌；第 2 桌只有 2 個人作答，不到 3 人不上榜
  const seats = [['王小明', '1'], ['李小華', '01'], ['陳大文', '1'], ['林美玲', '主桌'], ['張志豪', '主桌'], ['吳佩珊', '主桌'], ['周建宏', '2'], ['許雅婷', '2']] as const;
  for (const [i, [name, table]] of seats.entries()) await addAttendee(page, { name, employeeNo: `W${i + 1}`, table });
  await openAdmin(page, 'roster');
  const links = await page.getByTestId('personal-link').evaluateAll((els) => els.map((e) => (e as HTMLAnchorElement).href));
  const [ev] = await dbAdmin('select id, org_id from events where name = $1', [eventName]) as { id: string; org_id: string }[];
  const eventId = ev!.id;

  const quizzes = page.getByTestId('quiz-panel');
  await openAdmin(page, 'quiz');
  await quizzes.getByLabel('新題庫的名稱').fill('頒獎題');
  await quizzes.getByRole('button', { name: '新增題庫' }).click();
  const editor = quizzes.getByTestId('quiz-editor');
  await editor.getByRole('button', { name: '加一題' }).click();
  await editor.getByLabel('第 1 題的題型').selectOption('truefalse');
  await editor.getByLabel('第 1 題的題目').fill('尾牙在晚上舉行');
  await editor.getByLabel('第 1 題的作答時間').fill('30');
  await editor.getByLabel('第 1 題的正確答案是 A').check();
  await editor.getByRole('button', { name: '儲存題目' }).click();
  await expect(editor.getByRole('status')).toContainText('已儲存 1 題');
  await editor.getByRole('button', { name: '關閉' }).click();

  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  const [consolePage] = await Promise.all([organizer.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const [stagePage] = await Promise.all([organizer.waitForEvent('page'), consolePage.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await stagePage.setViewportSize({ width: 1920, height: 1080 });
  await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  const phoneCtx = await browser.newContext({ viewport: { width: 375, height: 700 }, isMobile: true });
  const phone = await phoneCtx.newPage();
  await phone.goto(links[0]!);
  await expect(phone.getByTestId('attendee-scene')).toBeVisible();

  await openTab(consolePage, 'quiz');
  const qc = consolePage.getByTestId('quiz-console');
  const main = qc.getByTestId('quiz-main');
  const stage = stagePage.getByTestId('stage-quiz');
  await expect(qc.getByTestId('quiz-award-open')).toHaveCount(0); // 還沒辦過問答，沒有名次可以頒
  await qc.getByTestId('quiz-start').click();
  await main.click();
  await expect(stage).toHaveAttribute('data-phase', 'open', SLOW);
  await phone.getByTestId('quiz-option').first().click(); // 王小明答對
  await expect(phone.getByTestId('quiz-chosen')).toHaveAttribute('data-state', 'ok');
  // 其他人的答案直接寫進資料庫：李小華 1900 分第 1 名，王小明（最多 1000 分）第 2 名，第 3 名兩位並列
  const [game] = await dbAdmin('select id from quiz_games where event_id = $1', [eventId]) as { id: string }[];
  for (const [name, points] of [['李小華', 1900], ['陳大文', 0], ['林美玲', 300], ['張志豪', 300], ['吳佩珊', 0], ['周建宏', 200], ['許雅婷', 100]] as const) {
    await dbAdmin(`insert into quiz_answers (game_id, org_id, event_id, idx, attendee_id, choice, time_ms, reported_ms, observed_ms, correct, points)
      select $1, $2, $3, 0, a.id, case when $5::int > 0 then 0 else 1 end, 300, 300, 300, $5::int > 0, $5::int from attendees a where a.event_id = $3 and a.name = $4`, [game!.id, ev!.org_id, eventId, name, points]);
  }
  await qc.getByRole('button', { name: '提前結束本題' }).click();
  await expect(qc.getByTestId('quiz-phase')).toHaveText('已截止', SLOW);
  await expect(qc.getByTestId('quiz-rank-picker')).toHaveCount(0);
  await main.click(); // 公布答案
  await main.click(); // 看排行榜
  await expect(stagePage.getByTestId('stage-quiz-board').locator('li')).toHaveCount(5);

  // ---- 舞台切成各桌平均，再切回個人排行 ----
  const picker = qc.getByTestId('quiz-rank-picker');
  await expect(picker.getByRole('button', { name: '個人排行' })).toHaveAttribute('aria-pressed', 'true');
  await expect(picker.getByRole('button', { name: '各部門平均' })).toHaveCount(0); // 名單沒有部門
  await picker.getByRole('button', { name: '各桌平均' }).click();
  await expect(stage).toHaveAttribute('data-by', 'table');
  const groups = stagePage.getByTestId('stage-quiz-groups').locator('li');
  await expect(groups).toHaveCount(2);
  await expect(groups.nth(0)).toContainText('第 1 桌');
  await expect(groups.nth(0)).toContainText('3 人');
  await expect(groups.nth(1)).toContainText('主桌');
  await expect(groups.nth(1)).toContainText('200.0');
  await expect(picker.getByRole('button', { name: '各桌平均' })).toHaveAttribute('aria-pressed', 'true');
  await expect(picker.getByTestId('quiz-groups').locator('li')).toHaveCount(2);
  await expect(phone.getByTestId('quiz-result')).toHaveAttribute('data-ok', 'true'); // 手機不受影響
  await shot(stagePage, 't27-stage-tables');
  for (const width of [320, 375]) {
    await consolePage.setViewportSize({ width, height: 700 });
    await expectMobileLayoutOk(consolePage);
    await shot(consolePage, `t27-console-tables-${width}`);
  }
  await consolePage.setViewportSize({ width: 1280, height: 800 });
  await picker.getByRole('button', { name: '個人排行' }).click();
  await expect(stagePage.getByTestId('stage-quiz-board').locator('li')).toHaveCount(5);
  // 停在各桌平均時往下走：頒獎台照原本的樣子，不會先露出名次
  await picker.getByRole('button', { name: '各桌平均' }).click();
  await expect(stage).toHaveAttribute('data-by', 'table');
  await main.click(); // 頒獎台
  await expect(stagePage.getByTestId('stage-quiz-podium-wait')).toBeVisible();
  await expect(picker).toHaveCount(0);
  for (const n of [1, 2, 4]) {
    await main.click();
    await expect(stagePage.getByTestId('stage-quiz-podium').locator('li')).toHaveCount(n === 4 ? 4 : n === 1 ? 2 : 3);
  }
  await expect(main).toHaveText('結束問答');
  await main.click();
  await expect(stage).toHaveAttribute('data-phase', 'ended');
  await expect(stage).toContainText('問答結束');
  await expect.poll(async () => (await dbAdmin('select status from quiz_games where id = $1', [game!.id]))[0]!.status, SLOW).toBe('ended');

  // ---- 頒給前 2 名 ----
  await qc.getByTestId('quiz-award-open').click();
  const panel = qc.getByTestId('quiz-award');
  const rows = panel.getByTestId('quiz-award-rows').locator('li');
  // 預設前 3 名：第 3 名兩位並列，一共 4 位，畫面說清楚
  await expect(rows).toHaveCount(4);
  await expect(panel.getByTestId('quiz-award-tie')).toContainText('前 3 名一共 4 位');
  await panel.getByTestId('quiz-award-top').selectOption('2');
  await expect(rows).toHaveCount(2);
  await expect(panel.getByTestId('quiz-award-tie')).toHaveCount(0);
  await expect(rows.nth(0)).toContainText('李小華');
  await expect(rows.nth(1)).toContainText('王小明');
  await expect(panel.getByTestId('quiz-award-ask')).toBeDisabled(); // 還沒填獎項名稱
  await panel.getByRole('textbox', { name: '獎項名稱' }).fill('問答優勝獎：超長獎項名稱－雙人來回機票與五星級飯店住宿券（含稅）');
  await panel.getByTestId('quiz-award-ask').click();
  await expect(panel.getByTestId('quiz-award-confirm')).toContainText('頒給這 2 位：第 1 名 李小華、第 2 名 王小明');
  for (const width of [320, 375]) {
    await consolePage.setViewportSize({ width, height: 700 });
    await expectMobileLayoutOk(consolePage);
    // 手指點得到：勾選那一列與按鈕都至少 44 像素高
    for (const box of await panel.locator('button, select, .team-pick').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height))) expect(box).toBeGreaterThanOrEqual(43.9);
    await shot(consolePage, `t27-console-award-${width}`);
  }
  await consolePage.setViewportSize({ width: 1280, height: 800 });
  // 改了勾選就要重新確認
  await rows.nth(1).getByRole('checkbox').uncheck();
  await expect(panel.getByTestId('quiz-award-confirm')).toHaveCount(0);
  await expect(panel.getByTestId('quiz-award-ask')).toHaveText('頒給 1 位');
  await rows.nth(1).getByRole('checkbox').check();
  await panel.getByTestId('quiz-award-ask').click();
  await panel.getByRole('button', { name: '確定頒獎' }).dblclick(); // 連點兩下只頒一次
  await expect(panel.getByTestId('quiz-award-done')).toContainText('頒給 2 位');

  await expect(stagePage.getByTestId('stage-draw')).toHaveAttribute('data-kind', 'contest');
  await expect(stagePage.getByTestId('draw-label')).toHaveText('問答頒獎');
  await expect(stagePage.getByTestId('draw-winner')).toHaveCount(2);
  await expect(stagePage.getByTestId('draw-winner').first()).toContainText('李小華');
  await shot(stagePage, 't27-stage-award');
  await expect(phone.getByTestId('attendee-prize')).toContainText('問答優勝獎');
  await expect(phone.getByTestId('redeem-qr')).toBeVisible();
  expect(await dbAdmin("select count(*)::int as n from winners where event_id = $1", [eventId])).toEqual([{ n: 2 }]);

  // 已經得過的預設不勾；硬勾同一個獎會被擋下，換一個獎頒給第 3 名（兩位並列）就可以
  await expect(panel.getByTestId('quiz-award-past')).toContainText('2 位');
  await panel.getByTestId('quiz-award-top').selectOption('3');
  await expect(rows).toHaveCount(4);
  await expect(panel.getByTestId('quiz-award-ask')).toHaveText('頒給 2 位');
  await expect(rows.nth(0).getByRole('checkbox')).not.toBeChecked();
  await panel.getByRole('textbox', { name: '獎項名稱' }).fill('問答優勝獎：超長獎項名稱－雙人來回機票與五星級飯店住宿券（含稅）');
  await rows.nth(0).getByRole('checkbox').check();
  await panel.getByTestId('quiz-award-ask').click();
  await panel.getByRole('button', { name: '確定頒獎' }).click();
  await expect(panel.getByRole('alert')).toContainText('已經在這場問答得過同一個獎');
  // 審查回歸：被擋下後名單重讀，已經得過的人回到不勾
  await expect(rows.nth(0).getByRole('checkbox')).not.toBeChecked();
  await panel.getByRole('textbox', { name: '獎項名稱' }).fill('參加獎');
  await panel.getByTestId('quiz-award-ask').click();
  await panel.getByRole('button', { name: '確定頒獎' }).click();
  await expect(panel.getByTestId('quiz-award-done')).toContainText('「參加獎」頒給 2 位');
  // 從這裡找得到以前頒的，可以作廢
  await panel.getByRole('button', { name: /「參加獎」的得獎者/ }).click();
  await panel.getByTestId('quiz-award-winners').getByRole('button', { name: /^作廢 林美玲/ }).click();
  await panel.getByRole('button', { name: '確定作廢' }).click();
  await expect(panel.getByTestId('quiz-award-past')).toContainText('另有 1 位已作廢');
  await expectMobileLayoutOk(consolePage);
  await consolePage.setViewportSize({ width: 320, height: 700 });
  await expectMobileLayoutOk(consolePage);
  await shot(consolePage, 't27-console-award-past-320');
  await consolePage.setViewportSize({ width: 1280, height: 800 });

  // 審查回歸：頒獎寫進去了但回應沒回來 → 把那次頒的作廢 → 再頒同樣內容，要真的重頒一次，不是把已作廢的那筆當成功
  const flower = async () => (await dbAdmin("select count(*)::int as n, (count(*) filter (where app.winner_voided(w.id)))::int as v from winners w join prizes p on p.id = w.prize_id where w.event_id = $1 and p.name = '神秘獎'", [eventId]))[0];
  const only = async () => {
    await panel.getByTestId('quiz-award-top').selectOption('1');
    await expect(rows).toHaveCount(1);
    if (!(await rows.nth(0).getByRole('checkbox').isChecked())) await rows.nth(0).getByRole('checkbox').check();
    await panel.getByRole('textbox', { name: '獎項名稱' }).fill('神秘獎');
    await panel.getByTestId('quiz-award-ask').click();
    await panel.getByRole('button', { name: '確定頒獎' }).click();
  };
  await consolePage.route('**/award/quiz', async (route) => { await route.fetch(); await route.abort(); }, { times: 1 });
  await only();
  await expect(panel.getByRole('alert')).toContainText('這一次可能已經頒了');
  expect(await flower()).toEqual({ n: 1, v: 0 });
  await panel.getByRole('button', { name: '關閉' }).click();
  await qc.getByTestId('quiz-award-open').click();
  await panel.getByRole('button', { name: /「神秘獎」的得獎者/ }).click();
  await panel.getByTestId('quiz-award-winners').getByRole('button', { name: /^作廢 李小華/ }).click();
  await panel.getByRole('button', { name: '確定作廢' }).click();
  await expect(panel.getByTestId('quiz-award-past')).toContainText('「神秘獎」0 位（另有 1 位已作廢）');
  await only();
  await expect(panel.getByTestId('quiz-award-done')).toContainText('「神秘獎」頒給 1 位');
  expect(await flower()).toEqual({ n: 2, v: 1 });

  // 審查回歸：有抽獎還沒揭曉時不能換舞台的排行，揭曉後才可以
  await dbAdmin(`insert into prizes (org_id, event_id, name, quantity, per_draw, rules) values ($1, $2, '頭獎', 1, 1,
    '{"requireEligible":false,"categories":[],"departments":[],"tags":[],"hiredOnOrBefore":null,"requireCheckedIn":false,"excludeWinners":false}'::jsonb)`, [ev!.org_id, eventId]);
  const draw = consolePage.getByTestId('draw-panel');
  await openTab(consolePage, 'draw');
  await draw.getByTestId('draw-reload').click();
  await openPrize(consolePage, /頭獎/);
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await draw.getByRole('button', { name: '確定開始' }).click();
  await openTab(consolePage, 'quiz');
  await expect(picker.getByTestId('quiz-rank-hold')).toBeVisible();
  await expect(picker.getByRole('button', { name: '各桌平均' })).toBeDisabled();
  await openTab(consolePage, 'draw');
  await draw.getByRole('button', { name: '揭曉', exact: true }).click();
  await openTab(consolePage, 'quiz');
  await expect(picker.getByTestId('quiz-rank-hold')).toHaveCount(0);

  // 舞台正在公布得獎者：按「各桌平均」會切回問答；結束後也能叫出個人排行，再換回結束畫面
  await picker.getByRole('button', { name: '各桌平均' }).click();
  await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'quiz');
  await expect(groups).toHaveCount(2);
  await picker.getByRole('button', { name: '個人排行' }).click();
  await expect(stagePage.getByTestId('stage-quiz-board').locator('li')).toHaveCount(5);
  await picker.getByRole('button', { name: '結束畫面' }).click();
  await expect(stage).toContainText('問答結束');

  // 同一份題庫的另一場、305 人並列第 1：分得出是哪一場；一次最多 300 位，照畫面分兩次頒；手機寬度不超出
  await dbAdmin('update events set activated_at = now(), attendee_limit = 1000 where id = $1', [eventId]);
  await dbAdmin(`with a as (insert into attendees (org_id, event_id, short_id, name) select $1, $2, 2000 + n, '並列者' || n from generate_series(1, 305) n returning id),
      g as (insert into quiz_games (org_id, event_id, quiz_id, quiz_name, questions, request_id, control_epoch, status, started_at)
        select org_id, event_id, quiz_id, quiz_name, questions, gen_random_uuid(), 0, 'ended', started_at - interval '1 hour' from quiz_games where id = $3 returning id)
    insert into quiz_answers (game_id, org_id, event_id, idx, attendee_id, choice, time_ms, reported_ms, observed_ms, correct, points) select g.id, $1, $2, 0, a.id, 0, 300, 300, 300, true, 500 from a, g`, [ev!.org_id, eventId, game!.id]);
  await consolePage.reload();
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  // 重新整理後設定區會自己跟到今晚流程的下一項，不一定停在「問答」：流程讀好之後再換過去
  await expect(async () => {
    await openTab(consolePage, 'quiz');
    await qc.getByTestId('quiz-award-open').click({ timeout: 15_000 }); // 雲端主機沒有顯示卡，三個立體畫面一起畫時一張要一秒多，給它時間站穩
  }).toPass({ timeout: 90_000 });
  const labels = await panel.getByTestId('quiz-award-game').locator('option').allTextContents();
  expect(labels).toHaveLength(2);
  for (const label of labels) expect(label).toMatch(/^頒獎題（.*\d{2}:\d{2} 開始）$/);
  await panel.getByTestId('quiz-award-game').selectOption({ index: 1 });
  await expect(rows).toHaveCount(305);
  await panel.getByRole('textbox', { name: '獎項名稱' }).fill('滿分獎');
  await expect(panel.getByTestId('quiz-award-many')).toContainText('一次最多頒給 300 位，現在勾了 305 位');
  await expect(panel.getByTestId('quiz-award-ask')).toBeDisabled();
  await consolePage.setViewportSize({ width: 320, height: 700 });
  await expectMobileLayoutOk(consolePage);
  await shot(consolePage, 't27-console-award-many-320');
  await panel.getByRole('button', { name: '勾還沒得獎的前 300 位' }).click();
  await panel.getByTestId('quiz-award-ask').click();
  await expect(panel.getByTestId('quiz-award-confirm')).toContainText('…等 300 位');
  await expectMobileLayoutOk(consolePage);
  await panel.getByRole('button', { name: '確定頒獎' }).click();
  await expect(panel.getByTestId('quiz-award-done')).toContainText('頒給 300 位');
  await expect(panel.getByTestId('quiz-award-ask')).toHaveText('頒給 5 位');

  // 後台的得獎清冊
  await page.goto('/app/');
  await page.getByRole('button', { name: OWN_EVENT }).click();
  const winners = page.getByTestId('winners-panel');
  await openAdmin(page, 'results');
  await expect(winners.getByTestId('winner-row').first()).toContainText('競賽');

  await phoneCtx.close();
  await organizer.close();
});
