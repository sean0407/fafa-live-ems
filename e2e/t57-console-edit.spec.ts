import { mkdirSync } from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { FAKE_EVENT, fakeConsole, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk, openTab } from './helpers';

// 播出中在控台改順序、加碼、改題目（AC-CON-17、18）。伺服器由 fake-console.ts 假裝。設 SHOTS=資料夾 會存截圖。

const SHOTS = process.env.SHOTS;
let server: ViteDevServer;
let base = '';
test.beforeAll(async () => { ({ server, base } = await serveConsole()); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await server?.close(); });

const shot = async (page: Page, name: string) => { if (SHOTS) { await page.waitForTimeout(500); await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }); } };
async function open(page: Page, o: FakeOptions = {}) {
  const fake = await fakeConsole(page, o);
  await page.goto(`${base}/live/console/${FAKE_EVENT}`);
  await expect(page.getByTestId('console-status')).toHaveText('已連線');
  return fake;
}
/** 畫面上由上到下的名稱（拖拉後先換顯示的位置，不是 DOM 的順序） */
const shownOrder = (rows: Locator, name: string) => rows.evaluateAll((els, sel) => els.map((el) => ({ y: el.getBoundingClientRect().top, t: el.querySelector(sel)!.textContent! })).sort((a, b) => a.y - b.y).map((x) => x.t), name);
/** 抓著把手拖到另一列的下面 */
async function dragBelow(page: Page, grip: Locator, target: Locator) {
  // 抓的那一列靠上，目標就離下緣遠一點：靠近下緣會自動捲，放開前多停一下可能多滑過一列
  await grip.evaluate((el) => el.closest('li')!.scrollIntoView({ block: 'start' }));
  const g = (await grip.boundingBox())!, t = (await target.boundingBox())!;
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
  await page.mouse.down();
  await page.mouse.move(g.x + g.width / 2, t.y + t.height * 0.8, { steps: 8 });
  await page.mouse.up();
}
const goOffline = async (page: Page) => {
  await openTab(page, 'gear');
  await expect(page.getByTestId('offline-saved')).toBeVisible();
  await page.getByTestId('offline-enter').click();
  await page.getByText(/全部名單都算已到/).click();
  await page.getByTestId('offline-confirm').click();
  await expect(page.getByTestId('offline-area')).toBeAttached();
};

test('出場：平常不能拖；按「調整順序」後可以拖、可以上下移，存到伺服器，大螢幕不動', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const fake = await open(page, { intros: 4 });
  await openTab(page, 'intro');
  await page.getByTestId('intro-next').click();
  await expect(page.getByTestId('console-scene')).toHaveText('王小明');
  const rows = page.getByTestId('con-intros').locator('li');
  await expect(rows.getByTestId('grip')).toHaveCount(0);
  await page.getByTestId('intro-sort').click();
  await expect(rows.getByTestId('grip')).toHaveCount(4);
  const heard = fake.heard.length;
  await dragBelow(page, rows.nth(0).getByTestId('grip'), rows.nth(2));
  await expect.poll(() => fake.room.saves).toEqual(['intros:勁舞社|林美華|王小明|王小明 4']);
  await expect.poll(() => shownOrder(rows, '.scene-intro-name')).toEqual(['勁舞社', '林美華', '王小明', '王小明 4']);
  await page.getByRole('button', { name: '王小明 4 往前移' }).click();
  await expect.poll(() => fake.room.saves.at(-1)).toBe('intros:勁舞社|林美華|王小明 4|王小明');
  // 接在正在播的那一位後面的，跟著新的順序
  await page.getByRole('button', { name: '王小明 4 往後移' }).click();
  await expect(page.getByTestId('cue-name')).toHaveText('王小明 4');
  await expect(page.getByTestId('console-scene')).toHaveText('王小明');
  expect(fake.heard.length).toBe(heard);
  await shot(page, 'sort-intro-1366');
  await page.getByTestId('intro-sort').click();
  await expect(rows.getByTestId('grip')).toHaveCount(0);
  await page.reload();
  await openTab(page, 'intro');
  await expect.poll(() => shownOrder(rows, '.scene-intro-name')).toEqual(['勁舞社', '林美華', '王小明', '王小明 4']);
});

