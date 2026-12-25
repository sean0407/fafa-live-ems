import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { makePng } from '../apps/api/test/png';
import { addAttendee, createEvent, dbAdmin, expectMobileLayoutOk, loginAndCreateOrg, openAdmin } from './helpers';

// 個資告知（參加者自助報到、報到站登入、現場新增）、開通前的改期提醒、出場照片欄的檔名、登出時清掉這台電腦的名單。
// 設 SHOTS=資料夾 會存截圖，存完要逐張看過。

const NOTICE = '資料由主辦單位用於報到與活動進行，保存到活動後 90 天（中獎資料較久）。';
let shots = 0;
async function shot(page: Page, name: string, widths = [320, 375, 390, 1366]): Promise<void> {
  const before = page.viewportSize();
  for (const width of widths) {
    await page.setViewportSize({ width, height: 780 });
    if (width < 768) await expectMobileLayoutOk(page);
    if (!process.env.SHOTS) continue;
    mkdirSync(process.env.SHOTS, { recursive: true });
    writeFileSync(`${process.env.SHOTS}/${String(shots += 1).padStart(2, '0')}-${name}-${width}.png`, await page.screenshot({ fullPage: true }));
  }
  if (before) await page.setViewportSize(before);
}
const idOf = async (name: string) => (await dbAdmin('select id from events where name = $1', [name]))[0]!.id as string;

test('第一次輸入個資的地方都有一行告知與隱私權連結：手機自助報到、報到站登入、現場新增', async ({ page, browser }) => {
  test.setTimeout(150_000);
  await loginAndCreateOrg(page);
  await createEvent(page, `告知 ${Date.now()}`);
  await addAttendee(page, { name: '王小明', employeeNo: 'F001' });
  await openAdmin(page, 'live');
  const eventLink = (await page.getByTestId('self-link').getByRole('link').getAttribute('href'))!;
  await page.getByLabel('站別名稱').fill('一樓入口');
  await page.getByRole('button', { name: '建立連結' }).click();
  await expect(page.getByTestId('new-link')).toBeVisible();
  const url = await page.getByTestId('new-link-url').inputValue();
  const pin = (await page.getByTestId('new-link-pin').textContent())!;
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');

  const ctx = await browser.newContext({ viewport: { width: 375, height: 740 } });
  const said = async (p: Page) => {
    const line = p.getByTestId('privacy-notice');
    await expect(line).toContainText(NOTICE);
    const link = line.getByRole('link', { name: '隱私權說明' });
    await expect(link).toHaveAttribute('href', '/privacy');
    // 另開一頁：填到一半的內容不會不見
    await expect(link).toHaveAttribute('target', '_blank');
  };
  const phone = await ctx.newPage();
  await phone.goto(eventLink);
  await expect(phone.getByTestId('self-form')).toBeVisible();
  await said(phone);
  await shot(phone, 'self-checkin');

  const station = await ctx.newPage();
  await station.goto(url);
  await expect(station.getByLabel('PIN（6 位數字）')).toBeVisible();
  await said(station);
  await shot(station, 'station-login');
  await station.getByLabel('這台裝置的名稱').fill('1 號機');
  await station.getByLabel('PIN（6 位數字）').fill(pin);
  await station.getByRole('button', { name: '進入報到站' }).click();
  await station.getByRole('button', { name: /現場新增|新增來賓/ }).first().click();
  await expect(station.getByRole('form', { name: '現場新增來賓' })).toBeVisible();
  await said(station);
  await shot(station, 'station-walkin');
  // 連結真的打得開
  expect((await phone.request.get('/privacy')).status()).toBe(200);
  await ctx.close();
});

test('開通頁下單前提醒：先付款再開放報到才能免費改期；已經開放報到就說不能', async ({ page }) => {
  await loginAndCreateOrg(page);
  const name = `改期提醒 ${Date.now()}`;
  await createEvent(page, name);
  await openAdmin(page, 'settings');
  const tip = page.getByTestId('order-reschedule');
  await expect(tip).toHaveText('想保留「免費改期一次」，請先付款開通，再開放報到。');
  await shot(page, 'order-before');
  await dbAdmin("update events set status = 'checkin_open' where id = $1", [await idOf(name)]);
  await page.reload();
  await openAdmin(page, 'settings');
  await expect(tip).toHaveText('這場已經開放報到，付款後不能免費改期。');
  await shot(page, 'order-after', [320, 1366]);
});

