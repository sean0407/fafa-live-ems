import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { addAttendee, createEvent, dbAdmin, expectMobileLayoutOk, login, loginAndCreateOrg, takeControl, openTab, openAdmin, openPrize, putScene } from './helpers';

// 領獎說明（AC-DRW-13）、每個獎項的自動揭曉、舞台的作答進度條。

const shot = async (page: Page, name: string) => { if (process.env.FAFA_SHOT) await page.screenshot({ path: `${process.env.FAFA_SHOT}/${name}.png` }); };
const NOTE = '請到舞台左側服務台，九點半前領獎';
const SLOW = { timeout: 25_000 };

async function addPrize(page: Page, o: { name: string; quantity: number; auto?: number }): Promise<void> {
  const panel = page.getByTestId('prizes-panel');
  await openAdmin(page, 'prizes');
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
  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');
}
async function openConsole(context: BrowserContext, page: Page): Promise<{ consolePage: Page; stage: Page }> {
  const [consolePage] = await Promise.all([context.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const [stage] = await Promise.all([context.waitForEvent('page'), consolePage.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  return { consolePage, stage };
}
/** 選獎項、開始抽（按到「確定開始」為止）。 */
async function start(consolePage: Page, prize: RegExp): Promise<void> {
  const draw = consolePage.getByTestId('draw-panel');
  // 剛取消一輪：同一個獎還在大螢幕上等著開始，不用再播一次
  if (!(await draw.getByTestId('draw-ready').filter({ hasText: prize }).isVisible())) await openPrize(draw, prize);
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await draw.getByRole('button', { name: '確定開始' }).click();
  await expect(draw.getByTestId('draw-spinning')).toBeVisible();
}
/** 最後一輪抽獎：揭曉了幾次、從開始到揭曉隔多久（毫秒）。 */
const lastDraw = async (eventId: string) =>
  (await dbAdmin(`select d.id, (select count(*)::int from draw_actions a where a.draw_id = d.id and a.action = 'reveal') as reveals,
                    (select extract(epoch from min(a.at) - d.started_at) * 1000 from draw_actions a where a.draw_id = d.id)::float8 as ms
                  from draws d where d.event_id = $1 order by d.seq desc limit 1`, [eventId]))[0] as { id: string; reveals: number; ms: number | null };

/**
 * 揭曉之前控台不能透露是誰。只排除兩個地方：大螢幕的縮圖（轉動中輪播的是候選人的名字，和舞台一樣，
 * 名單只有一個人時就是那個名字）與「還沒到的人」名單。其他地方（按鈕、說明、獎項、得獎紀錄）一個字都不能有。
 */
async function noWinnerYet(page: Page, name: string) {
  const text = await page.locator('main').evaluate((main) => {
    const copy = main.cloneNode(true) as HTMLElement;
    for (const x of copy.querySelectorAll('.stage-live, [data-testid="board-missing"]')) x.remove();
    return copy.textContent ?? '';
  });
  // 縮圖裡輪播名字可以，但不能已經畫成得獎者
  await expect(page.locator('.air .stage-live [data-testid="stage-draw"][data-phase="revealed"]')).toHaveCount(0);
  expect(text).toContain('揭曉');
  expect(text).not.toContain(name);
}

test('後台寫領獎說明、設自動揭曉 → 舞台規則與得獎者手機看得到說明 → 時間到自己揭曉一次 → 按「先不要」就停 → 過了時間才回來、主控換人都改成手動', async ({ browser }) => {
  test.setTimeout(240_000);
  const organizer = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await organizer.newPage();
  const eventName = `自動揭曉 ${Date.now()}`;
  const email = await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  await addAttendee(page, { name: '王小明', employeeNo: 'E001' });
  await openAdmin(page, 'roster');
  const link = await page.getByTestId('personal-link').first().getAttribute('href');
  const eventId = (await dbAdmin('select id from events where name = $1', [eventName]))[0]!.id as string;

  // ---- 後台：領獎說明 ----
  const claim = page.getByTestId('claim-editor');
  await openAdmin(page, 'rules');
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
  await expect(page.getByTestId('preview-stage').getByTestId('rules-list').locator('li').last()).toHaveText(NOTE);
  await expect(page.getByTestId('preview-claim')).toHaveText(NOTE);

  // ---- 後台：獎項的揭曉方式 ----
  await addPrize(page, { name: '頭獎', quantity: 9, auto: 3 });
  await addPrize(page, { name: '二獎', quantity: 9, auto: 30 });
  const rows = page.getByTestId('prizes-panel').getByTestId('prize-row');
  await openAdmin(page, 'prizes');
  await expect(rows.first()).toContainText('開始後 3 秒自動揭曉');
  for (const width of [320, 375]) {
    await page.setViewportSize({ width, height: 740 });
    await openAdmin(page, 'prizes');
    await rows.first().getByRole('button', { name: '修改 頭獎' }).click();
    await expect(page.getByTestId('prize-auto-reveal')).toHaveValue('3');
    await expectMobileLayoutOk(page);
    await page.getByTestId('prize-auto-reveal').scrollIntoViewIfNeeded();
    await shot(page, `t27-admin-prize-${width}`);
    const tall = async (id: string) => expect((await page.getByTestId(id).boundingBox())!.height, `${id} ${width}`).toBeGreaterThanOrEqual(44);
    await tall('prize-auto-reveal');
    await openAdmin(page, 'prizes');
    await page.getByTestId('prize-form').getByRole('button', { name: '取消' }).click();
    await openAdmin(page, 'rules');
    for (const id of ['claim-text', 'claim-save']) await tall(id);
    await expectMobileLayoutOk(page);
    await claim.scrollIntoViewIfNeeded();
    await shot(page, `t27-admin-claim-${width}`);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await openCheckin(page);

  const phoneCtx = await browser.newContext({ viewport: { width: 375, height: 720 }, isMobile: true });
  const phone = await phoneCtx.newPage();
  await phone.goto(link!);
  await expect(phone.getByTestId('attendee-scene')).toHaveAttribute('data-scene', /.+/);

  const { consolePage, stage } = await openConsole(organizer, page);
  await putScene(consolePage, '抽獎規則');
  await expect(stage.getByTestId('rules-list').locator('li').last()).toHaveText(NOTE);

  // ---- 第 1 輪：不按，3 秒後自己揭曉，而且只送一次 ----
  const sent: string[] = [];
  consolePage.on('request', (r) => { if (r.url().endsWith('/draw/reveal')) sent.push(r.url()); });
  const draw = consolePage.getByTestId('draw-panel');
  const auto = draw.getByTestId('draw-auto');
  await openPrize(draw, /頭獎/);
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await expect(draw.getByTestId('draw-confirm')).toContainText('開始後 3 秒會自動揭曉。');
  await draw.getByRole('button', { name: '確定開始' }).click();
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

  // 作廢的獎也不顯示（作廢的當事人只看到說明請洽工作人員）
  await dbAdmin(`insert into prize_claims (id, winner_id, org_id, event_id, kind, method, source)
    select gen_random_uuid(), w.id, w.org_id, w.event_id, 'cancel', 'search', 'online' from winners w where w.draw_id = $1`, [first.id]);
  await phone.reload();
  await expect(phone.getByTestId('prize-claim')).toHaveCount(1);
  await dbAdmin(`insert into winner_actions (winner_id, org_id, event_id, action, reason, return_to_pool, actor_user_id, control_epoch)
    select w.id, w.org_id, w.event_id, 'void', 'mistake', true, d.actor_user_id, d.control_epoch from winners w join draws d on d.id = w.draw_id where d.id = $1`, [first.id]);
  await phone.reload();
  await expect(phone.getByTestId('attendee-prize')).toHaveAttribute('data-state', 'void');
  await expect(phone.getByTestId('prize-claim')).toHaveCount(0);

  // ---- 第 2 輪：按「先不要自動揭曉」，時間過了也不揭曉；重新整理還記得；自己按才揭曉 ----
  await openTab(consolePage, 'draw');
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
  await expect(auto).toHaveAttribute('data-do', 'wait');
  // 倒數的時候控台、舞台、手機都沒有得獎者（手機上只有第 1 輪領過的那一個）
  await expect(stage.getByTestId('stage-draw')).toHaveAttribute('data-phase', 'spinning');
  await noWinnerYet(consolePage, '王小明');
  await expect(stage.getByTestId('draw-winner')).toHaveCount(0);
  await expect(phone.getByTestId('attendee-prize').filter({ hasText: '二獎' })).toHaveCount(0);
  await consolePage.waitForTimeout(2_000);
  await consolePage.reload();
  await expect(auto).toHaveAttribute('data-do', 'wait');
  expect(Number(await draw.getByTestId('draw-auto-left').textContent())).toBeLessThanOrEqual(28);
  for (const width of [320, 375]) {
    await consolePage.setViewportSize({ width, height: 740 });
    await expectMobileLayoutOk(consolePage);
    for (const b of await draw.getByTestId('draw-spinning').getByRole('button').all()) expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await draw.first().scrollIntoViewIfNeeded();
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

/** 自動揭曉的邊界（審查回歸）：一場只有一個人的活動，頭獎 3 秒、二獎 9 秒自動揭曉；控台與舞台都開好。 */
async function edge(browser: Browser) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  // 測試用的開關：把這台電腦的時間往前撥、讓瀏覽器的儲存空間寫不進去（none／local／all）
  await context.addInitScript(() => {
    const w = window as unknown as { __jump: number };
    w.__jump = 0;
    const real = Date.now.bind(Date);
    Date.now = () => real() + w.__jump;
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      const mode = document.cookie.match(/fafaStore=(\w+)/)?.[1];
      if (key.startsWith('fafa.autostop.') && (mode === 'all' || (mode === 'local' && this === localStorage))) throw new DOMException('full', 'QuotaExceededError');
      set.call(this, key, value);
    };
  });
  const page = await context.newPage();
  const eventName = `自動揭曉邊界 ${Date.now()}`;
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  await addAttendee(page, { name: '王小明', employeeNo: 'E001' });
  const eventId = (await dbAdmin('select id from events where name = $1', [eventName]))[0]!.id as string;
  await addPrize(page, { name: '頭獎', quantity: 20, auto: 3 });
  await addPrize(page, { name: '二獎', quantity: 20, auto: 9 });
  await openCheckin(page);
  const { consolePage, stage } = await openConsole(context, page);
  const draw = consolePage.getByTestId('draw-panel');
  const auto = draw.getByTestId('draw-auto');
  const revealButton = draw.getByRole('button', { name: '揭曉', exact: true });
  /** 自己按「揭曉」：揭曉一次，操作紀錄上不是自動的。 */
  const byHand = async () => {
    await revealButton.click();
    await expect(draw.getByTestId('draw-result')).toBeVisible();
    expect((await lastDraw(eventId)).reveals).toBe(1);
    expect(await marked()).toBe(false);
  };
  const marked = async () => (await dbAdmin("select coalesce((detail->>'auto')::boolean, false) as auto from audit_log where event_id = $1 and action = 'draw.reveal' order by id desc limit 1", [eventId]))[0]!.auto;
  /** 等到最後一輪開始之後過了幾秒。 */
  const until = (seconds: number) => expect.poll(async () => (await dbAdmin('select extract(epoch from clock_timestamp() - max(started_at))::float8 as s from draws where event_id = $1', [eventId]))[0]!.s as number, SLOW).toBeGreaterThan(seconds);
  return { context, page, eventId, consolePage, stage, draw, auto, revealButton, byHand, marked, until };
}

test('自動揭曉（審查回歸）：等資料庫鎖的時間不算進倒數，畫面開始轉之後還是完整的秒數；操作紀錄標明是自動的', async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page, eventId, stage, draw, marked } = await edge(browser);
  // 開始抽的時候資料庫的抽獎鎖被別人拿著 5 秒：畫面開始轉之後還是完整的 3 秒才揭曉
  await openPrize(draw, /頭獎/);
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await expect(draw.getByTestId('draw-confirm')).toBeVisible();
  const locked = dbAdmin("select pg_advisory_xact_lock(hashtextextended('fafa:draw:' || $1::text, 0)), pg_sleep(5), clock_timestamp() as free", [eventId]);
  await page.waitForTimeout(500);
  await draw.getByRole('button', { name: '確定開始' }).click();
  await expect(stage.getByTestId('stage-draw')).toHaveAttribute('data-phase', 'spinning');
  const spunAt = Date.now();
  const free = (await locked)[0]!.free as Date;
  await expect(stage.getByTestId('stage-draw')).toHaveAttribute('data-phase', 'revealed');
  expect(Date.now() - spunAt).toBeGreaterThan(2_500);
  const slow = await lastDraw(eventId);
  expect(slow.reveals).toBe(1);
  // 從鎖放開（之後才抽得出結果、畫面才開始轉）到揭曉，至少是完整的 3 秒
  const [shown] = await dbAdmin('select a.at from draw_actions a where a.draw_id = $1', [slow.id]);
  expect((shown!.at as Date).getTime() - free.getTime()).toBeGreaterThanOrEqual(3_000);
  expect(slow.ms! - 3_000, '真的等過鎖').toBeGreaterThan(1_000);
  expect(await marked()).toBe(true);
  await context.close();
});

test('自動揭曉（審查回歸）：倒數中電腦的時間被往前撥，不會提早揭曉；重新整理後用伺服器時間重新對', async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, eventId, consolePage, draw, auto } = await edge(browser);
  // 倒數到一半，電腦的時間被往前撥到剛好「時間到」：不提早揭曉，改成手動；重新整理後用伺服器時間重新對
  await start(consolePage, /二獎/);
  const left = Number(await draw.getByTestId('draw-auto-left').textContent());
  await consolePage.evaluate((ms) => { (window as unknown as { __jump: number }).__jump = ms; }, left * 1000);
  await expect(auto).toContainText('時間剛剛變動過');
  expect((await lastDraw(eventId)).reveals).toBe(0);
  await consolePage.reload();
  await expect(auto).toHaveAttribute('data-do', 'wait');
  await draw.getByRole('button', { name: '先不要自動揭曉' }).click();
  await context.close();
});

test('自動揭曉（審查回歸）：兩個分頁看到同一個時刻；一個停下來，另一個也停', async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, eventId, consolePage, auto, byHand, until } = await edge(browser);
  await start(consolePage, /二獎/);
  // 同一輪在另一個分頁看到的是同一個時刻
  const twin = await context.newPage();
  await twin.goto(consolePage.url());
  await expect(twin.getByTestId('draw-auto')).toHaveAttribute('data-do', 'wait');
  await expect(auto).toHaveAttribute('data-do', 'wait');
  const [a, b] = await Promise.all([consolePage, twin].map(async (p) => Number(await p.getByTestId('draw-auto-left').textContent())));
  expect(Math.abs(a! - b!)).toBeLessThanOrEqual(1);
  // 一個分頁停下來，另一個也停；時間過了兩個都不送
  await twin.getByRole('button', { name: '先不要自動揭曉' }).click();
  await expect(auto).toHaveAttribute('data-do', 'manual');
  await until(12);
  expect((await lastDraw(eventId)).reveals).toBe(0);
  await twin.close();
  await byHand();
  await context.close();
});