test('審查回歸：拖到清單下緣附近時慢慢捲，停一下不會滑過好幾列；拉到最邊邊才快', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await open(page, { intros: 20 });
  await openTab(page, 'intro');
  await page.getByTestId('intro-sort').click();
  const rows = page.getByTestId('con-intros').locator('li');
  const pane = page.locator('.setup .side:visible').first();
  await pane.scrollIntoViewIfNeeded();
  await rows.first().getByTestId('grip').scrollIntoViewIfNeeded();
  const g = (await rows.first().getByTestId('grip').boundingBox())!, b = (await pane.boundingBox())!;
  const bottom = Math.min(768, b.y + b.height), edge = Math.min(90, (bottom - Math.max(0, b.y)) / 4);
  /** 停在這個高度 400 毫秒，捲了多少 */
  const hold = async (y: number) => {
    await page.mouse.move(g.x + g.width / 2, y, { steps: 4 });
    return page.evaluate(async () => {
      const el = [...document.querySelectorAll('.setup .side')].find((x) => x.getClientRects().length)!;
      const from = el.scrollTop, t = performance.now();
      while (performance.now() - t < 400) await new Promise((r) => setTimeout(r, 20));
      return el.scrollTop - from;
    });
  };
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
  await page.mouse.down();
  const slow = await hold(bottom - edge * 0.8);
  expect(slow).toBeGreaterThan(0);
  expect(slow).toBeLessThan(44);
  expect(await hold(bottom - 2)).toBeGreaterThan(slow * 3);
  await page.keyboard.press('Escape');
  await page.mouse.up();
});

test('順序存不成：說出原因，清單回到原本的順序', async ({ page }) => {
  const fake = await open(page);
  fake.room.saveError = { status: 409, error: '活動已經結束。', code: 'event_closed' };
  await page.getByTestId('prize-sort').click();
  await page.getByRole('button', { name: '三獎 氣炸鍋 往後移' }).click();
  await expect(page.getByText('順序沒有存成：活動已經結束。')).toBeVisible();
  await expect.poll(() => shownOrder(page.getByTestId('draw-prizes').locator('li'), 'strong')).toEqual(['三獎 氣炸鍋', '二獎 雙人來回機票', '頭獎 旅遊券']);
});

test('抽獎轉動中換獎項順序、加碼只加到清單：大螢幕都不動', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const fake = await open(page);
  await page.getByTestId('draw-next').click();
  await page.locator('.air').getByRole('button', { name: '開始抽獎' }).waitFor();
  const heard = fake.heard.length;
  await page.getByTestId('draw-bonus-open').click();
  const form = page.getByTestId('draw-bonus-form');
  await form.getByLabel('獎項名稱').fill('董事長加碼');
  await page.getByTestId('draw-bonus-quiet').click();
  await expect(form).toHaveCount(0);
  await expect(page.getByTestId('draw-prizes')).toContainText('董事長加碼');
  await expect(page.locator('.air').getByRole('button', { name: '開始抽獎' })).toBeEnabled();
  expect(fake.room.saves).toEqual(['bonus:false']);
  const big = page.locator('.air .next button.primary');
  await big.click();
  await expect(big).toHaveText('確定開始');
  await big.click();
  await expect(big).toHaveText('揭曉');
  await page.getByTestId('prize-sort').click();
  await page.getByRole('button', { name: '董事長加碼 往前移' }).click();
  await expect.poll(() => fake.room.saves.at(-1)).toBe('prizes:三獎 氣炸鍋|二獎 雙人來回機票|董事長加碼|頭獎 旅遊券');
  await expect(big).toHaveText('揭曉');
  expect(fake.heard.length).toBe(heard);
});

test('改正在大螢幕上的出場頁：先提醒會馬上換；改別位不提醒', async ({ page }) => {
  await open(page, { intros: 3 });
  await openTab(page, 'intro');
  await page.getByTestId('intro-next').click();
  await expect(page.getByTestId('console-scene')).toHaveText('王小明');
  await page.getByRole('button', { name: '修改 勁舞社' }).click();
  await expect(page.getByLabel('名稱', { exact: true })).toHaveValue('勁舞社');
  await expect(page.getByTestId('intro-on-air')).toHaveCount(0);
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('button', { name: '修改 王小明' }).click();
  await expect(page.getByTestId('intro-on-air')).toContainText('大螢幕會馬上換成新的內容');
});

