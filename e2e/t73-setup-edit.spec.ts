import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { FAKE_EVENT, fakeConsole, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk, openTab } from './helpers';

// 在控台中間直接改設定（AC-ONE-05、09、16、18）。伺服器由 fake-console.ts 假裝。設 SHOTS=資料夾 會存截圖。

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
const LONG = ['頭獎：雙人來回歐洲十二日豪華機票含五星級飯店住宿與旅遊平安保險', '二獎 雙人來回機票', '三獎 氣炸鍋'];

for (const width of [320, 375, 768, 1024, 1280, 1734]) {
  test(`設定階段（${width} 寬）：點流程的頭獎就在中間改，存檔後清單跟著變；大螢幕收起來`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    const fake = await open(page, { status: 'draft', prizes: LONG, flow: null, intros: 3, long: true });
    await expect(page.getByTestId('air')).toBeHidden();
    await expect(page.getByTestId('cue')).toBeHidden();
    if (width < 1200) await openTab(page, 'flow' as never);
    await page.getByTestId('flow-row').filter({ hasText: '頭獎' }).getByRole('button').first().click();
    const form = page.getByTestId('prize-form');
    await expect(form.getByLabel('獎項名稱')).toHaveValue(LONG[0]!);
    await expect(page.getByTestId('prize-list')).toHaveCount(0);
    await expectMobileLayoutOk(page);
    await shot(page, `edit-prize-${width}`);
    await form.getByLabel('獎項名稱').fill('頭獎 改過的名字');
    await form.getByLabel('數量').fill('2');
    await expect(page.getByTestId('prize-preview')).toContainText('改過的名字');
    await form.getByRole('button', { name: '儲存獎項' }).click();
    await expect.poll(() => fake.room.saves.at(-1)).toBe('prize:頭獎 改過的名字|2');
    await expect(page.getByTestId('prize-list')).toContainText('改過的名字');
    if (width < 1200) await openTab(page, 'flow' as never);
    await expect(page.getByTestId('flow-row').filter({ hasText: '改過的名字' })).toHaveCount(1);
    await expectMobileLayoutOk(page);
    for (const tab of ['quiz', 'intro', 'party', 'music'] as const) {
      await openTab(page, tab);
      await expect(page.getByTestId(`edit-${tab}`).locator('section').first()).toBeVisible();
      await expectMobileLayoutOk(page);
      await shot(page, `edit-${tab}-${width}`);
    }
  });
}

test('設定階段：問答和出場也是點了就開；填到一半換別項先問；沒有主控權也能改；試投影時打開大螢幕', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, { status: 'draft', holder: 'other', flow: null, intros: 3 });
  await expect(page.getByTestId('control-bar')).toHaveCount(0);
  const row = (name: string) => page.getByTestId('flow-row').filter({ hasText: name }).getByRole('button').first();
  await row('公司小學堂').click();
  await expect(page.getByTestId('quiz-editor')).toBeVisible();
  await row('勁舞社').click();
  await expect(page.getByTestId('intros-panel').getByLabel('名稱', { exact: true })).toHaveValue('勁舞社');
  await page.getByTestId('intros-panel').getByLabel('名稱', { exact: true }).fill('改到一半');
  page.once('dialog', (d) => void d.dismiss());
  await row('王小明').click();
  await expect(page.getByTestId('intros-panel').getByLabel('名稱', { exact: true })).toHaveValue('改到一半');
  // 換去別的環節再回來，填到一半的還在
  await openTab(page, 'draw');
  await openTab(page, 'intro');
  await expect(page.getByTestId('intros-panel').getByLabel('名稱', { exact: true })).toHaveValue('改到一半');
  await row('歡迎牆').click();
  await expect(page.getByTestId('prep-look-panel').getByTestId('look-editor')).toBeVisible();
  await page.getByTestId('desk-toggle').click();
  await expect(page.getByTestId('air')).toBeVisible();
  await expect(page.getByTestId('control-bar')).toBeVisible();
  await page.getByTestId('desk-toggle').click();
  await expect(page.getByTestId('air')).toBeHidden();
});

test('正式開始前的檢查：缺獎項或題目時，「去處理」直接在這一頁打開', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, { status: 'draft', flow: null, ready: { prizes: 0, questions: 0 } });
  await openTab(page, 'music');
  await page.getByTestId('phase-start').click();
  await page.getByTestId('start-program').getByRole('button', { name: '去處理' }).click();
  await expect(page.getByTestId('start-ask')).toHaveCount(0);
  await expect(page.getByTestId('edit-draw').getByRole('button', { name: '新增獎項' })).toBeVisible();
});

