import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { buildLook, publicLook } from '@fafa/core/color';
import { FAKE_EVENT, serveConsole } from './fake-console';
import { expectMobileLayoutOk } from './helpers';

// 報到站「顯示 QR」與相機打不開的說明（AC-CON-22、23）。不用後端：報到站的 API 用假的。
// 設 SHOTS=資料夾 會存截圖，存完要逐張看過。

const SHOTS = process.env.SHOTS;
const PIN = '246810';
const CODE = 'abcd2345';
let server: ViteDevServer;
let base = '';
test.beforeAll(async () => { ({ server, base } = await serveConsole()); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await server?.close(); });
const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }); };

/** 假的報到站後端。camera：開相機時丟出的錯誤名稱 */
async function openStation(page: Page, o: { camera?: string } = {}) {
  const fake = { mode: 'static', checkin: 'open', n: 0, refreshMs: 1_000, down: false, stateDown: false, status: 'checkin_open', revoked: false, logins: 0 };
  await page.addInitScript((name) => {
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: () => Promise.reject(Object.assign(new Error('x'), { name })) } });
  }, o.camera ?? 'NotFoundError');
  const look = publicLook(buildLook(FAKE_EVENT, { theme: 'roundtable' } as Parameters<typeof buildLook>[1]));
  await page.route('**/api/station/**', async (route) => {
    const path = new URL(route.request().url()).pathname.replace('/api/station', '');
    if (path.endsWith('/login')) {
      if ((route.request().postDataJSON() as { pin: string }).pin !== PIN) return route.fulfill({ status: 401, json: { error: 'PIN 不正確。' } });
      fake.logins += 1;
      return route.fulfill({ json: { token: String(fake.logins).repeat(43) } });
    }
    if (fake.revoked) return route.fulfill({ status: 401, json: { error: '這個報到站連結已經停用。', code: 'station_revoked' } });
    if (path === '/state') {
      if (fake.stateDown) return route.abort();
      return route.fulfill({ json: {
        station: { id: 's1', name: '門口筆電', label: '一樓大廳正門口左側的報到桌／門口筆電' },
        event: { id: FAKE_EVENT, code: CODE, name: '二〇二七全球員工暨眷屬春酒聯歡晚會台北場', status: fake.status, opensAt: null },
        counts: { checkedIn: 1234, total: 2000 }, look,
      } });
    }
    if (path === '/here') return route.fulfill({ json: { here: [], counts: { checkedIn: 0, total: 1 }, status: 'checkin_open', opensAt: null, now: Date.now(), rosterVersion: 1 } });
    if (path === '/self-qr') {
      if (fake.down) return route.abort();
      fake.n += 1;
      const url = `https://example.test/a/${CODE}?openExternalBrowser=1${fake.mode === 'dynamic' ? `#k=code${fake.n}` : ''}`;
      return route.fulfill({ json: { mode: fake.mode, url: fake.mode === 'off' ? null : url, refreshMs: fake.refreshMs, checkin: fake.checkin } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto(`${base}/live/station/${CODE}#k=${'k'.repeat(24)}`);
  await page.getByLabel('這台裝置的名稱').fill('門口筆電');
  await page.getByLabel('PIN（6 位數字）').fill(PIN);
  await page.getByRole('button', { name: '進入報到站' }).click();
  await expect(page.getByTestId('station-header')).toBeVisible();
  return fake;
}
const qrPath = (page: Page) => page.getByTestId('qr').locator('path').getAttribute('d');

test('報到站顯示活動 QR：動態的會換、關閉時說明怎麼打開；放大後重新整理也不露出名單，要 PIN 才回得來', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 720 });
  const fake = await openStation(page);
  await page.getByRole('button', { name: '改放 QR 給來賓掃' }).click();
  const card = page.getByTestId('station-qr');
  await expect(card).toHaveAttribute('data-why', 'on');
  // 動態 QR：到了時間就換一張
  fake.mode = 'dynamic';
  await expect.poll(() => fake.n).toBeGreaterThan(2);
  const first = await qrPath(page);
  await expect.poll(() => qrPath(page)).not.toBe(first);
  // 主辦關掉自助報到、還沒開放：不顯示 QR，說明原因
  fake.mode = 'off';
  await expect(card).toContainText('自助報到還沒打開');
  await expect(card.getByTestId('qr')).toHaveCount(0);
  fake.mode = 'static'; fake.checkin = 'before';
  await expect(card).toContainText('開放報到後，QR 會自動出現');
  await expect(card.getByTestId('qr')).toHaveCount(0);
  fake.checkin = 'open';
  await expect(card.getByTestId('qr')).toBeVisible();

  await page.getByRole('button', { name: '放大，放在門口給來賓掃' }).click();
  const door = page.getByTestId('station-door');
  await expect(door).toContainText('手機掃這裡報到');
  await expect(page.getByTestId('station-tabs')).toHaveCount(0);
  await page.reload();
  await expect(door.getByTestId('qr')).toBeVisible();
  await expect(page.getByTestId('station-tabs')).toHaveCount(0);
  // 錯的 PIN 回不去；對的才回到報到站
  await door.getByRole('button', { name: '工作人員' }).click();
  await door.getByLabel('PIN（6 位數字）').fill('111111');
  await door.getByRole('button', { name: '回報到站' }).click();
  await expect(door.getByRole('alert')).toContainText('PIN 不正確');
  await door.getByLabel('PIN（6 位數字）').fill(PIN);
  await door.getByRole('button', { name: '回報到站' }).click();
  await expect(page.getByTestId('station-tabs')).toBeVisible();
  await page.reload();
  await expect(page.getByTestId('station-tabs')).toBeVisible();
});

/** 放大給來賓掃 */
async function toDoor(page: Page) {
  await page.getByTestId('station-tabs').getByRole('button', { name: '顯示 QR' }).click();
  await page.getByRole('button', { name: '放大，放在門口給來賓掃' }).click();
  await expect(page.getByTestId('station-door')).toHaveAttribute('data-why', 'on');
}

test('審查回歸：這台存了名單，放大時重新整理還是 QR，來賓碰不到「清除」；工作人員輸入一次 PIN 就回得去', async ({ page }) => {
  await openStation(page);
  await toDoor(page);
  await page.evaluate(async (code) => {
    const db = await new Promise<IDBDatabase>((ok) => { const r = indexedDB.open('fafa-station', 1); r.onsuccess = () => ok(r.result); });
    const look = { theme: 'roundtable', primary: null, logo: null, bg: null, bgSmall: null, seatmap: null, trial: false, rehearsal: false };
    const pack = { v: 1, at: new Date().toISOString(), event: { id: 'e', code, name: '春酒', date: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10), status: 'checkin_open', opensAt: null, rosterVersion: 1, codeFloor: 0 }, station: { id: 's1', label: '門口' }, look, syncKey: 'c3luYw', roster: [{ i: 'a', s: 1, n: '王小明', e: null, d: null, t: null, f: null, h: 'h' }], here: [] };
    await new Promise<void>((ok) => { const t = db.transaction('packs', 'readwrite'); t.objectStore('packs').put({ code, pack, savedAt: Date.now(), hereAt: Date.now(), clock: null }); t.oncomplete = () => ok(); });
    db.close();
  }, CODE);
  const broken: string[] = [];
  page.on('pageerror', (e) => broken.push(e.message));
  await page.reload();
  const door = page.getByTestId('station-door');
  await expect(door.getByTestId('qr')).toBeVisible();
  await expect(page.getByTestId('station-lock')).toHaveCount(0);
  await expect(page.getByText('王小明')).toHaveCount(0);
  await expect(page.getByRole('button')).toHaveCount(1);
  await door.getByRole('button', { name: '工作人員' }).click();
  await door.getByLabel('PIN（6 位數字）').fill(PIN);
  await door.getByRole('button', { name: '回報到站' }).click();
  await expect(page.getByTestId('station-tabs')).toBeVisible();
  expect(broken).toEqual([]);
  // 不是放大的時候，重新整理照樣先問 PIN
  await page.reload();
  await expect(page.getByTestId('station-lock')).toBeVisible();
});

