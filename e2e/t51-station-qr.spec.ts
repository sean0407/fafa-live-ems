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
  const fake = { mode: 'static', checkin: 'open', n: 0, refreshMs: 1_000, down: false };
  await page.addInitScript((name) => {
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: () => Promise.reject(Object.assign(new Error('x'), { name })) } });
  }, o.camera ?? 'NotFoundError');
  const look = publicLook(buildLook(FAKE_EVENT, { theme: 'roundtable' } as Parameters<typeof buildLook>[1]));
  await page.route('**/api/station/**', async (route) => {
    const path = new URL(route.request().url()).pathname.replace('/api/station', '');
    if (path.endsWith('/login')) return route.fulfill({ json: { token: 't'.repeat(43) } });
    if (path === '/state') {
      return route.fulfill({ json: {
        station: { id: 's1', name: '門口筆電', label: '一樓大廳正門口左側的報到桌／門口筆電' },
        event: { id: FAKE_EVENT, code: CODE, name: '二〇二七全球員工暨眷屬春酒聯歡晚會台北場', status: 'checkin_open', opensAt: null },
        counts: { checkedIn: 1234, total: 2000 }, look,
      } });
    }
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
    await page.setViewportSize({ width: 320, height: 640 });
    await openStation(page, { camera: name });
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
