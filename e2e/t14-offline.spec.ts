import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';
import { makePng } from '../apps/api/test/png';
import { addAttendee, createEvent, dayAfterEvent, dbAdmin, expectMobileLayoutOk, loginAndCreateOrg, takeControl, openTab, openAdmin } from './helpers';

// T14：離線就緒（AC-OFF-01）與切換離線（AC-OFF-02）。

const BASE = 'http://127.0.0.1:8787';
const NAMES = ['王小明', '李小華', '陳大文', '林美玲'];
const DAY = 86_400_000;

/** 開一個「真的瀏覽器設定檔」：關掉再開，存的東西都還在。瀏覽器答應長期保存資料。 */
async function profile(dir: string): Promise<BrowserContext> {
  const context = await chromium.launchPersistentContext(dir, {
    channel: 'chrome', headless: true, baseURL: BASE, locale: 'zh-TW', timezoneId: 'Asia/Taipei', viewport: { width: 1280, height: 800 },
  });
  const cdp = await context.browser()?.newBrowserCDPSession().catch(() => null) ?? await context.newCDPSession(context.pages()[0] ?? await context.newPage());
  await cdp.send('Browser.grantPermissions', { origin: BASE, permissions: ['durableStorage'] });
  return context;
}

/** 瀏覽器不肯長期保存資料（無痕視窗、空間不夠、使用者拒絕）。 */
const refusePersist = (context: BrowserContext) => context.addInitScript(() => {
  Object.defineProperty(navigator.storage, 'persist', { value: async () => false });
  Object.defineProperty(navigator.storage, 'persisted', { value: async () => false });
});

async function setup(page: Page, name: string) {
  await loginAndCreateOrg(page);
  await createEvent(page, name);
  for (const [i, n] of NAMES.entries()) await addAttendee(page, { name: n, employeeNo: `F00${i + 1}` });
  await openAdmin(page, 'roster');
  const links = await page.getByTestId('personal-link').evaluateAll((els) => els.map((e) => (e as HTMLAnchorElement).href));
  const eventId = (await dbAdmin('select id from events where name = $1', [name]))[0]!.id as string;
  const panel = page.getByTestId('prizes-panel');
  await openAdmin(page, 'prizes');
  await panel.getByRole('button', { name: '新增獎項' }).click();
  await panel.getByLabel('獎項名稱').fill('頭獎');
  await panel.getByLabel('數量').fill('2');
  await panel.getByLabel('每次抽幾位').fill('1');
  await panel.getByRole('button', { name: '新增這個獎項' }).click();
  await expect(panel.getByTestId('prize-row')).toHaveCount(1);
  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  // 兩位已報到
  await dbAdmin(`select app.checkin_record($1, a.id, gen_random_uuid(), 'search', null, false) from attendees a where a.event_id = $1 and a.name = any($2)`, [eventId, NAMES.slice(0, 2)]);
  return { eventId, links };
}

const localData = (page: Page, eventId: string) => page.evaluate((id) => new Promise<{ people: number; names: string[]; epoch: number; offline: unknown; scene?: string; intros: number } | null>((resolve) => {
  const open = indexedDB.open('fafa-live');
  open.onsuccess = () => {
    const db = open.result;
    if (!db.objectStoreNames.contains('events')) { db.close(); resolve(null); return; }
    const get = db.transaction('events').objectStore('events').get(id);
    get.onsuccess = () => {
      const r = get.result as { pack: { roster: { n: string }[]; intros?: unknown[] }; epoch: number; offline: unknown; scene?: string } | undefined;
      db.close();
      resolve(r ? { people: r.pack.roster.length, names: r.pack.roster.map((x) => x.n), epoch: r.epoch, offline: r.offline, scene: r.scene, intros: r.pack.intros?.length ?? 0 } : null);
    };
  };
  open.onerror = () => resolve(null);
}), eventId);

