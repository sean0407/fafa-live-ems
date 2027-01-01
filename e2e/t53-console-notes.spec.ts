import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { FAKE_EVENT, fakeConsole, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk, openTab, seePane } from './helpers';

// 控台的狀況提醒（AC-CON-05：S1～S4、S10～S17、S20）。伺服器由 fake-console.ts 假裝。設 SHOTS=資料夾 會存截圖。

const SHOTS = process.env.SHOTS;
let server: ViteDevServer;
let base = '';
test.beforeAll(async () => { ({ server, base } = await serveConsole()); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await server?.close(); });
const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }); };
async function open(page: Page, o: FakeOptions = {}) {
  const fake = await fakeConsole(page, o);
  await page.goto(`${base}/live/console/${FAKE_EVENT}`);
  await expect(page.getByTestId('console-status')).toHaveText('已連線');
  return fake;
}
const SPIN = { id: '99999999-0000-4000-8000-000000000001', phase: 'spinning', seq: 9, round: 1, count: 1, at: 0, sample: ['甲', '乙'], prize: { id: 'p1', name: '頭獎', animation: 'slot', image: null, quantity: 1, left: 1, kind: 'normal', provider: null } };
/** 離線抽獎：用這台自己的規則，作廢與重抽都是真的 */
async function goOffline(page: Page, who: 'all' | 'synced' = 'all') {
  await openTab(page, 'gear');
  await expect(page.getByTestId('offline-saved')).toBeVisible();
  await page.getByTestId('offline-enter').click();
  await page.getByText(who === 'all' ? /全部名單都算已到/ : /已同步的報到（/).click();
  await page.getByTestId('offline-confirm').click();
  await expect(page.getByTestId('offline-area')).toBeAttached();
  await openTab(page, 'draw');
}
const big = (page: Page) => page.locator('.air .next button.primary');
async function round(page: Page) {
  await page.getByTestId('draw-next').click();
  for (const label of ['開始抽', '確定開始', '揭曉']) { await expect(big(page)).toContainText(label); await expect(big(page)).toBeEnabled(); await big(page).click(); }
  await expect(page.getByTestId('draw-panel').getByTestId('draw-winners')).toBeVisible();
}

