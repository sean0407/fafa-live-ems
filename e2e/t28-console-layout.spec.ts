import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { makePng } from '../apps/api/test/png';
import { CUES, RECOMMENDED, SFX, trackOf, TRACKS, SOUND_SET } from '../packages/core/src/music';
import { FAKE_EVENT, fakeConsole, fakeIntro, fakeRef, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk, openTab, worstTextContrast, putScene, openImages, runRound, seePane } from './helpers';

// 控台的版面（改版計畫任務 C）：1366×768 的筆電上，抽完一個獎、玩完一題都不用捲動；手機寬度沒有東西跑出去。
// 不用後端：伺服器由 fake-console.ts 假裝。設 SHOTS=資料夾 會存截圖。

const SHOTS = process.env.SHOTS;
let server: ViteDevServer;
let base = '';
test.beforeAll(async () => { ({ server, base } = await serveConsole()); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await server?.close(); });

const shot = async (page: Page, name: string, fullPage = false) => { if (SHOTS) { await page.waitForTimeout(700); await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage }); } };
async function open(page: Page, o: FakeOptions = {}) {
  const fake = await fakeConsole(page, o);
  await page.goto(`${base}/live/console/${FAKE_EVENT}`);
  await expect(page.getByTestId('console-status')).toHaveText('已連線');
  return fake;
}
/** 整頁不用捲，而且主要按鈕整顆都在畫面裡 */
async function expectNoScroll(page: Page, button: ReturnType<Page['locator']>, what: string) {
  // 等到真的能按再量：獎項還在讀的時候，同一個位置放的是另一顆說明原因的按鈕
  await expect(button, what).toBeEnabled();
  const box = (await button.boundingBox())!;
  const m = await page.evaluate(() => ({ h: innerHeight, scroll: document.documentElement.scrollHeight }));
  expect(m.scroll, `${what}：整頁不用捲`).toBeLessThanOrEqual(m.h);
  expect(box.y, `${what}：按鈕在畫面裡`).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height, `${what}：按鈕在畫面裡`).toBeLessThanOrEqual(m.h);
}

const LONG = '超長獎項名稱－雙人來回機票與五星級飯店住宿券（含稅），另加贈全家福攝影禮券一張';
const long: FakeOptions = {
  eventName: '歐陽國際整合行銷活動策劃股份有限公司二〇二七年度春酒晚會暨年度表揚大會', prizes: Array.from({ length: 14 }, (_, i) => `第 ${i + 1} 獎：${LONG}`), quantity: 12, perDraw: 12, images: 4,
  person: (i) => ({ n: `歐陽菲菲菲菲・Alexandria Montgomery-Wellington ${i + 1}`, d: '亞太區企業客戶暨策略夥伴發展事業群' }),
};

for (const [label, o] of [['一般', {}], ['長名稱與大量獎項', long]] as const) {
  test(`1366×768 抽完一個獎不用捲動，每一步只有一顆大按鈕：${label}`, async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await open(page, o);
    const key = label === '一般' ? 'c' : 'cx';
    const next = page.getByTestId('draw-panel').locator('.next');
    const big = next.locator('button.primary');
    await expect(big).toHaveCount(1);
    await expectNoScroll(page, big, '準備');
    await shot(page, `${key}-1-idle`);
    await big.click();
    await expect(page.getByTestId('draw-ready')).toBeVisible();
    await expectNoScroll(page, big, '選好獎項');
    await shot(page, `${key}-2-ready`);
    await big.click();
    await expect(page.getByTestId('draw-confirm')).toBeVisible();
    await expectNoScroll(page, big, '確認');
    // 右邊那一段自己會捲：確認時兩顆按鈕都要整顆看得到，不能被切掉（回歸）
    expect(await page.locator('.air-act').evaluate((el) => {
      const a = el.getBoundingClientRect();
      return [...el.querySelectorAll('button')].filter((b) => { const r = b.getBoundingClientRect(); return r.top < a.top - 1 || r.bottom > a.bottom + 1; }).map((b) => b.textContent);
    })).toEqual([]);
    await shot(page, `${key}-3-confirm`);
    await big.click();
    await expect(next.getByRole('button', { name: '揭曉' })).toBeVisible();
    await expectNoScroll(page, big, '抽獎中');
    await shot(page, `${key}-4-spin`);
    await big.click();
    await expect(page.getByTestId('draw-result')).toBeVisible();
    // 剛揭曉時「下一步」先鎖一下：它就在「揭曉」原本的位置，連點兩下不能把得獎者換掉
    await expect(big).toBeDisabled();
    await expect(big).toBeEnabled();
    await expectNoScroll(page, big, '揭曉');
    await expect(page.locator('.stage-live').getByTestId('draw-winner').first()).toBeAttached();
    await shot(page, `${key}-5-done`);
  });
}

test('按下去還在等伺服器時，標在按的那一顆；背景自己讀的不標', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await open(page);
  const big = page.getByTestId('draw-panel').locator('.next button.primary');
  await big.click();
  await expect(page.getByTestId('draw-ready')).toBeVisible();
  await big.click();
  await expect(page.getByTestId('draw-confirm')).toBeVisible();
  // 之後的請求都慢一點
  await page.route(/\/api\//, async (r) => { await new Promise((ok) => setTimeout(ok, 900)); await r.fallback(); });
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
  await big.click();
  await expect(page.locator('button[aria-busy="true"]')).toHaveCount(1);
  await expect(page.locator('.next button.primary[aria-busy="true"]')).toHaveCount(1);
  await expect(page.getByTestId('draw-panel').getByRole('button', { name: '揭曉' })).toBeVisible();
  await expect(page.locator('button[aria-busy="true"]')).toHaveCount(0);
});

