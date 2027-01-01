import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { accessToken, addAttendee, createEvent, dbAdmin, expectMobileLayoutOk, loginAndCreateOrg, takeControl, openStationOffline, openTab, openAdmin } from './helpers';

// T15：離線報到站（AC-OFF-03）與同步碼、同步檔（AC-OFF-04）。

const BASE = 'http://127.0.0.1:8787';
const NAMES = ['王小明', '李小華', '陳大文', '林美玲'];

async function setup(page: Page, name: string) {
  await loginAndCreateOrg(page);
  await createEvent(page, name);
  for (const [i, n] of NAMES.entries()) await addAttendee(page, { name: n, employeeNo: `F00${i + 1}`, table: `A${i + 1}` });
  await openAdmin(page, 'roster');
  const links = await page.getByTestId('personal-link').evaluateAll((els) => els.map((e) => (e as HTMLAnchorElement).href));
  const rows = await page.getByTestId('attendee-row').allTextContents();
  const linkOf = (n: string) => links[rows.findIndex((r) => r.includes(n))]!;
  const eventId = (await dbAdmin('select id from events where name = $1', [name]))[0]!.id as string;
  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');
  return { eventId, linkOf };
}

async function createLink(page: Page, label: string): Promise<{ url: string; pin: string }> {
  await openAdmin(page, 'live');
  await page.getByLabel('站別名稱').fill(label);
  await page.getByRole('button', { name: '建立連結' }).click();
  await expect(page.getByTestId('new-link')).toContainText(`「${label}」的連結與 PIN 只會顯示這一次`);
  return { url: await page.getByTestId('new-link-url').inputValue(), pin: (await page.getByTestId('new-link-pin').textContent())! };
}

async function openStation(browser: Browser, url: string, pin: string, name: string): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ viewport: { width: 375, height: 720 }, acceptDownloads: true });
  const page = await ctx.newPage();
  await page.goto(url);
  await page.getByLabel('這台裝置的名稱').fill(name);
  await page.getByLabel('PIN（6 位數字）').fill(pin);
  await page.getByRole('button', { name: '進入報到站' }).click();
  await expect(page.getByTestId('station-header')).toBeVisible();
  return { ctx, page };
}

async function download(station: Page): Promise<void> {
  await openStationOffline(station);
  await station.getByTestId('station-download').click();
  await expect(station.getByRole('alertdialog', { name: '確認下載離線名單' })).toContainText('沒有加密');
  await station.getByTestId('station-download-confirm').click();
  await expect(station.getByTestId('station-offline')).toHaveAttribute('data-ready', 'true');
}

async function scan(station: Page, text: string): Promise<void> {
  await station.getByRole('button', { name: '掃描', exact: true }).click();
  await station.getByLabel('用掃碼槍，或貼上個人連結').fill(text);
  await station.getByRole('button', { name: '報到', exact: true }).click();
}

async function find(station: Page, q: string): Promise<void> {
  await station.getByRole('button', { name: '搜尋', exact: true }).first().click();
  await station.getByLabel('姓名、員工編號或部門').fill(q);
  await station.getByRole('search').getByRole('button', { name: '搜尋' }).click();
  await expect(station.getByTestId('search-row').first()).toBeVisible();
}

/** 這台裝置的瀏覽器裡到底存了什麼。 */
const stored = (page: Page) => page.evaluate(() => new Promise<{ packs: Record<string, unknown>[]; log: Record<string, unknown>[]; meta: Record<string, unknown>[]; local: Record<string, string> }>((resolve, reject) => {
  const open = indexedDB.open('fafa-station');
  open.onerror = () => reject(open.error);
  open.onsuccess = () => {
    const db = open.result;
    const out = { packs: [] as Record<string, unknown>[], log: [] as Record<string, unknown>[], meta: [] as Record<string, unknown>[], local: Object.fromEntries(Object.entries(localStorage)) as Record<string, string> };
    if (!db.objectStoreNames.contains('packs')) { db.close(); resolve(out); return; }
    const tx = db.transaction(['packs', 'log', 'meta']);
    for (const name of ['packs', 'log', 'meta'] as const) tx.objectStore(name).getAll().onsuccess = (e) => { out[name] = (e.target as IDBRequest<Record<string, unknown>[]>).result; };
    tx.oncomplete = () => { db.close(); resolve(out); };
  };
}));