for (const width of [1366, 375, 320]) {
  test(`S1（${width} 寬）：還沒有主控時只看到「由這台主控」，按了才出現操作區`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 });
    await open(page, { holder: 'none' });
    await expect(page.getByTestId('control-take')).toBeVisible();
    await expect(page.getByTestId('air')).toBeHidden();
    await expectMobileLayoutOk(page);
    await shot(page, `s1-${width}`);
    // 設備還是打得開：先接大螢幕、下載備援
    await openTab(page, 'gear');
    await expect(page.getByTestId('gear-panel')).toBeVisible();
    await openTab(page, 'gear').catch(() => undefined);
    await page.getByTestId('control-take').click();
    await expect(page.getByTestId('air')).toBeVisible();
  });

  test(`S2、S3、S12（${width} 寬）：大螢幕沒連上、斷線、沒有聲音，一次說一件，按得到該按的`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 });
    const fake = await open(page);
    const note = page.getByTestId('stage-alert');
    fake.say({ t: 'stages', v: [] });
    await expect(note).toContainText('大螢幕還沒連上');
    await expect(note.getByRole('button', { name: '開啟舞台視窗' })).toBeVisible();
    await shot(page, `s2-${width}`);
    fake.say({ t: 'stages', v: [{ s: 'standby', snd: 'wait' }] });
    await expect(note).toContainText('舞台還沒有聲音');
    await expectMobileLayoutOk(page);
    await shot(page, `s3-${width}`);
    // 舞台不是從這台打開的：說清楚要到那台點一下
    await note.getByRole('button', { name: '打開聲音' }).click();
    await expect(note).toContainText('要在舞台那台電腦的畫面上點一下');
    await expect(note.getByRole('button', { name: '打開聲音' })).toHaveCount(0);
    // 從這台開一個舞台：又可以從這裡打開了
    await seePane(page, 'air');
    const [opened] = await Promise.all([page.waitForEvent('popup'), page.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
    await expect(note.getByRole('button', { name: '打開聲音' })).toBeVisible();
    await opened.close();
    await expectMobileLayoutOk(page);
    await note.getByRole('button', { name: '知道了' }).click();
    await expect(note).toHaveCount(0);
    fake.say({ t: 'stages', v: [{ s: 'standby', snd: 'on' }] });
    fake.say({ t: 'stages', v: [] });
    await expect(note).toContainText(/大螢幕斷線了（\d+ 秒）/);
    await expect(note.getByRole('button', { name: '在這台開啟舞台視窗' })).toBeVisible();
    await expectMobileLayoutOk(page);
    await shot(page, `s12-${width}`);
    fake.say({ t: 'stages', v: [{ s: 'standby', snd: 'on' }] });
    await expect(note).toHaveCount(0);
  });

  test(`S16（${width} 寬）：抽獎轉動中要換畫面先問；救場不問`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 });
    const fake = await open(page);
    fake.say({ t: 'scene', seq: 5, s: 'draw' });
    fake.say({ t: 'draw', d: SPIN });
    await expect(page.getByTestId('draw-spinning')).toBeVisible();
    await seePane(page, 'air');
    const black = page.locator('.con-scenes').getByRole('button', { name: '全黑' });
    await black.click();
    await expect(page.getByTestId('air-ask')).toContainText('抽獎還在轉動，要把大螢幕換成「全黑」嗎？');
    await expect(page.getByTestId('console-scene')).toHaveText('抽獎');
    await expectMobileLayoutOk(page);
    await shot(page, `s16-${width}`);
    await page.getByTestId('air-ask-no').click();
    await expect(page.getByTestId('air-ask')).toHaveCount(0);
    await black.click();
    await page.getByTestId('air-ask-go').click();
    await expect(page.getByTestId('console-scene')).toHaveText('全黑');
    fake.say({ t: 'scene', seq: 50, s: 'draw' });
    await expect(page.getByTestId('console-scene')).toHaveText('抽獎');
    await page.getByTestId('scene-rescue').click();
    await expect(page.getByTestId('console-scene')).toHaveText('救場');
  });

  test(`S13、S15（${width} 寬）：得獎者不在場，作廢並重抽接著補抽；全部抽完建議下一步`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 });
    await open(page, { prizes: ['頭獎 旅遊券'], quantity: 1 });
    await goOffline(page);
    await round(page);
    const list = page.getByTestId('draw-panel').getByTestId('draw-winners');
    await list.getByRole('button', { name: /^作廢並重抽/ }).click();
    await expectMobileLayoutOk(page);
    await shot(page, `s13-${width}`);
    await page.getByRole('button', { name: /^確定作廢並重抽/ }).click();
    // 只是準備好，開始還是要人按
    await expect(big(page)).toContainText('開始重抽');
    await expect(page.getByTestId('draw-ready')).toContainText('補 1 位');
    for (const label of ['開始重抽', '確定開始', '揭曉']) { await expect(big(page)).toContainText(label); await expect(big(page)).toBeEnabled(); await big(page).click(); }
    await expect(page.getByTestId('draw-all-done')).toBeVisible();
    await expectMobileLayoutOk(page);
    await shot(page, `s15-${width}`);
    await page.getByTestId('draw-all-done').getByRole('button', { name: '放得獎者總覽' }).click();
    await expect(page.getByTestId('console-scene')).toHaveText('得獎者總覽');
    await page.getByTestId('draw-all-done').getByRole('button', { name: '現場加碼' }).click();
    await expect(page.getByLabel(/獎項名稱|名稱/).first()).toBeVisible();
  });
}

test('S13：只作廢不重抽，名額留著之後再補', async ({ page }) => {
  await open(page, { prizes: ['頭獎 旅遊券'], quantity: 1 });
  await goOffline(page);
  await round(page);
  await page.getByRole('button', { name: /^作廢並重抽/ }).click();
  await page.getByRole('button', { name: /^只作廢/ }).click();
  await expect(page.getByTestId('draw-voided')).toBeVisible();
  await expect(page.getByTestId('draw-redraw')).toBeEnabled();
  await expect(page.getByTestId('draw-ready')).toHaveCount(0);
});

test('S4：剛斷線，變灰的按鈕旁邊說為什麼；連上就不見', async ({ page }) => {
  const fake = await open(page);
  await openTab(page, 'draw');
  fake.drop();
  await expect(page.getByTestId('cue-hold')).toHaveText('網路斷了，正在重新連線。連上就能播出。');
  await expect(page.getByTestId('console-lamp')).toContainText('重新連線中');
  await expect(page.getByTestId('net-ask')).toHaveCount(0);
  fake.back();
  await expect(page.getByTestId('cue-hold')).toHaveCount(0, { timeout: 20_000 });
});