test('1366×768 玩完一題不用捲動；換面板不會動到大螢幕，方向鍵可以換', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await open(page);
  await expect(page.getByTestId('console-scene')).toHaveText('待機');
  await page.getByTestId('work-draw').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('work-quiz')).toBeFocused();
  await expect(page.locator('.panel[data-testid="quiz-console"]')).toBeVisible();
  await expect(page.getByTestId('draw-panel')).toBeHidden();
  await expect(page.getByTestId('console-scene')).toHaveText('待機');
  await expectNoScroll(page, page.getByTestId('quiz-start'), '開始前');
  await shot(page, 'c-q0');
  await page.getByTestId('quiz-start').click();
  const phases = ['大廳（還沒出題）', '作答中', '已截止', '公布答案', '排行榜', '頒獎台'];
  for (const [i, phase] of phases.entries()) {
    await expect(page.getByTestId('quiz-phase')).toHaveText(phase);
    await expectNoScroll(page, page.getByTestId('quiz-console').locator('.next button.primary'), phase);
    await shot(page, `c-q${i + 1}`);
    if (phase === '作答中') { await expect(page.getByTestId('quiz-left')).toBeVisible(); }
    if (i < phases.length - 1) await page.getByTestId('quiz-main').click();
  }
});

for (const [width, height] of [[320, 700], [375, 812], [1366, 768]] as const) {
  test(`出場（${width} 寬）：20 頁、最長的名稱也排得好；「下一位」照順序，按鈕上看得到是誰（AC-ENT-03）`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const fake = await open(page, { ...long, intros: 20, long: true });
    await page.getByTestId('work-intro').click();
    const box = page.getByTestId('intro-panel');
    if (width >= 1000) await expectNoScroll(page, box.getByTestId('intro-next'), '出場');
    await expect(box.getByTestId('scene-intro')).toHaveCount(20);
    await expect(box.getByTestId('scene-intro').first()).toBeEnabled();
    await expectMobileLayoutOk(page);
    // 名稱沒有被擠到看不見；每一顆手指都按得到
    for (const b of (await box.getByTestId('scene-intro').all()).slice(0, 4)) {
      expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      expect((await b.locator('.scene-intro-name').boundingBox())!.width).toBeGreaterThanOrEqual(60);
    }
    await shot(page, `intro-list-${width}`, true);
    await box.getByTestId('intro-next').click();
    await expect(box.getByTestId('scene-intro').nth(0)).toHaveAttribute('data-on', 'true');
    await expect(page.getByTestId('console-scene')).toContainText('Alexandria');
    // 中間換去別的畫面，再回來還是接著下一位
    fake.say({ t: 'scene', s: 'standby' });
    await expect(box.locator('[data-on]')).toHaveCount(0);
    await expect(box.getByTestId('scene-intro').nth(1)).toHaveAttribute('aria-pressed', 'true');
    await box.getByTestId('intro-next').click();
    await expect(box.getByTestId('scene-intro').nth(1)).toHaveAttribute('data-on', 'true');
    // 跳到最後一位：沒有下一位了
    await box.getByTestId('scene-intro').nth(19).click();
    await box.getByTestId('intro-next').click();
    await expect(box.getByTestId('scene-intro').nth(19)).toHaveAttribute('data-on', 'true');
    await expect(box.getByTestId('intro-next')).toHaveText('都出場過了');
    await expect(box.getByTestId('intro-next')).toBeDisabled();
    expect(fake.heard).toEqual(['intro', 'intro', 'intro']);
    // 進場動畫演完再量（名稱是從放大的樣子縮到定位）
    await page.getByTestId('stage-mini').evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).filter((x) => (x as CSSAnimation).animationName?.startsWith('intro-')).map((x) => x.finished)));
    await expectMobileLayoutOk(page);
    await shot(page, `intro-last-${width}`, true);
    // 別人把那一頁刪掉（房間回待機）：控台不再標著它
    fake.say({ t: 'scene', s: 'standby' });
    await expect(box.locator('[aria-pressed="true"]')).toHaveCount(0);
  });
}

for (const [width, height] of [[320, 700], [375, 812], [1366, 768]] as const) {
  test(`音樂（${width} 寬）：播放、音量、換首、音效都按得到；只能看的控台按不動（AC-BGM-04、06、09）`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const fake = await open(page, { ...long, intros: 3, stages: [{ s: 'standby', snd: 'wait' }] });
    await page.getByTestId('work-music').click();
    const box = page.getByTestId('music-panel');
    await expect(box.getByTestId('music-now')).toHaveText(trackOf(RECOMMENDED.standby[0])!.name);
    await expect(box.getByTestId('music-trouble')).toContainText('舞台還沒有聲音');
    if (width >= 1000) await expectNoScroll(page, box.getByTestId('music-play'), '音樂');
    await expectMobileLayoutOk(page);
    for (const b of await box.locator('button').all()) expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await shot(page, `music-${width}`, true);
    fake.say({ t: 'stages', v: [{ s: 'standby', snd: 'on', bgm: 'starlight' }, { s: 'standby', snd: 'on' }] });
    await expect(box.getByTestId('music-trouble')).toContainText('2 台舞台同時出聲');
    fake.say({ t: 'stages', v: [{ s: 'standby', snd: 'on', bgm: 'starlight' }] });
    await expect(box.getByTestId('music-trouble')).toHaveCount(0);
    await box.getByTestId('sfx-applause').click();
    await box.getByTestId('music-track').filter({ hasText: /^凱旋/ }).click();
    await expect(box.getByTestId('music-now')).toHaveText('凱旋');
    await box.getByTestId('music-play').click();
    await expect(box.getByTestId('music-play')).toContainText('播放');
    await expect.poll(() => fake.heard).toEqual(['sfx:applause', 'music', 'music']);
    // 換了場景就是那個場景的
    fake.say({ t: 'scene', s: 'draw' });
    await expect(box.getByTestId('music-now')).toHaveText(trackOf(RECOMMENDED.draw[0])!.name);
    fake.say({ t: 'scene', s: 'hold' });
    await expect(box.getByTestId('music-track').first()).toBeDisabled();
    await expectMobileLayoutOk(page);
  });
}