test('自動揭曉（審查回歸）：時間到的時候還不能送，等到能送已經過期就不送', async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, eventId, consolePage, auto, byHand, until } = await edge(browser);
  // 時間到的時候還不能送（面板的資料讀不回來），等到能送已經過期：不送，請操作者按
  await start(consolePage, /頭獎/);
  let release = (): void => undefined;
  const held = new Promise<void>((r) => { release = r; });
  await consolePage.route('**/draw/board', async (route) => { await held; await route.continue(); });
  await consolePage.reload();
  await until(7);
  release();
  await expect(auto).toContainText('已經過了自動揭曉的時間');
  await consolePage.waitForTimeout(1_000);
  expect((await lastDraw(eventId)).reveals).toBe(0);
  await consolePage.unroute('**/draw/board');
  await byHand();
  await context.close();
});

test('自動揭曉（審查回歸）：自己按了揭曉但沒送成功，時間到了也不會再自動送一次', async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, eventId, consolePage, draw, auto, revealButton, byHand, until } = await edge(browser);
  // 自己按了揭曉但沒送成功：時間到了也不會再自動送一次；同一台的另一個分頁也不會
  let tries = 0;
  await consolePage.route('**/draw/reveal', async (route) => { tries += 1; await route.abort(); });
  await start(consolePage, /二獎/);
  await revealButton.click();
  await expect(draw.getByRole('alert')).toBeVisible();
  await expect(auto).toHaveAttribute('data-do', 'manual');
  await until(12);
  expect(tries).toBe(1);
  expect((await lastDraw(eventId)).reveals).toBe(0);
  await consolePage.unroute('**/draw/reveal');
  await byHand();
  await context.close();
});

