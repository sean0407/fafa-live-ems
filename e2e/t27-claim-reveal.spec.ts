import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { addAttendee, createEvent, dbAdmin, expectMobileLayoutOk, login, loginAndCreateOrg, takeControl } from './helpers';

// 領獎說明（AC-DRW-13）、每個獎項的自動揭曉、舞台的作答進度條。

const shot = async (page: Page, name: string) => { if (process.env.FAFA_SHOT) await page.screenshot({ path: `${process.env.FAFA_SHOT}/${name}.png` }); };
const NOTE = '請到舞台左側服務台，九點半前領獎';
const SLOW = { timeout: 25_000 };

async function addPrize(page: Page, o: { name: string; quantity: number; auto?: number }): Promise<void> {
  const panel = page.getByTestId('prizes-panel');
  const before = await panel.getByTestId('prize-row').count();
  await panel.getByRole('button', { name: '新增獎項' }).click();
  await panel.getByLabel('獎項名稱').fill(o.name);
  await panel.getByLabel('數量').fill(String(o.quantity));
  await expect(panel.getByTestId('prize-auto-reveal')).toHaveValue('');
  if (o.auto) await panel.getByTestId('prize-auto-reveal').selectOption(String(o.auto));
  await panel.getByLabel('要已報到（人在現場）才能抽').uncheck();
  await panel.getByLabel('已經中過獎的人不再抽').uncheck();
  await panel.getByRole('button', { name: '新增這個獎項' }).click();
  await expect(panel.getByTestId('prize-row')).toHaveCount(before + 1);
}
async function openCheckin(page: Page): Promise<void> {
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');
}
async function openConsole(context: BrowserContext, page: Page): Promise<{ consolePage: Page; stage: Page }> {
  const [consolePage] = await Promise.all([context.waitForEvent('page'), page.getByRole('button', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const [stage] = await Promise.all([context.waitForEvent('page'), consolePage.getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  return { consolePage, stage };
}
/** 選獎項、開始抽（按到「確定開始」為止）。 */
async function start(consolePage: Page, prize: RegExp): Promise<void> {
  const draw = consolePage.getByTestId('draw-panel');
  await draw.getByTestId('draw-prizes').getByRole('button', { name: prize }).click();
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await draw.getByRole('button', { name: '確定開始' }).click();
  await expect(draw.getByTestId('draw-spinning')).toBeVisible();
}
/** 最後一輪抽獎：揭曉了幾次、從開始到揭曉隔多久（毫秒）。 */
const lastDraw = async (eventId: string) =>
  (await dbAdmin(`select d.id, (select count(*)::int from draw_actions a where a.draw_id = d.id and a.action = 'reveal') as reveals,
                    (select extract(epoch from min(a.at) - d.started_at) * 1000 from draw_actions a where a.draw_id = d.id)::float8 as ms
                  from draws d where d.event_id = $1 order by d.seq desc limit 1`, [eventId]))[0] as { id: string; reveals: number; ms: number | null };

test('後台寫領獎說明、設自動揭曉 → 舞台規則與得獎者手機看得到說明 → 時間到自己揭曉一次 → 按「先不要」就停 → 過了時間才回來、主控換人都改成手動', async ({ browser }) => {
  test.setTimeout(240_000);
  const organizer = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await organizer.newPage();
  const eventName = `自動揭曉 ${Date.now()}`;
  const email = await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  await addAttendee(page, { name: '王小明', employeeNo: 'E001' });
  const link = await page.getByTestId('personal-link').first().getAttribute('href');
  const eventId = (await dbAdmin('select id from events where name = $1', [eventName]))[0]!.id as string;

  // ---- 後台：領獎說明 ----
  const claim = page.getByTestId('claim-editor');
  await expect(claim.getByTestId('claim-save')).toBeDisabled();
  await claim.getByTestId('claim-text').fill('字'.repeat(81));
  await expect(claim.getByTestId('claim-count')).toHaveText('81／80 字');
  await expect(claim.getByTestId('claim-save')).toBeDisabled();
  await claim.getByTestId('claim-text').fill(`  ${NOTE}  `);
  await claim.getByTestId('claim-save').click();
  await expect(claim.getByRole('status')).toHaveCount(0);
  await expect(claim.getByTestId('claim-text')).toHaveValue(NOTE);
  expect((await dbAdmin("select settings->>'claim_note' as n from events where id = $1", [eventId]))[0]!.n).toBe(NOTE);
  // 舞台規則的預覽跟著換
  await expect(page.getByTestId('rules-preview').locator('li').last()).toHaveText(NOTE);

  // ---- 後台：獎項的揭曉方式 ----
  await addPrize(page, { name: '頭獎', quantity: 9, auto: 3 });
  await addPrize(page, { name: '二獎', quantity: 9, auto: 30 });
  const rows = page.getByTestId('prizes-panel').getByTestId('prize-row');
  await expect(rows.first()).toContainText('開始後 3 秒自動揭曉');
  for (const width of [320, 375]) {
    await page.setViewportSize({ width, height: 740 });
    await rows.first().getByRole('button', { name: '修改 頭獎' }).click();
    await expect(page.getByTestId('prize-auto-reveal')).toHaveValue('3');
    await expectMobileLayoutOk(page);
    await page.getByTestId('prize-auto-reveal').scrollIntoViewIfNeeded();
    await shot(page, `t27-admin-prize-${width}`);
    for (const id of ['prize-auto-reveal', 'claim-text', 'claim-save']) expect((await page.getByTestId(id).boundingBox())!.height, `${id} ${width}`).toBeGreaterThanOrEqual(44);
    await page.getByTestId('prize-form').getByRole('button', { name: '取消' }).click();
    await claim.scrollIntoViewIfNeeded();
    await shot(page, `t27-admin-claim-${width}`);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await openCheckin(page);

  const phoneCtx = await browser.newContext({ viewport: { width: 375, height: 720 }, isMobile: true });
  const phone = await phoneCtx.newPage();
  await phone.goto(link!);
  await expect(phone.getByTestId('attendee-scene')).not.toHaveAttribute('data-scene', '');

  const { consolePage, stage } = await openConsole(organizer, page);
  await consolePage.getByRole('button', { name: '抽獎規則', exact: true }).click();
  await expect(stage.getByTestId('rules-list').locator('li').last()).toHaveText(NOTE);

  // ---- 第 1 輪：不按，3 秒後自己揭曉，而且只送一次 ----
  const sent: string[] = [];
  consolePage.on('request', (r) => { if (r.url().endsWith('/draw/reveal')) sent.push(r.url()); });
  const draw = consolePage.getByTestId('draw-panel');
  const auto = draw.getByTestId('draw-auto');
  await draw.getByTestId('draw-prizes').getByRole('button', { name: /頭獎/ }).click();
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await expect(draw.getByTestId('draw-confirm')).toContainText('開始後 3 秒會自動揭曉。');
  await draw.getByRole('button', { name: '確定開始' }).click();
  await expect(auto).toHaveAttribute('data-do', 'wait');
  // 倒數的時候控台、舞台、手機都沒有得獎者
  await expect(stage.getByTestId('stage-draw')).toHaveAttribute('data-phase', 'spinning');
  await expect(draw).not.toContainText('王小明');
  await expect(phone.getByTestId('attendee-prize')).toHaveCount(0);
  await expect(draw.getByTestId('draw-result')).toContainText('王小明');
  await expect(stage.getByTestId('stage-draw')).toHaveAttribute('data-settled', 'true');
  await expect(stage.getByTestId('draw-winner')).toContainText('王小明');
  const first = await lastDraw(eventId);
  expect(first.reveals).toBe(1);
  expect(first.ms!).toBeGreaterThanOrEqual(3000);
  expect(first.ms!).toBeLessThan(6000);

  // 得獎者的手機：兌獎 QR 下面是主辦寫的領獎說明
  await expect(phone.getByTestId('redeem-qr')).toBeVisible();
  await expect(phone.getByTestId('prize-claim')).toHaveText(NOTE);
  // 寫到上限 80 個字也放得下
  const long = '請在九點半前到舞台左側服務台出示手機上的兌獎碼並簽名領獎；大型獎品由工作人員協助搬運，也可以登記地址寄送。'.padEnd(80, '長');
  await dbAdmin("update events set settings = jsonb_set(settings, '{claim_note}', to_jsonb($2::text)) where id = $1", [eventId, long]);
  await phone.reload();
  await expect(phone.getByTestId('prize-claim')).toHaveText(long);
  for (const width of [320, 375]) {
    await phone.setViewportSize({ width, height: 720 });
    await expectMobileLayoutOk(phone);
    const [qr, note] = [(await phone.getByTestId('redeem-qr').boundingBox())!, (await phone.getByTestId('prize-claim').boundingBox())!];
    expect(note.y, '領獎說明在 QR 下面').toBeGreaterThanOrEqual(qr.y + qr.height);
    await shot(phone, `t27-phone-claim-${width}`);
  }
  // 領過的獎不再顯示領獎說明
  await dbAdmin(`insert into prize_claims (id, winner_id, org_id, event_id, kind, method, source)
    select gen_random_uuid(), w.id, w.org_id, w.event_id, 'claim', 'search', 'online' from winners w where w.draw_id = $1`, [first.id]);
  await phone.reload();
  await expect(phone.getByTestId('attendee-prize')).toHaveAttribute('data-state', 'claimed');
  await expect(phone.getByTestId('prize-claim')).toHaveCount(0);

  // ---- 第 2 輪：按「先不要自動揭曉」，時間過了也不揭曉；重新整理還記得；自己按才揭曉 ----
  await start(consolePage, /頭獎/);
  await draw.getByRole('button', { name: '先不要自動揭曉' }).click();
  await expect(auto).toHaveAttribute('data-do', 'manual');
  await expect(auto).toContainText('這一輪不會自動揭曉');
  await consolePage.reload();
  await expect(draw.getByTestId('draw-auto')).toHaveAttribute('data-do', 'manual');
  await consolePage.waitForTimeout(5_500);
  expect((await lastDraw(eventId)).reveals).toBe(0);
  await expect(stage.getByTestId('stage-draw')).toHaveAttribute('data-phase', 'spinning');
  await draw.getByRole('button', { name: '揭曉', exact: true }).click();
  await expect(draw.getByTestId('draw-result')).toBeVisible();
  expect((await lastDraw(eventId)).reveals).toBe(1);
  // 第 1 輪自動送一次、第 2 輪自己按一次
  expect(sent).toHaveLength(2);

  // ---- 第 3 輪：控台關掉，過了時間才回來：不自己揭曉，請操作者按 ----
  await start(consolePage, /頭獎/);
  const consoleUrl = consolePage.url();
  await consolePage.goto('about:blank');
  await expect.poll(async () => (await dbAdmin('select extract(epoch from now() - max(started_at))::float8 as s from draws where event_id = $1', [eventId]))[0]!.s as number, SLOW).toBeGreaterThan(5.5);
  await consolePage.goto(consoleUrl);
  await expect(auto).toHaveAttribute('data-do', 'manual');
  await expect(auto).toContainText('已經過了自動揭曉的時間');
  await consolePage.waitForTimeout(1_000);
  expect((await lastDraw(eventId)).reveals).toBe(0);
  await draw.getByRole('button', { name: '揭曉', exact: true }).click();
  await expect(draw.getByTestId('draw-result')).toBeVisible();

  // ---- 第 4 輪（30 秒）：重新整理後接著倒數；手機寬度放得下；打開「整輪取消」就停下倒數；照樣能取消 ----
  await start(consolePage, /二獎/);
  await consolePage.waitForTimeout(2_000);
  await consolePage.reload();
  await expect(auto).toHaveAttribute('data-do', 'wait');
  expect(Number(await draw.getByTestId('draw-auto-left').textContent())).toBeLessThanOrEqual(28);
  for (const width of [320, 375]) {
    await consolePage.setViewportSize({ width, height: 740 });
    await expectMobileLayoutOk(consolePage);
    for (const b of await draw.getByTestId('draw-spinning').getByRole('button').all()) expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await draw.scrollIntoViewIfNeeded();
    await shot(consolePage, `t27-console-auto-${width}`);
  }
  await consolePage.setViewportSize({ width: 1280, height: 900 });
  await draw.getByTestId('draw-cancel').click();
  await draw.getByRole('button', { name: '不取消' }).click();
  await expect(auto).toHaveAttribute('data-do', 'manual');
  await draw.getByTestId('draw-cancel').click();
  await draw.getByRole('button', { name: '確定取消這一輪' }).click();
  await expect(draw.getByTestId('draw-ready')).toBeVisible();

  // ---- 第 5 輪：倒數中被另一台接手：兩台都不會自動揭曉 ----
  const other = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const pb = await other.newPage();
  await login(pb, email);
  const b = await other.newPage();
  await b.goto(consoleUrl);
  await expect(b.getByTestId('control-state')).toHaveAttribute('data-holder', 'other');
  // 倒數縮短成幾秒（只有測試這樣做），不必等 30 秒
  await dbAdmin("update prizes set auto_reveal = 10 where event_id = $1 and name = '二獎'", [eventId]);
  await start(consolePage, /二獎/);
  // 只能看的那一台不倒數
  await expect(b.getByTestId('draw-spinning')).toBeVisible();
  await expect(b.getByTestId('draw-auto')).toHaveCount(0);
  await b.getByTestId('control-takeover').click();
  await b.getByTestId('control-takeover-confirm').click();
  await expect(b.getByTestId('control-state')).toHaveAttribute('data-holder', 'me');
  await expect(b.getByTestId('draw-auto')).toContainText('主控換過手');
  await expect(consolePage.getByTestId('control-state')).toHaveAttribute('data-holder', 'other');
  await expect(consolePage.getByTestId('draw-auto')).toHaveCount(0);
  await expect.poll(async () => (await dbAdmin('select extract(epoch from now() - max(started_at))::float8 as s from draws where event_id = $1', [eventId]))[0]!.s as number, SLOW).toBeGreaterThan(12.5);
  expect((await lastDraw(eventId)).reveals).toBe(0);
  await b.getByTestId('draw-panel').getByRole('button', { name: '揭曉', exact: true }).click();
  await expect(b.getByTestId('draw-result')).toBeVisible();
  expect((await lastDraw(eventId)).reveals).toBe(1);
  await phoneCtx.close();
  await other.close();
  await organizer.close();
});

test('離線抽獎也會自動揭曉：重新整理後接著倒數，時間到寫一筆揭曉紀錄；舞台規則用同一句領獎說明', async ({ browser }) => {
  test.setTimeout(150_000);
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const eventName = `離線自動揭曉 ${Date.now()}`;
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  await addAttendee(page, { name: '王小明', employeeNo: 'E001' });
  const eventId = (await dbAdmin('select id from events where name = $1', [eventName]))[0]!.id as string;
  await page.getByTestId('claim-text').fill(NOTE);
  await page.getByTestId('claim-save').click();
  await expect(page.getByTestId('claim-editor').getByRole('status')).toHaveCount(0);
  await addPrize(page, { name: '頭獎', quantity: 5, auto: 8 });
  await openCheckin(page);
  const { consolePage, stage } = await openConsole(context, page);
  const card = consolePage.getByTestId('offline-card');
  await expect(card.getByTestId('offline-saved')).toContainText('名單 1 人');
  await card.getByTestId('offline-enter').click();
  await consolePage.getByText('全部名單都算已到（1 人）').click();
  await consolePage.getByTestId('offline-confirm').click();
  await expect(consolePage.getByTestId('console-offline')).toHaveText('離線');
  await expect(consolePage.getByTestId('offline-area')).toBeVisible();

  await consolePage.getByRole('button', { name: '抽獎規則', exact: true }).click();
  await expect(stage.getByTestId('rules-list').locator('li').last()).toHaveText(NOTE);

  await start(consolePage, /頭獎/);
  await expect(consolePage.getByTestId('draw-auto')).toHaveAttribute('data-do', 'wait');
  await consolePage.waitForTimeout(1_500);
  await consolePage.reload();
  await expect(consolePage.getByTestId('draw-auto')).toHaveAttribute('data-do', 'wait');
  await expect(consolePage.getByTestId('draw-panel')).not.toContainText('王小明');
  await expect(consolePage.getByTestId('draw-result')).toContainText('王小明');
  await expect(consolePage.getByTestId('offline-area')).toHaveAttribute('data-records', '2');
  await expect(consolePage.getByTestId('offline-backup-remind')).toBeVisible();
  // 線上的資料庫沒有被動到
  expect(await dbAdmin('select 1 from draws where event_id = $1', [eventId])).toHaveLength(0);
  await context.close();
});

test('舞台的作答進度條：分母是連著的手機數，隨作答往前走，公布答案後收起來', async ({ browser }) => {
  test.setTimeout(150_000);
  const organizer = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await organizer.newPage();
  const eventName = `作答進度 ${Date.now()}`;
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  const names = ['王小明', '李小華', '陳大文', '林美玲', '張志豪'];
  for (const [i, name] of names.entries()) await addAttendee(page, { name, employeeNo: `Q00${i + 1}` });
  const links = await page.getByTestId('personal-link').evaluateAll((els) => els.map((e) => (e as HTMLAnchorElement).href));
  const ev = (await dbAdmin('select id, org_id from events where name = $1', [eventName]))[0] as { id: string; org_id: string };
  const quiz = (await dbAdmin('insert into quizzes (org_id, event_id, name, position) values ($1, $2, $3, 1) returning id', [ev.org_id, ev.id, '暖身題']))[0]!.id as string;
  await dbAdmin(`insert into questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points)
    values ($1, $2, $3, 1, 'truefalse', '尾牙在晚上舉行', '["對","錯"]', 0, 60, 'standard')`, [ev.org_id, ev.id, quiz]);
  await openCheckin(page);
  const { consolePage, stage } = await openConsole(organizer, page);
  await stage.setViewportSize({ width: 1920, height: 1080 });
  // 五個人裡只有四個人開著手機：分母是 4，不是名單的 5
  const phones: Page[] = [];
  for (const link of links.slice(0, 4)) {
    const phone = await (await browser.newContext({ viewport: { width: 375, height: 700 }, isMobile: true })).newPage();
    await phone.goto(link);
    await expect(phone.getByTestId('attendee-scene')).not.toHaveAttribute('data-scene', '');
    phones.push(phone);
  }
  const qc = consolePage.getByTestId('quiz-console');
  await qc.getByRole('button', { name: '開始問答' }).click();
  await expect(stage.getByTestId('stage-quiz')).toHaveAttribute('data-phase', 'lobby');
  await qc.getByTestId('quiz-main').click();
  await expect(stage.getByTestId('stage-quiz')).toHaveAttribute('data-phase', 'open', SLOW);
  const bar = stage.getByTestId('stage-quiz-progress');
  await expect(bar).toHaveAttribute('aria-valuenow', '0');
  await phones[0]!.getByTestId('quiz-option').first().click();
  await expect(bar).toHaveAttribute('aria-valuenow', '25');
  for (const i of [1, 2]) await phones[i]!.getByTestId('quiz-option').first().click();
  await expect(bar).toHaveAttribute('aria-valuenow', '75');
  await expect(stage.getByTestId('stage-quiz-count')).toContainText('3');
  await expect.poll(() => bar.evaluate((el) => Math.round((el.firstElementChild!.getBoundingClientRect().width / el.clientWidth) * 100))).toBeGreaterThan(65);
  await shot(stage, 't27-stage-progress');
  await phones[3]!.getByTestId('quiz-option').nth(1).click();
  await expect(bar).toHaveAttribute('aria-valuenow', '100');
  // 手機的畫面與訊息都沒有人數
  await expect(phones[0]!.getByTestId('stage-quiz-progress')).toHaveCount(0);
  await qc.getByRole('button', { name: '提前結束本題' }).click();
  await expect(qc.getByTestId('quiz-phase')).toHaveText('已截止', SLOW);
  await qc.getByTestId('quiz-main').click();
  await expect(stage.getByTestId('stage-quiz')).toHaveAttribute('data-phase', 'reveal');
  await expect(bar).toHaveCount(0);
  await organizer.close();
});
