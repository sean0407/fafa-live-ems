import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { FAKE_EVENT, fakeConsole, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk, openTab } from './helpers';

// 控台左邊的「準備」：名單、座位、報到、外觀（AC-ONE-06、09、16、18）。伺服器由 fake-console.ts 假裝。設 SHOTS=資料夾 會存截圖。

const SHOTS = process.env.SHOTS;
let server: ViteDevServer;
let base = '';
test.beforeAll(async () => { ({ server, base } = await serveConsole()); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await server?.close(); });
const shot = async (page: Page, name: string, fullPage = true) => { if (SHOTS) { await page.waitForTimeout(400); await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage }); } };
async function open(page: Page, o: FakeOptions = {}) {
  const fake = await fakeConsole(page, o);
  await page.goto(`${base}/live/console/${FAKE_EVENT}`);
  await expect(page.getByTestId('console-status')).toHaveText('已連線');
  return fake;
}
const PARTS = ['roster', 'seats', 'checkin', 'look'] as const;
const INSIDE = { roster: 'roster-list', seats: 'seat-card', checkin: 'self-options', look: 'look-editor' };

for (const width of [320, 375, 768, 1024, 1280, 1734]) {
  test(`設定階段（${width} 寬）：名單、座位、報到、外觀都在中間改，不離開這一頁`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await open(page, { status: 'draft', flow: null, long: true });
    for (const part of PARTS) {
      if (width < 1200) await openTab(page, 'flow' as never);
      await page.getByTestId(`prep-${part}`).click();
      await expect(page.getByTestId(`prep-${part}-panel`).getByTestId(INSIDE[part])).toBeVisible();
      await expectMobileLayoutOk(page);
      await shot(page, `prep-${part}-${width}`);
    }
  });
}

test('名單：看了才讀姓名；加一位、刪一位，旁邊的人數跟著變；填到一半換別塊還在；檢查清單的「去處理」打開對的那一塊', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fake = await open(page, { status: 'draft', flow: null, ready: { roster: 0, stations: 0, selfCheckin: 'off' } });
  await expect(page.getByTestId('prep-roster')).toContainText('還沒有名單');
  await page.getByTestId('prep-seats').click();
  await expect(page.getByTestId('prep-seats-panel')).toBeVisible();
  expect(fake.room.namesRead).toBe(0);
  await page.getByTestId('phase-start').click();
  await page.getByTestId('start-checkin').getByRole('button', { name: '去處理' }).click();
  await expect(page.getByTestId('prep-checkin-panel')).toBeVisible();
  await page.getByTestId('phase-start').click();
  await page.getByTestId('start-roster').getByRole('button', { name: '去處理' }).click();
  const roster = page.getByTestId('prep-roster-panel');
  await expect(roster.getByTestId('roster-list')).toContainText('名單（30 人）');
  await roster.getByLabel('姓名', { exact: true }).fill('新來的');
  await page.getByTestId('prep-look').click();
  await page.getByTestId('prep-roster').click();
  await expect(roster.getByLabel('姓名', { exact: true })).toHaveValue('新來的');
  await roster.getByRole('button', { name: '新增', exact: true }).click();
  await expect(roster.getByTestId('roster-list')).toContainText('名單（31 人）');
  await roster.getByRole('button', { name: '刪除 新來的' }).click();
  await roster.getByRole('button', { name: '確定刪除' }).click();
  await expect(roster.getByTestId('roster-list')).toContainText('名單（30 人）');
  expect(fake.room.saves).toEqual(expect.arrayContaining(['guest:新來的', 'gone:新來的']));
});

test('流程裡的待機、規則、得獎者：點了打開外觀裡對的那一塊', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, { status: 'draft', flow: null });
  await page.getByTestId('flow-row').filter({ hasText: '得獎者' }).getByRole('button').first().click();
  await expect(page.getByTestId('look-winner')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('flow-row').filter({ hasText: '歡迎牆' }).getByRole('button').first().click();
  await expect(page.getByTestId('look-main')).toHaveAttribute('aria-pressed', 'true');
});

