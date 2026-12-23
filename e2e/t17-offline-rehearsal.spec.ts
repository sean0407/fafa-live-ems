import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { addAttendee, createEvent, dbAdmin, expectMobileLayoutOk, loginAndCreateOrg, takeControl, openStationOffline, openTab, openAdmin } from './helpers';

// T17：整場離線演練（AC-OFF-09）與回線同步（AC-OFF-06）。
// 2 台報到站離線報到 30 人 → 同步碼 → 控台離線抽 3 個獎（含一次重抽、一次加碼）→ 控台核銷 1 位 → 匯出備份
// → 舞台問答 3 題 → 回線：伺服器的資料和現場一致、得獎者的手機補收到通知、後台沒有要對帳的事項。

const BASE = process.env.FAFA_E2E_BASE ?? 'http://127.0.0.1:8787';
const pad = (n: number) => String(n).padStart(2, '0');
const NAMES = Array.from({ length: 30 }, (_, i) => `演練來賓${pad(i + 1)}`);

async function profile(dir: string): Promise<BrowserContext> {
  const context = await chromium.launchPersistentContext(dir, {
    channel: 'chrome', headless: true, baseURL: BASE, locale: 'zh-TW', timezoneId: 'Asia/Taipei', viewport: { width: 1280, height: 800 }, acceptDownloads: true,
  });
  const cdp = await context.browser()?.newBrowserCDPSession().catch(() => null) ?? await context.newCDPSession(context.pages()[0] ?? await context.newPage());
  await cdp.send('Browser.grantPermissions', { origin: BASE, permissions: ['durableStorage'] });
  return context;
}

async function createLink(page: Page, label: string): Promise<{ url: string; pin: string }> {
  await openAdmin(page, 'live');
  await page.getByLabel('站別名稱').fill(label);
  await page.getByRole('button', { name: '建立連結' }).click();
  await expect(page.getByTestId('new-link')).toContainText(`「${label}」的連結與 PIN 只會顯示這一次`);
  return { url: await page.getByTestId('new-link-url').inputValue(), pin: (await page.getByTestId('new-link-pin').textContent())! };
}

async function openStation(browser: Browser, url: string, pin: string, name: string): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ viewport: { width: 375, height: 720 } });
  const page = await ctx.newPage();
  await page.goto(url);
  await page.getByLabel('這台裝置的名稱').fill(name);
  await page.getByLabel('PIN（6 位數字）').fill(pin);
  await page.getByRole('button', { name: '進入報到站' }).click();
  await expect(page.getByTestId('station-header')).toBeVisible();
  await openStationOffline(page);
  await page.getByTestId('station-download').click();
  await page.getByTestId('station-download-confirm').click();
  await expect(page.getByTestId('station-offline')).toHaveAttribute('data-ready', 'true');
  return { ctx, page };
}

/** 報到站：搜尋姓名後報到 */
async function checkIn(station: Page, name: string): Promise<void> {
  await station.getByRole('button', { name: '搜尋', exact: true }).first().click();
  await station.getByLabel('姓名、員工編號或部門').fill(name);
  await station.getByRole('search').getByRole('button', { name: '搜尋' }).click();
  await station.getByTestId('search-row').filter({ hasText: name }).getByRole('button', { name: '報到' }).click();
  await expect(station.getByTestId('result')).toHaveAttribute('data-kind', 'ok');
}

