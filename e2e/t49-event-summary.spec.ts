import { mkdirSync } from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { createEvent, dbAdmin, EVENT_DATE, expectMobileLayoutOk, loginAndCreateOrg, openAdmin, OWN_EVENT, takeControl } from './helpers';

// 活動成果與抽獎說明（可列印、沒有姓名）；手機中獎畫面與舞台得獎者總覽標出加碼、指定頒獎、問答頒獎。
// 用長獎項名、長部門名、很多獎項量 320、375、390、1366 四種寬度。設 SHOTS=資料夾 會存截圖。

const WIDTHS = [320, 375, 390, 1366];
const DEPT = '亞太區企業客戶暨策略夥伴發展事業群第二處';
const LONG_PRIZE = '年度特別大獎：雙人來回機票與五星級飯店三天兩夜住宿券（含早餐與接送）';
const LONG_NAME = '歐陽上官慕容諸葛司徒';

async function shot(page: Page, name: string, fullPage = true): Promise<void> {
  if (!process.env.SHOTS) return;
  mkdirSync(process.env.SHOTS, { recursive: true });
  await page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage });
}
async function everyWidth(page: Page, name: string, look?: () => Promise<void>): Promise<void> {
  const before = page.viewportSize();
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: width < 500 ? 780 : 860 });
    await expectMobileLayoutOk(page);
    await look?.();
    await shot(page, `${name}-${width}`);
  }
  await page.setViewportSize(before!);
}
/** 有字的東西不能被擠成直排 */
const wideEnough = async (what: Locator, min: number) => {
  for (const w of await what.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().width))) expect(w).toBeGreaterThanOrEqual(min);
};

/** 直接寫進資料庫：抽獎、頒獎、領獎本身由 t08、t10、t29 檢查 */
async function seedEvent(id: string, people: number): Promise<{ org: string; at: (hhmm: string) => string }> {
  const org = (await dbAdmin('select org_id from events where id = $1', [id]))[0]!.org_id as string;
  await dbAdmin("update events set activated_at = now(), attendee_limit = 1000, status = 'checkin_open' where id = $1", [id]);
  await dbAdmin(`select app.attendee_insert($1, $2, jsonb_build_object('name', $3::text || n, 'employee_no', 'E' || lpad(n::text, 4, '0'),
      'department', case n % 12 when 0 then $4::text when 1 then null else '第 ' || n % 12 || ' 事業處' end), 'manual', null, null) from generate_series(1, $5::int) n`, [org, id, LONG_NAME, DEPT, people]);
  return { org, at: (hhmm) => `${EVENT_DATE}T${hhmm}:00+08:00` };
}
interface Round { prize: string; kind?: string; count: number; at: string; redraw?: boolean; offline?: boolean; cancel?: string; quiz?: object; attendance?: string; voids?: number; as?: string }
let round = 0;
async function addRound(event: string, org: string, r: Round): Promise<void> {
  const kind = r.kind ?? 'normal';
  const award = kind === 'assigned' || kind === 'contest';
  const rules = { requireEligible: true, requireCheckedIn: !award, excludeWinners: !award, categories: [], departments: [], tags: [], hiredOnOrBefore: null };
  await dbAdmin(`insert into prizes (event_id, org_id, name, quantity, per_draw, rules, kind) select $1, $2, $3, 50, 10, $4::jsonb, $5
    where not exists (select 1 from prizes where event_id = $1 and name = $3)`, [event, org, r.prize, JSON.stringify(rules), kind]);
  const [d] = await dbAdmin(`insert into draws (event_id, org_id, prize_id, round, request_id, count, pool_size, pool_hash, rules, rng, control_epoch, source, kind, started_at)
    select $1, $2, p.id, $4, gen_random_uuid(), $5, 86, repeat('0', 64), $6::jsonb, 'test', 0, $7, $8, $9 from prizes p where p.event_id = $1 and p.name = $3 returning id`,
  [event, org, r.prize, ++round, r.count, JSON.stringify({ prize: { name: r.as ?? r.prize, kind }, rules, ...(r.quiz ? { quiz: r.quiz } : {}), ...(r.attendance ? { attendance: r.attendance } : {}) }),
    r.offline ? 'offline' : 'online', award ? 'assigned' : r.redraw ? 'redraw' : 'draw', r.at]);
  // 每一輪從還沒得獎的人裡照編號拿，第一個永遠是編號最小的那一位之後
  await dbAdmin(`insert into winners (draw_id, event_id, org_id, prize_id, attendee_id, position, name, department)
    select d.id, d.event_id, d.org_id, d.prize_id, a.id, row_number() over (order by a.employee_no), a.name, a.department from draws d,
      lateral (select * from attendees where event_id = d.event_id and id not in (select attendee_id from winners where event_id = d.event_id) order by employee_no limit $2) a where d.id = $1`, [d!.id, r.count]);
  await dbAdmin("insert into draw_actions (draw_id, event_id, org_id, action, reason, control_epoch) values ($1, $2, $3, $4, $5, 0)", [d!.id, event, org, r.cancel ? 'cancel' : 'reveal', r.cancel ?? null]);
  if (r.voids) await dbAdmin("insert into winner_actions (winner_id, event_id, org_id, action, reason, return_to_pool, control_epoch) select id, event_id, org_id, 'void', 'absent', position = 1, 0 from winners where draw_id = $1 order by position limit $2", [d!.id, r.voids]);
}