test('離線就緒：資料與程式都存好才顯示 → 關網路重開瀏覽器、隔 3 天，控台與舞台照樣打開 → 斷線 10 秒只建議不自己切 → 確認後切換離線、舞台視窗跟著控台 → 網路回來補報、回到線上（AC-OFF-01、AC-OFF-02）', async () => {
  test.setTimeout(180_000);
  const dir = mkdtempSync(join(tmpdir(), 'fafa-offline-'));
  let context = await profile(dir);
  let page = context.pages()[0] ?? await context.newPage();
  const name = `離線 ${Date.now()}`;
  const { eventId } = await setup(page, name);
  // 獎項圖片：素材也要存到這台電腦
  const prizeId = (await dbAdmin('select id from prizes where event_id = $1', [eventId]))[0]!.id as string;
  await openAdmin(page, 'prizes');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByTestId('prizes-panel').getByRole('button', { name: /圖片/ }).first().click()]);
  await chooser.setFiles({ name: 'p.png', mimeType: 'image/png', buffer: Buffer.from(makePng(160, 90, (x, y) => [x % 256, y % 256, 120])) });
  await expect.poll(async () => (await dbAdmin('select count(*)::int as n from prize_images where prize_id = $1', [prizeId]))[0]!.n).toBe(1);

  let [consolePage] = await Promise.all([context.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  // 還沒開場：這台不是主控，不下載名單，也不是離線就緒
  const card = () => consolePage.getByTestId('offline-card');
  await openTab(consolePage, 'gear');
  await expect(card().getByTestId('offline-not-ready')).toBeVisible();
  expect(await localData(consolePage, eventId)).toBeNull();
  await takeControl(consolePage);
  // 開場後：程式、資料、圖片都存好，瀏覽器也答應長期保存 → 離線就緒，並顯示資料的更新時間
  await expect(card().getByTestId('offline-ready')).toBeVisible({ timeout: 20_000 });
  await expect(card().getByTestId('offline-saved')).toContainText('名單 4 人、已報到 2 人');
  await expect(card().getByTestId('offline-saved')).toContainText(/更新於\s*\d{2}:\d{2}/);
  expect(await localData(consolePage, eventId)).toMatchObject({ people: 4, epoch: 1, offline: null });
  expect(await consolePage.evaluate(async () => (await (await caches.open('fafa-live-media')).keys()).map((r) => new URL(r.url).pathname))).toEqual([expect.stringMatching(new RegExp(`^/api/look/${eventId}/prize-${prizeId}-[0-9a-f]{16}$`))]);
  // 這場活動主題（圓桌）用到的字型檔也存到這台電腦，離線時舞台的字型還在
  await expect.poll(() => consolePage.evaluate(async () => (await (await caches.open('fafa-live-fonts')).keys()).map((r) => new URL(r.url).pathname))).toContain('/fonts/fafa-sans-900.woff2');
  expect(await consolePage.evaluate(() => navigator.storage.persisted())).toBe(true);
  expect(await dbAdmin("select detail from audit_log where event_id = $1 and action = 'offline.pack'", [eventId])).toEqual([{ detail: { epoch: 1, people: 4 } }]);
  // 離線區塊在手機寬度不超出畫面
  for (const width of [320, 375]) {
    await consolePage.setViewportSize({ width, height: 700 });
    await expectMobileLayoutOk(consolePage);
  }
  await consolePage.setViewportSize({ width: 1280, height: 800 });
  // 開一次舞台（主視覺記在這台電腦）
  const [stageOnline] = await Promise.all([context.waitForEvent('page'), consolePage.getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await expect(stageOnline.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  await expect(stageOnline.getByTestId('stage-panel')).toContainText(name);

  // 出場影片與自己的音樂：選好存在這台電腦（AC-ENT-06、AC-BGM-08）
  await openTab(consolePage, 'intro');
  await consolePage.getByTestId('intro-add').click();
  await consolePage.getByTestId('intro-form').getByLabel('名稱').fill('主持人甲');
  await consolePage.getByTestId('intro-form').getByRole('button', { name: '新增', exact: true }).click();
  await expect(consolePage.getByTestId('scene-intro')).toHaveCount(1);
  await expect.poll(async () => (await localData(consolePage, eventId))?.intros, { timeout: 15_000 }).toBe(1);
  await consolePage.getByTestId('clip-more').locator('summary').click();
  const [clipChooser] = await Promise.all([consolePage.waitForEvent('filechooser'), consolePage.getByRole('button', { name: '選 主持人甲 的影片' }).click()]);
  await clipChooser.setFiles('e2e/fixtures/clip.mp4');
  await expect(consolePage.getByTestId('clip-row')).toContainText('clip.mp4');
  await openTab(consolePage, 'music');
  await consolePage.getByTestId('song-more').locator('summary').click();
  await consolePage.getByTestId('song-file').setInputFiles('e2e/fixtures/song-a.mp3');
  // 舞台告訴房間它有這首，控台就選得到
  await expect(consolePage.getByTestId('music-track').filter({ hasText: 'song-a' })).toHaveCount(1);

  // ---- 關掉瀏覽器；沒有網路、隔 3 天再開 ----
  await context.close();
  context = await profile(dir);
  await context.setOffline(true);
  await context.clock.install({ time: Date.now() + 3 * DAY });
  consolePage = context.pages()[0] ?? await context.newPage();
  await consolePage.goto(`/live/console/${eventId}`);
  // 真的沒有網路
  expect(await consolePage.evaluate(() => fetch('/api/health').then(() => 'ok', () => 'failed'))).toBe('failed');
  await expect(consolePage.getByRole('heading', { name: '控台' })).toBeVisible();
  // 剛打開：斷線還不到 10 秒，不急著建議切換離線
  await openTab(consolePage, 'gear');
  expect(await card().getByTestId('offline-suggest').count()).toBe(0);
  await expect(consolePage.getByTestId('console-status')).not.toHaveText('已連線');
  await expect(consolePage.getByTestId('control-state')).toHaveAttribute('data-holder', 'me');
  await expect(card().getByTestId('offline-ready')).toBeVisible();
  await expect(card().getByTestId('offline-saved')).toContainText('名單 4 人、已報到 2 人');
  // 資料不是今天存的：更新時間帶日期
  await expect(card().getByTestId('offline-saved')).toContainText(/更新於\s*\d{1,2}\/\d{1,2}\s+\d{2}:\d{2}/);
  // 除了「斷線超過 10 秒，可以切換離線」的建議，不該有錯誤：登入憑證過期、看板讀不到都是沒有網路的正常情況
  await expect(consolePage.locator('[role="alert"]:not([data-testid="offline-suggest"])')).toHaveCount(0);
  const stage = await context.newPage();
  await stage.setViewportSize({ width: 1920, height: 1080 });
  await stage.goto(`/live/stage/${eventId}`);
  await expect(stage.getByTestId('stage-panel')).toContainText(name);
  await expect(stage.getByTestId('stage-pairing')).toHaveCount(0);

  // 斷線 10 秒：建議切換，但不會自己切（剛打開時還沒有建議，在上面檢查過）
  await context.clock.runFor(11_000);
  await expect(card().getByTestId('offline-suggest')).toBeVisible();
  // 看板說明沒有網路，不當成錯誤（登入憑證也過期了，登入套件要重試一陣子才放棄）
  await openTab(consolePage, 'checkin');
  await expect(consolePage.getByTestId('board-offline')).toBeVisible({ timeout: 45_000 });
  // 不在「設備」時，同一句建議改放在上方：內容就是那句建議，不是別的錯誤
  await expect(consolePage.getByTestId('console-off-alert').locator('span')).toHaveText('已經斷線超過 10 秒。網路一時回不來的話，可以切換成離線進行。');
  await expect(consolePage.locator('[role="alert"]:not([data-testid="offline-suggest"]):not([data-testid="console-off-alert"])')).toHaveCount(0);
  await expect(consolePage.getByTestId('console-offline')).toHaveCount(0);
  await expect(stage.getByTestId('offline-mark')).toHaveCount(0);
  // 場景按鈕在切換離線之前不能按（沒有連線、也還沒離線）
  await expect(consolePage.getByRole('button', { name: '歡迎牆' })).toBeDisabled();
  // 救場按得動；沒有網路時選的影片存在這台電腦，舞台重新整理後照樣播（AC-RES-03、04）
  await openTab(consolePage, 'gear');
  await consolePage.getByTestId('rescue-file').setInputFiles('e2e/fixtures/rescue.mp4');
  await expect(consolePage.getByTestId('rescue-name')).toHaveText('rescue.mp4');
  await consolePage.getByTestId('scene-rescue').click();
  await expect(stage.getByTestId('stage-rescue')).toHaveAttribute('data-on', 'true');
  await stage.reload();
  await expect(stage.getByTestId('stage-rescue')).toHaveAttribute('data-on', 'true');
  await consolePage.getByTestId('scene-rescue').click();
  await expect(stage.getByTestId('stage-rescue')).not.toHaveAttribute('data-on', 'true');

  // 這台電腦的時鐘調回現在（上面調快 3 天只是為了證明資料還在；伺服器不收「未來才開始」的離線）
  await context.clock.setSystemTime(new Date());
  // 切換離線：要確認，而且一定要選報到資料來源
  await openTab(consolePage, 'gear');
  await card().getByTestId('offline-enter').click();
  const dialog = consolePage.getByRole('alertdialog', { name: '確認切換離線' });
  await expect(dialog).toContainText('請看大螢幕');
  await expect(dialog.getByTestId('offline-confirm')).toBeDisabled();
  await dialog.getByText('全部名單都算已到（4 人）').click();
  await expect(dialog).toContainText('暫時放寬');
  for (const width of [320, 375]) {
    await consolePage.setViewportSize({ width, height: 700 });
    await expectMobileLayoutOk(consolePage);
  }
  await consolePage.setViewportSize({ width: 1280, height: 800 });
  await dialog.getByRole('button', { name: '先不要' }).click();
  await expect(consolePage.getByTestId('console-offline')).toHaveCount(0);
  await card().getByTestId('offline-enter').click();
  await consolePage.getByText('全部名單都算已到（4 人）').click();
  // 審查回歸：切換離線時，操作區（縮圖、看板、設備）是同一塊，不會整個重來、把已經讀到的明細清掉
  for (const id of ['stage-mini', 'board']) await consolePage.getByTestId(id).evaluate((el) => { (el as HTMLElement & { kept?: boolean }).kept = true; });
  await consolePage.getByTestId('offline-confirm').click();
  // 控台與舞台都標示離線
  await expect(consolePage.getByTestId('console-offline')).toHaveText('離線');
  await expect(card().getByTestId('offline-on')).toContainText('全部名單都算已到');
  for (const id of ['stage-mini', 'board']) expect(await consolePage.getByTestId(id).evaluate((el) => (el as HTMLElement & { kept?: boolean }).kept), id).toBe(true);
  await expect(card().getByTestId('offline-on')).toContainText('伺服器還不知道');
  await expect(stage.getByTestId('offline-mark')).toHaveText('離線');
  expect(await localData(consolePage, eventId)).toMatchObject({ offline: { source: 'all', reported: false } });
  // 舞台（同一台電腦的第二個視窗）跟著控台換場景
  await consolePage.getByRole('button', { name: '歡迎牆' }).click();
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'welcome');
  // 沒有網路也放得出自己的音樂；出場影片播一次、停在介紹頁
  await openTab(consolePage, 'music');
  await consolePage.getByTestId('music-track').filter({ hasText: 'song-a' }).click();
  await expect(stage.locator('[data-bgm]')).toHaveAttribute('data-bgm', /^my-/);
  await openTab(consolePage, 'intro');
  await consolePage.getByTestId('intro-next').click();
  await expect(stage.getByTestId('stage-clip')).toHaveAttribute('data-on', 'true');
  await expect(stage.getByTestId('stage-clip')).not.toHaveAttribute('data-on', 'true', { timeout: 15_000 });
  await expect(stage.getByTestId('stage-intro')).toContainText('主持人甲');
  await openTab(consolePage, 'gear');
  await consolePage.getByRole('button', { name: '全黑', exact: true }).click();
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'blackout');
  await expect(stage.getByTestId('offline-mark')).toBeVisible();
  // 離線標示不超出 1920 的畫框
  const mark = (await stage.getByTestId('offline-mark').boundingBox())!;
  expect(mark.x >= 0 && mark.y >= 0 && mark.x + mark.width <= 1920 && mark.y + mark.height <= 1080).toBe(true);
  // 重新整理兩個視窗：離線狀態與場景都還在
  await expect.poll(async () => (await localData(consolePage, eventId))?.scene).toBe('blackout');
  await consolePage.reload();
  await expect(consolePage.getByTestId('console-offline')).toBeVisible();
  await expect(consolePage.getByTestId('console-scene')).toHaveText('全黑');
  await stage.reload();
  await expect(stage.getByTestId('offline-mark')).toBeVisible();
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'blackout');
  // 伺服器這時還不知道
  expect(await dbAdmin('select offline_source from events where id = $1', [eventId])).toEqual([{ offline_source: null }]);

  // ---- 網路回來：自動補報「離線中」，場景以這台為準；按了才回到線上 ----
  await context.setOffline(false);
  await context.clock.runFor(15_000);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線', { timeout: 30_000 });
  await expect.poll(async () => (await dbAdmin('select offline_source from events where id = $1', [eventId]))[0]!.offline_source, { timeout: 15_000 }).toBe('all');
  await openTab(consolePage, 'gear');
  await expect(card().getByTestId('offline-on')).not.toContainText('伺服器還不知道');
  await expect(consolePage.getByTestId('console-offline')).toBeVisible();
  await expect(consolePage.getByTestId('console-scene')).toHaveText('全黑');
  await expect(consolePage.getByTestId('offline-hold')).toBeVisible();
  await card().getByTestId('offline-leave').click();
  await expect(consolePage.getByTestId('console-offline')).toHaveCount(0);
  await expect(stage.getByTestId('offline-mark')).toHaveCount(0, { timeout: 30_000 });
  expect(await dbAdmin('select offline_source, offline_since from events where id = $1', [eventId])).toEqual([{ offline_source: null, offline_since: null }]);
  expect((await dbAdmin("select action, detail->>'source' as source from audit_log where event_id = $1 and action in ('offline.enter', 'offline.leave') order by created_at, id", [eventId])))
    .toEqual([{ action: 'offline.enter', source: 'all' }, { action: 'offline.leave', source: 'all' }]);
  await context.close();
});