test('審查回歸：更新離線資料不會忘了音樂調成怎樣；離線時調的，重開後就算房間先回話，也照這台的送過去', async ({ page }) => {
  // 這台存的資料讀得比連線慢
  await page.addInitScript(() => {
    const real = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (...a: Parameters<IDBFactory['open']>) {
      const req = real.apply(this, a);
      Object.defineProperty(req, 'onsuccess', { set: (f: (e: Event) => void) => req.addEventListener('success', (e) => setTimeout(() => f.call(req, e), 1200)) });
      return req;
    };
  });
  const fake = await open(page);
  const kept = () => page.evaluate(async (id) => {
    const db = await new Promise<IDBDatabase>((ok) => { const r = indexedDB.open('fafa-live', 1); r.addEventListener('success', () => ok(r.result)); });
    const row = await new Promise<{ music?: { picks: object }; tunes?: string; savedAt: number }>((ok) => { const r = db.transaction('events').objectStore('events').get(id); r.onsuccess = () => ok(r.result as never); });
    db.close();
    return row;
  }, FAKE_EVENT);
  await openTab(page, 'gear');
  await expect(page.getByTestId('offline-saved')).toBeVisible();
  await page.getByTestId('work-music').click();
  const box = page.getByTestId('music-panel');
  await box.getByTestId('music-track').filter({ hasText: /^凱旋/ }).click();
  await expect.poll(async () => (await kept()).music?.picks).toEqual({ standby: 'triumph' });
  const before = (await kept()).savedAt;
  await openTab(page, 'gear');
  await page.getByRole('button', { name: '立即更新離線資料' }).click();
  await expect.poll(async () => (await kept()).savedAt).toBeGreaterThan(before);
  expect((await kept()).music?.picks).toEqual({ standby: 'triumph' });
  // 每一首、每個音效都存好了才算
  await expect.poll(async () => (await kept()).tunes, { timeout: 15_000 }).toBe(SOUND_SET);
  expect(await page.evaluate(async () => (await (await caches.open('fafa-live-music')).keys()).length)).toBe(TRACKS.length + SFX.length + Object.keys(CUES).length);

  await page.getByTestId('offline-enter').click();
  await page.getByText(/全部名單都算已到/).click();
  await page.getByTestId('offline-confirm').click();
  await expect(page.getByTestId('offline-area')).toBeAttached();
  fake.drop();
  await page.getByTestId('work-music').click();
  await expect(box.getByTestId('music-play')).toBeEnabled();
  await box.getByTestId('music-track').filter({ hasText: /^搶答/ }).click();
  await expect.poll(async () => (await kept()).music?.picks).toEqual({ standby: 'quickfire' });
  expect(fake.lastMusic()).toMatchObject({ picks: { standby: 'triumph' } });
  fake.back();
  await page.reload();
  await expect.poll(() => fake.lastMusic(), { timeout: 15_000 }).toMatchObject({ picks: { standby: 'quickfire' } });
  await page.getByTestId('work-music').click();
  await expect(box.getByTestId('music-now')).toHaveText('搶答');
});

test('審查回歸：房間還是舊版時，音樂按不動、也不送它看不懂的訊息', async ({ page }) => {
  const fake = await open(page, { oldRoom: true });
  await page.getByTestId('work-music').click();
  const box = page.getByTestId('music-panel');
  await expect(box.getByTestId('music-trouble')).toContainText('系統更新中');
  for (const id of ['music-play', 'sfx-applause', 'music-vol']) await expect(box.getByTestId(id)).toBeDisabled();
  expect(fake.heard).toEqual([]);
});

test('音樂：只能看的控台按不動，試聽還可以', async ({ page }) => {
  await open(page, { holder: 'other' });
  await page.getByTestId('work-music').click();
  const box = page.getByTestId('music-panel');
  for (const id of ['music-play', 'sfx-applause', 'music-vol']) await expect(box.getByTestId(id)).toBeDisabled();
  await expect(box.locator('.listen').first()).toBeEnabled();
});

for (const [width, height] of [[320, 700], [375, 812], [1366, 768]] as const) {
  test(`出場（${width} 寬）：控台當場加一位，只填名稱也行，馬上放得上大螢幕；沒存成時字還在；也能改（AC-ENT-02）`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const fake = await open(page, { intros: 2 });
    await page.getByTestId('work-intro').click();
    const box = page.getByTestId('intro-panel');
    await box.getByTestId('intro-add').click();
    const form = box.getByTestId('intro-form');
    await form.getByRole('button', { name: '貴賓', exact: true }).click();
    await form.getByLabel('名稱').fill('臨時嘉賓');
    await expectMobileLayoutOk(page);
    for (const b of await form.locator('.intro-kinds button').all()) expect((await b.boundingBox())!.height).toBeLessThan(60);
    await shot(page, `intro-add-${width}`, true);
    fake.room.introError = '這場活動已經結束，不能再改。';
    await form.getByRole('button', { name: '新增', exact: true }).click();
    await expect(form.getByRole('alert')).toHaveText('這場活動已經結束，不能再改。');
    await expect(form.getByLabel('名稱')).toHaveValue('臨時嘉賓');
    // 換分頁再回來，填到一半的還在
    await page.getByTestId('work-draw').click();
    await page.getByTestId('work-intro').click();
    fake.room.introError = '';
    await form.getByRole('button', { name: '新增', exact: true }).click();
    await expect(form).toHaveCount(0);
    await expect(box.locator('.scene-intro-name')).toHaveText(['王小明', '勁舞社', '臨時嘉賓']);
    await box.getByTestId('scene-intro').nth(2).click();
    await box.getByTestId('intro-next').click();
    await expect(page.getByTestId('console-scene')).toHaveText('臨時嘉賓');
    await expect(page.getByTestId('stage-mini')).toContainText('臨時嘉賓');
    // 大螢幕正放著也能改；照片縮好才送
    await box.getByRole('button', { name: '修改 臨時嘉賓' }).click();
    await form.getByLabel('職稱（選填）').fill('執行長');
    await form.getByLabel(/^照片/).setInputFiles({ name: '照片.png', mimeType: 'image/png', buffer: Buffer.from(makePng(600, 800, () => [230, 190, 90])) });
    await expect(form.getByAltText('選好的照片')).toBeVisible();
    await expectMobileLayoutOk(page);
    await shot(page, `intro-edit-${width}`, true);
    await form.getByRole('button', { name: '儲存' }).click();
    // 正在播的那一位：要再按一次才換（AC-ONE-09）
    await expect(page.getByTestId('air-old')).toBeVisible();
    await expect(page.getByTestId('stage-mini')).not.toContainText('執行長');
    await expectMobileLayoutOk(page);
    await page.getByTestId('air-update').click();
    await expect(page.getByTestId('stage-mini')).toContainText('執行長');
    expect(fake.introForms).toEqual([['kind', 'name', 'title', 'line'], ['kind', 'name', 'title', 'line'], ['kind', 'name', 'title', 'line', 'photo']]);
    expect(fake.heard).toEqual(['intro', 'intro']);
    await expectMobileLayoutOk(page);
    await shot(page, `intro-edited-${width}`, true);
  });
}