test('活動成果：數字對、沒有姓名、能列印；抽獎說明列出每一輪；名單刪除後寫清楚，不寫 0', async ({ page }) => {
  test.setTimeout(240_000);
  await loginAndCreateOrg(page);
  const name = `115 年度全體同仁暨眷屬尾牙晚會 ${Date.now()}`;
  await createEvent(page, name);
  const id = (await dbAdmin('select id from events where name = $1', [name]))[0]!.id as string;

  // 還沒有名單：不寫 0%
  await page.goto(`/app/summary/${id}`);
  await expect(page.getByTestId('stat-checkin')).toHaveText('報到率還沒有名單');
  await expect(page.getByTestId('stat-prizes')).toHaveText('得獎沒有得獎紀錄');
  await expect(page.getByTestId('summary-running')).toBeVisible();
  await expect(page.getByTestId('summary-late')).toHaveText('補傳離線紀錄後，次數可能改變。');
  // 沒開通的試用活動到期會整場刪除：寫那個時間，不是活動後 90 天
  await expect(page.getByTestId('summary-until')).toContainText('沒開通會整場刪除');
  await everyWidth(page, 'result-trial');
  await expect(page.getByTestId('summary-sheet')).not.toContainText('0%');
  await page.getByTestId('summary-draws').click();
  await expect(page.getByTestId('draws-empty')).toBeVisible();

  const { org, at } = await seedEvent(id, 120);
  const checkin = (from: number, to: number, when: string) => dbAdmin(`insert into checkin_events (id, org_id, event_id, attendee_id, kind, method, source, occurred_at)
    select gen_random_uuid(), org_id, event_id, id, 'checkin', 'search', 'online', $4 from attendees where event_id = $1 and employee_no between $2 and $3`, [id, `E${String(from).padStart(4, '0')}`, `E${String(to).padStart(4, '0')}`, when]);
  await checkin(4, 30, at('17:50'));
  await checkin(31, 95, at('18:20'));
  await checkin(96, 103, at('18:40'));

  await addRound(id, org, { prize: LONG_PRIZE, count: 3, at: at('19:01'), cancel: 'host', as: '頭獎：雙人來回機票與五星級飯店三天兩夜住宿券' });
  await addRound(id, org, { prize: LONG_PRIZE, count: 5, at: at('19:03'), voids: 2 });
  await addRound(id, org, { prize: LONG_PRIZE, count: 2, at: at('19:06'), redraw: true });
  for (let i = 0; i < 12; i++) await addRound(id, org, { prize: `第 ${i + 2} 獎`, count: 2, at: at(`19:${20 + i}`) });
  await addRound(id, org, { prize: '離線備援獎', count: 1, at: at('19:40'), offline: true, attendance: 'all' });
  await addRound(id, org, { prize: '總經理加碼紅包', kind: 'bonus', count: 3, at: at('19:45') });
  await addRound(id, org, { prize: '年度特別貢獻獎', kind: 'assigned', count: 1, at: at('18:58') });
  await addRound(id, org, { prize: '知識王獎', kind: 'contest', count: 2, at: at('20:05'), quiz: { name: '尾牙知識王', top: 3, skipped: [1, 3, 3] } });
  // 離線抽的那一位與資格不符，主辦決定保留；另外還有一筆沒決定
  await dbAdmin(`insert into reconcile_items (org_id, event_id, kind, key, winner_id, draw_id, status) select w.org_id, w.event_id, 'offline_check', w.id::text, w.id, w.draw_id, 'kept'
    from winners w join draws d on d.id = w.draw_id where w.event_id = $1 and d.source = 'offline'`, [id]);
  await dbAdmin("insert into reconcile_items (org_id, event_id, kind, key) values ($1, $2, 'chain_gap', 'x')", [org, id]);
  await dbAdmin(`insert into prize_claims (id, winner_id, org_id, event_id, kind, method, source) select gen_random_uuid(), w.id, w.org_id, w.event_id, 'claim', 'search', 'online'
    from winners w join draw_actions x on x.draw_id = w.draw_id and x.action = 'reveal' where w.event_id = $1 and w.id not in (select winner_id from winner_actions) order by w.name limit 30`, [id]);
  const questions = JSON.stringify([1, 2].map((n) => ({ kind: 'single', text: `第 ${n} 題`, options: ['甲', '乙'], answer: 0, limit: 10, points: 'standard' })));
  await dbAdmin(`insert into quiz_games (org_id, event_id, quiz_name, mode, questions, request_id, control_epoch, status, ended_at, teams)
    select $1, $2, x.n, x.m, $3::jsonb, gen_random_uuid(), 0, 'ended', now(), x.t::jsonb from (values ('尾牙知識王：公司大小事與年度回顧綜合題', 'solo', null), ('各桌搶答', 'stage', '[{"name":"甲"},{"name":"乙"}]')) x(n, m, t)`, [org, id, questions]);
  await dbAdmin(`insert into quiz_answers (game_id, org_id, event_id, idx, attendee_id, choice, time_ms, reported_ms, observed_ms, correct, points)
    select g.id, g.org_id, g.event_id, q, a.id, 0, 900, 900, 900, (a.short_id + q) % 3 > 0, 0 from quiz_games g, generate_series(0, 1) q, lateral (select * from attendees where event_id = g.event_id order by employee_no limit 80) a
    where g.event_id = $1 and g.mode = 'solo'`, [id]);
  await dbAdmin("update events set status = 'ended' where id = $1", [id]);

  // 從活動頁進得去：總覽與「現場 → 結果」
  await page.goto('/app/');
  await page.getByRole('button', { name: OWN_EVENT }).click();
  await expect(page.getByTestId('overview-report')).toBeVisible();
  await everyWidth(page, 'overview-entry');
  await openAdmin(page, 'results');
  await expect(page.getByTestId('report-panel')).toBeVisible();
  await everyWidth(page, 'results-entry');
  const [report] = await Promise.all([page.context().waitForEvent('page'), page.getByRole('link', { name: '看活動成果' }).last().click()]);

  const stat = (key: string) => report.getByTestId(`stat-${key}`);
  await expect(stat('checkin')).toHaveText('報到率83.3%實到 100 人／應到 120 人');
  await expect(stat('peak')).toHaveText('最多人報到的時段18:15–18:3015 分鐘內 65 人');
  // 5-2+2+24+1+3+1+2 = 36 人次；18 個獎項裡算有得獎的
  await expect(stat('prizes')).toHaveText('得獎36 人次17 個獎項，其中指定頒獎 1 人次、問答頒獎 2 人次');
  await expect(stat('claimed')).toHaveText('領獎率83.3%已領 30／36 份');
  await expect(stat('quiz')).toContainText('80 人');
  await expect(stat('correct')).toContainText('／作答 160 題次');
  await expect(report.getByTestId('summary-running')).toHaveCount(0);
  await expect(report.getByTestId('summary-until')).toContainText('報到與問答的數字保存到');
  await expect(report.getByTestId('summary-reconcile')).toContainText('1 筆');
  await expect(report.getByTestId('summary-late')).toBeVisible();
  await expect(report.getByTestId('summary-departments').locator('tbody tr')).toHaveCount(12);
  await expect(report.getByTestId('summary-departments')).toContainText('沒有填部門');
  await everyWidth(report, 'result', async () => { await wideEnough(report.locator('.sum-table tbody th'), 90); await wideEnough(report.locator('.sum-stat'), 200); });

  // 抽獎說明：每一輪照開始時間編號；作廢、重抽、取消、離線、沒報到都寫出來；頒獎分開列
  await report.getByTestId('summary-draws').click();
  await expect(report).toHaveURL(/view=draws$/);
  const rounds = report.getByTestId('summary-prize').first().getByTestId('summary-round');
  await expect(rounds).toHaveCount(3);
  await expect(rounds.nth(0)).toContainText('第 2 次19:01');
  // 改過名：每一輪寫當時的名稱（和稽核匯出一樣）
  await expect(rounds.nth(0)).toContainText('當時名稱：頭獎：雙人來回');
  await expect(rounds.nth(1)).toContainText(`當時名稱：${LONG_PRIZE}`);
  await expect(rounds.nth(0)).toContainText('沒有揭曉就取消：主持人要求重來');
  await expect(rounds.nth(1)).toContainText('符合資格 86 人，抽 5 位');
  await expect(rounds.nth(1)).toContainText('作廢 2 位：不在場');
  await expect(rounds.nth(2)).toContainText('重抽，補作廢空出來的名額');
  await expect(report.getByTestId('summary-total')).toHaveText('共抽獎 17 次，揭曉 16 次，取消 1 次。作廢 2 位得獎者，重抽 1 次。離線模式抽的 1 次。');
  await expect(report.getByTestId('summary-prize').filter({ hasText: '離線備援獎' })).toContainText('這輪把名單上的人都當作已報到');
  await expect(report.getByTestId('summary-prize').filter({ hasText: '離線備援獎' })).toContainText('有 1 位與資格不符，主辦決定保留');
  // 大家一樣的資格只寫一次，不同的那個獎項自己寫
  await expect(report.getByTestId('summary-common')).toContainText('要已報到；中過獎的不再抽');
  await expect(rounds.locator('xpath=../..').first()).not.toContainText('資格：');
  await expect(report.getByTestId('summary-how')).toContainText('由主控電腦');
  await expect(report.getByTestId('summary-sheet')).not.toContainText(/沒有網路|沒有報到資料/);
  // 獎池另外的規則：這場用到的才列（知識王在最後才頒，影響不到前面的抽獎）
  await expect(report.getByTestId('summary-pool')).toHaveText(['指定頒獎不算中過獎，得獎者還是可以抽獎。', '作廢後放回獎池的人，可以再抽別的獎項。', '作廢後沒有放回獎池的人，當作中過獎。', '作廢的人不會再抽中同一個獎項。']);
  await expect(report.getByTestId('summary-awards').getByTestId('summary-round')).toHaveCount(2);
  await expect(report.getByTestId('summary-awards')).toContainText('問答「尾牙知識王」的前 3 名');
  await expect(report.getByTestId('summary-awards')).toContainText('第 1 名有 1 位、第 3 名有 2 位沒有頒');
  await everyWidth(report, 'draws', async () => { await wideEnough(report.locator('.sum-what'), 200); });
  // 兩份都沒有姓名、員工編號
  for (const v of ['result', 'draws']) {
    await report.getByTestId(`summary-${v}`).click();
    expect(await report.locator('body').innerText()).not.toMatch(/歐陽|E\d{4}/);
  }

  // 列印：上面那一塊不印，A4 寬度放得下
  await report.emulateMedia({ media: 'print' });
  await report.setViewportSize({ width: 688, height: 1017 });
  for (const v of ['draws', 'result']) {
    await report.emulateMedia({ media: 'screen' });
    await report.getByTestId(`summary-${v}`).click();
    await report.emulateMedia({ media: 'print' });
    await expect(report.locator('.sum-bar')).toBeHidden();
    await expectMobileLayoutOk(report);
    await shot(report, `print-${v}`);
    if (process.env.SHOTS) await report.pdf({ path: `${process.env.SHOTS}/print-${v}.pdf`, preferCSSPageSize: true }).catch(() => undefined);
  }
  await report.emulateMedia({ media: 'screen' });

  // 名單到期刪除：報到與問答寫「沒有保留」，得獎與抽獎的紀錄還在
  await dbAdmin("select app.purge_event($1, 'event_data', null)", [id]);
  await report.reload();
  await expect(stat('checkin')).toHaveText('報到率名單已刪除，這個數字沒有保留');
  await expect(stat('quiz')).toHaveText('問答名單已刪除，這個數字沒有保留');
  await expect(stat('prizes')).toContainText('36 人次');
  await expect(report.getByTestId('summary-until')).toHaveCount(0);
  await expect(report.getByTestId('summary-games').locator('tbody tr').filter({ hasText: '尾牙知識王' }).locator('td')).toHaveText(['沒有保留', '沒有保留']);
  await expect(report.getByTestId('summary-games').locator('tbody tr').filter({ hasText: '各桌搶答' }).locator('td').last()).toHaveText('－');
  await everyWidth(report, 'result-purged', async () => { await wideEnough(report.locator('.sum-table tbody th'), 90); });
  await report.getByTestId('summary-draws').click();
  await expect(rounds.nth(1)).toContainText('作廢 2 位：不在場');
  await expect(report.getByTestId('summary-how')).toContainText('有沒有報到已經查不到');
  await expect(report.getByTestId('summary-sheet')).not.toContainText('沒有報到紀錄');
});

