import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';
import { addAttendee, createEvent, dbAdmin, expectMobileLayoutOk, loginAndCreateOrg, takeControl, openTab, openAdmin } from './helpers';

// T16：離線抽獎（AC-OFF-05）、離線的舞台模式問答（AC-OFF-08）、備份與控台核銷領獎（AC-OFF-10）。

const BASE = 'http://127.0.0.1:8787';
const NAMES = ['王小明', '李小華', '陳大文', '林美玲', '張志豪', '黃淑芬'];

async function profile(dir: string): Promise<BrowserContext> {
  const context = await chromium.launchPersistentContext(dir, {
    channel: 'chrome', headless: true, baseURL: BASE, locale: 'zh-TW', timezoneId: 'Asia/Taipei', viewport: { width: 1280, height: 800 }, acceptDownloads: true,
  });
  const cdp = await context.browser()?.newBrowserCDPSession().catch(() => null) ?? await context.newCDPSession(context.pages()[0] ?? await context.newPage());
  await cdp.send('Browser.grantPermissions', { origin: BASE, permissions: ['durableStorage'] });
  return context;
}

/** 這台電腦上存的離線紀錄（照序號） */
const localRecords = (page: Page, eventId: string) => page.evaluate((id) => new Promise<Record<string, unknown>[]>((resolve) => {
  const open = indexedDB.open('fafa-control');
  open.onsuccess = () => {
    const db = open.result;
    if (!db.objectStoreNames.contains('records')) { db.close(); resolve([]); return; }
    const all = db.transaction('records').objectStore('records').getAll(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
    all.onsuccess = () => { db.close(); resolve((all.result as Record<string, unknown>[]).map(({ eventId: _e, ...r }) => r)); };
  };
  open.onerror = () => resolve([]);
}), eventId);

async function setup(page: Page, name: string) {
  await loginAndCreateOrg(page);
  await createEvent(page, name);
  for (const [i, n] of NAMES.entries()) await addAttendee(page, { name: n, employeeNo: `G00${i + 1}`, table: `${(i % 2) + 1}` });
  const ev = (await dbAdmin('select id, org_id from events where name = $1', [name]))[0] as { id: string; org_id: string };
  const panel = page.getByTestId('prizes-panel');
  await openAdmin(page, 'prizes');
  await panel.getByRole('button', { name: '新增獎項' }).click();
  await panel.getByLabel('獎項名稱').fill('頭獎');
  await panel.getByLabel('數量').fill('3');
  await panel.getByLabel('每次抽幾位').fill('1');
  await panel.getByRole('button', { name: '新增這個獎項' }).click();
  await expect(panel.getByTestId('prize-row')).toHaveCount(1);
  // 題庫：兩題
  const quiz = (await dbAdmin('insert into quizzes (org_id, event_id, name, position) values ($1, $2, $3, 1) returning id', [ev.org_id, ev.id, '尾牙問答']))[0]!.id as string;
  await dbAdmin(`insert into questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points) values
    ($1, $2, $3, 1, 'single', '公司成立於哪一年？', '["2001","2011","2021"]', 1, 20, 'standard'),
    ($1, $2, $3, 2, 'truefalse', '今年尾牙在一月？', '["對","錯"]', 0, 10, 'double')`, [ev.org_id, ev.id, quiz]);
  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  await dbAdmin(`select app.checkin_record($1, a.id, gen_random_uuid(), 'search', null, false) from attendees a where a.event_id = $1 and a.name = any($2)`, [ev.id, NAMES.slice(0, 4)]);
  return ev.id;
}

test('離線抽獎：沒有網路時在控台抽獎、同一台電腦的第二個視窗當舞台 → 揭曉前控台看不到得獎者 → 強制關閉瀏覽器再開，紀錄都還在、接著揭曉 → 提醒備份、匯出檔和本機紀錄一致 → 控台核銷領獎 → 舞台模式問答全程離線', async () => {
  test.setTimeout(240_000);
  const dir = mkdtempSync(join(tmpdir(), 'fafa-offdraw-'));
  let context = await profile(dir);
  const page = context.pages()[0] ?? await context.newPage();
  const name = `離線抽獎 ${Date.now()}`;
  const eventId = await setup(page, name);
  let [consolePage] = await Promise.all([context.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  // 伺服器會等各場的房間最多 5 秒，測試要等得比它久
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線', { timeout: 15_000 });
  await takeControl(consolePage);
  await openTab(consolePage, 'gear');
  await expect(consolePage.getByTestId('offline-card').getByTestId('offline-ready')).toBeVisible({ timeout: 20_000 });
  await expect(consolePage.getByTestId('offline-card').getByTestId('offline-saved')).toContainText('名單 6 人、已報到 4 人');
  // 開一次舞台（主視覺記在這台電腦）
  const [stageOnline] = await Promise.all([context.waitForEvent('page'), consolePage.getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await expect(stageOnline.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');

  // ---- 關掉瀏覽器；沒有網路再開 ----
  const reopen = async () => {
    await context.close();
    context = await profile(dir);
    await context.setOffline(true);
    consolePage = context.pages()[0] ?? await context.newPage();
    await consolePage.goto(`/live/console/${eventId}`);
    expect(await consolePage.evaluate(() => fetch('/api/health').then(() => 'ok', () => 'failed'))).toBe('failed');
    const stage = await context.newPage();
    await stage.setViewportSize({ width: 1920, height: 1080 });
    await stage.goto(`/live/stage/${eventId}`);
    return stage;
  };
  let stage = await reopen();
  const card = () => consolePage.getByTestId('offline-card');
  await openTab(consolePage, 'gear');
  await card().getByTestId('offline-enter').click();
  await consolePage.getByText('已同步的報到（4 人）').click();
  await consolePage.getByTestId('offline-confirm').click();
  await expect(consolePage.getByTestId('console-offline')).toHaveText('離線');
  await expect(stage.getByTestId('offline-mark')).toHaveText('離線');
  const area = () => consolePage.getByTestId('offline-area');
  const panel = () => consolePage.getByTestId('draw-panel');
  await expect(area()).toBeVisible();
  await openTab(consolePage, 'draw');
  await expect(consolePage.getByTestId('offline-hold')).toContainText('離線產生');
  await expect(panel().getByTestId('draw-offline-tag')).toHaveText('離線產生');
  // 離線時沒有指定頒獎
  await expect(panel().getByTestId('draw-bonus-open')).toBeVisible();
  await expect(panel().getByTestId('draw-assign-open')).toHaveCount(0);

  // ---- 抽獎：選獎項、開始 ----
  await consolePage.getByRole('button', { name: '抽獎', exact: true }).click();
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'draw');
  await panel().getByTestId('draw-prizes').getByRole('button', { name: /頭獎/ }).click();
  // 只算已報到的 4 位
  await expect(panel().getByTestId('draw-ready')).toContainText('符合資格 4');
  await expect(stage.getByTestId('stage-draw')).toContainText('頭獎');
  await panel().getByRole('button', { name: '開始抽獎' }).click();
  await panel().getByTestId('draw-confirm').getByRole('button', { name: '確定開始' }).click();
  await expect(panel().getByTestId('draw-spinning')).toContainText('結果已經決定，還沒公布');
  await expect(area()).toHaveAttribute('data-records', '1');
  // 揭曉前控台看不到是誰
  // 左上的舞台縮圖和大螢幕一樣在轉名字（和結果無關）：除了正在轉的那一格都不能有名字，縮圖要還在轉、沒有得獎名單
  const consoleText = () => consolePage.locator('main').evaluate((el) => {
    const reels = Array.from(el.querySelectorAll<HTMLElement>('[data-testid="stage-live"] .reel.spinning'));
    for (const r of reels) r.style.display = 'none';
    const text = (el as HTMLElement).innerText;
    for (const r of reels) r.style.display = '';
    return text;
  });
  const onlyRolling = async () => {
    for (const n of NAMES) expect(await consoleText()).not.toContain(n);
    const live = consolePage.getByTestId('stage-live');
    await expect(live.getByTestId('stage-draw')).toHaveAttribute('data-phase', 'spinning');
    await expect(live.getByTestId('draw-winner')).toHaveCount(0);
    const seen = new Set<string>();
    await expect.poll(async () => { seen.add(await live.locator('.reel.spinning').first().innerText()); return seen.size; }).toBeGreaterThan(1);
  };
  await onlyRolling();
  await expect(stage.getByTestId('stage-draw')).toBeVisible();
  for (const width of [320, 375]) {
    await consolePage.setViewportSize({ width, height: 700 });
    await expectMobileLayoutOk(consolePage);
  }
  await consolePage.setViewportSize({ width: 1280, height: 800 });
  const before = await localRecords(consolePage, eventId);
  expect(before).toHaveLength(1);
  expect(before[0]).toMatchObject({ seq: 1, kind: 'draw' });
  const drawn = (JSON.parse(before[0]!.data as string) as { winners: { n: string }[]; source: string; pool: number });
  expect(drawn).toMatchObject({ source: 'synced', pool: 4 });
  expect(NAMES.slice(0, 4)).toContain(drawn.winners[0]!.n);

  // ---- 強制關閉瀏覽器再開（沒有網路）：紀錄都還在，接回還沒揭曉的那一輪 ----
  stage = await reopen();
  await expect(consolePage.getByTestId('console-offline')).toHaveText('離線');
  await expect(area()).toHaveAttribute('data-records', '1');
  await expect(panel().getByTestId('draw-spinning')).toBeVisible();
  await onlyRolling();
  expect(await localRecords(consolePage, eventId)).toEqual(before);
  await expect(stage.getByTestId('offline-mark')).toBeVisible();
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'draw');
  await expect(stage.getByTestId('stage-draw')).toBeVisible();
  // 沒有網路也有音效（AC-LIV-05：聲音是程式當場合成，沒有音檔要下載）
  const sound = stage.getByTestId('stage-sound');
  if ((await sound.getAttribute('data-ready')) !== 'true') await stage.getByTestId('stage-sound-unlock').click();
  await expect(sound).toHaveAttribute('data-ready', 'true');
  // 揭曉：就是當初抽的那一位，舞台也顯示
  await panel().getByRole('button', { name: '揭曉' }).click();
  await expect(sound).toHaveAttribute('data-last', 'reveal');
  await expect(panel().getByTestId('draw-result')).toContainText(drawn.winners[0]!.n);
  await expect(stage.getByTestId('draw-winner').first()).toContainText(drawn.winners[0]!.n.slice(0, 1));
  await expect(area()).toHaveAttribute('data-records', '2');
  // 舞台不超出 1920 的畫框
  const box = (await stage.getByTestId('stage-draw').boundingBox())!;
  expect(box.x >= 0 && box.x + box.width <= 1920 && box.y + box.height <= 1080).toBe(true);

  // ---- 備份：完成一輪還沒備份就提醒；匯出檔和這台的紀錄一致 ----
  const backup = () => consolePage.getByTestId('offline-backup');
  await expect(backup().getByTestId('offline-backup-remind')).toBeVisible();
  // 審查回歸：備份卡片在下面，不一定看得到；上方的離線橫幅也要提醒，按了就到「匯出」那顆
  await consolePage.getByTestId('offline-backup-go').click();
  await expect(backup().getByTestId('offline-backup-save')).toBeFocused();
  await expect(backup().getByTestId('offline-backup-save')).toBeInViewport();
  await expect(backup().getByTestId('offline-backup-count')).toContainText('2 筆離線紀錄，其中 2 筆還沒備份');
  const [download] = await Promise.all([consolePage.waitForEvent('download'), backup().getByTestId('offline-backup-save').click()]);
  expect(download.suggestedFilename()).toMatch(/^fafa-control-[a-z0-9]+-\d{8}-\d{6}\.json$/i);
  const file = JSON.parse(readFileSync(await download.path(), 'utf8')) as { kind: string; event: string; records: unknown[]; mac: string };
  expect(file).toMatchObject({ kind: 'fafa-control-backup', event: eventId });
  expect(file.records).toEqual(await localRecords(consolePage, eventId));
  expect(file.mac).toMatch(/^[0-9a-f]{64}$/);
  // 審查回歸：裝置編號（認主控用的通行碼）不在檔案裡；動畫用的名字也不在
  const deviceIds = await consolePage.evaluate(() => Object.values({ ...localStorage }).filter((v) => /^[A-Za-z0-9-]{16,64}$/.test(v)));
  expect(deviceIds.length).toBeGreaterThan(0);
  for (const id of deviceIds) expect(JSON.stringify(file)).not.toContain(id);
  expect(JSON.stringify(file)).not.toContain('"sample"');
  // 審查回歸：匯出不等於存好了。確認「已經存好」之後才不再提醒
  await expect(backup().getByTestId('offline-backup-note')).toContainText('還沒揭曉');
  await expect(backup().getByTestId('offline-backup-remind')).toBeVisible();
  await backup().getByTestId('offline-backup-confirm').getByRole('button', { name: '已經存好' }).click();
  await expect(backup().getByTestId('offline-backup-remind')).toHaveCount(0);
  await expect(consolePage.getByTestId('offline-backup-go')).toHaveCount(0);
  await expect(backup().getByTestId('offline-backup-count')).toContainText('都已經備份');

  // ---- 再抽一輪後整輪取消；抽過的人不會再被抽到 ----
  await panel().getByRole('button', { name: /這個獎項再抽一輪/ }).click();
  await expect(panel().getByTestId('draw-ready')).toContainText('符合資格 3');
  await panel().getByRole('button', { name: '開始抽獎' }).click();
  await panel().getByTestId('draw-confirm').getByRole('button', { name: '確定開始' }).click();
  await panel().getByTestId('draw-cancel').click();
  await panel().getByTestId('draw-cancel-confirm').getByRole('button', { name: '確定取消這一輪' }).click();
  await expect(panel().getByTestId('draw-ready')).toContainText('符合資格 3');
  await expect(backup().getByTestId('offline-backup-remind')).toBeVisible();

  // ---- 控台核銷領獎 ----
  await openTab(consolePage, 'claim');
  const claims = consolePage.getByTestId('offline-claims');
  await claims.getByTestId('offline-claim-q').fill(drawn.winners[0]!.n);
  const row = claims.getByTestId('offline-claim-rows').locator('li');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('頭獎');
  await expect(row).toContainText('離線產生');
  await row.getByRole('button', { name: '標示已領取' }).click();
  await expect(row.getByTestId('offline-claim-state')).toHaveText('已領取');
  await expect(row.getByTestId('offline-claim-here')).toHaveText('離線核銷');
  await claims.getByTestId('offline-claim-q').fill('沒有這個人');
  await expect(claims.getByTestId('offline-claim-empty')).toBeVisible();

  // ---- 舞台模式問答全程離線 ----
  await consolePage.getByRole('button', { name: '問答', exact: true }).click();
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'quiz');
  await openTab(consolePage, 'quiz');
  const team = consolePage.getByTestId('offline-team');
  await team.getByTestId('offline-team-custom').check();
  await team.getByTestId('offline-team-names').fill('紅隊\n藍隊');
  await team.getByTestId('offline-team-start').click();
  await expect(team.getByTestId('team-now')).toHaveAttribute('data-phase', 'lobby');
  await expect(stage.getByTestId('stage-team')).toBeVisible();
  await team.getByTestId('team-main').click();
  await expect(team.getByTestId('team-question')).toHaveText('公司成立於哪一年？');
  await expect(stage.getByTestId('stage-team')).toContainText('公司成立於哪一年？');
  await team.getByTestId('team-main').click();
  await expect(team.getByTestId('team-now')).toHaveAttribute('data-phase', 'answer');
  await team.getByTestId('team-row').filter({ hasText: '紅隊' }).getByRole('checkbox').check();
  await team.getByTestId('team-main').click();
  await expect(team.getByTestId('team-now')).toHaveAttribute('data-phase', 'scores');
  await expect(stage.getByTestId('stage-team-board')).toContainText('紅隊');
  await expect(team.getByTestId('team-row').filter({ hasText: '紅隊' }).getByTestId('team-total')).toContainText('10 分');
  for (const width of [320, 375]) {
    await consolePage.setViewportSize({ width, height: 700 });
    await expectMobileLayoutOk(consolePage);
  }
  await consolePage.setViewportSize({ width: 1280, height: 800 });
  // 重開瀏覽器：問答接回同一步，分數還在
  stage = await reopen();
  await expect(consolePage.getByTestId('offline-team').getByTestId('team-now')).toHaveAttribute('data-phase', 'scores');
  await expect(consolePage.getByTestId('offline-team').getByTestId('team-row').filter({ hasText: '紅隊' }).getByTestId('team-total')).toContainText('10 分');
  await expect(stage.getByTestId('stage-team-board')).toContainText('紅隊');

  // 紀錄的種類與順序；伺服器這時什麼都不知道
  expect((await localRecords(consolePage, eventId)).map((r) => r.kind)).toEqual(['draw', 'reveal', 'draw', 'cancel', 'claim', 'team_start', 'team', 'team', 'team']);
  expect(await dbAdmin('select count(*)::int as n from draws where event_id = $1', [eventId])).toEqual([{ n: 0 }]);
  await context.close();
});

test('審查回歸：連著線時切離線 → 同一台電腦開第二個控台視窗也跟得上 → 控台視窗都關掉後，舞台 30 秒內不再跟著它（改回聽伺服器的）', async ({ browser }) => {
  test.setTimeout(180_000);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const eventId = await setup(page, `離線雙視窗 ${Date.now()}`);
  const [consolePage] = await Promise.all([context.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const [stage] = await Promise.all([context.waitForEvent('page'), consolePage.getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await stage.setViewportSize({ width: 1920, height: 1080 });
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  await expect(consolePage.getByTestId('offline-card').getByTestId('offline-saved')).toContainText('名單 6 人', { timeout: 20_000 });
  // 切離線前先在線上抽一位：切過去之後，領獎清單要等離線資料重新下載完才有他（審查回歸：下載完清單要自己更新）
  const online = consolePage.getByTestId('draw-panel');
  await online.getByTestId('draw-prizes').getByRole('button', { name: /頭獎/ }).click();
  await online.getByRole('button', { name: '開始抽獎' }).click();
  await online.getByTestId('draw-confirm').getByRole('button', { name: '確定開始' }).click();
  await online.getByRole('button', { name: '揭曉' }).click();
  await expect(online.getByTestId('draw-result')).toBeVisible();
  await openTab(consolePage, 'gear');
  await consolePage.getByTestId('offline-card').getByTestId('offline-enter').click();
  await consolePage.getByText('已同步的報到（4 人）').click();
  await consolePage.getByTestId('offline-confirm').click();
  await expect(consolePage.getByTestId('console-offline')).toHaveText('離線');
  const area = consolePage.getByTestId('offline-area');
  await expect(area.getByTestId('offline-claim-rows').locator('li')).toHaveCount(1, { timeout: 20_000 });
  await expect(area.getByTestId('offline-claim-rows').locator('li')).not.toContainText('離線產生');

  // 第二個控台視窗（同一台電腦、同一個裝置）
  const second = await context.newPage();
  await second.goto(`/live/console/${eventId}`);
  await expect(second.getByTestId('offline-area')).toHaveAttribute('data-records', '0');
  await consolePage.getByRole('button', { name: '抽獎', exact: true }).click();
  await openTab(consolePage, 'draw');
  await area.getByTestId('draw-prizes').getByRole('button', { name: /頭獎/ }).click();
  await area.getByRole('button', { name: '開始抽獎' }).click();
  await area.getByTestId('draw-confirm').getByRole('button', { name: '確定開始' }).click();
  await expect(area).toHaveAttribute('data-records', '1');
  // 另一個視窗跟上了：看到還沒揭曉的那一輪
  await expect(second.getByTestId('offline-area')).toHaveAttribute('data-records', '1');
  await expect(second.getByTestId('offline-area').getByTestId('draw-spinning')).toBeVisible();
  await expect(stage.getByTestId('stage-draw')).toBeVisible();
  await expect(stage.getByTestId('offline-mark')).toBeVisible();

  // 控台視窗都關掉：伺服器那邊沒有這一輪，舞台不該一直停在離線的抽獎畫面
  await second.close();
  await consolePage.close();
  // 離線的那一輪還在轉（舞台上沒有得獎者）；改回聽伺服器之後，看到的是伺服器上最後那一輪已揭曉的名單
  await expect(stage.getByTestId('draw-winner')).toHaveCount(0);
  await expect(stage.getByTestId('draw-winner').first()).toBeVisible({ timeout: 60_000 });
  // 伺服器仍然記得現場是離線進行
  await expect(stage.getByTestId('offline-mark')).toBeVisible();
  await context.close();
});