test('出場頁選好照片，檔案欄顯示檔名；拿掉照片就清空', async ({ page }) => {
  await loginAndCreateOrg(page);
  await createEvent(page, `出場照片 ${Date.now()}`);
  await openAdmin(page, 'intro');
  await page.getByRole('button', { name: '新增出場' }).click();
  const form = page.getByTestId('intro-form');
  const field = form.getByLabel(/^照片/);
  const chosen = () => field.evaluate((el) => [...((el as HTMLInputElement).files ?? [])].map((f) => f.name));
  await field.setInputFiles({ name: '主持人.png', mimeType: 'image/png', buffer: Buffer.from(makePng(300, 400, () => [230, 190, 90])) });
  await expect(form.locator('.pv .intro-photo')).toBeVisible();
  expect(await chosen()).toEqual(['主持人.png']);
  await shot(page, 'intro-photo');
  await form.getByRole('button', { name: '拿掉照片' }).click();
  await expect(form.locator('.pv .intro-photo')).toHaveCount(0);
  expect(await chosen()).toEqual([]);
  // 不是圖片的檔案：說原因，欄位也不留檔名
  await field.setInputFiles({ name: '壞掉.png', mimeType: 'image/png', buffer: Buffer.from('not an image') });
  await expect(form.getByRole('alert')).toBeVisible();
  expect(await chosen()).toEqual([]);
});

/** 在這個瀏覽器放一份控台存的離線資料（格式照 apps/live/src/offline-store.ts、control-store.ts） */
const seed = (page: Page, events: { id: string; name: string; offline?: boolean; records?: number }[]) => page.evaluate(async (list) => {
  const open = (name: string, make: (db: IDBDatabase) => void) => new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => make(req.result);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const done = (tx: IDBTransaction) => new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error); });
  const live = await open('fafa-live', (db) => { db.createObjectStore('events', { keyPath: 'eventId' }); });
  const control = await open('fafa-control', (db) => { db.createObjectStore('records', { keyPath: ['eventId', 'seq'] }); db.createObjectStore('meta', { keyPath: 'eventId' }); });
  const cache = await caches.open('fafa-live-media');
  for (const e of list) {
    const since = new Date().toISOString();
    const a = live.transaction('events', 'readwrite');
    a.objectStore('events').put({ eventId: e.id, savedAt: Date.now(), epoch: 1, media: true, offline: e.offline ? { since, source: 'console', reported: false } : null, pack: { event: { id: e.id, name: e.name, offline: null }, roster: [{ n: '王小明' }] } });
    await done(a);
    const b = control.transaction(['records', 'meta'], 'readwrite');
    b.objectStore('meta').put({ eventId: e.id, code: 'abc', date: null });
    for (let seq = 1; seq <= (e.records ?? 0); seq += 1) b.objectStore('records').put({ eventId: e.id, seq });
    await done(b);
    await cache.put(`/api/look/${e.id}/intro-1`, new Response('x'));
  }
  live.close();
  control.close();
}, events);
const left = (page: Page) => page.evaluate(async () => {
  const keys = (name: string, store: string) => new Promise<string[]>((resolve) => {
    const req = indexedDB.open(name);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(store)) { db.close(); resolve([]); return; }
      const all = db.transaction(store).objectStore(store).getAllKeys();
      all.onsuccess = () => { db.close(); resolve(all.result.map(String)); };
    };
  });
  return {
    events: await keys('fafa-live', 'events'), records: await keys('fafa-control', 'records'),
    media: (await (await caches.open('fafa-live-media')).keys()).map((r) => new URL(r.url).pathname.split('/')[3]),
  };
});