test('審查回歸：填的時候別人改過同一頁，沒動到的欄位照別人的；連按兩個「修改」只開第一個；存檔卡住會說；關掉後鍵盤回到原本那一顆', async ({ page }) => {
  await page.clock.install();
  const fake = await open(page, { intros: 3 });
  await page.getByTestId('work-intro').click();
  const box = page.getByTestId('intro-panel');
  // 表單第一次下載很慢
  let go!: () => void;
  const gate = new Promise<void>((r) => { go = r; });
  await page.route(/IntroForm\.tsx/, async (route) => { await gate; await route.continue(); });
  await box.getByRole('button', { name: '修改 林美華' }).click();
  await expect(box.getByRole('button', { name: '修改 王小明' })).toBeDisabled();
  go();
  const form = box.getByTestId('intro-form');
  await expect(form.getByLabel('名稱')).toHaveValue('林美華');
  await expect(form.getByRole('heading')).toBeFocused();
  fake.room.intros[2]!.title = '董事長';
  fake.say({ t: 'images' });
  await expect(box.getByTestId('scene-intro').nth(2)).toContainText('董事長');
  await form.getByLabel('名稱').fill('林美華女士');
  await form.getByRole('button', { name: '儲存' }).click();
  await expect(box.getByTestId('scene-intro').nth(2)).toHaveText('3林美華女士貴賓・董事長');
  await expect(box.getByRole('button', { name: '修改 林美華女士' })).toBeFocused();
  // 網路卡住：等 30 秒就說，字還在、可以再按
  await page.route(/\/intros$/, () => undefined);
  await box.getByTestId('intro-add').click();
  await form.getByLabel('名稱').fill('臨時嘉賓');
  await form.getByRole('button', { name: '新增', exact: true }).click();
  await expect(form.getByLabel('名稱')).toBeDisabled();
  await page.clock.fastForward(31_000);
  await expect(form.getByRole('alert')).toContainText('不確定有沒有存到');
  await expect(form.getByLabel('名稱')).toHaveValue('臨時嘉賓');
  await expect(form.getByRole('button', { name: '新增', exact: true })).toBeEnabled();
});

test('出場：只能看的控台也能新增，放不放由主控決定；斷線時說要連上網路，回來後照樣能加；滿 20 頁說得出怎麼辦', async ({ page, context }) => {
  const fake = await open(page, { holder: 'other', intros: 1 });
  await page.getByTestId('work-intro').click();
  const box = page.getByTestId('intro-panel');
  await box.getByTestId('intro-add').click();
  await box.getByLabel('名稱').fill('臨時嘉賓');
  await box.getByRole('button', { name: '新增', exact: true }).click();
  await expect(box.getByTestId('scene-intro')).toHaveCount(2);
  await expect(box.getByTestId('scene-intro').nth(1)).toBeDisabled();
  await expect(box.getByTestId('intro-add')).toBeEnabled();
  fake.drop();
  await expect(box.getByText('連上網路後才能新增或修改。')).toBeVisible();
  await expect(box.getByRole('button', { name: /^修改/ })).toHaveCount(0);
  fake.back();
  await expect(box.getByTestId('intro-add')).toBeVisible({ timeout: 20_000 });
  const full = await context.newPage();
  await open(full, { intros: 20 });
  await full.getByTestId('work-intro').click();
  await expect(full.getByTestId('intro-panel').getByText('已經 20 頁了。要加請先刪除一頁。')).toBeVisible();
});

test('出場：沒有出場頁時就在這裡新增；別人放上大螢幕時說得出是誰，操作區不跟著跑', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await open(page, { intros: 0 });
  await page.getByTestId('work-intro').click();
  await expect(page.getByTestId('intro-next')).toHaveText('還沒有出場頁');
  await expect(page.getByTestId('intro-add')).toBeEnabled();
  const next = await page.context().newPage();
  await next.setViewportSize({ width: 1366, height: 768 });
  const fake = await open(next, { intros: 3, images: 2 });
  await expect(next.getByTestId('scene-intro')).toHaveCount(3);
  await expect(next.getByTestId('intro-panel')).toBeHidden();
  await next.getByTestId('work-intro').click();
  await expect(next.getByTestId('cue-name')).toHaveText('王小明');
  await openTab(next, 'gear');
  fake.say({ t: 'scene', s: 'intro', i: fakeIntro(1) });
  await expect(next.getByTestId('console-scene')).toHaveText('勁舞社');
  await expect(next.getByTestId('stage-mini')).toContainText('開場熱舞');
  await expect(next.locator('.panel[data-testid="intro-panel"]')).toBeHidden();
  await next.getByTestId('work-intro').click();
  await expect(next.getByTestId('cue-name')).toHaveText('林美華');
  await shot(next, 'intro-few');
});