test('S10：別台是主控，這台只能看，可以改由這台主控', async ({ page }) => {
  const fake = await open(page, { holder: 'other' });
  await expect(page.getByTestId('control-bar')).toContainText('這台只能看');
  await expect(page.getByTestId('draw-next')).toBeDisabled();
  fake.say({ t: 'stages', v: [] });
  await page.waitForTimeout(300);
  await expect(page.getByTestId('stage-alert')).toHaveCount(0);
  await page.getByTestId('control-takeover').click();
  await page.getByTestId('control-takeover-confirm').click();
  await expect(page.getByTestId('draw-next')).toBeEnabled();
});

test('S11、S17：大螢幕放的不一樣可以重新送出；按錯畫面可以回上一個', async ({ page }) => {
  const fake = await open(page);
  await page.locator('.con-scenes').getByRole('button', { name: '全黑' }).click();
  await expect(page.getByTestId('console-scene')).toHaveText('全黑');
  fake.say({ t: 'stages', v: [{ s: 'standby', snd: 'on' }] });
  await expect(page.getByTestId('stage-mini-odd')).toContainText('舞台現在放的是「待機」');
  const before = fake.heard.length;
  // 手機停在「操作」也看得到、按得到
  await page.setViewportSize({ width: 320, height: 700 });
  await expect(page.getByTestId('pane-work')).toHaveAttribute('aria-current', 'true');
  await expect(page.getByTestId('stage-mini-odd')).toBeVisible();
  await expectMobileLayoutOk(page);
  await shot(page, 'odd-320');
  await page.getByTestId('stage-resend').click();
  await page.setViewportSize({ width: 1366, height: 800 });
  await expect.poll(() => fake.heard.slice(before).join()).toContain('black');
  fake.say({ t: 'stages', v: [{ s: 'blackout', snd: 'on' }] });
  await expect(page.getByTestId('stage-resend')).toHaveCount(0);
  await page.getByTestId('scene-back').click();
  await expect(page.getByTestId('console-scene')).toHaveText('待機');
});

test('S14：沒有人符合資格，開始抽獎變灰，看得到原因', async ({ page }) => {
  await open(page);
  await goOffline(page, 'synced');
  await page.getByTestId('draw-next').click();
  await expect(big(page)).toBeDisabled();
  await page.getByTestId('draw-nobody').getByText('看原因').click();
  await expect(page.getByTestId('draw-nobody')).toContainText('還沒有人報到');
});

test('S20：沒有權限了，操作區收起、說原因、可以回後台', async ({ page }) => {
  await fakeConsole(page);
  await page.route('**/room-token', (r) => r.fulfill({ status: 403, json: { error: '沒有權限開啟這場活動的控台。' } }));
  await page.goto(`${base}/live/console/${FAKE_EVENT}`);
  await expect(page.getByText('沒有權限開啟這場活動的控台。')).toBeVisible();
  await expect(page.getByTestId('console-home')).toHaveAttribute('href', '/app/');
  await expect(page.getByTestId('draw-next')).toHaveCount(0);
});

test('審查回歸：從圖片、報到、抽獎預覽換大螢幕也先問；答應了才換，手機上捲得到問的那一塊', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 700 });
  const fake = await open(page, { images: 1 });
  fake.say({ t: 'scene', seq: 5, s: 'draw' });
  fake.say({ t: 'draw', d: SPIN });
  await expect(page.getByTestId('draw-spinning')).toBeVisible();
  const scene = page.getByTestId('console-scene');
  await openTab(page, 'checkin');
  await page.getByTestId('welcome-put').click();
  await expect(page.getByTestId('air-ask')).toContainText('歡迎牆');
  await expect(page.getByTestId('air-ask')).toBeInViewport({ ratio: 0.98 });
  await expect(page.getByTestId('air-ask-no')).toBeFocused();
  await expect(scene).toHaveText('抽獎');
  await page.getByTestId('air-ask-no').click();
  await seePane(page, 'air');
  await page.getByTestId('scene-images-open').click();
  await page.locator('.air').getByRole('button', { name: /贊助商感謝頁 1/ }).click();
  await expect(page.getByTestId('air-ask')).toContainText('贊助商感謝頁 1');
  await expect(scene).toHaveText('抽獎');
  await page.getByTestId('air-ask-go').click();
  await expect(scene).toContainText('贊助商感謝頁 1');
});