test('正式進行中：準備收成一列；改外觀大螢幕不變，按更新才變；斷網時改不了但控場照常', async ({ page, context }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fake = await open(page, { flow: null });
  await expect(page.getByTestId('prep-look')).toBeHidden();
  await page.getByTestId('prep-block').locator('summary').click();
  await page.getByTestId('prep-look').click();
  const look = page.getByTestId('prep-look-panel');
  await expect(look.getByTestId('look-editor')).toBeVisible();
  await shot(page, 'prep-live-look-1440', false);
  const air = page.getByTestId('air').locator('.stage-frame').first();
  const was = await air.getAttribute('data-theme');
  await look.getByTestId('theme-ticket').click();
  await look.getByRole('button', { name: /^(儲存|套用)/ }).first().click();
  await expect.poll(() => fake.room.saves.some((s) => s.startsWith('look:'))).toBe(true);
  await expect(page.getByTestId('air-old')).toContainText('外觀改過了');
  expect(await air.getAttribute('data-theme')).toBe(was);
  expect(fake.heard).toContain('look:false');
  await shot(page, 'prep-live-old-1440', false);
  await page.getByTestId('air-update').click();
  await expect(page.getByTestId('air-old')).toHaveCount(0);
  await expect(air).not.toHaveAttribute('data-theme', was!);
  expect(fake.heard).toContain('look:true');
  fake.room.down = true;
  fake.drop();
  await expect(page.getByTestId('setup-offline')).toBeVisible();
  await page.getByTestId('prep-back').click();
  await expect(page.getByTestId('setup-area')).toBeHidden();
  await expect(page.getByTestId('scene-rescue')).toBeEnabled();
  void context;
});

test('舞台：正式進行中外觀改了先不換，回報還是舊的；主控按更新、或換到下一個畫面才換', async ({ page }) => {
  const fake = await fakeConsole(page, { flow: null, report: true });
  await page.goto(`${base}/live/stage/${FAKE_EVENT}`);
  const frame = page.locator('.stage-frame').first();
  await expect(frame).toHaveAttribute('data-theme', 'roundtable');
  const change = async (theme: string, put: boolean) => { fake.look.theme = theme; fake.say({ t: 'look', put }); };
  await expect.poll(() => fake.shown.length).toBeGreaterThan(0);
  await change('ticket', false);
  await expect.poll(() => (fake.shown.at(-1) as { old?: boolean }).old).toBe(true);
  await expect(frame).toHaveAttribute('data-theme', 'roundtable');
  // 按救場再收起，還是同一個畫面：不趁機換
  fake.say({ t: 'scene', seq: 60, s: 'hold' });
  fake.say({ t: 'scene', seq: 61, s: fake.room.scene() });
  await expect(frame).toHaveAttribute('data-theme', 'roundtable');
  await change('ticket', true);
  await expect(frame).not.toHaveAttribute('data-theme', 'roundtable');
  await expect.poll(() => (fake.shown.at(-1) as { old?: boolean }).old).toBeUndefined();
  await change('roundtable', false);
  await expect.poll(() => (fake.shown.at(-1) as { old?: boolean }).old).toBe(true);
  fake.say({ t: 'scene', seq: 62, s: 'rules' });
  await expect(frame).toHaveAttribute('data-theme', 'roundtable');
});

test('彩排：準備先不放（改的會是副本）；沒打開過就不下載編輯程式', async ({ page }) => {
  const asked: string[] = [];
  page.on('request', (r) => { if (/console-(prep|setup)/.test(r.url())) asked.push(r.url()); });
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, { rehearsal: true, flow: null });
  await expect(page.getByTestId('flow-panel')).toBeVisible();
  await expect(page.getByTestId('prep-block')).toHaveCount(0);
  expect(asked).toEqual([]);
});