test('先預覽再播出：點清單只換左上的預覽，按「投放大螢幕」才上大螢幕，預覽自動換成下一項；連點兩下不會多播一項（AC-CON-13、16）', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const fake = await open(page, { intros: 3, images: 1 });
  const cue = page.getByTestId('stage-cue');
  const now = page.getByTestId('console-scene');
  const solid = page.locator('.cue button.primary, .air .next button.primary');
  // 抽獎：點別的獎、抽獎規則，大螢幕都不動
  await expect(page.getByTestId('cue-name')).toHaveText('三獎 氣炸鍋');
  await page.getByTestId('draw-prizes').getByRole('button', { name: /頭獎/ }).click();
  await expect(cue).toContainText('頭獎 旅遊券');
  await page.getByTestId('cue-rules').click();
  await expect(cue).toContainText('得獎名單由系統隨機抽出。');
  await page.getByTestId('draw-prizes').getByRole('button', { name: /二獎/ }).click();
  // 出場、報到：換環節也只換預覽
  await openTab(page, 'intro');
  await page.getByTestId('scene-intro').nth(1).click();
  await expect(cue).toContainText('勁舞社');
  await openTab(page, 'checkin');
  await expect(page.getByTestId('cue-name')).toHaveText('歡迎牆');
  expect(fake.heard).toEqual([]);
  await expect(now).toHaveText('待機');
  await expect(solid).toHaveCount(1);
  // 播出：連點兩下只播一項，預覽換成下一位
  await openTab(page, 'intro');
  await page.getByTestId('intro-next').dblclick();
  await expect(now).toHaveText('勁舞社');
  await expect(page.getByTestId('cue-name')).toHaveText('林美華');
  await page.waitForTimeout(300);
  expect(fake.heard).toEqual(['intro']);
  // 回到抽獎：剛才挑的二獎還在預覽；播出後右邊是唯一一顆實心大按鈕，預覽自動換成下一個獎
  await openTab(page, 'draw');
  await expect(page.getByTestId('cue-name')).toHaveText('二獎 雙人來回機票');
  await page.getByTestId('draw-next').click();
  await expect(page.locator('.air').getByRole('button', { name: '開始抽獎' })).toBeVisible();
  await expect(solid).toHaveCount(1);
  await expect(page.getByTestId('cue-name')).not.toHaveText('二獎 雙人來回機票');
  // 播到一半去準備別的：右邊的按鈕不會不見
  await openTab(page, 'quiz');
  await expect(page.locator('.air').getByRole('button', { name: '開始抽獎' })).toBeEnabled();
  await expect(solid).toHaveCount(1);
});

test('網路慢時連點「投放大螢幕」：預覽換成下一個獎之後要再等一下才能按，不會把下一個獎也播出去（回歸）', async ({ page }) => {
  await open(page);
  let sent = 0;
  // 比防連點的時間還久才回來
  await page.route('**/draw/select', async (r) => { sent += 1; await new Promise((ok) => setTimeout(ok, 1600)); await r.fallback(); });
  await page.getByTestId('draw-next').click();
  await expect(page.getByTestId('cue-name')).toHaveText('二獎 雙人來回機票');
  await expect(page.getByTestId('draw-next')).toBeDisabled();
  await page.getByTestId('draw-next').click({ force: true, noWaitAfter: true, timeout: 500 }).catch(() => undefined);
  await expect(page.locator('.air').getByRole('button', { name: '開始抽獎' })).toBeVisible();
  expect(sent).toBe(1);
  await expect(page.getByTestId('draw-next')).toBeEnabled();
});

test('審查回歸：兩個獎名稱一樣，網路慢時連點也不會把下一個獎播出去', async ({ page }) => {
  await open(page, { prizes: ['現金', '現金', '現金'] });
  let sent = 0;
  await page.route('**/draw/select', async (r) => { sent += 1; await new Promise((ok) => setTimeout(ok, 1600)); await r.fallback(); });
  await page.getByTestId('draw-next').click();
  await expect(page.locator('.air').getByRole('button', { name: '開始抽獎' })).toBeVisible();
  // 回來的那一刻，預覽已經是下一個「現金」：還要鎖一下
  await expect(page.getByTestId('draw-next')).toBeDisabled();
  await page.waitForTimeout(400);
  await expect(page.getByTestId('draw-next')).toBeDisabled();
  expect(sent).toBe(1);
  await expect(page.getByTestId('draw-next')).toBeEnabled();
});

test('審查回歸：自己挑的獎被別台抽完，不會默默換成別的獎，要重新選', async ({ page }) => {
  await open(page);
  const row = page.getByTestId('draw-prizes').getByRole('button', { name: /頭獎/ });
  await row.click();
  await expect(page.getByTestId('cue-name')).toHaveText('頭獎 旅遊券');
  await page.route('**/draw/board', (r) => r.fulfill({ json: { epoch: 1, status: 'checkin', pending: null, prizes: ['三獎', '二獎', '頭獎'].map((name, i) => ({
    id: `p${i}`, name, kind: 'normal', animation: 'slot', image: null, provider: null, quantity: 1, perDraw: 1, left: i === 2 ? 0 : 1, vacant: 0, rounds: 0, next: 1, version: 1 })) } }));
  await page.getByTestId('draw-reload').click();
  await expect(page.getByTestId('draw-next')).toHaveText('選的獎沒有名額了，請重新選');
  await expect(page.getByTestId('draw-next')).toBeDisabled();
  await page.getByTestId('draw-prizes').getByRole('button', { name: /二獎/ }).click();
  await expect(page.getByTestId('draw-next')).toBeEnabled();
});

test('審查回歸：挑好的出場沒播成功時，再按一次還是同一位', async ({ page }) => {
  const fake = await open(page, { intros: 4 });
  await openTab(page, 'intro');
  await page.getByTestId('scene-intro').nth(2).click();
  await expect(page.getByTestId('cue-name')).toHaveText('林美華');
  fake.room.refuse = 'intro';
  await page.getByTestId('intro-next').click();
  await expect(page.getByTestId('intro-next')).toBeDisabled();
  await expect(page.getByTestId('intro-next')).toBeEnabled();
  await expect(page.getByTestId('cue-name')).toHaveText('林美華');
  fake.room.refuse = undefined;
  await page.getByTestId('intro-next').click();
  await expect(page.getByTestId('console-scene')).toHaveText('林美華');
  await expect(page.getByTestId('cue-name')).toHaveText('王小明 4');
});

