import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { FAKE_EVENT, fakeConsole, serveConsole, type FakeOptions } from './fake-console';
import { FAKE_ADMIN_EVENT, fakeAdmin, serveAdmin } from './fake-admin';
import { expectMobileLayoutOk, openTab } from './helpers';

// 成員的三個開關（AC-ONE-14）：成員頁怎麼設、沒有權限的人看得到原因。把關在伺服器（member-rights.test.ts）。設 SHOTS=資料夾 會存截圖。

const HOME = '77777777-2222-4333-8444-555555555555';
const SHOTS = process.env.SHOTS;
let live: { server: ViteDevServer; base: string };
let back: { server: ViteDevServer; base: string };
test.beforeAll(async () => { [live, back] = await Promise.all([serveConsole(), serveAdmin()]); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await live?.server.close(); await back?.server.close(); });
const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` }); };
async function open(page: Page, can: { edit: boolean; live: boolean; undo: boolean }, o: FakeOptions = {}) {
  const fake = await fakeConsole(page, { flow: null, ...o });
  fake.room.can = can;
  await page.goto(`${live.base}/live/console/${FAKE_EVENT}`);
  await expect(page.getByTestId('console-status')).toHaveText('已連線');
  return fake;
}

for (const width of [320, 375, 768, 1280]) {
  test(`成員頁 ${width}：三個開關放得下；關掉一個只改那一個；說清楚收回了幾場`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await fakeAdmin(page);
    const sent: unknown[] = [];
    let rights = { edit: true, live: true, undo: false };
    await page.route('**/api/members', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ role: 'owner', invites: [], members: [
      { userId: 'u1', email: 'owner@example.test', role: 'owner', rights: { edit: true, live: true, undo: true }, joinedAt: '2026-12-01T00:00:00Z', you: true },
      { userId: 'u2', email: 'a-very-long-member-address-for-layout@department.example.test', role: 'member', rights, joinedAt: '2026-12-02T00:00:00Z', you: false },
    ] }) }));
    await page.route('**/api/members/u2/rights', (r) => { rights = r.request().postDataJSON(); sent.push(rights); return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, freed: 1, offline: 1, notTold: 0 }) }); });
    await page.goto(`${back.base}/app/`);
    await page.getByRole('button', { name: '成員', exact: true }).click();
    await expect(page.getByTestId('right-live')).toHaveCount(1);
    await expect(page.getByTestId('right-undo')).not.toBeChecked();
    await expectMobileLayoutOk(page);
    await page.getByTestId('right-live').click();
    await expect(page.getByTestId('right-live')).not.toBeChecked();
    expect(sent).toEqual([{ edit: true, live: false, undo: false }]);
    await expect(page.getByRole('status').filter({ hasText: '1 場已經收回' })).toContainText('1 場正在離線進行');
    await expectMobileLayoutOk(page);
    await shot(page, `members-${width}`);
  });
}

test('成員自己看：開關看得到、按不下去；不能改設定時後台說原因', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await fakeAdmin(page, { member: true });
  await page.route('**/api/members', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ role: 'member', invites: [], members: [
    { userId: 'u1', email: 'me@example.test', role: 'member', rights: { edit: false, live: true, undo: false }, joinedAt: '2026-12-01T00:00:00Z', you: true }] }) }));
  await page.goto(`${back.base}/app/#e=${FAKE_ADMIN_EVENT}`);
  await page.goto(`${back.base}/app/`);
  await expect(page.getByTestId('no-edit')).toContainText('改設定');
  await page.getByRole('button', { name: '成員', exact: true }).click();
  await expect(page.getByTestId('right-edit')).toBeDisabled();
  await expectMobileLayoutOk(page);
});

for (const width of [320, 375, 1440]) {
  test(`控台 ${width}：不能控制現場時沒有接手的按鈕，按階段會說原因；設定照樣能改`, async ({ page }) => {
    await page.setViewportSize({ width, height: 860 });
    const fake = await open(page, { edit: true, live: false, undo: false }, { status: 'draft' });
    await page.getByTestId('phase-to-rehearsal').click();
    await expect(page.getByTestId('phase-stuck')).toContainText('控制現場');
    await page.getByTestId('phase-start').click();
    await expect(page.getByTestId('start-ask')).toHaveCount(0);
    expect(fake.room.runs).toEqual([]);
    await expect(page.getByTestId('setup-locked')).toHaveCount(0);
    await page.getByTestId('desk-toggle').click();
    await expectMobileLayoutOk(page);
    await shot(page, `no-live-${width}`);
  });
}

test('別人看得到怎麼回事：主控到一半被收回，這台變成只能看，說原因', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 860 });
  const fake = await open(page, { edit: true, live: true, undo: false }, { rehearsal: HOME });
  await expect(page.getByTestId('control-bar')).toHaveCount(0);
  fake.room.can = { edit: true, live: false, undo: false };
  fake.room.seized = true;
  fake.say({ t: 'control' });
  await expect(page.getByTestId('control-denied')).toBeVisible();
  await expect(page.getByTestId('control-takeover')).toHaveCount(0);
  // 回設定只是去看，可以
  await page.getByTestId('phase-to-setup').click();
  await expect(page).toHaveURL(new RegExp(HOME));
});

for (const width of [375, 1440]) {
  test(`控台 ${width}：不能改設定時看得到內容、改不了，說原因`, async ({ page }) => {
    await page.setViewportSize({ width, height: 860 });
    await open(page, { edit: false, live: true, undo: false }, { status: 'draft' });
    if (width < 1200) await openTab(page, 'flow' as never);
    await page.getByTestId('prep-checkin').click();
    await expect(page.getByTestId('setup-locked')).toBeVisible();
    await expect(page.getByTestId('prep-checkin-panel')).toBeVisible();
    await expect(page.getByTestId('prep-checkin-panel').getByRole('checkbox').first()).toBeDisabled();
    await expectMobileLayoutOk(page);
    await shot(page, `no-edit-${width}`);
  });
}