test('開始前改題庫：改一題、加一題、換順序，每次都存；別人剛改過時不蓋掉，填的字留著', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const fake = await open(page);
  await openTab(page, 'quiz');
  const bank = page.getByTestId('quiz-bank');
  await bank.locator('summary').click();
  await expect(page.getByTestId('con-question')).toHaveCount(5);
  await page.getByRole('button', { name: '修改第 2 題' }).click();
  await page.getByLabel('第 2 題的題目').fill('改過的第二題');
  await page.getByRole('button', { name: '儲存這一題' }).click();
  await expect(page.getByTestId('question-form')).toHaveCount(0);
  await expect(page.getByTestId('con-question').nth(1)).toContainText('改過的第二題');
  await expect(page.getByRole('button', { name: '修改第 2 題' })).toBeFocused();
  await page.getByTestId('question-add').click();
  await page.getByRole('button', { name: '加到最後面' }).click();
  await expect(page.getByTestId('question-form').getByRole('alert')).toBeVisible();
  await page.getByLabel('第 6 題的題目').fill('臨時加的');
  await page.getByLabel('第 6 題的選項 A').fill('是');
  await page.getByLabel('第 6 題的選項 B').fill('不是');
  await page.getByRole('button', { name: '加到最後面' }).click();
  await expect(page.getByTestId('con-question')).toHaveCount(6);
  await page.getByTestId('question-sort').click();
  await page.getByRole('button', { name: '第 6 題 往前移' }).click();
  await expect.poll(() => fake.room.saves.at(-1)).toBe('bank:第一題的題目|改過的第二題|第三題的題目|第四題的題目|臨時加的|第五題的題目');
  await shot(page, 'sort-questions-1366');
  await page.getByTestId('question-sort').click();
  await page.getByRole('button', { name: '修改第 1 題' }).click();
  await page.getByLabel('第 1 題的題目').fill('我的字');
  await page.route(/questions$/, (r) => r.fulfill({ status: 409, json: { error: '別人改過', code: 'quiz_changed' } }), { times: 1 });
  await page.getByRole('button', { name: '儲存這一題' }).click();
  await expect(page.getByTestId('question-form').getByRole('alert')).toContainText('別人改過');
  await expect(page.getByLabel('第 1 題的題目')).toHaveValue('我的字');
  await page.getByRole('button', { name: '儲存這一題' }).click();
  await expect(page.getByTestId('con-question').first()).toContainText('我的字');
});

test('問答進行中：出過的鎖著，還沒出的可以改、可以換順序；只改這一場，大螢幕不動', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const fake = await open(page);
  await openTab(page, 'quiz');
  await page.getByTestId('quiz-start').click();
  await expect(page.getByTestId('quiz-main')).toBeEnabled();
  fake.room.showQuiz('open', 1);
  await page.getByTestId('quiz-bank').locator('summary').click();
  const rows = page.getByTestId('con-question');
  await expect(rows).toHaveCount(5);
  await expect(page.locator('[data-testid="con-question"][data-done]')).toHaveCount(2);
  await expect(page.getByRole('button', { name: /^修改第/ })).toHaveCount(3);
  await expect(page.getByText('只改這一場，題庫不變。')).toBeVisible();
  const heard = fake.heard.length;
  await page.getByRole('button', { name: '修改第 4 題' }).click();
  await page.getByLabel('第 4 題的題目').fill('改過的第四題');
  await page.getByRole('button', { name: '儲存這一題' }).click();
  await expect(rows.nth(3)).toContainText('改過的第四題');
  await page.getByTestId('question-sort').click();
  await dragBelow(page, rows.nth(2).getByTestId('grip'), rows.nth(4));
  await expect.poll(() => fake.room.saves.at(-1)).toBe('game:第一題的題目|第二題的題目|改過的第四題|第五題的題目|第三題的題目');
  expect(fake.room.bank.map((q) => q.text)[3]).toBe('第四題的題目');
  expect(fake.heard.length).toBe(heard);
  await expect(page.getByTestId('quiz-phase')).toHaveText('作答中');
  await shot(page, 'quiz-live-1366');
  // 改到一半，那一題出了：不能再存
  await page.getByTestId('question-sort').click();
  await page.getByRole('button', { name: '修改第 3 題' }).click();
  await expect(page.getByLabel('第 3 題的題目')).toHaveValue('改過的第四題');
  fake.room.showQuiz('open', 2);
  await expect(page.locator('[data-testid="con-question"][data-done]')).toHaveCount(3);
  await page.getByRole('button', { name: '儲存這一題' }).click();
  await expect(page.getByTestId('question-form').getByRole('alert')).toContainText('已經出過了');
});