test('得獎來源：手機中獎卡與舞台得獎者總覽標出加碼、指定頒獎、問答頒獎，一般抽獎不標', async ({ browser }) => {
  test.setTimeout(420_000);
  const organizer = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await organizer.newPage();
  await loginAndCreateOrg(page);
  const name = `得獎來源 ${Date.now()}`;
  await createEvent(page, name);
  const [ev] = await dbAdmin('select id, code from events where name = $1', [name]);
  const id = ev!.id as string;
  const { org, at } = await seedEvent(id, 40);
  await addRound(id, org, { prize: '三獎', count: 1, at: at('19:00') });
  await addRound(id, org, { prize: `${LONG_PRIZE}加碼`, kind: 'bonus', count: 24, at: at('19:10') });
  await addRound(id, org, { prize: '年度特別貢獻獎', kind: 'assigned', count: 1, at: at('19:20') });
  await addRound(id, org, { prize: '知識王獎', kind: 'contest', count: 3, at: at('19:30') });
  // 同一位四種都得：得獎紀錄不能改，另外補三筆
  await dbAdmin(`insert into winners (draw_id, event_id, org_id, prize_id, attendee_id, position, name, department)
    select d.id, d.event_id, d.org_id, d.prize_id, a.id, 50, a.name, a.department from draws d join prizes p on p.id = d.prize_id, lateral (select * from attendees where event_id = d.event_id order by employee_no limit 1) a
    where d.event_id = $1 and p.kind <> 'normal'`, [id]);
  await dbAdmin(`insert into prize_claims (id, winner_id, org_id, event_id, kind, method, source) select gen_random_uuid(), w.id, w.org_id, w.event_id, 'claim', 'search', 'online'
    from winners w join prizes p on p.id = w.prize_id where w.event_id = $1 and w.position = 50 and p.kind = 'contest'`, [id]);

  await page.goto('/app/');
  await page.getByRole('button', { name: OWN_EVENT }).click();
  await openAdmin(page, 'roster');
  const link = (await page.getByTestId('attendee-row').filter({ hasText: 'E0001' }).getByTestId('personal-link').getAttribute('href'))!;
  const phone = await (await browser.newContext({ viewport: { width: 375, height: 780 } })).newPage();
  await phone.goto(link);
  const prizes = phone.getByTestId('attendee-prize');
  await expect(prizes).toHaveCount(4, { timeout: 20_000 });
  const source = (text: string) => prizes.filter({ hasText: text }).getByTestId('prize-source');
  await expect(source('雙人來回機票')).toHaveText('加碼');
  await expect(source('年度特別貢獻獎')).toHaveText('指定頒獎');
  await expect(source('知識王獎')).toHaveText('問答頒獎');
  await expect(source('三獎')).toHaveCount(0);
  await everyWidth(phone, 'phone');

  await openAdmin(page, 'live');
  const [consolePage] = await Promise.all([organizer.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線', { timeout: 15_000 });
  await takeControl(consolePage);
  const [stage] = await Promise.all([organizer.waitForEvent('page'), consolePage.getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true', { timeout: 15_000 });
  await consolePage.getByRole('button', { name: '得獎者總覽', exact: true }).click();
  // 自動輪播：等每一種都出現過
  for (const [prize, tag] of [['三獎', null], ['加碼', '加碼'], ['年度特別貢獻獎', '指定頒獎'], ['知識王獎', '問答頒獎']] as const) {
    await stage.setViewportSize({ width: 1920, height: 1080 });
    await expect(stage.getByTestId('winners-prize')).toContainText(prize, { timeout: 60_000 });
    if (tag) await expect(stage.getByTestId('winners-source')).toHaveText(tag); else await expect(stage.getByTestId('winners-source')).toHaveCount(0);
    await expectMobileLayoutOk(stage);
    await shot(stage, `stage-${tag ?? '一般'}-1920`, false);
    await stage.setViewportSize({ width: 1280, height: 720 });
    await expectMobileLayoutOk(stage);
    await shot(stage, `stage-${tag ?? '一般'}-1280`, false);
  }
  // 另外三種主題：標示、長獎項名與人數擠在同一塊，不能互相蓋到
  for (const theme of ['newspaper', 'broadcast', 'ticket']) {
    await dbAdmin("update events set theme = $2 where id = $1", [id, theme]);
    await stage.reload();
    await expect(stage.locator('.stage-frame')).toHaveAttribute('data-theme', theme, { timeout: 15_000 });
    for (const [width, height] of [[1920, 1080], [1280, 720]] as const) {
      await stage.setViewportSize({ width, height });
      for (const tag of ['加碼', '問答頒獎']) {
        await expect(stage.getByTestId('winners-source')).toHaveText(tag, { timeout: 60_000 });
        await expectMobileLayoutOk(stage);
        const [t, p] = [(await stage.getByTestId('winners-source').boundingBox())!, (await stage.getByTestId('winners-prize').boundingBox())!];
        expect(t.y + t.height <= p.y + 1 || t.x + t.width <= p.x + 1, `${theme} ${width} ${tag}`).toBe(true);
        await shot(stage, `stage-${theme}-${tag}-${width}`, false);
      }
    }
  }
});