test('審查回歸：連著線時網路斷了，離線區塊還在、可以切換；這段時間主控被別台接手，連上後先前切的離線不會自己套用，名單也從這台清掉', async ({ browser }) => {
  test.setTimeout(150_000);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const { eventId } = await setup(page, `斷線 ${Date.now()}`);
  // 瀏覽器「離線」不會切斷已經連著的連線：連線經過這裡轉送，等一下由測試切斷
  const cut: (() => void)[] = [];
  let down = false;
  await context.routeWebSocket(/\/ws\/r\//, (ws) => {
    if (down) { void ws.close(); return; }
    ws.connectToServer();
    cut.push(() => void ws.close());
  });
  const [consolePage] = await Promise.all([context.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const card = consolePage.getByTestId('offline-card');
  await openTab(consolePage, 'gear');
  await expect(card.getByTestId('offline-saved')).toContainText('名單 4 人');
  await expect(consolePage.getByTestId('control-state')).toHaveText('這台是主控');

  // 網路斷了（控台開著沒關）：重連時換不到憑證不算「不能用了」，離線區塊與操作區都要留著
  await context.setOffline(true);
  down = true;
  for (const close of cut) close();
  await expect(consolePage.getByTestId('console-status')).toHaveText('重新連線中', { timeout: 30_000 });
  await expect(consolePage.getByTestId('console-phones'), '斷線時不留舊的人數').toHaveCount(0);
  await expect(card.getByTestId('offline-suggest')).toBeVisible({ timeout: 30_000 });
  await expect(card).toBeVisible();
  await openTab(consolePage, 'draw');
  await expect(consolePage.getByTestId('control-area')).toBeVisible();
  await openTab(consolePage, 'gear');
  await expect(card.getByTestId('offline-saved')).toContainText('名單 4 人');
  // 切換離線（伺服器問不到，先記在這台）；連按兩個場景，重新整理後是最後按的那一個
  await card.getByTestId('offline-enter').click();
  await consolePage.getByText('已同步的報到（2 人）').click();
  await consolePage.getByTestId('offline-confirm').click();
  await expect(card.getByTestId('offline-on')).toContainText('伺服器還不知道', { timeout: 15_000 });
  expect(await localData(consolePage, eventId)).toMatchObject({ offline: { source: 'synced', reported: false, epoch: 1 } });
  await consolePage.getByRole('button', { name: '歡迎牆' }).click();
  await consolePage.getByRole('button', { name: '全黑', exact: true }).click();
  await consolePage.getByRole('button', { name: '待機' }).click();
  await consolePage.getByRole('button', { name: '歡迎牆' }).click();
  await expect(consolePage.getByTestId('console-scene')).toHaveText('歡迎牆');
  // 連按四個，存進這台的是最後按的那一個（一個接一個寫，後按的後寫）
  await expect.poll(async () => (await localData(consolePage, eventId))?.scene).toBe('welcome');
  await consolePage.reload();
  await expect(consolePage.getByTestId('console-scene')).toHaveText('歡迎牆');
  // 沒有網路重開：主控狀態是這台上次存的，要講清楚現在沒辦法確認
  await expect(consolePage.getByTestId('control-state')).toHaveAttribute('data-confirmed', 'false');
  await expect(consolePage.getByTestId('control-state')).toContainText('現在無法確認');

  // 這段時間另一台接手了主控（這台收不到通知）
  await dbAdmin("update events set control_epoch = control_epoch + 1, control_device_hash = repeat('a', 64), control_at = now() where id = $1", [eventId]);
  down = false;
  await context.setOffline(false);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線', { timeout: 60_000 });
  await expect(consolePage.getByTestId('control-state')).toHaveAttribute('data-holder', 'other');
  // 先前在這台切的離線沒有套用：伺服器上不是離線，畫面說明原因；名單從這台清掉
  await expect(consolePage.getByTestId('offline-notice')).toContainText('沒有套用');
  await expect(consolePage.getByTestId('console-offline')).toHaveCount(0);
  await expect.poll(() => localData(consolePage, eventId)).toBeNull();
  expect(await dbAdmin("select offline_source, (select count(*)::int from audit_log a where a.event_id = e.id and a.action = 'offline.enter') as entered from events e where id = $1", [eventId]))
    .toEqual([{ offline_source: null, entered: 0 }]);
  // 場景以房間的為準（這台沒有把自己記的蓋過去）
  await expect(consolePage.getByTestId('console-scene')).toHaveText('待機');
  await context.close();
});

test('瀏覽器不肯長期保存資料：控台明白警告，不顯示離線就緒（AC-OFF-01）', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await refusePersist(context);
  const page = await context.newPage();
  const { eventId } = await setup(page, `不保存 ${Date.now()}`);
  const [consolePage] = await Promise.all([context.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const card = consolePage.getByTestId('offline-card');
  // 資料存了，但不算就緒，而且講清楚為什麼
  await openTab(consolePage, 'gear');
  await expect(card.getByTestId('offline-saved')).toContainText('名單 4 人');
  await expect(card.getByTestId('offline-warn')).toContainText('不肯長期保存');
  await expect(card.getByTestId('offline-not-ready')).toBeVisible();
  await expect(card.getByTestId('offline-ready')).toHaveCount(0);
  for (const width of [320, 375]) {
    await consolePage.setViewportSize({ width, height: 700 });
    await expectMobileLayoutOk(consolePage);
  }
  await consolePage.setViewportSize({ width: 1280, height: 800 });

  // 清除這台電腦的離線資料：要確認；清掉後名單不在這台
  await card.getByRole('button', { name: '清除這台電腦的離線資料…' }).click();
  await consolePage.getByRole('alertdialog', { name: '確認清除離線資料' }).getByRole('button', { name: '確定清除' }).click();
  await expect(card.getByTestId('offline-saved')).toHaveCount(0);
  expect(await localData(consolePage, eventId)).toBeNull();
  // 按「立即更新」再存回來
  await card.getByRole('button', { name: '立即更新離線資料' }).click();
  await expect(card.getByTestId('offline-saved')).toContainText('名單 4 人');

  // 另一台電腦接手主控：原本這台的名單清掉（名單只留在主控那台）
  const state = await context.storageState();
  const other = await browser.newContext({ viewport: { width: 1280, height: 800 }, storageState: { cookies: state.cookies, origins: state.origins.map((o) => ({ ...o, localStorage: o.localStorage.filter((x) => x.name !== 'fafa-device') })) } });
  const otherConsole = await other.newPage();
  await otherConsole.goto(`/live/console/${eventId}`);
  await expect(otherConsole.getByTestId('control-state')).toHaveAttribute('data-holder', 'other');
  expect(await localData(otherConsole, eventId)).toBeNull();
  await otherConsole.getByTestId('control-takeover').click();
  await otherConsole.getByTestId('control-takeover-confirm').click();
  await expect(otherConsole.getByTestId('control-state')).toHaveAttribute('data-holder', 'me');
  await expect(otherConsole.getByTestId('offline-saved')).toContainText('名單 4 人');
  await expect(consolePage.getByTestId('control-state')).toHaveAttribute('data-holder', 'other');
  await expect.poll(() => localData(consolePage, eventId)).toBeNull();
  await expect(card.getByTestId('offline-saved')).toHaveCount(0);

  // 活動日過了 24 小時再開：這台電腦上的資料自動清掉
  expect(await localData(otherConsole, eventId)).not.toBeNull();
  await other.clock.install({ time: new Date(`${dayAfterEvent(2)}T00:30:00+08:00`) });
  await other.setOffline(true);
  await otherConsole.reload();
  await expect(otherConsole.getByRole('heading', { name: '控台' })).toBeVisible();
  await expect.poll(() => localData(otherConsole, eventId)).toBeNull();
  await expect(otherConsole.getByTestId('offline-saved')).toHaveCount(0);
  await expect(otherConsole.getByTestId('control-state')).toHaveCount(0);
  for (const c of [context, other]) await c.close();
});

test('切換離線（連著線時）：問答進行中切換 → 手機顯示請看大螢幕、線上操作停用、問答停在目前進度 → 回到線上接著玩；兩種報到資料來源都記進紀錄；別台控台看得到離線（AC-OFF-02）', async ({ browser }) => {
  test.setTimeout(120_000);
  const organizer = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await organizer.newPage();
  const { eventId, links } = await setup(page, `切換 ${Date.now()}`);
  await dbAdmin(`with z as (insert into quizzes (org_id, event_id, name) select org_id, id, '暖身題' from events where id = $1 returning id, org_id, event_id)
    insert into questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points)
    select z.org_id, z.event_id, z.id, g, 'truefalse', '第 ' || g || ' 題', '["對","錯"]'::jsonb, 0, 5, 'standard' from z, generate_series(1, 2) g`, [eventId]);
  const [consolePage] = await Promise.all([organizer.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const [stage] = await Promise.all([organizer.waitForEvent('page'), consolePage.getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await stage.setViewportSize({ width: 1920, height: 1080 });
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  const phoneContext = await browser.newContext({ viewport: { width: 320, height: 700 }, isMobile: true });
  const phone = await phoneContext.newPage();
  await phone.goto(links[0]!);
  await expect(phone.getByTestId('attendee-scene')).toBeVisible();
  await expect(phone.getByTestId('attendee-offline')).toHaveCount(0);

  // 問答開始，第 1 題作答中
  await openTab(consolePage, 'quiz');
  const qc = consolePage.getByTestId('quiz-console');
  await qc.getByRole('button', { name: '開始問答' }).click();
  await expect(stage.getByTestId('stage-quiz')).toHaveAttribute('data-phase', 'lobby');
  await qc.getByTestId('quiz-main').click();
  await expect(stage.getByTestId('stage-quiz')).toHaveAttribute('data-phase', 'open', { timeout: 25_000 });
  await phone.getByTestId('quiz-option').first().click();
  await expect(phone.getByTestId('quiz-chosen')).toHaveAttribute('data-state', 'ok');

  // 切換離線（已同步的報到）
  const card = consolePage.getByTestId('offline-card');
  await openTab(consolePage, 'gear');
  await card.getByTestId('offline-enter').click();
  await expect(consolePage.getByTestId('offline-confirm')).toBeDisabled();
  await consolePage.getByText('已同步的報到（2 人）').click();
  await consolePage.getByTestId('offline-confirm').click();
  await expect(consolePage.getByTestId('console-offline')).toHaveText('離線');
  await expect(card.getByTestId('offline-on')).toContainText('已同步的報到');
  await expect(stage.getByTestId('offline-mark')).toHaveText('離線');
  await expect(phone.getByTestId('attendee-offline')).toContainText('請看大螢幕');
  await expectMobileLayoutOk(phone);
  await phone.setViewportSize({ width: 375, height: 700 });
  await expectMobileLayoutOk(phone);
  // 線上的抽獎與問答停用
  // （換成離線的面板：線上那一塊整個不在畫面上，不只是按不動）
  await expect(consolePage.getByTestId('control-area')).toHaveCount(0);
  await expect(consolePage.getByTestId('quiz-console')).toHaveCount(0);
  await expect(consolePage.getByTestId('offline-area')).toHaveCount(1);
  await expect(consolePage.getByTestId('offline-hold')).toBeVisible();
  expect(await dbAdmin('select offline_source from events where id = $1', [eventId])).toEqual([{ offline_source: 'synced' }]);
  // 這一題照常截止並計分；之後停在這裡（沒有人能按下一題）
  await expect(stage.getByTestId('stage-quiz')).not.toHaveAttribute('data-phase', 'open', { timeout: 25_000 });
  await expect.poll(() => dbAdmin('select g.status, (select count(*) from quiz_answers a where a.game_id = g.id)::int as answers from quiz_games g where g.event_id = $1', [eventId]), { timeout: 15_000 })
    .toEqual([{ status: 'running', answers: 1 }]);
  // 重新整理手機：還是看得到離線提示
  await phone.reload();
  await expect(phone.getByTestId('attendee-offline')).toBeVisible();

  // 別台控台（另一台電腦）：看得到現在是離線，不能切
  const state = await organizer.storageState();
  const other = await browser.newContext({ viewport: { width: 1280, height: 800 }, storageState: { cookies: state.cookies, origins: state.origins.map((o) => ({ ...o, localStorage: o.localStorage.filter((x) => x.name !== 'fafa-device') })) } });
  const otherConsole = await other.newPage();
  await otherConsole.goto(`/live/console/${eventId}`);
  await expect(otherConsole.getByTestId('control-state')).toHaveAttribute('data-holder', 'other');
  await expect(otherConsole.getByTestId('console-offline')).toBeVisible();
  await expect(otherConsole.getByTestId('offline-leave')).toBeDisabled();
  await other.close();

  // 回到線上：手機的提示收起來，問答接著玩（成績還在）
  await card.getByTestId('offline-leave').click();
  await expect(consolePage.getByTestId('console-offline')).toHaveCount(0);
  await expect(stage.getByTestId('offline-mark')).toHaveCount(0);
  await expect(phone.getByTestId('attendee-offline')).toHaveCount(0);
  await expect(consolePage.getByTestId('control-area')).toHaveJSProperty('disabled', false);
  await openTab(consolePage, 'quiz');
  await expect(qc.getByTestId('quiz-main')).toBeEnabled();
  expect((await dbAdmin('select count(*)::int as n from quiz_answers a join quiz_games g on g.id = a.game_id where g.event_id = $1', [eventId]))[0]!.n).toBe(1);
  await qc.getByTestId('quiz-main').click();
  await expect.poll(async () => (await stage.getByTestId('stage-quiz').getAttribute('data-phase'))).not.toBe('closed');

  // 再切一次，這次選「全部名單都算已到」
  await openTab(consolePage, 'gear');
  await card.getByTestId('offline-enter').click();
  await consolePage.getByText('全部名單都算已到（4 人）').click();
  await consolePage.getByTestId('offline-confirm').click();
  await expect(card.getByTestId('offline-on')).toContainText('全部名單都算已到');
  await card.getByTestId('offline-leave').click();
  await expect(consolePage.getByTestId('console-offline')).toHaveCount(0);
  expect(await dbAdmin("select action, detail->>'source' as source from audit_log where event_id = $1 and action like 'offline.%' and action <> 'offline.pack' order by created_at, id", [eventId])).toEqual([
    { action: 'offline.enter', source: 'synced' }, { action: 'offline.leave', source: 'synced' },
    { action: 'offline.enter', source: 'all' }, { action: 'offline.leave', source: 'all' },
  ]);
  for (const c of [organizer, phoneContext]) await c.close();
});

test('新版要按了才套用；伺服器不收的舊版會請你更新', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const { eventId } = await setup(page, `更新 ${Date.now()}`);
  const consolePage = await context.newPage();
  await consolePage.goto(`/live/console/${eventId}`);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  const version = () => consolePage.evaluate(() => new Promise<string>((resolve) => {
    navigator.serviceWorker.addEventListener('message', (e) => { if ((e.data as { t?: string })?.t === 'version') resolve((e.data as { version: string }).version); }, { once: true });
    navigator.serviceWorker.controller!.postMessage('version');
  }));
  await expect.poll(() => consolePage.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  const old = await version();
  await expect(consolePage.getByTestId('update-bar')).toHaveCount(0);

  // 伺服器上換了一版：這一頁不會自己換，只出現提示
  const swFile = join(process.cwd(), 'apps/api/public/live/sw.js');
  const original = readFileSync(swFile, 'utf8');
  expect(original).toContain(old);
  try {
  writeFileSync(swFile, original.replaceAll(old, 'feedfacefeedface'));
  await expect.poll(async () => (await (await context.request.get('/live/sw.js')).text()).includes('feedfacefeedface'), { timeout: 20_000 }).toBe(true);
  // （本機的靜態檔服務換檔後要一下子才給新的，所以多問幾次；正式環境每小時、每次開頁面都會問）
  await expect.poll(async () => {
    await consolePage.evaluate(() => navigator.serviceWorker.getRegistration('/live/').then((r) => r!.update()));
    return consolePage.getByTestId('update-bar').isVisible();
  }, { timeout: 30_000, intervals: [1_000] }).toBe(true);
  await expect(consolePage.getByTestId('update-bar')).toBeVisible({ timeout: 20_000 });
  expect(await version()).toBe(old);
  await consolePage.reload();
  // 重新整理也還是舊版（要按了才換）
  await expect(consolePage.getByTestId('update-bar')).toBeVisible();
  expect(await version()).toBe(old);
  for (const width of [320, 375]) {
    await consolePage.setViewportSize({ width, height: 700 });
    await expectMobileLayoutOk(consolePage);
  }
  await consolePage.setViewportSize({ width: 1280, height: 800 });
  await Promise.all([consolePage.waitForEvent('load'), consolePage.getByTestId('update-bar').getByRole('button', { name: '更新' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await expect(consolePage.getByTestId('update-bar')).toHaveCount(0);
  expect(await version()).toBe('feedfacefeedface');
  } finally {
    writeFileSync(swFile, original);
  }
  await expect.poll(async () => (await (await context.request.get('/live/sw.js')).text()).includes(old), { timeout: 20_000 }).toBe(true);

  // 伺服器說這一頁的版本太舊：控台與舞台都顯示「請更新」，不會一直重連
  for (const kind of ['console', 'stage'] as const) {
    const p = await context.newPage();
    let hellos = 0;
    await p.routeWebSocket(/\/ws\/r\//, (ws) => {
      ws.onMessage(() => { hellos += 1; ws.send(JSON.stringify({ t: 'error', code: 'old_version' })); });
    });
    await p.goto(`/live/${kind}/${eventId}`);
    await expect(p.getByTestId('must-update')).toContainText('版本太舊');
    await p.waitForTimeout(2_500);
    expect(hellos).toBe(1);
    await p.close();
  }
  await context.close();
});