test('審查回歸：換順序還在存就改題目、加題，前一次存的不會被蓋掉（題庫、進行中都是）', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const fake = await open(page);
  await openTab(page, 'quiz');
  for (const live of [false, true]) {
    if (live) { await page.getByTestId('quiz-start').click(); await expect(page.getByTestId('quiz-main')).toBeEnabled(); }
    let release = () => {};
    const held = new Promise<void>((r) => { release = r; });
    await page.route(live ? '**/quiz/edit' : /\/quizzes\/[^/]+\/questions$/, async (r) => { await held; await r.fallback(); }, { times: 1 });
    await page.getByTestId('quiz-bank').locator('summary').click();
    const first = live ? '第二題的題目' : '第一題的題目';
    await expect(page.getByTestId('con-question').first()).toContainText(first);
    await page.getByTestId('question-sort').click();
    await page.getByRole('button', { name: '第 1 題 往後移' }).click();
    await page.getByTestId('question-sort').click();
    await page.getByRole('button', { name: '修改第 5 題' }).click();
    await page.getByLabel('第 5 題的題目').fill(live ? '進行中改的' : '題庫改的');
    await page.getByRole('button', { name: '儲存這一題' }).click();
    release();
    await expect(page.getByTestId('question-form')).toHaveCount(0);
    expect(fake.room.saves.at(-1)).toBe(live ? 'game:第一題的題目|第二題的題目|第三題的題目|第四題的題目|進行中改的' : 'bank:第二題的題目|第一題的題目|第三題的題目|第四題的題目|題庫改的');
  }
});

test('審查回歸：離線時這台和後台都換過順序，回線後不默默蓋掉，讓人選', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  const fake = await open(page, { intros: 3 });
  await goOffline(page);
  await openTab(page, 'intro');
  await page.getByTestId('intro-sort').click();
  await page.getByRole('button', { name: '勁舞社 往前移' }).click();
  await openTab(page, 'draw');
  await page.getByTestId('prize-sort').click();
  await page.getByRole('button', { name: '頭獎 旅遊券 往前移' }).click();
  await page.waitForTimeout(300);
  fake.room.intros.reverse();
  await openTab(page, 'gear');
  await page.getByTestId('offline-leave').click();
  const sure = page.getByTestId('offline-leave-confirm');
  if (await sure.count()) await sure.click();
  const ask = page.getByTestId('order-clash');
  await expect(ask).toContainText('出場的順序這台換過，後台也換過');
  await expect.poll(() => fake.room.saves).toEqual(['prizes:三獎 氣炸鍋|頭獎 旅遊券|二獎 雙人來回機票']);
  await expectMobileLayoutOk(page);
  await shot(page, 'order-clash-320');
  await page.reload();
  await ask.getByRole('button', { name: '用這台的順序' }).click();
  await expect.poll(() => fake.room.saves.at(-1)).toBe('intros:勁舞社|王小明|林美華');
  await expect(ask).toHaveCount(0);
});