const pending = (station: Page) => station.getByTestId('station-offline');
const checkins = (eventId: string) => dbAdmin(
  `select a.name, c.kind, c.source, c.method from checkin_events c join attendees a on a.id = c.attendee_id where c.event_id = $1 order by c.occurred_at, c.seq`, [eventId]);

test('報到站：下載最小名單 → 沒有網路照樣掃碼、搜尋、現場新增、取消 → 重新開啟要 PIN → 網路回來自動補傳、不重複 → 連結停用馬上清掉（AC-OFF-03）', async ({ page, browser }) => {
  test.setTimeout(150_000);
  const { eventId, linkOf } = await setup(page, `離線報到 ${Date.now()}`);
  const { url, pin } = await createLink(page, '一樓入口');
  const { ctx, page: station } = await openStation(browser, url, pin, '手機 A');
  const code = url.match(/station\/([a-z0-9]+)/)![1]!;

  // 還沒下載：這台什麼名單都沒有
  expect((await stored(station)).packs).toEqual([]);
  await download(station);
  await expect(station.getByTestId('station-saved')).toContainText('4 人');
  await expectMobileLayoutOk(station);
  // 存在這台的只有必要欄位：沒有個人碼、沒有備註與類別；PIN 只有驗證值
  const first = await stored(station);
  const pack = first.packs[0] as { pack: { roster: Record<string, unknown>[]; syncKey: string } };
  expect(pack.pack.roster).toHaveLength(4);
  expect(Object.keys(pack.pack.roster[0]!).sort()).toEqual(['d', 'e', 'f', 'h', 'i', 'n', 's', 't']);
  // 簽章是 12 個 base64url 字，本身可能含「-」：取最後 12 個字，不能用「-」切
  const sig = linkOf('王小明').slice(-12);
  expect(JSON.stringify(first)).not.toContain(sig);
  expect(JSON.stringify(first)).not.toContain(pin);
  expect(await dbAdmin("select detail->>'people' as people from audit_log where event_id = $1 and action = 'station.pack'", [eventId])).toEqual([{ people: '4' }]);
  // 離線外殼存好（沒有網路時重新開啟要用）
  await station.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));

  // ---- 沒有網路 ----
  await ctx.setOffline(true);
  await scan(station, linkOf('王小明'));
  await expect(station.getByTestId('result')).toHaveAttribute('data-kind', 'ok');
  await expect(station.getByTestId('result')).toContainText('王小明');
  await expect(station.getByTestId('result-offline')).toBeVisible();
  await expect(station.getByTestId('station-offline-banner')).toContainText('連不上伺服器');
  await expect(station.getByTestId('station-counts')).toContainText('已報到 1／4 人（這台裝置的資料）');
  await expect(pending(station)).toHaveAttribute('data-pending', '1');
  await expectMobileLayoutOk(station);
  // 再掃一次：這台知道他報到過了，不會多記一筆
  await scan(station, linkOf('王小明'));
  await expect(station.getByTestId('result')).toHaveAttribute('data-kind', 'duplicate');
  await expect(pending(station)).toHaveAttribute('data-pending', '1');
  // 不是這場活動的 QR、被改過的 QR：查無此人
  await scan(station, linkOf('王小明').slice(0, -1) + (sig.endsWith('a') ? 'b' : 'a'));
  await expect(station.getByTestId('result')).toHaveAttribute('data-kind', 'not_found');
  // 搜尋報到、取消
  await find(station, '李小');
  await station.getByTestId('search-row').getByRole('button', { name: '報到' }).click();
  await expect(station.getByTestId('result')).toHaveAttribute('data-kind', 'ok');
  await find(station, 'F003');
  await expect(station.getByTestId('search-row')).toContainText('陳大文');
  await station.getByTestId('search-row').getByRole('button', { name: '報到' }).click();
  await expect(pending(station)).toHaveAttribute('data-pending', '3');
  await find(station, '陳大文');
  await station.getByRole('button', { name: '取消報到' }).click();
  await station.getByRole('button', { name: '確定取消報到' }).click();
  await expect(station.getByTestId('result')).toHaveAttribute('data-kind', 'cancelled');
  // 現場新增：先記在這台，沒有個人 QR
  await station.getByRole('button', { name: '現場新增' }).click();
  await station.getByLabel('姓名').fill('周來賓');
  await station.getByRole('button', { name: '新增並報到' }).click();
  await expect(station.getByTestId('walkin-offline')).toBeVisible();
  await expectMobileLayoutOk(station);
  await expect(pending(station)).toHaveAttribute('data-pending', '5');
  await expect(station.getByTestId('station-counts')).toContainText('已報到 3／5 人');
  // 領獎要連線
  await station.getByRole('button', { name: '領獎' }).click();
  await expect(station.getByTestId('claim-offline')).toBeVisible();
  // 伺服器什麼都還沒收到
  expect(await checkins(eventId)).toEqual([]);

  // ---- 沒有網路時重新開啟：要 PIN；輸錯不給看 ----
  const again = await ctx.newPage();
  await again.goto(url.split('#')[0]!);
  await expect(again.getByTestId('station-lock')).toBeVisible();
  await expect(again.getByText('王小明')).toHaveCount(0);
  await expectMobileLayoutOk(again);
  await again.getByLabel('PIN（6 位數字）').fill(pin === '000000' ? '111111' : '000000');
  await again.getByRole('button', { name: '解鎖' }).click();
  await expect(again.getByRole('alert')).toContainText('還可以再試 4 次');
  await expect(again.getByTestId('station-header')).toHaveCount(0);
  await again.getByLabel('PIN（6 位數字）').fill(pin);
  await again.getByRole('button', { name: '解鎖' }).click();
  await expect(again.getByTestId('station-header')).toBeVisible();
  await expect(again.getByTestId('station-counts')).toContainText('已報到 3／5 人');
  await expect(pending(again)).toHaveAttribute('data-pending', '5');
  await expect(again.getByTestId('station-pending')).toContainText('5');
  // 紀錄一筆接一筆（序號、前一筆的雜湊）
  const log = (await stored(again)).log as { seq: number; prev: string; hash: string; kind: string; sent: boolean }[];
  expect(log.map((r) => [r.seq, r.kind, r.sent])).toEqual([[1, 'checkin', false], [2, 'checkin', false], [3, 'checkin', false], [4, 'cancel', false], [5, 'walk_in', false]]);
  for (let i = 1; i < log.length; i++) expect(log[i]!.prev).toBe(log[i - 1]!.hash);
  await station.close();

  // ---- 網路回來：自動補傳，一筆都不多 ----
  await ctx.setOffline(false);
  await expect(pending(again)).toHaveAttribute('data-pending', '0', { timeout: 20_000 });
  await expect(pending(again)).toHaveAttribute('data-net', 'online');
  await expect(again.getByTestId('station-offline-banner')).toHaveCount(0);
  expect(await checkins(eventId)).toEqual([
    { name: '王小明', kind: 'checkin', source: 'offline', method: 'qr' },
    { name: '李小華', kind: 'checkin', source: 'offline', method: 'search' },
    { name: '陳大文', kind: 'checkin', source: 'offline', method: 'search' },
    { name: '陳大文', kind: 'cancel', source: 'offline', method: 'search' },
    { name: '周來賓', kind: 'checkin', source: 'offline', method: 'walk_in' },
  ]);
  expect((await dbAdmin('select count(*)::int as total, count(*) filter (where (app.attendee_checkin(a.id)).id is not null)::int as here from attendees a where a.event_id = $1', [eventId]))[0]).toEqual({ total: 5, here: 3 });
  // 回到線上處理：再掃王小明是伺服器說的「已經報到過」，不會再記在這台
  await scan(again, linkOf('王小明'));
  await expect(again.getByTestId('result')).toHaveAttribute('data-kind', 'duplicate');
  await expect(again.getByTestId('result-offline')).toHaveCount(0);
  expect(await checkins(eventId)).toHaveLength(5);
  expect((await dbAdmin('select count(*)::int as n from offline_records where event_id = $1', [eventId]))[0]!.n).toBe(5);

  // ---- 主辦停用連結：這台的名單馬上清掉 ----
  await openAdmin(page, 'live');
  await page.getByTestId('link-row').getByRole('button', { name: '停用' }).click();
  await page.getByRole('button', { name: '確定停用' }).click();
  // 等伺服器真的停用了再掃（不然這一筆可能搶在停用之前報到成功）
  await expect(page.getByTestId('link-row')).toContainText('已停用');
  await scan(again, linkOf('林美玲'));
  await expect(again.getByText('這台裝置上的名單已經清除')).toBeVisible();
  await expect.poll(async () => (await stored(again)).packs.length).toBe(0);
  const after = await stored(again);
  expect(after.log).toEqual([]);
  expect(Object.keys(after.local).filter((k) => k.includes(code) && k.includes('lock'))).toEqual([]);
  expect(JSON.stringify(after)).not.toContain('王小明');
  await ctx.close();
});