test('自動揭曉（審查回歸）：停下來記不進 localStorage 時改記在分頁裡；兩個都記不住就講明白', async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, eventId, consolePage, draw, auto, byHand, until } = await edge(browser);
  // 停下來的記號寫不進 localStorage：改記在這個分頁，重新整理還是停著；兩個都寫不進去就講明白
  const mode = (m: string) => consolePage.evaluate((v) => { document.cookie = `fafaStore=${v}; path=/`; }, m);
  await mode('local');
  await start(consolePage, /二獎/);
  await draw.getByRole('button', { name: '先不要自動揭曉' }).click();
  await expect(auto).toContainText('這一輪不會自動揭曉');
  await consolePage.reload();
  await expect(auto).toHaveAttribute('data-do', 'manual');
  await until(12);
  expect((await lastDraw(eventId)).reveals).toBe(0);
  await byHand();
  await mode('all');
  await start(consolePage, /二獎/);
  await draw.getByRole('button', { name: '先不要自動揭曉' }).click();
  await expect(auto).toContainText('重新整理後會恢復倒數');
  await until(12);
  expect((await lastDraw(eventId)).reveals).toBe(0);
  for (const width of [320, 375]) {
    await consolePage.setViewportSize({ width, height: 740 });
    await expectMobileLayoutOk(consolePage);
    await draw.first().scrollIntoViewIfNeeded();
    await shot(consolePage, `t27-console-unsaved-${width}`);
  }
  await byHand();
  await context.close();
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
  await openAdmin(page, 'rules');
  await page.getByTestId('claim-text').fill(NOTE);
  await page.getByTestId('claim-save').click();
  await expect(page.getByTestId('claim-editor').getByRole('status')).toHaveCount(0);
  await addPrize(page, { name: '頭獎', quantity: 5, auto: 8 });
  await openCheckin(page);
  const { consolePage, stage } = await openConsole(context, page);
  await openTab(consolePage, 'gear');
  const card = consolePage.getByTestId('offline-card');
  await expect(card.getByTestId('offline-saved')).toContainText('名單 1 人');
  await card.getByTestId('offline-enter').click();
  await consolePage.getByText('全部名單都算已到（1 人）').click();
  await consolePage.getByTestId('offline-confirm').click();
  await expect(consolePage.getByTestId('console-offline')).toHaveText('離線');
  await expect(consolePage.getByTestId('offline-area')).toBeVisible();

  await putScene(consolePage, '抽獎規則');
  await expect(stage.getByTestId('rules-list').locator('li').last()).toHaveText(NOTE);

  await openTab(consolePage, 'draw');
  await start(consolePage, /頭獎/);
  await expect(consolePage.getByTestId('draw-auto')).toHaveAttribute('data-do', 'wait');
  await consolePage.waitForTimeout(1_500);
  await consolePage.reload();
  await expect(consolePage.getByTestId('draw-auto')).toHaveAttribute('data-do', 'wait');
  await noWinnerYet(consolePage, '王小明');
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
  await openAdmin(page, 'roster');
  const links = await page.getByTestId('personal-link').evaluateAll((els) => els.map((e) => (e as HTMLAnchorElement).href));
  const ev = (await dbAdmin('select id, org_id from events where name = $1', [eventName]))[0] as { id: string; org_id: string };
  const quiz = (await dbAdmin('insert into quizzes (org_id, event_id, name, position) values ($1, $2, $3, 1) returning id', [ev.org_id, ev.id, '暖身題']))[0]!.id as string;
  await dbAdmin(`insert into questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points)
    values ($1, $2, $3, 1, 'truefalse', '尾牙在晚上舉行', '["對","錯"]', 0, 90, 'standard')`, [ev.org_id, ev.id, quiz]);
  await openCheckin(page);
  const { consolePage, stage } = await openConsole(organizer, page);
  await stage.setViewportSize({ width: 1920, height: 1080 });
  // 五個人裡只有四個人開著手機：分母是 4，不是名單的 5
  const phones: Page[] = [];
  for (const link of links.slice(0, 4)) {
    const phone = await (await browser.newContext({ viewport: { width: 375, height: 700 }, isMobile: true })).newPage();
    await phone.goto(link);
    await expect(phone.getByTestId('attendee-scene')).toHaveAttribute('data-scene', /.+/);
    phones.push(phone);
  }
  await openTab(consolePage, 'quiz');
  const qc = consolePage.getByTestId('quiz-console');
  await qc.getByTestId('quiz-start').click();
  await expect(stage.getByTestId('stage-quiz')).toHaveAttribute('data-phase', 'lobby');
  // 每一支都真的連上了（收到問答開始的通知）才出題
  for (const phone of phones) await expect(phone.getByTestId('attendee-quiz')).toHaveAttribute('data-phase', 'lobby');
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
  // 審查回歸：第四個人沒作答就離線，剩下的人都答完了：滿格；他回來又變回四分之三，答了才滿格
  const back = links[3]!;
  await phones[3]!.goto('about:blank');
  await expect(bar).toHaveAttribute('aria-valuenow', '100');
  await expect(stage.getByTestId('stage-quiz-count')).toContainText('3');
  await phones[3]!.goto(back);
  await expect(phones[3]!.getByTestId('quiz-option')).toHaveCount(2);
  await expect(bar).toHaveAttribute('aria-valuenow', '75');
  // 作答完才離線的人照樣算
  await phones[0]!.goto('about:blank');
  await phones[3]!.getByTestId('quiz-option').nth(1).click();
  await expect(bar).toHaveAttribute('aria-valuenow', '100');
  await expect(stage.getByTestId('stage-quiz-count')).toContainText('4');
  // 手機的畫面與訊息都沒有人數
  await expect(phones[1]!.getByTestId('stage-quiz-progress')).toHaveCount(0);
  await qc.getByRole('button', { name: '提前結束本題' }).click();
  await expect(qc.getByTestId('quiz-phase')).toHaveText('已截止', SLOW);
  await qc.getByTestId('quiz-main').click();
  await expect(stage.getByTestId('stage-quiz')).toHaveAttribute('data-phase', 'reveal');
  await expect(bar).toHaveCount(0);
  await organizer.close();
});