for (const width of [1366, 375, 320]) test(`審查回歸（${width} 寬）：問答進行中插播抽獎，右邊有「換回問答」；轉動中不能換`, async ({ page }) => {
  await page.setViewportSize({ width, height: 768 });
  await open(page);
  await openTab(page, 'quiz');
  await page.getByTestId('quiz-start').click();
  await expect(page.getByTestId('quiz-main')).toBeVisible();
  await openTab(page, 'draw');
  await page.getByTestId('draw-next').click();
  const back = page.getByTestId('air-quiz-back');
  await expect(back).toBeEnabled();
  await expect(page.getByTestId('quiz-main')).toHaveCount(0);
  await expectMobileLayoutOk(page);
  await shot(page, `quiz-back-${width}`);
  const big = page.locator('.air .next button.primary');
  await expect(big).toHaveText('開始抽獎');
  await big.click();
  await expect(big).toHaveText('確定開始');
  await big.click();
  await expect(big).toHaveText('揭曉');
  await expect(back).toHaveCount(0);
  await big.click();
  await back.click();
  await expect(page.getByTestId('console-scene')).toHaveText('問答');
  await expect(page.getByTestId('quiz-main')).toBeEnabled();
});

test('審查回歸：正在切換離線、回到線上時，播出和抽獎都先鎖著；救場照樣能按', async ({ page }) => {
  await open(page);
  await page.getByTestId('draw-next').click();
  const start = page.locator('.air').getByRole('button', { name: '開始抽獎' });
  await expect(start).toBeEnabled();
  await openTab(page, 'gear');
  await expect(page.getByTestId('offline-saved')).toBeVisible();
  let release = () => {};
  let held = new Promise<void>((r) => { release = r; });
  await page.route('**/offline/set', async (r) => { await held; await r.fallback(); });
  await page.getByTestId('offline-enter').click();
  await page.getByText(/全部名單都算已到/).click();
  await page.getByTestId('offline-confirm').click();
  await expect(start).toBeDisabled();
  await expect(page.getByRole('button', { name: '全黑' })).toBeDisabled();
  await expect(page.getByTestId('scene-rescue')).toBeEnabled();
  release();
  await expect(page.getByTestId('offline-area')).toBeAttached();
  await expect(page.getByRole('button', { name: '全黑' })).toBeEnabled();
  await openTab(page, 'draw');
  await expect(page.getByTestId('draw-next')).toBeEnabled();
  held = new Promise<void>((r) => { release = r; });
  await openTab(page, 'gear');
  await page.getByTestId('offline-leave').click();
  const sure = page.getByTestId('offline-leave-confirm');
  if (await sure.count()) await sure.click();
  await openTab(page, 'draw');
  await expect(page.getByTestId('draw-next')).toBeDisabled();
  release();
  await expect(page.getByTestId('offline-area')).toHaveCount(0);
});

test('審查回歸：只用鍵盤、手機寬度播出後，下一步的按鈕會捲進畫面', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 700 });
  await open(page);
  await expect(page.getByTestId('draw-next')).toBeEnabled();
  await expect(page.getByTestId('draw-prizes')).toBeVisible();
  await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
  await page.getByTestId('draw-next').evaluate((b: HTMLElement) => b.focus({ preventScroll: true }));
  await page.keyboard.press('Enter');
  const start = page.locator('.air').getByRole('button', { name: '開始抽獎' });
  await expect(start).toBeFocused();
  await expect(start).toBeInViewport({ ratio: 1 });
});

test('臨時換畫面馬上播出、操作區不跟著跑；回上一個；抽到一半換走時說得出來，一鍵換回（AC-CON-14）', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const fake = await open(page, { images: 2 });
  await page.route('**/stage-*', (route) => route.fulfill({ contentType: 'image/png', body: Buffer.from(makePng(16, 9, () => [30, 120, 200])) }));
  const now = page.getByTestId('console-scene');
  await expect(page.getByTestId('scene-back')).toBeDisabled();
  await page.getByTestId('draw-next').click();
  await expect(now).toHaveText('抽獎');
  await openTab(page, 'checkin');
  await page.getByRole('button', { name: '全黑' }).click();
  await expect(now).toHaveText('全黑');
  await expect(page.getByTestId('board-total')).toBeVisible();
  await expect(page.getByTestId('air-back-note')).toContainText('大螢幕現在放的是「全黑」');
  await shot(page, 'c-checkin');
  await page.getByTestId('air-back').click();
  await expect(now).toHaveText('抽獎');
  await expect(page.getByTestId('air-back-note')).toHaveCount(0);
  await openImages(page);
  await page.getByTestId('scene-image').nth(1).click();
  await expect(now).toHaveText('贊助商感謝頁 2');
  await expect(page.getByTestId('stage-live').getByTestId('stage-scene')).toHaveAttribute('data-view', 'image');
  await page.getByTestId('scene-back').click();
  await expect(now).toHaveText('抽獎');
  await page.getByTestId('scene-back').click();
  await expect(now).toHaveText('贊助商感謝頁 2');
  expect(fake.heard).toEqual(['blackout', 'draw', 'image', 'draw', 'image']);
  await openTab(page, 'gear');
  await expect(page.getByTestId('offline-card')).toBeVisible();
  await shot(page, 'c-gear');
});

test('狀態燈：平常一句話，點開才看得到細節；斷線時換字（AC-CON-04）', async ({ page }) => {
  const fake = await open(page, { stages: [{ s: 'standby' }] });
  const lamp = page.getByTestId('console-lamp');
  await expect(lamp).toHaveAttribute('data-k', /ok|wait/);
  await expect(page.getByTestId('console-status')).toBeHidden();
  await lamp.locator('summary').click();
  await expect(page.getByTestId('console-status')).toBeVisible();
  fake.drop();
  await expect(lamp.locator('summary')).toHaveText('重新連線中');
  await expect(lamp).toHaveAttribute('data-k', 'warn');
});