test('報到站：登入過期只要重新輸入 PIN，這台還沒上傳的紀錄留著並補傳；清除與登出會提醒還有幾筆沒上傳（AC-OFF-03）', async ({ page, browser }) => {
  test.setTimeout(120_000);
  const { eventId, linkOf } = await setup(page, `離線過期 ${Date.now()}`);
  const { url, pin } = await createLink(page, '二樓');
  const { ctx, page: station } = await openStation(browser, url, pin, '手機 B');
  await download(station);
  await ctx.setOffline(true);
  await scan(station, linkOf('王小明'));
  await expect(pending(station)).toHaveAttribute('data-pending', '1');
  // 清除與登出前都說清楚還有幾筆沒上傳
  await openStationOffline(station);
  await station.getByTestId('station-clear').click();
  await expect(station.getByRole('alertdialog', { name: '確認清除這台裝置的資料' })).toContainText('還有 1 筆沒上傳');
  await expectMobileLayoutOk(station);
  await station.getByRole('button', { name: '先不要' }).click();
  await station.getByRole('button', { name: '登出這台裝置' }).click();
  await expect(station.getByText('還有 1 筆報到沒上傳')).toBeVisible();
  await station.getByRole('button', { name: '先不要' }).click();
  // 這段時間憑證過期了
  await dbAdmin("update stations set expires_at = now() - interval '1 minute' where event_id = $1", [eventId]);
  await ctx.setOffline(false);
  await expect(station.getByLabel('PIN（6 位數字）')).toBeVisible({ timeout: 20_000 });
  await expect(station.getByText('登入過期了')).toBeVisible();
  await expect(station.getByTestId('login-stored')).toBeVisible();
  expect((await stored(station)).log).toHaveLength(1);
  await station.getByLabel('這台裝置的名稱').fill('手機 B');
  await station.getByLabel('PIN（6 位數字）').fill(pin);
  await station.getByRole('button', { name: '進入報到站' }).click();
  await expect(station.getByTestId('station-header')).toBeVisible();
  await expect(pending(station)).toHaveAttribute('data-pending', '0', { timeout: 20_000 });
  expect(await checkins(eventId)).toEqual([{ name: '王小明', kind: 'checkin', source: 'offline', method: 'qr' }]);

  // 自己按清除：名單沒了，回到一般的線上報到站
  await openStationOffline(station);
  await station.getByTestId('station-clear').click();
  await station.getByTestId('station-clear-confirm').click();
  await expect(station.getByTestId('station-download')).toBeVisible();
  expect((await stored(station)).packs).toEqual([]);
  await ctx.close();
});