test('設定階段斷線：說明要連上才能改，填到一半的留著；連上就能存', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fake = await open(page, { status: 'draft', flow: null });
  await page.getByTestId('flow-row').filter({ hasText: '頭獎' }).getByRole('button').first().click();
  const name = page.getByTestId('prize-form').getByLabel('獎項名稱');
  await name.fill('斷線前打的');
  fake.room.down = true;
  fake.drop();
  await expect(page.getByTestId('setup-offline')).toContainText('連上才能修改');
  await expect(name).toBeDisabled();
  await expect(name).toHaveValue('斷線前打的');
  fake.room.down = false;
  fake.back();
  await expect(name).toBeEnabled({ timeout: 20_000 });
  await page.getByRole('button', { name: '儲存獎項' }).click();
  await expect.poll(() => fake.room.saves.at(-1)).toContain('斷線前打的');
});

test('正式進行中：按「修改內容」才換成編輯，抽獎照常在右邊；改到正在播的出場頁，按「更新大螢幕」才換', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const asked: string[] = [];
  page.on('request', (r) => { if (/console-setup/.test(r.url())) asked.push(r.url()); });
  const fake = await open(page, { flow: null, intros: 3 });
  await expect(page.getByTestId('setup-area')).toBeHidden();
  // 沒按修改之前，編輯用的程式不下載
  expect(asked).toEqual([]);
  await openTab(page, 'intro');
  await page.getByTestId('intro-next').click();
  await expect(page.getByTestId('console-scene')).toHaveText('王小明');
  await expect(page.getByTestId('air')).toContainText('王小明');
  await page.getByTestId('edit-toggle').click();
  const panel = page.getByTestId('intros-panel');
  await panel.getByRole('button', { name: '修改 王小明' }).click();
  await panel.getByLabel('名稱', { exact: true }).fill('王大明');
  await panel.getByRole('button', { name: /儲存|存檔/ }).first().click();
  await expect(page.getByTestId('air-old')).toContainText('大螢幕還是原本的');
  await expect(page.getByTestId('console-scene')).toHaveText('王小明');
  // 播出中的縮圖也要是大螢幕上真正的內容，不能先變成新的
  await expect(page.getByTestId('air')).toContainText('主持人');
  await expect(page.getByTestId('air')).not.toContainText('王大明');
  await shot(page, 'edit-live-1440', false);
  // 審查回歸：重新整理控台、按救場再收起，都還是播出當時的那一版，「更新大螢幕」也還在
  await page.reload();
  await expect(page.getByTestId('air-old')).toBeVisible();
  await expect(page.getByTestId('air')).not.toContainText('王大明');
  await page.getByTestId('scene-rescue').click();
  await expect(page.getByTestId('console-scene')).not.toHaveText('王小明');
  await page.getByTestId('scene-rescue').click();
  await expect(page.getByTestId('console-scene')).toHaveText('王小明');
  await openTab(page, 'intro');
  await page.getByTestId('edit-toggle').click();
  const before = fake.heard.length;
  await page.getByTestId('air-update').click();
  await expect(page.getByTestId('console-scene')).toHaveText('王大明');
  await expect(page.getByTestId('air-old')).toHaveCount(0);
  await expect(page.getByTestId('air')).toContainText('王大明');
  expect(fake.heard.length).toBe(before + 1);
  await page.getByTestId('edit-toggle').click();
  await expect(page.getByTestId('setup-area')).toBeHidden();
  await expect(page.getByTestId('intro-panel').first()).toBeVisible();
});

test('大螢幕：正在播的出場頁被改了不會自己換，控台再播一次才換', async ({ page }) => {
  const fake = await fakeConsole(page, { intros: 2 });
  await page.goto(`${base}/live/stage/${FAKE_EVENT}`);
  const id = (fake.room as unknown as { intros: { id: string; name: string }[] }).intros[0]!;
  await page.waitForTimeout(800);
  const old = structuredClone(id);
  fake.say({ t: 'scene', seq: 50, s: 'intro', i: id.id, a: old });
  await expect(page.locator('.stage')).toContainText('王小明');
  await page.waitForTimeout(500);
  id.name = '王大明';
  fake.say({ t: 'images' });
  await page.waitForTimeout(1000);
  await expect(page.locator('.stage')).toContainText('王小明');
  fake.say({ t: 'scene', seq: 51, s: 'intro', i: id.id, a: structuredClone(id) });
  await expect(page.locator('.stage')).toContainText('王大明');
});

for (const width of [320, 1440]) {
  test(`抽過的獎項（${width} 寬）：名稱、資格改不了，說得出原因；數量只能加，價值可以補（AC-ONE-09）`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const fake = await open(page, { flow: null, prizes: LONG, quantity: 3, long: true });
    fake.room.prizes[0]!.rounds = 1;
    await openTab(page, 'draw');
    await page.getByTestId('edit-toggle').click();
    const list = page.getByTestId('prize-list');
    await expect(list.getByRole('button', { name: `上傳圖片：${LONG[1]}` })).toBeVisible();
    await expect(list.getByRole('button', { name: `上傳圖片：${LONG[0]}` })).toHaveCount(0);
    await list.getByRole('button', { name: `修改 ${LONG[0]}` }).click();
    const form = page.getByTestId('prize-form');
    await expect(form.getByTestId('prize-locked')).toContainText('數量只能增加');
    await expect(form.getByLabel('獎項名稱')).toBeDisabled();
    await expect(form.getByLabel('提供者（選填）')).toBeDisabled();
    await expect(form.getByLabel('已經中過獎的人不再抽')).toBeDisabled();
    await expect(form.getByLabel('數量')).toHaveAttribute('min', '3');
    await expectMobileLayoutOk(page);
    await shot(page, `edit-locked-${width}`);
    await form.getByLabel('數量').fill('5');
    await form.getByLabel('價值（元，選填）').fill('3000');
    await form.getByRole('button', { name: '儲存獎項' }).click();
    await expect.poll(() => fake.room.saves.at(-1)).toBe(`prize:${LONG[0]}|5`);
  });
}