test('審查回歸：表單開著的時候那一題在別處改過，存的時候先說，不會把別人改的正解蓋掉', async ({ page }) => {
  const fake = await open(page);
  await openTab(page, 'quiz');
  await page.getByTestId('quiz-start').click();
  await expect(page.getByTestId('quiz-main')).toBeEnabled();
  await page.getByTestId('quiz-bank').locator('summary').click();
  await page.getByRole('button', { name: '修改第 4 題' }).click();
  await page.getByLabel('第 4 題的題目').fill('只改題目的字');
  const other = structuredClone(await page.evaluate(async (id) => (await (await fetch(`/api/live/${id}/quiz/questions`, { method: 'POST', body: '{}' })).json()) as { rev: string; questions: { text: string; answer: number; options: string[] }[] }, FAKE_EVENT));
  const right = (other.questions[3]!.answer + 1) % other.questions[3]!.options.length;
  other.questions[3]!.answer = right;
  await page.evaluate(({ id, body }) => fetch(`/api/live/${id}/quiz/edit`, { method: 'POST', body: JSON.stringify(body) }), { id: FAKE_EVENT, body: { fixed: 0, rev: other.rev, rest: other.questions } });
  const save = page.getByRole('button', { name: '儲存這一題' });
  await save.click();
  await expect(page.getByTestId('question-form')).toContainText('剛剛改過');
  await save.click();
  await expect(page.getByTestId('question-form')).toContainText('這一題剛剛在別處改過');
  await expect(page.getByLabel('第 4 題的題目')).toHaveValue('只改題目的字');
  expect(fake.room.saves.filter((x) => x.includes('只改題目的字'))).toEqual([]);
  await save.click();
  await expect(page.getByTestId('question-form')).toHaveCount(0);
  expect(fake.room.saves.at(-1)).toContain('只改題目的字');
});

test('審查回歸：補傳時才發現衝突、這台又存不下，要說出來，不會一直重送', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 700 });
  const fake = await open(page, { intros: 3 });
  await goOffline(page);
  await openTab(page, 'intro');
  await page.getByTestId('intro-sort').click();
  await page.getByRole('button', { name: '勁舞社 往前移' }).click();
  await page.waitForTimeout(300);
  fake.room.intros.reverse();
  let asked = 0;
  page.on('request', (r) => { if (/\/intros$/.test(r.url())) asked += 1; });
  // 回到線上存得下，之後記順序才存不下
  await page.evaluate(() => { const real = IDBObjectStore.prototype.put; IDBObjectStore.prototype.put = function (v: unknown, k?: IDBValidKey) { if (JSON.stringify(v).includes('"now":')) throw new DOMException('滿了', 'QuotaExceededError'); return k === undefined ? real.call(this, v) : real.call(this, v, k); }; });
  await openTab(page, 'gear');
  await page.getByTestId('offline-leave').click();
  await expect(page.getByText('離線時換的順序還沒處理完')).toBeVisible();
  await expectMobileLayoutOk(page);
  await page.waitForTimeout(1500);
  expect(asked).toBeLessThan(4);
  expect(fake.room.saves).toEqual([]);
});

test('審查回歸：順序沒存進這台電腦，要說出來，不能看起來像存好了', async ({ page }) => {
  await open(page);
  await goOffline(page);
  await openTab(page, 'draw');
  await page.getByTestId('prize-sort').click();
  await page.evaluate(() => { IDBObjectStore.prototype.put = () => { throw new DOMException('滿了', 'QuotaExceededError'); }; });
  await page.getByRole('button', { name: '頭獎 旅遊券 往前移' }).click();
  await expect(page.getByText('順序沒有存成：這台電腦沒有存到')).toBeVisible();
  await expect.poll(() => shownOrder(page.getByTestId('draw-prizes').locator('li'), 'strong')).toEqual(['三獎 氣炸鍋', '二獎 雙人來回機票', '頭獎 旅遊券']);
});

test('審查回歸：上一步欠的「重送到舞台」，只加到清單之後還在', async ({ page }) => {
  await open(page);
  await page.route('**/draw/select', (r) => r.fulfill({ json: { view: null, stage: false } }), { times: 1 });
  await page.getByTestId('draw-next').click();
  const again = page.getByRole('button', { name: '重送到舞台' });
  await expect(again.first()).toBeVisible();
  await page.getByTestId('draw-bonus-open').click();
  await page.getByTestId('draw-bonus-form').getByLabel('獎項名稱').fill('加碼');
  await page.getByTestId('draw-bonus-quiet').click();
  await expect(page.getByTestId('draw-prizes')).toContainText('加碼');
  await expect(again.first()).toBeVisible();
});