for (const width of [320, 375, 1366] as const) test(`線上走流程回歸（${width} 寬）：瀏覽器擋掉舞台視窗時說得出怎麼辦，放行後再按就收掉`, async ({ page }) => {
  await page.setViewportSize({ width, height: 768 });
  await page.addInitScript(() => { const real = window.open.bind(window); const w = window as unknown as { letOpen?: boolean }; window.open = (...a) => (w.letOpen ? real(...a) : null); });
  await open(page);
  await seePane(page, 'air');
  await page.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click();
  const note = page.getByRole('alert').filter({ hasText: '瀏覽器擋住了舞台視窗' });
  await expect(note).toBeVisible();
  await expectMobileLayoutOk(page);
  await shot(page, `blocked-${width}`);
  await page.evaluate(() => { (window as unknown as { letOpen?: boolean }).letOpen = true; });
  const [stage] = await Promise.all([page.waitForEvent('popup'), page.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await expect(note).toHaveCount(0);
  await stage.close();
});

for (const width of [320, 375]) {
  test(`${width} 寬：每個面板都沒有東西跑出畫面`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 });
    await open(page, long);
    const big = page.getByTestId('draw-panel').locator('.next button.primary');
    await expectMobileLayoutOk(page);
    await shot(page, `m${width}-1`, true);
    for (let i = 0; i < 4; i++) { await big.click(); await expect(big).toBeEnabled(); await expectMobileLayoutOk(page); }
    await expect(page.getByTestId('draw-result')).toBeVisible();
    await shot(page, `m${width}-2`, true);
    for (const t of ['quiz', 'intro', 'checkin', 'gear'] as const) {
      await openTab(page, t);
      await expectMobileLayoutOk(page);
      await shot(page, `m${width}-${t}`, true);
    }
  });
}

test('四種主題：每個面板的字都看得清楚；縮圖裡抽一位時跳動的燈也在畫面裡', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  for (const theme of ['roundtable', 'newspaper', 'broadcast', 'ticket']) {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await open(page, { theme, prizes: theme === 'roundtable' ? [] : undefined });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    for (const tab of ['draw', 'quiz', 'checkin'] as const) {
      await openTab(page, tab);
      const worst = await worstTextContrast(page.locator('main'));
      expect(worst.ratio, `${theme} ${tab}：${JSON.stringify(worst)}`).toBeGreaterThanOrEqual(4.5);
    }
    await openTab(page, 'draw');
    await shot(page, `t-${theme}`);
  }
});

test('375 寬抽一位：轉動時跳動的燈不會跑出畫面', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 700 });
  await open(page);
  await runRound(page, 2);
  await expect(page.getByTestId('draw-spinning')).toBeVisible();
  for (let i = 0; i < 8; i++) { await expectMobileLayoutOk(page); await page.waitForTimeout(200); }
});

test('審查回歸：揭曉成功但舞台沒收到時，縮圖和舞台一樣還在轉，不會先顯示得獎者', async ({ page }) => {
  await open(page, { stageLost: true });
  await runRound(page, 3);
  await expect(page.getByTestId('draw-panel').getByTestId('draw-winners')).toBeVisible();
  await expect(page.getByTestId('draw-panel').getByRole('alert')).toContainText('舞台沒有收到');
  await expect(page.getByTestId('stage-mini-draw')).toContainText('還沒揭曉');
  await expect(page.getByTestId('stage-live').getByTestId('draw-winner')).toHaveCount(0);
});

test('審查回歸：伺服器說沒有權限後，縮圖也收起來，不留得獎者', async ({ page }) => {
  await open(page);
  await runRound(page, 3);
  await expect(page.getByTestId('stage-live').getByTestId('draw-winner').first()).toBeAttached();
  await page.route('**/draw/board', (route) => route.fulfill({ status: 403, json: { error: '你已經不是這家公司的成員。' } }));
  await page.getByTestId('draw-reload').click();
  await expect(page.getByTestId('draw-panel').getByRole('alert')).toContainText('不是這家公司的成員');
  // 別的操作也一起鎖上，狀態燈說得出來（審查回歸）
  await expect(page.getByRole('button', { name: '全黑' })).toBeDisabled();
  await expect(page.getByTestId('scene-rescue')).toBeDisabled();
  await expect(page.getByTestId('console-lamp').locator('summary')).toHaveText('沒有操作權限');
  await expect(page.getByTestId('stage-live')).toHaveCount(0);
});

test('審查回歸：換到還沒載好的圖片時，縮圖先留著上一個畫面，載好才換', async ({ page }) => {
  await open(page, { images: 1 });
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  await page.route(`**/stage-${fakeRef(0)}`, async (route) => { await held; await route.fulfill({ contentType: 'image/png', body: Buffer.from(makePng(16, 9, () => [30, 120, 200])) }); });
  const frame = page.getByTestId('stage-live').getByTestId('stage-scene');
  await putScene(page, '抽獎規則');
  await expect(frame).toHaveAttribute('data-view', 'rules');
  await openImages(page);
  await page.getByTestId('scene-image').click();
  await expect(page.getByTestId('console-scene')).toHaveText('贊助商感謝頁 1');
  await expect(frame).toHaveAttribute('data-view', 'rules');
  // 還沒載好就換走：「回上一個」不會回到觀眾沒看過的圖片（審查回歸）
  await page.getByRole('button', { name: '全黑' }).click();
  await expect(page.getByTestId('console-scene')).toHaveText('全黑');
  await page.getByTestId('scene-back').click();
  await expect(page.getByTestId('console-scene')).toHaveText('抽獎規則');
  await page.getByTestId('scene-image').click();
  release();
  await expect(frame).toHaveAttribute('data-view', 'image');
});