const localRecords = (page: Page, eventId: string) => page.evaluate((id) => new Promise<{ seq: number; kind: string; data: string }[]>((resolve, reject) => {
  const open = indexedDB.open('fafa-control');
  open.onsuccess = () => {
    const db = open.result;
    if (!db.objectStoreNames.contains('records')) { db.close(); reject(new Error('這台沒有離線紀錄的資料庫')); return; }
    const all = db.transaction('records').objectStore('records').getAll(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
    all.onsuccess = () => { db.close(); resolve(all.result as { seq: number; kind: string; data: string }[]); };
    all.onerror = () => { db.close(); reject(all.error); };
  };
  // 讀不到不能當成「沒有紀錄」（那樣「回線後清空了」的檢查會誤過）
  open.onerror = () => reject(open.error);
}), eventId);

test('整場離線演練：2 台報到站離線報到 30 人 → 同步碼 → 抽 3 個獎（重抽、加碼）→ 控台核銷 → 備份 → 舞台問答 3 題 → 回線後伺服器和現場一致、手機補收到通知（AC-OFF-09、AC-OFF-06）', async ({ browser }) => {
  test.setTimeout(480_000);
  const context = await profile(mkdtempSync(join(tmpdir(), 'fafa-rehearse-')));
  // 瀏覽器「離線」不會切斷已經連著的即時連線：連線經過這裡轉送，網路斷掉時由測試切斷
  const sockets: (() => void)[] = [];
  let down = false;
  await context.routeWebSocket(/\/ws\//, (ws) => {
    if (down) { void ws.close(); return; }
    ws.connectToServer();
    sockets.push(() => void ws.close());
  });
  const page = context.pages()[0] ?? await context.newPage();
  const name = `離線演練 ${Date.now()}`;

  // ---- 活動前（有網路）：名單、獎項、題庫、報到站、控台與舞台 ----
  await loginAndCreateOrg(page);
  await createEvent(page, name);
  await addAttendee(page, { name: NAMES[0]!, employeeNo: 'R01', table: '1' });
  await openAdmin(page, 'roster');
  const phoneLink = await page.getByTestId('personal-link').first().evaluate((e) => (e as HTMLAnchorElement).href);
  const ev = (await dbAdmin('select id, org_id from events where name = $1', [name]))[0] as { id: string; org_id: string };
  // 試用的活動人數有上限：演練用已開通的活動
  await dbAdmin('update events set activated_at = now(), attendee_limit = 5000 where id = $1', [ev.id]);
  await dbAdmin(`select app.attendee_insert($1, $2, jsonb_build_object('name', n, 'employee_no', 'R' || lpad(i::text, 2, '0'), 'table_label', ((i % 3) + 1)::text,
      'category', 'employee', 'lottery_eligible', true), 'manual', null, null)
    from unnest($3::text[]) with ordinality as t(n, i) where i > 1`, [ev.org_id, ev.id, NAMES]);
  const panel = page.getByTestId('prizes-panel');
  for (const [prize, quantity] of [['頭獎', '2'], ['二獎', '3']] as const) {
    await openAdmin(page, 'prizes');
    await panel.getByRole('button', { name: '新增獎項' }).click();
    await panel.getByLabel('獎項名稱').fill(prize);
    await panel.getByLabel('數量').fill(quantity);
    await panel.getByLabel('每次抽幾位').fill(quantity);
    await panel.getByRole('button', { name: '新增這個獎項' }).click();
    await expect(panel.getByTestId('prize-row').filter({ hasText: prize })).toHaveCount(1);
  }
  const quiz = (await dbAdmin('insert into quizzes (org_id, event_id, name, position) values ($1, $2, $3, 1) returning id', [ev.org_id, ev.id, '尾牙問答']))[0]!.id as string;
  await dbAdmin(`insert into questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points)
    select $1, $2, $3, g, 'truefalse', '演練第 ' || g || ' 題', '["對","錯"]'::jsonb, 0, 10, 'standard' from generate_series(1, 3) g`, [ev.org_id, ev.id, quiz]);
  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');
  const linkA = await createLink(page, '一樓入口');
  const linkB = await createLink(page, '二樓入口');
  const a = await openStation(browser, linkA.url, linkA.pin, '平板 A');
  const b = await openStation(browser, linkB.url, linkB.pin, '平板 B');
  // 第一位來賓的手機（活動前就開著）
  const phoneContext = await browser.newContext({ viewport: { width: 375, height: 720 }, isMobile: true });
  // 手機的即時連線也經過這裡：網路斷掉時一起切斷
  await phoneContext.routeWebSocket(/\/ws\//, (ws) => {
    if (down) { void ws.close(); return; }
    ws.connectToServer();
    sockets.push(() => void ws.close());
  });
  const phone = await phoneContext.newPage();
  await phone.goto(phoneLink);
  await expect(phone.getByTestId('attendee-scene')).toBeVisible();
  await expect(phone.getByTestId('attendee-prize')).toHaveCount(0);

  const [consolePage] = await Promise.all([context.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const [stage] = await Promise.all([context.waitForEvent('page'), consolePage.getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await stage.setViewportSize({ width: 1920, height: 1080 });
  await openTab(consolePage, 'gear');
  const card = consolePage.getByTestId('offline-card');
  await expect(card.getByTestId('offline-ready')).toBeVisible({ timeout: 30_000 });

  // 音效要先點一下才會出聲（瀏覽器的規定）
  const sound = stage.getByTestId('stage-sound');
  // 同一個瀏覽器先前點過東西時，瀏覽器可能過一下就自己放行，按鈕會消失：點得到就點，最後以「可以出聲」為準
  if ((await sound.getAttribute('data-ready')) !== 'true') await stage.getByTestId('stage-sound-unlock').click({ timeout: 3_000 }).catch(() => undefined);
  await expect(sound).toHaveAttribute('data-ready', 'true');

  // ---- 現場網路斷了 ----
  for (const c of [a.ctx, b.ctx, context, phoneContext]) await c.setOffline(true);
  down = true;
  for (const close of sockets.splice(0)) close();
  await card.getByTestId('offline-enter').click();
  await card.getByLabel(/已同步的報到/).check();
  await card.getByTestId('offline-confirm').click();
  await expect(consolePage.getByTestId('console-offline')).toHaveText('離線');
  await expect(stage.getByTestId('offline-mark')).toBeVisible();

  // 2 台報到站各報到 15 人
  for (const n of NAMES.slice(0, 15)) await checkIn(a.page, n);
  for (const n of NAMES.slice(15)) await checkIn(b.page, n);
  await expect(a.page.getByTestId('station-offline')).toHaveAttribute('data-pending', '15');
  await expect(b.page.getByTestId('station-offline')).toHaveAttribute('data-pending', '15');
  // 同步碼交給控台：獎池有 30 人
  const sync = consolePage.getByTestId('station-sync');
  for (const s of [a.page, b.page]) {
    await openStationOffline(s);
    await s.getByTestId('station-sync-code').click();
    await expect(s.getByTestId('sync-code')).toContainText('已報到 15 人');
    await sync.getByTestId('station-sync-text').fill(await s.getByTestId('sync-code-text').inputValue());
    await sync.getByTestId('station-sync-add').click();
    await expect(sync.getByTestId('station-sync-note')).toContainText('已收下');
  }
  await expect(sync).toHaveAttribute('data-here', '30');

  // ---- 抽 3 個獎：頭獎（作廢一位後重抽）、二獎、現場加碼 ----
  await openTab(consolePage, 'draw');
  const area = consolePage.getByTestId('offline-area');
  const draw = area.getByTestId('draw-panel');
  await consolePage.getByRole('button', { name: '抽獎', exact: true }).click();
  const round = async (start: string) => {
    await draw.getByRole('button', { name: start }).click();
    await draw.getByTestId('draw-confirm').getByRole('button', { name: /^確定/ }).click();
    await expect(draw.getByTestId('draw-spinning')).toBeVisible();
    await expect(stage.getByTestId('stage-draw')).toBeVisible();
    await draw.getByRole('button', { name: '揭曉' }).click();
    await expect(draw.getByTestId('draw-result')).toBeVisible();
  };
  await draw.getByTestId('draw-prizes').getByRole('button', { name: /頭獎/ }).click();
  const heard = Number(await sound.getAttribute('data-count'));
  await round('開始抽獎');
  await expect(draw.getByTestId('draw-winners').locator('li')).toHaveCount(2);
  await expect(stage.getByTestId('draw-winner')).toHaveCount(2);
  // 離線也有音效：轉動時一路響，揭曉時響揭曉（AC-LIV-05）
  await expect(sound).toHaveAttribute('data-last', 'reveal');
  expect(Number(await sound.getAttribute('data-count')), '這一輪除了揭曉，轉動時也有聲音').toBeGreaterThan(heard + 1);
  // 第一位不在場：作廢，重抽補上
  await draw.getByTestId('draw-winners').locator('li').first().getByRole('button', { name: '作廢' }).click();
  await draw.getByRole('button', { name: '確定作廢' }).click();
  await expect(draw.getByTestId('draw-winners').locator('li').first().getByTestId('draw-voided')).toBeVisible();
  await draw.getByTestId('draw-redraw').click();
  await round('開始重抽');
  await expect(draw.getByTestId('draw-winners').locator('li')).toHaveCount(1);
  // 二獎
  await draw.getByTestId('draw-prizes').getByRole('button', { name: /二獎/ }).click();
  await round('開始抽獎');
  await expect(draw.getByTestId('draw-winners').locator('li')).toHaveCount(3);
  // 現場加碼：人人有獎（可以重複中獎），第一位來賓一定中
  await draw.getByTestId('draw-bonus-open').click();
  const form = draw.getByTestId('draw-bonus-form');
  await form.getByLabel('獎項名稱').fill('董事長加碼');
  await form.getByLabel('數量').fill('30');
  await form.getByRole('checkbox').check();
  await form.getByRole('button', { name: '加碼並顯示在舞台' }).click();
  await round('開始抽獎');
  await expect(draw.getByTestId('draw-winners').locator('li')).toHaveCount(30);
  await expect(draw.getByTestId('draw-offline-tag')).toBeVisible();

  // ---- 控台核銷 1 位得獎者 ----
  await openTab(consolePage, 'claim');
  const claims = area.getByTestId('offline-claims');
  await claims.getByTestId('offline-claim-q').fill('R01');
  const row = claims.getByTestId('offline-claim-rows').locator('li').filter({ hasText: '董事長加碼' });
  // 搜尋結果晚一點才更新：等到只剩要找的那一筆再按
  await expect(row).toHaveCount(1);
  await row.getByRole('button', { name: '標示已領取' }).click();
  await expect(row.getByTestId('offline-claim-state')).toHaveText('已領取');

  // ---- 匯出備份 ----
  const backup = area.getByTestId('offline-backup');
  const [download] = await Promise.all([consolePage.waitForEvent('download'), backup.getByTestId('offline-backup-save').click()]);
  const file = JSON.parse(readFileSync(await download.path(), 'utf8')) as { kind: string; records: unknown[] };
  expect(file.kind).toBe('fafa-control-backup');
  await backup.getByTestId('offline-backup-confirm').getByRole('button', { name: '已經存好' }).click();
  await expect(backup.getByTestId('offline-backup-count')).toContainText('都已經備份');

  // ---- 舞台問答 3 題（紅隊每題都答對）----
  await consolePage.getByRole('button', { name: '問答', exact: true }).click();
  await openTab(consolePage, 'quiz');
  const team = area.getByTestId('offline-team');
  await team.getByTestId('offline-team-custom').check();
  await team.getByTestId('offline-team-names').fill('紅隊\n藍隊');
  await team.getByTestId('offline-team-start').click();
  await expect(team.getByTestId('team-now')).toHaveAttribute('data-phase', 'lobby');
  await expect(stage.getByTestId('stage-team')).toBeVisible();
  for (let q = 1; q <= 3; q += 1) {
    await team.getByTestId('team-main').click();
    await expect(team.getByTestId('team-question')).toHaveText(`演練第 ${q} 題`);
    await expect(stage.getByTestId('stage-team')).toContainText(`演練第 ${q} 題`);
    await team.getByTestId('team-main').click();
    await expect(team.getByTestId('team-now')).toHaveAttribute('data-phase', 'answer');
    await team.getByTestId('team-row').filter({ hasText: '紅隊' }).getByRole('checkbox').check();
    await team.getByTestId('team-main').click();
    await expect(team.getByTestId('team-now')).toHaveAttribute('data-phase', 'scores');
  }
  await expect(team.getByTestId('team-row').filter({ hasText: '紅隊' }).getByTestId('team-total')).toContainText('30 分');
  await expect(stage.getByTestId('stage-team-board')).toContainText('紅隊');
  // 手機寬度下離線操作區不能橫向捲動
  for (const width of [320, 375]) {
    await consolePage.setViewportSize({ width, height: 700 });
    await expectMobileLayoutOk(consolePage);
  }
  await consolePage.setViewportSize({ width: 1280, height: 800 });

  // 這台記下來的（等一下和伺服器比）；伺服器這時還什麼都不知道
  const local = await localRecords(consolePage, ev.id);
  const kinds = local.map((r) => r.kind);
  expect(kinds.filter((k) => k === 'draw')).toHaveLength(4);
  expect(kinds.filter((k) => k === 'reveal')).toHaveLength(4);
  expect(kinds).toEqual(expect.arrayContaining(['void', 'bonus', 'claim', 'team_start', 'team']));
  expect(file.records).toHaveLength(kinds.indexOf('team_start'));
  const localWinners = local.filter((r) => r.kind === 'draw').flatMap((r) => (JSON.parse(r.data) as { winners: { id: string; a: string }[] }).winners);
  expect(localWinners).toHaveLength(2 + 1 + 3 + 30);
  expect(await dbAdmin('select (select count(*)::int from draws where event_id = $1) as draws, (select count(*)::int from checkin_events where event_id = $1) as checkins', [ev.id]))
    .toEqual([{ draws: 0, checkins: 0 }]);

  // ---- 網路回來了：控台先回線，報到站比較晚（報到站晚回線不算衝突）----
  // 補傳先卡住：確認補傳完成之前線上的抽獎與問答是鎖住的
  let release: () => void = () => undefined;
  const held = new Promise<void>((r) => { release = r; });
  let uploads = 0;
  await consolePage.route('**/offline/upload', async (route) => {
    uploads += 1;
    await held;
    // 控台可能已經放棄這次請求（例如重試）：那就不用放行
    await route.continue().catch(() => undefined);
  });
  down = false;
  await context.setOffline(false);
  await phoneContext.setOffline(false);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線', { timeout: 60_000 });
  await openTab(consolePage, 'gear');
  await card.getByTestId('offline-leave').click();
  await expect(consolePage.getByTestId('console-offline')).toHaveCount(0);
  const note = consolePage.getByTestId('offline-unsynced');
  await expect(note).toHaveAttribute('data-state', 'sending', { timeout: 30_000 });
  await expect.poll(() => uploads).toBeGreaterThan(0);
  await expect(consolePage.getByTestId('sync-hold')).toHaveJSProperty('disabled', true);
  release();
  await consolePage.unroute('**/offline/upload');
  // 傳完才解開線上的抽獎與問答
  await expect(note.getByTestId('offline-sync-done')).toContainText(`離線紀錄 ${local.length} 筆已經補傳`, { timeout: 60_000 });
  await expect(note.getByTestId('offline-sync-open')).toHaveCount(0);
  await expect(consolePage.getByTestId('sync-hold')).toHaveJSProperty('disabled', false);
  expect(await localRecords(consolePage, ev.id)).toEqual([]);
  // 這時伺服器還沒有現場的報到（報到站還沒回線）
  expect(await dbAdmin("select count(*)::int as n from checkin_events where event_id = $1 and kind = 'checkin'", [ev.id])).toEqual([{ n: 0 }]);
  // 報到站晚一點回線（自動補傳）
  for (const s of [a, b]) {
    await s.ctx.setOffline(false);
    await expect(s.page.getByTestId('station-offline')).toHaveAttribute('data-pending', '0', { timeout: 60_000 });
  }
  expect(await dbAdmin("select count(distinct attendee_id)::int as n, count(*) filter (where source = 'offline')::int as offline from checkin_events where event_id = $1 and kind = 'checkin'", [ev.id]))
    .toEqual([{ n: 30, offline: 30 }]);

  // ---- 伺服器的資料和現場一致 ----
  expect(await dbAdmin('select count(*)::int as n from control_records where event_id = $1', [ev.id])).toEqual([{ n: local.length }]);
  const draws = await dbAdmin(
    `select p.name, d.kind, d.source, d.count, (select action from draw_actions x where x.draw_id = d.id) as action
     from draws d join prizes p on p.id = d.prize_id where d.event_id = $1 order by d.started_at, d.seq`, [ev.id]);
  expect(draws).toEqual([
    { name: '頭獎', kind: 'draw', source: 'offline', count: 2, action: 'reveal' },
    { name: '頭獎', kind: 'redraw', source: 'offline', count: 1, action: 'reveal' },
    { name: '二獎', kind: 'draw', source: 'offline', count: 3, action: 'reveal' },
    { name: '董事長加碼', kind: 'draw', source: 'offline', count: 30, action: 'reveal' },
  ]);
  const winners = await dbAdmin('select id, attendee_id as a from winners where event_id = $1', [ev.id]) as { id: string; a: string }[];
  expect(winners.map((w) => `${w.id}:${w.a}`).sort()).toEqual(localWinners.map((w) => `${w.id}:${w.a}`).sort());
  expect(await dbAdmin(
    `select p.name, count(*) filter (where not app.winner_voided(w.id))::int as valid, count(*) filter (where app.winner_voided(w.id))::int as voided
     from winners w join prizes p on p.id = w.prize_id where w.event_id = $1 group by p.name order by p.name`, [ev.id]))
    .toEqual([{ name: '二獎', valid: 3, voided: 0 }, { name: '董事長加碼', valid: 30, voided: 0 }, { name: '頭獎', valid: 2, voided: 1 }]);
  expect(await dbAdmin(
    `select c.kind, c.source, a.name from prize_claims c join winners w on w.id = c.winner_id join attendees a on a.id = w.attendee_id where c.event_id = $1`, [ev.id]))
    .toEqual([{ kind: 'claim', source: 'offline', name: NAMES[0] }]);
  // 逐筆：作廢的、領取的就是這台記下的那一位；每一輪的得獎者與順序都一樣
  const dataOf = (kind: string) => local.filter((r) => r.kind === kind).map((r) => JSON.parse(r.data) as Record<string, unknown>);
  expect((await dbAdmin("select winner_id from winner_actions where event_id = $1 and action = 'void'", [ev.id]) as { winner_id: string }[]).map((r) => r.winner_id))
    .toEqual(dataOf('void').map((d) => d.winner));
  expect((await dbAdmin('select winner_id from prize_claims where event_id = $1', [ev.id]) as { winner_id: string }[]).map((r) => r.winner_id))
    .toEqual(dataOf('claim').map((d) => d.winner));
  for (const d of dataOf('draw') as { draw: string; winners: { id: string; a: string }[] }[]) {
    expect(await dbAdmin('select id, attendee_id as a from winners where draw_id = $1 order by position', [d.draw])).toEqual(d.winners.map((w) => ({ id: w.id, a: w.a })));
  }
  const [game] = await dbAdmin('select status, mode, source, teams, team_state from quiz_games where event_id = $1', [ev.id]) as
    { status: string; mode: string; source: string; teams: string[]; team_state: { points: (number[] | null)[] } }[];
  expect(game).toMatchObject({ status: 'ended', mode: 'stage', source: 'offline', teams: ['紅隊', '藍隊'] });
  expect(game!.team_state.points).toEqual([[10, 0], [10, 0], [10, 0]]);
  // 沒有任何要對帳的事項（報到站比控台晚回線也一樣）
  expect(await dbAdmin('select count(*)::int as n from reconcile_items where event_id = $1', [ev.id])).toEqual([{ n: 0 }]);

  // ---- 得獎者的手機補收到通知（不用自己重新整理），控台核銷的顯示已領取 ----
  await expect(phone.getByTestId('attendee-prize').filter({ hasText: '董事長加碼' })).toBeVisible({ timeout: 30_000 });
  await expect(phone.getByTestId('attendee-prize').filter({ hasText: '董事長加碼' })).toHaveAttribute('data-state', 'claimed');

  // 回線後控台的線上面板：頭獎抽完了（離線抽的算在裡面）
  await openTab(consolePage, 'draw');
  await expect(consolePage.getByTestId('control-area').getByTestId('draw-prizes').getByRole('button', { name: /頭獎/ })).toContainText('已抽完');
  // 後台：得獎清冊有離線抽出的 36 筆；沒有對帳區塊
  await page.goto('/app/');
  await page.getByRole('listitem').filter({ hasText: name }).getByRole('button', { name: '管理' }).click();
  await openAdmin(page, 'live');
  await expect(page.getByTestId('winners-summary')).toContainText('已揭曉 36 筆');
  await expect(page.getByTestId('reconcile-panel')).toHaveAttribute('data-open', '0');
  for (const c of [a.ctx, b.ctx, phoneContext, context]) await c.close();
});