test('審查回歸：問答作答中按抽獎的「投放大螢幕」先問，答應後只換一次', async ({ page }) => {
  const fake = await open(page);
  fake.say({ t: 'scene', seq: 5, s: 'quiz' });
  fake.say({ t: 'quiz', seq: 1, v: { game: 'g1', phase: 'open', q: 0, total: 3, round: 1, text: '題目', options: ['甲', '乙'], opensAt: Date.now() - 1000, closesAt: Date.now() + 60_000, answered: 0, players: 5, seconds: 60, points: 100 } });
  await expect(page.getByTestId('console-scene')).toHaveText('問答');
  await openTab(page, 'draw');
  await page.getByTestId('draw-next').click();
  await expect(page.getByTestId('air-ask')).toContainText('問答還在作答，要把大螢幕換成「抽獎」嗎？');
  await expect(page.getByTestId('draw-ready')).toHaveCount(0);
  await page.getByTestId('air-ask-go').click();
  await expect(page.getByTestId('air-ask')).toHaveCount(0);
  await expect(page.getByTestId('draw-ready')).toBeVisible();
});

test('審查回歸：控台自己斷線再連上，大螢幕不在時仍說「斷線了」；燈號說法一致', async ({ page }) => {
  const fake = await open(page, { stages: [{ s: 'standby', snd: 'on' }] });
  await expect(page.getByTestId('console-lamp')).not.toContainText('大螢幕');
  fake.drop();
  await expect(page.getByTestId('cue-hold')).toBeVisible();
  fake.back();
  await expect(page.getByTestId('console-status')).toHaveText('已連線', { timeout: 20_000 });
  fake.say({ t: 'stages', v: [] });
  await expect(page.getByTestId('stage-alert')).toContainText('大螢幕斷線了');
  await expect(page.getByTestId('console-lamp')).toContainText('大螢幕斷線了');
});

test('審查回歸：停在音樂分頁也按得到「現場加碼」；作廢表單的按鈕整排看得到', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await open(page, { prizes: ['頭獎 旅遊券'], quantity: 1 });
  await goOffline(page);
  await round(page);
  await page.getByRole('button', { name: /^作廢並重抽/ }).click();
  await expect(page.getByRole('button', { name: '先不要' })).toBeInViewport({ ratio: 1 });
  await page.getByRole('button', { name: '先不要' }).click();
  await openTab(page, 'music');
  await page.getByTestId('draw-all-done').getByRole('button', { name: '現場加碼' }).click();
  await expect(page.getByTestId('draw-bonus-form')).toBeVisible();
});

test('審查回歸：問答作答中作廢、指定頒獎都先問，沒答應就不送；取消表單時問題一起收掉；抽獎轉動中不能播出問答', async ({ page }) => {
  const sent: string[] = [];
  page.on('request', (r) => { if (r.method() === 'POST' && /\/draw\/void|award|assign|bonus/.test(r.url())) sent.push(r.url()); });
  const fake = await open(page);
  const quiz = (phase: string) => fake.say({ t: 'quiz', seq: 1, v: { game: 'g1', name: '公司小學堂', total: 3, step: 1, phase, idx: 0, round: 1, ...(phase === 'ended' ? {} : { q: { kind: 'single', text: '題目', options: ['甲', '乙'], limit: 60, points: 'standard', image: null } }) } });
  fake.say({ t: 'draw', d: { ...SPIN, phase: 'revealed', winners: [{ id: 'w1', n: '王淑芬', d: '業務部', t: null, e: null, v: false }] } });
  fake.say({ t: 'scene', seq: 6, s: 'quiz' });
  quiz('open');
  await openTab(page, 'draw');
  const panel = page.getByTestId('draw-panel');
  await panel.getByRole('button', { name: /^作廢.* 王淑芬/ }).first().click();
  const form = page.getByTestId('draw-void-form');
  await expect(form.locator('.row strong')).toHaveText('王淑芬');
  await form.getByRole('button', { name: /^確定作廢/ }).click();
  await expect(page.getByTestId('air-ask')).toContainText('要把大螢幕換成「抽獎」嗎？');
  await page.getByTestId('air-ask-no').click();
  await form.getByRole('button', { name: '先不要' }).click();
  await page.getByTestId('draw-bonus-open').click();
  const bonus = page.getByTestId('draw-bonus-form');
  await bonus.getByRole('textbox').first().fill('加碼紅包');
  await bonus.locator('button.primary').click();
  await expect(page.getByTestId('air-ask')).toBeVisible();
  await bonus.getByRole('button', { name: '取消' }).click();
  await expect(page.getByTestId('air-ask')).toHaveCount(0);
  expect(sent).toEqual([]);
  // 抽獎轉動中：問答的播出鈕說明原因
  quiz('ended');
  fake.say({ t: 'scene', seq: 7, s: 'draw' });
  fake.say({ t: 'draw', d: { ...SPIN, id: '99999999-0000-4000-8000-000000000002', seq: 10 } });
  await openTab(page, 'quiz');
  await expect(page.getByTestId('cue').getByRole('button', { name: '等抽獎揭曉再播出' })).toBeDisabled();
});