/** 開一個「真的瀏覽器設定檔」：瀏覽器答應長期保存資料（控台才會離線就緒）。 */
async function profile(dir: string): Promise<BrowserContext> {
  const context = await chromium.launchPersistentContext(dir, {
    channel: 'chrome', headless: true, baseURL: BASE, locale: 'zh-TW', timezoneId: 'Asia/Taipei', viewport: { width: 1280, height: 800 },
  });
  const cdp = await context.browser()?.newBrowserCDPSession().catch(() => null) ?? await context.newCDPSession(context.pages()[0] ?? await context.newPage());
  await cdp.send('Browser.grantPermissions', { origin: BASE, permissions: ['durableStorage'] });
  return context;
}

test('同步碼與同步檔：報到站離線記的報到，控台掃（貼上）同步碼後人數更新；後一份取代前一份；別場活動與被改過的不收（AC-OFF-04）', async ({ browser }) => {
  test.setTimeout(180_000);
  const context = await profile(mkdtempSync(join(tmpdir(), 'fafa-sync-')));
  const page = context.pages()[0] ?? await context.newPage();
  const name = `同步碼 ${Date.now()}`;
  const { eventId, linkOf } = await setup(page, name);
  const { url, pin } = await createLink(page, '一樓入口');
  // 王小明在線上報到了（伺服器知道）
  await dbAdmin(`select app.checkin_record($1, a.id, gen_random_uuid(), 'search', null, false) from attendees a where a.event_id = $1 and a.name = '王小明'`, [eventId]);

  const { ctx, page: station } = await openStation(browser, url, pin, '手機 A');
  await download(station);

  const [consolePage] = await Promise.all([context.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await takeControl(consolePage);
  await openTab(consolePage, 'gear');
  const card = consolePage.getByTestId('offline-card');
  await expect(card.getByTestId('offline-ready')).toBeVisible({ timeout: 20_000 });
  // 連著線時不顯示（線上的報到以伺服器為準）
  await expect(consolePage.getByTestId('station-sync')).toHaveCount(0);

  // ---- 現場網路斷了：兩邊都離線 ----
  await ctx.setOffline(true);
  await context.setOffline(true);
  await card.getByTestId('offline-enter').click();
  await card.getByLabel(/已同步的報到/).check();
  await card.getByTestId('offline-confirm').click();
  const sync = consolePage.getByTestId('station-sync');
  await expect(sync).toBeVisible();
  await expect(sync).toHaveAttribute('data-here', '1');

  // 報到站離線報到兩位，產生第 1 份同步碼
  await scan(station, linkOf('李小華'));
  await expect(station.getByTestId('result')).toHaveAttribute('data-kind', 'ok');
  await scan(station, linkOf('陳大文'));
  await expect(pending(station)).toHaveAttribute('data-pending', '2');
  await openStationOffline(station);
  await station.getByTestId('station-sync-code').click();
  await expect(station.getByTestId('sync-code')).toContainText('第 1 份，已報到 3 人');
  await expect(station.getByTestId('qr')).toBeVisible();
  for (const width of [320, 375]) {
    await station.setViewportSize({ width, height: 720 });
    await expectMobileLayoutOk(station);
  }
  const code1 = await station.getByTestId('sync-code-text').inputValue();
  expect(code1).toMatch(/^FS1:[0-9A-Z$*.:-]+$/);
  expect(code1.length).toBeLessThan(200);

  // 控台貼上：人數從 1 變 3
  await sync.getByTestId('station-sync-text').fill(code1);
  await sync.getByTestId('station-sync-add').click();
  await expect(sync.getByTestId('station-sync-note')).toContainText('已收下「一樓入口／手機 A」的第 1 份：已報到 3 人');
  await expect(sync).toHaveAttribute('data-here', '3');
  await expect(sync.getByTestId('station-sync-total')).toContainText('這台認定已報到 3 人（伺服器最後的狀態 1 人，各站同步多 2 人）');
  await expect(sync.getByTestId('station-sync-row')).toHaveCount(1);

  // 報到站取消陳大文、再報到林美玲，產生第 2 份：控台整份取代（陳大文不算了）
  await find(station, '陳大文');
  await station.getByRole('button', { name: '取消報到' }).click();
  await station.getByRole('button', { name: '確定取消報到' }).click();
  await expect(station.getByTestId('result')).toHaveAttribute('data-kind', 'cancelled');
  await scan(station, linkOf('林美玲'));
  await expect(station.getByTestId('result')).toContainText('林美玲');
  await expect(pending(station)).toHaveAttribute('data-pending', '4');
  await openStationOffline(station);
  await station.getByTestId('station-sync-code').click();
  await expect(station.getByTestId('sync-code')).toContainText('第 2 份，已報到 3 人');
  const code2 = await station.getByTestId('sync-code-text').inputValue();
  expect(code2).not.toBe(code1);
  await sync.getByTestId('station-sync-text').fill(code2.toLowerCase());
  await sync.getByTestId('station-sync-add').click();
  await expect(sync.getByTestId('station-sync-row')).toHaveAttribute('data-n', '2');
  await expect(sync).toHaveAttribute('data-here', '3');
  const here = await consolePage.evaluate((id) => new Promise<number[]>((resolve) => {
    const open = indexedDB.open('fafa-live');
    open.onsuccess = () => {
      const get = open.result.transaction('events').objectStore('events').get(id);
      get.onsuccess = () => resolve(Object.values((get.result as { stations: Record<string, { ids: number[] }> }).stations)[0]!.ids);
    };
  }), eventId);
  const shorts = await dbAdmin('select name, short_id from attendees where event_id = $1', [eventId]);
  const short = (n: string) => shorts.find((r) => r.name === n)!.short_id as number;
  expect(here).toEqual([short('王小明'), short('李小華'), short('林美玲')].sort((a, b) => a - b));
  // 舊的那一份再貼一次：不會蓋掉新的
  await sync.getByTestId('station-sync-text').fill(code1);
  await sync.getByTestId('station-sync-add').click();
  await expect(sync.getByTestId('station-sync-note')).toContainText('沒有更換');
  await expect(sync.getByTestId('station-sync-row')).toHaveAttribute('data-n', '2');
  // 被改過的、亂貼的：不收
  await sync.getByTestId('station-sync-text').fill(code2.slice(0, -1) + (code2.endsWith('0') ? '1' : '0'));
  await sync.getByTestId('station-sync-add').click();
  await expect(sync.getByTestId('station-sync-note')).toContainText(/被改過|不完整/);
  await expect(sync).toHaveAttribute('data-here', '3');
  for (const width of [320, 375]) {
    await consolePage.setViewportSize({ width, height: 700 });
    await expectMobileLayoutOk(consolePage);
  }
  await consolePage.setViewportSize({ width: 1280, height: 800 });

  // ---- 同步檔：帶得過來現場新增的來賓 ----
  await station.getByRole('button', { name: '現場新增' }).click();
  await station.getByLabel('姓名').fill('周來賓');
  await station.getByRole('button', { name: '新增並報到' }).click();
  await expect(station.getByTestId('walkin-offline')).toBeVisible();
  const [file] = await Promise.all([station.waitForEvent('download'), station.getByTestId('station-sync-file').click()]);
  expect(file.suggestedFilename()).toMatch(/^fafa-sync-[a-z0-9]+-[0-9a-f]{4}-3\.json$/);
  const text = readFileSync(await file.path(), 'utf8');
  expect(JSON.parse(text)).toMatchObject({ fafaSync: 1, kind: 'station', n: 3, walkIns: [{ name: '周來賓', here: true }] });
  await sync.getByTestId('station-sync-file').setInputFiles({ name: file.suggestedFilename(), mimeType: 'application/json', buffer: Buffer.from(text) });
  await expect(sync.getByTestId('station-sync-row')).toHaveAttribute('data-n', '3');
  await expect(sync.getByTestId('station-sync-row')).toContainText('同步檔');
  await expect(sync.getByTestId('station-sync-row')).toContainText('現場新增 1 位');
  await expect(sync.getByTestId('station-sync-total')).toContainText('另有 1 位報到站現場新增的來賓還沒上傳');
  // 內容被改過的檔案：不收
  await sync.getByTestId('station-sync-file').setInputFiles({ name: 'x.json', mimeType: 'application/json', buffer: Buffer.from(text.replace('周來賓', '假來賓')) });
  await expect(sync.getByTestId('station-sync-note')).toContainText('被改過');
  // 重新整理控台（還是沒有網路）：各站的同步狀態還在
  await consolePage.reload();
  await expect(consolePage.getByTestId('station-sync')).toHaveAttribute('data-here', '3');
  await expect(consolePage.getByTestId('station-sync-row')).toHaveAttribute('data-n', '3');
  // 移除一站
  await openTab(consolePage, 'gear');
  await consolePage.getByTestId('station-sync-row').getByRole('button', { name: '移除' }).click();
  await consolePage.getByRole('button', { name: '確定移除' }).click();
  await expect(consolePage.getByTestId('station-sync')).toHaveAttribute('data-here', '1');

  // ---- 網路回來：報到站補傳，伺服器的結果和同步碼說的一樣 ----
  await ctx.setOffline(false);
  await expect(pending(station)).toHaveAttribute('data-pending', '0', { timeout: 20_000 });
  expect((await dbAdmin(`select count(*)::int as n from attendees a where a.event_id = $1 and (app.attendee_checkin(a.id)).id is not null`, [eventId]))[0]!.n).toBe(4);
  await ctx.close();
  await context.close();
});

test('退回並清除之前就斷線的報到站：連上後舊的報到不混進新的一輪，這台改用新的名單繼續報到（AC-ONE-13）', async ({ page, browser }) => {
  const { eventId, linkOf } = await setup(page, `退回前斷線 ${Date.now()}`);
  const { url, pin } = await createLink(page, '一樓入口');
  const { ctx, page: station } = await openStation(browser, url, pin, '手機 A');
  await download(station);
  await scan(station, linkOf('王小明'));
  await expect.poll(async () => (await checkins(eventId)).length).toBe(1);
  await ctx.setOffline(true);
  await scan(station, linkOf('李小華'));
  await expect(station.getByTestId('station-recent').or(station.locator('body')).first()).toContainText('李小華');
  await expect.poll(async () => (await stored(station)).log.length).toBe(1);

  // 主辦退回，重新開始
  const one = await dbAdmin('select org_id from events where id = $1', [eventId]);
  const token = await accessToken(page);
  const headers = { authorization: `Bearer ${token}`, 'x-org-id': one[0]!.org_id as string };
  const look = (await (await page.request.get(`${BASE}/api/events/${eventId}/retreat`, { headers })).json()) as { name: string; counts: object };
  expect((await page.request.post(`${BASE}/api/events/${eventId}/retreat`, { headers, data: { counts: look.counts, name: look.name } })).status()).toBe(200);
  expect((await page.request.post(`${BASE}/api/events/${eventId}/open-checkin`, { headers, data: {} })).status()).toBe(200);

  await ctx.setOffline(false);
  await expect.poll(async () => (await dbAdmin("select count(*)::int as n from offline_records where event_id = $1 and result = 'late'", [eventId]))[0]!.n, { timeout: 40_000 }).toBe(1);
  expect(await checkins(eventId)).toEqual([]);
  // 這台接著報到：兩位都當作還沒報到
  await expect(pending(station)).toHaveAttribute('data-ready', 'true');
  for (const [i, n] of ['王小明', '李小華'].entries()) {
    await scan(station, linkOf(n));
    await expect.poll(async () => (await checkins(eventId)).length).toBe(i + 1);
  }
  await ctx.close();
});