test('審查回歸：放大時連不上又重新整理，沒有「登出」可以按；網路回來 QR 自己出現', async ({ page }) => {
  const fake = await openStation(page);
  await toDoor(page);
  fake.stateDown = true; fake.down = true;
  await page.reload();
  const door = page.getByTestId('station-door');
  await expect(door).toContainText('請找工作人員報到');
  await expect(page.getByRole('button')).toHaveCount(1);
  fake.stateDown = false; fake.down = false;
  await expect(door.getByTestId('qr')).toBeVisible({ timeout: 20_000 });
});

test('審查回歸：這台沒有記下 PIN 時，按「工作人員」不會登出；PIN 由伺服器核對', async ({ page }) => {
  const fake = await openStation(page);
  await toDoor(page);
  await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (/lock|pin/i.test(k)) localStorage.removeItem(k); });
  const door = page.getByTestId('station-door');
  await door.getByRole('button', { name: '工作人員' }).click();
  await expect(door.getByTestId('qr')).toBeVisible();
  await door.getByLabel('PIN（6 位數字）').fill('111111');
  await door.getByRole('button', { name: '回報到站' }).click();
  await expect(door.getByRole('alert')).toContainText('PIN 不正確');
  await expect(door.getByTestId('qr')).toBeVisible();
  await door.getByLabel('PIN（6 位數字）').fill(PIN);
  await door.getByRole('button', { name: '回報到站' }).click();
  await expect(page.getByTestId('station-tabs')).toBeVisible();
  expect(fake.logins).toBe(2);
});