test('審查回歸：開過編輯區再抽獎，回來時已經鎖住；斷線時自動回到控場，連上再回來', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fake = await open(page, { flow: null });
  await openTab(page, 'draw');
  await page.getByTestId('edit-toggle').click();
  const edit = page.getByTestId('edit-draw');
  await expect(edit.getByRole('button', { name: '刪除 頭獎 旅遊券' })).toBeVisible();
  await page.getByTestId('edit-toggle').click();
  await page.getByTestId('draw-next').click();
  const big = page.locator('.air .next button.primary');
  await big.click();
  await big.click();
  await big.click();
  await expect.poll(() => fake.room.prizes.some((p) => p.rounds > 0)).toBe(true);
  const drawn = fake.room.prizes.find((p) => p.rounds > 0)!.name;
  await page.getByTestId('edit-toggle').click();
  await expect(edit.getByRole('button', { name: `刪除 ${drawn}` })).toHaveCount(0);
  await edit.getByRole('button', { name: `修改 ${drawn}` }).click();
  await expect(edit.getByTestId('prize-locked')).toBeVisible();
  fake.room.down = true;
  fake.drop();
  await expect(page.getByTestId('setup-area')).toBeHidden();
  await expect(page.getByTestId('edit-toggle')).toBeDisabled();
  fake.room.down = false;
  fake.back();
  await expect(edit.getByTestId('prize-locked')).toBeVisible({ timeout: 20_000 });
});

test('審查回歸：還沒有人主控時打開大螢幕，收得回來', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, { status: 'draft', holder: 'none', flow: null });
  await page.getByTestId('desk-toggle').click();
  await expect(page.getByTestId('control-bar')).toBeVisible();
  await shot(page, 'desk-open-free', false);
  await page.getByTestId('desk-toggle').click();
  await expect(page.getByTestId('air')).toBeHidden();
});
test('審查回歸：手機寬度正式進行中，改內容時從流程點一項就打開它', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await open(page, { flow: null });
  await openTab(page, 'draw');
  await page.getByTestId('edit-toggle').click();
  await openTab(page, 'flow' as never);
  await expect(page.getByTestId('edit-toggle')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('flow-row').filter({ hasText: '二獎' }).getByRole('button').first().click();
  await expect(page.getByTestId('prize-form').getByLabel('獎項名稱')).toHaveValue('二獎 雙人來回機票');
});

test('審查回歸：還沒正式開始就切到離線，直接給控場', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 800 });
  await open(page, { status: 'draft', holder: 'me' });
  await expect(page.locator('.air')).toBeHidden();
  await openTab(page, 'gear');
  await expect(page.getByTestId('offline-saved')).toBeVisible();
  await page.getByTestId('offline-enter').click();
  await page.getByText(/全部名單都算已到/).click();
  await page.getByTestId('offline-confirm').click();
  await expect(page.locator('.air')).toBeVisible();
});

test('雲端抓到的回歸：上次存的是開始前的資料，正式開始後重新整理，不會先閃一下設定階段', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, { status: 'draft' });
  await page.getByTestId('desk-toggle').click();
  await openTab(page, 'gear');
  await expect(page.getByTestId('offline-saved')).toBeVisible({ timeout: 20_000 });
  // 在別處正式開始了；伺服器回得慢
  await page.route(/\/api\/live\/[^/]+\/control$/, async (r) => {
    await new Promise((ok) => setTimeout(ok, 1500));
    await r.fulfill({ contentType: 'application/json', body: JSON.stringify({ epoch: 1, holder: 'me', status: 'checkin_open', at: null, offline: null, rehearsal: false, of: null }) });
  });
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { seen: string[] }).seen = seen;
    new MutationObserver(() => { const k = document.querySelector('[data-testid="console-place"]')?.getAttribute('data-k'); if (k && seen.at(-1) !== k) seen.push(k); }).observe(document, { childList: true, subtree: true, attributes: true });
  });
  await page.reload();
  await expect(page.getByTestId('console-place')).toHaveAttribute('data-k', 'live');
  expect(await page.evaluate(() => (window as unknown as { seen: string[] }).seen)).toEqual(['live']);
});