test('登出：這台電腦存的名單與圖片一起清掉；還沒上傳或正在離線的先問，預設留著', async ({ page }) => {
  const [done, busy, off] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const LONG = '歐陽國際整合行銷活動策劃股份有限公司台北分公司第二事業部尾牙';
  const all = [{ id: done, name: '辦完的活動' }, { id: busy, name: LONG, records: 3 }, { id: off, name: '正在離線的活動', offline: true }];
  const logout = page.getByRole('button', { name: '登出', exact: true });
  const ask = page.getByRole('alertdialog', { name: '登出前確認' });
  await loginAndCreateOrg(page);

  // 沒有要留的：直接清掉並登出
  await seed(page, all.slice(0, 1));
  await logout.click();
  await expect(page.getByLabel('Email')).toBeVisible();
  expect(await left(page)).toEqual({ events: [], records: [], media: [] });

  await loginAndCreateOrg(page);
  await seed(page, all);
  await logout.click();
  await expect(ask).toContainText(`${LONG}：3 筆離線紀錄還沒上傳`);
  await expect(ask).toContainText('正在離線的活動：正在離線進行');
  await expect(ask).not.toContainText('辦完的活動');
  await expect(ask.getByRole('button', { name: '留著並登出' })).toBeFocused();
  await shot(page, 'logout-ask');
  // 先不要：什麼都沒動，還在登入狀態
  await ask.getByRole('button', { name: '先不要登出' }).click();
  await expect(ask).toHaveCount(0);
  expect((await left(page)).events.sort()).toEqual([done, busy, off].sort());
  // 預設：只清掉可以清的
  await logout.click();
  await expect(ask.getByRole('button', { name: '留著並登出' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Email')).toBeVisible();
  let now = await left(page);
  expect(now.events.sort()).toEqual([busy, off].sort());
  expect(now.media.sort()).toEqual([busy, off].sort());
  expect(now.records).toHaveLength(3);

  // 一起清掉
  await loginAndCreateOrg(page);
  await logout.click();
  await ask.getByRole('button', { name: '全部清掉並登出' }).click();
  await expect(page.getByLabel('Email')).toBeVisible();
  now = await left(page);
  expect(now).toEqual({ events: [], records: [], media: [] });
});

test('登出：讀不到或沒清掉時不會當成清好了，先說名單可能還在，並可以再清一次', async ({ page }) => {
  const logout = page.getByRole('button', { name: '登出', exact: true });
  const warn = page.getByRole('alertdialog', { name: '名單可能還在這台電腦' });
  await loginAndCreateOrg(page);
  await seed(page, [{ id: crypto.randomUUID(), name: '辦完的活動' }]);
  // 讀不到
  await page.evaluate(() => { (window as unknown as { real: unknown }).real = IDBFactory.prototype.open; IDBFactory.prototype.open = () => { throw new DOMException('x', 'UnknownError'); }; });
  await logout.click();
  await expect(warn).toContainText('讀不到這台電腦存的資料');
  await shot(page, 'logout-unsure');
  await page.evaluate(() => { IDBFactory.prototype.open = (window as unknown as { real: typeof IDBFactory.prototype.open }).real; });
  // 讀得到、清不掉
  await page.evaluate(() => { (window as unknown as { del: unknown }).del = IDBCursor.prototype.delete; IDBCursor.prototype.delete = () => { throw new DOMException('x', 'UnknownError'); }; });
  await warn.getByRole('button', { name: '再清一次' }).click();
  await expect(warn).toContainText('剛才沒有清掉');
  await expect(warn.getByRole('button', { name: '不清了，直接登出' })).toBeEnabled();
  await shot(page, 'logout-failed');
  expect((await left(page)).events).toHaveLength(1);
  await page.evaluate(() => { IDBCursor.prototype.delete = (window as unknown as { del: typeof IDBCursor.prototype.delete }).del; });
  await warn.getByRole('button', { name: '再清一次' }).click();
  await expect(page.getByLabel('Email')).toBeVisible();
  expect(await left(page)).toEqual({ events: [], records: [], media: [] });
});