test('審查回歸：同一台開兩個分頁，放大後另一個分頁也看不到名單；回報到站時一起回來', async ({ page, context }) => {
  await openStation(page);
  const other = await context.newPage();
  await other.route('**/api/station/**', (route) => page.evaluate(async (u) => (await fetch(u)).text(), route.request().url()).then((body) => route.fulfill({ contentType: 'application/json', body }), () => route.abort()));
  await other.goto(`${base}/live/station/${CODE}`);
  await expect(other.getByTestId('station-tabs')).toBeVisible();
  await toDoor(page);
  await expect(other.getByTestId('station-door')).toBeVisible();
  await expect(other.getByTestId('station-tabs')).toHaveCount(0);
  await page.getByRole('button', { name: '工作人員' }).click();
  await page.getByLabel('PIN（6 位數字）').fill(PIN);
  await page.getByRole('button', { name: '回報到站' }).click();
  await expect(other.getByTestId('station-tabs')).toBeVisible();
});

test('審查回歸：這台存不了設定就不放大，並說明原因', async ({ page }) => {
  await openStation(page);
  await page.evaluate(() => { const real = Storage.prototype.setItem; Storage.prototype.setItem = function (k: string, v: string) { if (k.includes('.door.')) throw new Error('full'); real.call(this, k, v); }; });
  await page.getByTestId('station-tabs').getByRole('button', { name: '顯示 QR' }).click();
  await page.getByRole('button', { name: '放大，放在門口給來賓掃' }).click();
  await expect(page.getByRole('alert')).toContainText('不能放大');
  await expect(page.getByTestId('station-tabs')).toBeVisible();
});

test('審查回歸：已經知道活動結束，拿不到新的 QR 時也不留著舊的', async ({ page }) => {
  const fake = await openStation(page);
  await toDoor(page);
  fake.down = true; fake.status = 'ended';
  await expect(page.getByTestId('station-door')).toHaveAttribute('data-why', 'closed', { timeout: 40_000 });
  await expect(page.getByTestId('qr')).toHaveCount(0);
});