for (const width of [1366, 375, 320]) {
  test(`審查回歸（${width} 寬）：切換離線時操作區不重來；離線抽完一輪，上方就提醒備份`, async ({ page }) => {
    await page.setViewportSize({ width, height: 768 });
    const fake = await open(page);
    await openTab(page, 'gear');
    await expect(page.getByTestId('offline-saved')).toBeVisible();
    for (const id of ['stage-mini', 'board', 'offline-card']) await page.getByTestId(id).evaluate((el) => { (el as HTMLElement & { kept?: boolean }).kept = true; });
    await page.getByTestId('offline-enter').click();
    await page.getByText(/全部名單都算已到/).click();
    await page.getByTestId('offline-confirm').click();
    await expect(page.getByTestId('offline-area')).toBeAttached();
    for (const id of ['stage-mini', 'board', 'offline-card']) expect(await page.getByTestId(id).evaluate((el) => (el as HTMLElement & { kept?: boolean }).kept), id).toBe(true);
    await expectMobileLayoutOk(page);
    // 離線時有 6 個分頁：每個都還是一行字
    for (const h of await page.locator('.work-tabs button').evaluateAll((all) => all.map((b) => { const r = document.createRange(); r.selectNodeContents(b); return r.getBoundingClientRect().height; }))) expect(h).toBeLessThan(32);
    await shot(page, `off${width}-gear`, true);
    await page.getByTestId('work-draw').click();
    const panel = page.getByTestId('draw-panel');
    const big = panel.locator('.next button.primary');
    await expect(big).toBeEnabled();
    await shot(page, `off${width}-draw`, true);
    await big.click();
    await expect(big).toContainText('開始抽');
    // 大螢幕自己換到抽獎，不用另外按
    await expect(page.getByTestId('stage-mini-draw')).toContainText('準備抽');
    // 網路還連著時，換憑證會讓房間再打一次招呼：這台準備好的這一輪不能被清掉
    fake.welcome();
    await page.waitForTimeout(300);
    for (const label of ['開始抽', '確定開始', '揭曉']) { await expect(big).toContainText(label); await expect(big).toBeEnabled(); await big.click(); }
    await expect(panel.getByTestId('draw-winners')).toBeVisible();
    await expect(page.getByTestId('stage-live').getByTestId('draw-winner')).toHaveCount(1);
    const go = page.getByTestId('offline-backup-go');
    await expect(go).toBeInViewport();
    await expectMobileLayoutOk(page);
    await shot(page, `off${width}-revealed`, true);
    // 手機停在別塊時按也要打開
    for (const pane of ['flow', 'air'] as const) {
      await seePane(page, pane);
      await go.click();
      await expect(page.getByTestId('offline-backup-save')).toBeFocused();
    }
    await expect(page.getByTestId('offline-backup-save')).toBeInViewport();
  });
}

test('審查回歸：斷線又還沒切離線時，縮圖標明是斷線前的畫面', async ({ page }) => {
  const fake = await open(page);
  await expect(page.getByTestId('air')).toContainText('播出中');
  fake.drop();
  await expect(page.getByTestId('air')).toContainText('斷線前');
  await expect(page.getByTestId('stage-mini')).toHaveAttribute('data-stale', 'true');
});

test('審查回歸：離線自動揭曉只換大螢幕，不把操作者正在用的操作區換掉', async ({ page }) => {
  await open(page, { autoReveal: 4 });
  await openTab(page, 'gear');
  await expect(page.getByTestId('offline-saved')).toBeVisible();
  await page.getByTestId('offline-enter').click();
  await page.getByText(/全部名單都算已到/).click();
  await page.getByTestId('offline-confirm').click();
  await page.getByTestId('work-draw').click();
  const big = page.getByTestId('draw-panel').locator('.next button.primary');
  await big.click();
  for (const label of ['開始抽', '確定開始']) { await expect(big).toContainText(label); await expect(big).toBeEnabled(); await big.click(); }
  await putScene(page, '歡迎牆');
  await page.getByTestId('air-ask-go').click();
  await expect(page.getByTestId('console-scene')).toHaveText('歡迎牆');
  await expect(page.getByTestId('board')).toBeVisible();
  await expect(page.getByTestId('console-scene')).toHaveText('抽獎', { timeout: 15_000 });
  await expect(page.getByTestId('board')).toBeVisible();
});

for (const width of [320, 375, 768, 1366] as const) {
  test(`打開控台時畫面不會跳來跳去（${width} 寬）：狀態一個一個出來，不把按鈕往下推`, async ({ page }) => {
    await page.setViewportSize({ width, height: 768 });
    await page.addInitScript(() => {
      const w = window as unknown as { moved: { by: number; what: string }[] };
      w.moved = [];
      new PerformanceObserver((list) => {
        for (const e of list.getEntries() as unknown as { value: number; hadRecentInput: boolean; sources: { node: Element | null }[] }[]) {
          if (!e.hadRecentInput) w.moved.push({ by: e.value, what: e.sources.map((s) => (s.node as HTMLElement | null)?.className ?? s.node?.nodeName ?? '').join('、') });
        }
      }).observe({ type: 'layout-shift', buffered: true });
    });
    await fakeConsole(page);
    await page.goto(`${base}/live/console/${FAKE_EVENT}`);
    await expect(page.getByTestId('console-ready')).toHaveCount(1);
    await expect(page.locator('.con-event')).toBeVisible();
    await expect(page.getByTestId('draw-next')).toBeVisible();
    await page.waitForTimeout(500);
    const moved = await page.evaluate(() => (window as unknown as { moved: { by: number; what: string }[] }).moved);
    expect(moved.reduce((n, m) => n + m.by, 0), JSON.stringify(moved)).toBeLessThanOrEqual(0.1);
  });
}

test('審查回歸：矮手機上捲到確認框的最後一顆按鈕，整顆都在畫面裡', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 480 });
  await fakeConsole(page, { prizes: ['頭獎'] });
  await page.goto(`${base}/live/console/${FAKE_EVENT}`);
  await page.waitForTimeout(1500);
  await openTab(page, 'gear');
  await page.getByTestId('offline-enter').click();
  const b = page.getByRole('alertdialog', { name: '確認切換離線' }).getByRole('button').last();
  await b.scrollIntoViewIfNeeded();
  await expect(b).toBeInViewport({ ratio: 1 });
});