test('離線時換的順序：重新整理還在；回到線上後補傳', async ({ page }) => {
  const fake = await open(page, { intros: 3 });
  await goOffline(page);
  await openTab(page, 'intro');
  await page.getByTestId('intro-sort').click();
  await page.getByRole('button', { name: '勁舞社 往前移' }).click();
  await openTab(page, 'draw');
  await page.getByTestId('prize-sort').click();
  await page.getByRole('button', { name: '頭獎 旅遊券 往前移' }).click();
  await openTab(page, 'quiz');
  await page.getByTestId('quiz-bank').locator('summary').click();
  await expect(page.getByTestId('question-add')).toHaveCount(0);
  await page.getByTestId('question-sort').click();
  await page.getByRole('button', { name: '第 2 題 往前移' }).click();
  await expect(page.getByTestId('con-question').first()).toContainText('第二題的題目');
  expect(fake.room.saves).toEqual([]);
  await page.waitForTimeout(300);
  await page.reload();
  await expect(page.getByTestId('offline-area')).toBeAttached();
  await openTab(page, 'draw');
  await expect.poll(() => shownOrder(page.getByTestId('draw-prizes').locator('li'), 'strong')).toEqual(['三獎 氣炸鍋', '頭獎 旅遊券', '二獎 雙人來回機票']);
  await openTab(page, 'intro');
  await expect.poll(() => shownOrder(page.getByTestId('con-intros').locator('li'), '.scene-intro-name')).toEqual(['勁舞社', '王小明', '林美華']);
  // 用的就是新的順序：第一題變成第二題
  await openTab(page, 'quiz');
  await expect(page.getByTestId('offline-team-start')).toBeEnabled();
  expect(fake.room.saves).toEqual([]);
  await openTab(page, 'gear');
  await page.getByTestId('offline-leave').click();
  const sure = page.getByTestId('offline-leave-confirm');
  if (await sure.count()) await sure.click();
  await expect.poll(() => [...fake.room.saves].sort(), { timeout: 15_000 }).toEqual([
    'bank:第二題的題目|第一題的題目|第三題的題目|第四題的題目|第五題的題目', 'intros:勁舞社|王小明|林美華', 'prizes:三獎 氣炸鍋|頭獎 旅遊券|二獎 雙人來回機票',
  ]);
});

for (const width of [375, 320]) test(`${width} 寬：長名稱、很多項目時，調整順序與改題目沒有東西跑出去，名稱不會被擠扁`, async ({ page }) => {
  await page.setViewportSize({ width, height: 700 });
  const long = '超長獎項名稱－雙人來回機票與五星級飯店住宿券（含稅），另加贈全家福攝影禮券一張';
  await open(page, { intros: 12, long: true, prizes: Array.from({ length: 10 }, (_, i) => `第 ${i + 1} 獎：${long}`), quantity: 12, perDraw: 3 });
  const roomy = async (sel: string) => { for (const w of await page.locator(sel).evaluateAll((els) => els.map((e) => e.getBoundingClientRect().width))) expect(w, sel).toBeGreaterThan(150); };
  await page.getByTestId('prize-sort').click();
  await expectMobileLayoutOk(page);
  await roomy('.draw-prizes li[data-sorting] > button');
  await shot(page, `sort-prizes-${width}`);
  await openTab(page, 'intro');
  await page.getByTestId('intro-sort').click();
  await expectMobileLayoutOk(page);
  await roomy('.con-intros li[data-sorting] > .scene-intro');
  await shot(page, `sort-intros-${width}`);
  await openTab(page, 'quiz');
  await page.getByTestId('quiz-bank').locator('summary').click();
  await expect(page.getByTestId('con-question')).toHaveCount(5);
  await roomy('.con-question-text');
  await shot(page, `questions-${width}`);
  await page.getByTestId('question-sort').click();
  await expectMobileLayoutOk(page);
  await roomy('.con-question-text');
  await shot(page, `sort-questions-${width}`);
  await page.getByTestId('question-sort').click();
  await page.getByRole('button', { name: '修改第 2 題' }).click();
  await expect(page.getByTestId('question-form')).toBeVisible();
  await expectMobileLayoutOk(page);
  await shot(page, `question-form-${width}`);
});