test('審查回歸：放大時連結被停用，QR 收起來；之後重新登入從報到站開始', async ({ page }) => {
  const fake = await openStation(page);
  await toDoor(page);
  fake.revoked = true;
  await expect(page.getByTestId('station-door')).toHaveCount(0, { timeout: 40_000 });
  await expect(page.getByTestId('qr')).toHaveCount(0);
  fake.revoked = false;
  await page.getByLabel('這台裝置的名稱').fill('門口筆電');
  await page.getByLabel('PIN（6 位數字）').fill(PIN);
  await page.getByRole('button', { name: '進入報到站' }).click();
  await expect(page.getByTestId('station-tabs')).toBeVisible();
});

test('連不上時：固定的 QR 留著，動態的到期前後都不讓人掃到失效的', async ({ page }) => {
  const fake = await openStation(page);
  await page.getByTestId('station-tabs').getByRole('button', { name: '顯示 QR' }).click();
  await expect(page.getByTestId('station-qr')).toHaveAttribute('data-why', 'on');
  fake.down = true;
  await page.waitForTimeout(2_500);
  await expect(page.getByTestId('station-qr')).toHaveAttribute('data-why', 'on');
  fake.down = false; fake.mode = 'dynamic';
  const n = fake.n;
  await expect.poll(() => fake.n, { timeout: 20_000 }).toBeGreaterThan(n);
  fake.down = true;
  await expect(page.getByTestId('station-qr')).toHaveAttribute('data-why', 'offline');
  await expect(page.getByTestId('station-qr')).toContainText('先用「搜尋」報到');
});

for (const [name, problem, text] of [['NotFoundError', 'none', '找不到相機'], ['NotAllowedError', 'denied', '沒有允許'], ['NotReadableError', 'busy', '別的程式'], ['ReaderFailed', 'reader', '辨識 QR 的程式']] as const) {
  test(`相機打不開（${problem}）：說明是哪一種，並給得出其他做法 @layout`, async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 640 });
    await openStation(page, { camera: name });
    await expect(page.getByTestId('scanner-blocked')).toBeVisible();
    await expectMobileLayoutOk(page);
    await page.setViewportSize({ width: 320, height: 640 });
    const box = page.getByTestId('scanner-blocked');
    await expect(box).toHaveAttribute('data-problem', problem);
    await expect(box).toContainText(text);
    await expect(box.getByRole('button', { name: '改放 QR 給來賓掃' })).toBeVisible();
    await expectMobileLayoutOk(page);
    await shot(page, `camera-${problem}-320`);
    await box.getByRole('button', { name: '用姓名搜尋' }).click();
    await expect(page.getByLabel('姓名、員工編號或部門')).toBeVisible();
  });
}

test('報到站的 QR 與放大畫面在各種寬度都看得完整 @layout', async ({ page }) => {
  await openStation(page);
  await page.getByTestId('station-tabs').getByRole('button', { name: '顯示 QR' }).click();
  await expect(page.getByTestId('qr')).toBeVisible();
  for (const width of [320, 375]) {
    await page.setViewportSize({ width, height: 700 });
    await expectMobileLayoutOk(page);
    await shot(page, `qr-${width}`);
  }
  await page.getByRole('button', { name: '放大，放在門口給來賓掃' }).click();
  for (const [width, height] of [[320, 568], [375, 720], [1280, 720], [844, 390]] as const) {
    await page.setViewportSize({ width, height });
    await expectMobileLayoutOk(page);
    const box = (await page.getByTestId('qr').boundingBox())!;
    expect(box.width, `${width} 的 QR 夠大`).toBeGreaterThanOrEqual(230);
    expect(Math.abs(box.width - box.height)).toBeLessThan(2);
    await shot(page, `door-${width}`);
  }
  await page.setViewportSize({ width: 320, height: 568 });
  await page.getByRole('button', { name: '工作人員' }).click();
  await page.getByRole('button', { name: '回報到站' }).scrollIntoViewIfNeeded();
  await expectMobileLayoutOk(page);
  await shot(page, 'door-pin-320');
});
