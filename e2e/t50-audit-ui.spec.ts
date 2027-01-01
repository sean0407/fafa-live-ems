import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { createServer, type ViteDevServer } from 'vite';
import { fakeAdmin, serveAdmin, type FakeAdminOptions } from './fake-admin';
import { FAKE_EVENT, fakeConsole, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk, openAdmin, openTab, openImages, seePane } from './helpers';
import { measure } from './stage-measure';

// 全面體檢（畫面與易用性）找到的問題各一條檢查：修之前會失敗，修好後守著不再發生。
// 不用後端（樣張頁、假的伺服器）。設 SHOTS=<資料夾> 會存截圖，存完要逐張看過。

const SHOTS = process.env.SHOTS;
const servers: ViteDevServer[] = [];
let stage = '', live = '', admin = '';
test.beforeAll(async () => {
  const gallery = await createServer({
    configFile: false, root: resolve('apps/live'), publicDir: resolve('apps/api/public'), plugins: [react()], logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, strictPort: false },
  });
  await gallery.listen();
  const address = gallery.httpServer!.address();
  if (!address || typeof address === 'string') throw new Error('樣張頁的伺服器沒有開起來');
  stage = `http://127.0.0.1:${address.port}/gallery/index.html`;
  const c = await serveConsole(), a = await serveAdmin();
  live = c.base; admin = a.base;
  servers.push(gallery, c.server, a.server);
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});
test.afterAll(async () => { await Promise.all(servers.map((s) => s.close())); });

const shot = async (page: Page, name: string, fullPage = false) => { if (SHOTS) { await page.waitForTimeout(400); await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage }); } };
const SIZES = [{ width: 1920, height: 1080 }, { width: 1280, height: 720 }] as const;
async function openStage(page: Page, theme: string, state: string) {
  await page.goto(`${stage}?${new URLSearchParams({ theme, state })}`);
  await expect(page.locator('.stage-frame').first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; }' });
  // 字型到了之後格子寬度可能會變，名字會重算一次：等它算完
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 50)))));
}
/** 每一位得獎者：名字有沒有被截掉、部門看得到幾個字（0 是整個沒放） */
const winners = (page: Page) => page.locator('[data-testid="draw-winner"], [data-testid="board-winner"]').evaluateAll((all) => all.map((li) => {
  const name = li.querySelector('span')!;
  // 量每一行字的位置（scrollHeight 會把字型的上下留白算進去，短名字也會被當成截掉）
  const range = document.createRange();
  range.selectNodeContents(name);
  const box0 = name.getBoundingClientRect();
  const cut = [...range.getClientRects()].some((r) => r.right > box0.right + 1.5 || (r.top + r.bottom) / 2 > box0.bottom);
  const dept = li.querySelector('small:not(.reel-no)');
  const box = dept?.closest('.reel-dept');
  const hidden = !dept || dept.textContent === '已作廢' || (!!box && dept.getBoundingClientRect().top >= box.getBoundingClientRect().bottom - 1);
  const size = dept ? parseFloat(getComputedStyle(dept).fontSize) : 1;
  // 開頭（span 自己的字）至少佔畫面高度多少、放了哪些字；後段在 .name-rest
  const rest = li.querySelector('.name-rest');
  const frame = li.closest('.stage-frame')!.getBoundingClientRect().height;
  const head = rest ? name.textContent!.slice(0, -rest.textContent!.length) : name.textContent!;
  const main = parseFloat(getComputedStyle(name).fontSize) / frame;
  const cutRest = !!rest && rest.scrollWidth > rest.clientWidth + 1;
  // 末三碼、「已作廢」不能疊到名字
  const small = li.querySelector('small.reel-no') ?? (li.getAttribute('data-voided') ? li.querySelector('small') : null);
  const mark = small && document.createRange();
  if (mark) mark.selectNodeContents(small!);
  const m = mark?.getBoundingClientRect();
  const over = !!m && [...range.getClientRects()].some((r) => { const h = r.height * 0.2; return r.right > m.left + 1 && r.left < m.right - 1 && r.bottom - h > m.top + m.height * 0.2 && r.top + h < m.bottom - m.height * 0.2; });
  return { text: name.textContent!, cut: cut || cutRest, head, main, over, dept: hidden ? 0 : Math.floor(dept.clientWidth / size + 0.05), full: hidden || dept.scrollWidth <= dept.clientWidth + 1 };
}));

for (const theme of ['roundtable', 'newspaper', 'broadcast', 'ticket']) {
  test(`ui-01、02 舞台・${theme}：一次 20、25、50 位和得獎者總覽，長名字看得出是誰；部門不會只剩一兩個字`, async ({ page }) => {
    test.setTimeout(180_000);
    for (const size of SIZES) {
      await page.setViewportSize(size);
      for (const state of ['x-5', 'x-10', 'x-20', 'x-50', 'long-10', 'long-20', 'long-20-no', 'long-25', 'long-50', 'winners-long', 'winners-x-20', 'draw-50']) {
        const where = `${theme} ${state} ${size.width}`;
        await openStage(page, theme, state);
        const all = await winners(page);
        expect(all.length, where).toBe(state.startsWith('winners') ? 20 : Number(state.split('-')[1]));
        // 每一位的開頭字高都有 4%（AC-DRW-04）；開頭至少是六個中文字、或整個第一個英文字，超過才接小字
        expect.soft(all.filter((w) => w.main < 0.04).map((w) => `${w.text} ${(w.main * 100).toFixed(1)}%`), `${where}：開頭太小`).toEqual([]);
        expect.soft(all.filter((w) => w.head !== w.text && !(/^[A-Za-z]/.test(w.text) ? w.head.length >= w.text.split(' ')[0]!.length : [...w.head].length >= 6)).map((w) => w.head), `${where}：開頭不完整`).toEqual([]);
        expect.soft(all.filter((w) => w.over).map((w) => w.text), `${where}：末三碼或「已作廢」疊到名字`).toEqual([]);
        expect.soft(all.filter((w) => w.cut).map((w) => w.text), `${where}：名字被截掉`).toEqual([]);
        expect.soft(all.filter((w) => w.dept > 0 && w.dept < 5 && !w.full).map((w) => `${w.text} 部門只剩 ${w.dept} 字`), where).toEqual([]);
        const m = await measure(page);
        expect.soft([...m.out, ...m.clipped, ...m.squeezed, ...m.outside], `${where}：跑出去、被切到或疊到`).toEqual([]);
        // 獎項名稱（35 個字）也看得完（x-：又有照片、加碼重抽、頁數，字數又到上限的，可以截掉）
        if (!state.startsWith('x-')) expect.soft(await page.locator('.draw-prize').evaluate((el) => {
          const range = document.createRange();
          range.selectNodeContents(el);
          const box = el.getBoundingClientRect();
          return [...range.getClientRects()].some((r) => r.right > box.right + 1.5 || (r.top + r.bottom) / 2 > box.bottom);
        }), `${where}：獎項名稱被截掉`).toBe(false);
        await shot(page, `stage-${theme}-${state}-${size.width}`);
      }
    }
  });
}

test('ui-21 頒獎台與排行榜：三位、並列、很多人，長名字都看得完，圓盤裡的字不碰到邊；遮名的五個字完整', async ({ page }) => {
  test.setTimeout(120_000);
  for (const size of SIZES) {
    await page.setViewportSize(size);
    for (const theme of ['roundtable', 'newspaper', 'broadcast', 'ticket']) for (const state of ['quiz-podium-mask', 'quiz-podium-long', 'quiz-podium-long-tie', 'quiz-podium-long-5', 'quiz-podium-long-12', 'quiz-board-long']) {
      const where = `${theme} ${state} ${size.width}`;
      await openStage(page, theme, state);
      const names = await page.locator('.quiz-name').evaluateAll((all) => all.map((el) => {
        const box = el.getBoundingClientRect(), li = el.closest('li')!, plate = li.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(el);
        const rects = [...range.getClientRects()];
        const round = getComputedStyle(li).borderRadius === '50%';
        const [cx, cy, r] = [(plate.left + plate.right) / 2, (plate.top + plate.bottom) / 2, plate.width / 2];
        // 每一行字的四個角都在圓盤裡（上下用字的高度，不含行距）
        const off = round && rects.some((x) => [x.left, x.right].some((px) => [x.top + x.height * 0.2, x.bottom - x.height * 0.2].some((py) => Math.hypot(px - cx, py - cy) > r)));
        return { text: el.textContent!, cut: rects.some((x) => x.right > box.right + 1.5 || (x.top + x.bottom) / 2 > box.bottom), off, main: parseFloat(getComputedStyle(el.querySelector('span')!).fontSize) / el.closest('.stage-frame')!.getBoundingClientRect().height };
      }));
      expect(names.length, where).toBeGreaterThanOrEqual(3);
      expect.soft(names.filter((n) => n.cut).map((n) => n.text), `${where}：名字被截掉`).toEqual([]);
      expect.soft(names.filter((n) => n.main < 0.04).map((n) => `${n.text} ${(n.main * 100).toFixed(1)}%`), `${where}：名字的開頭太小`).toEqual([]);
      expect.soft(names.filter((n) => n.off).map((n) => n.text), `${where}：字碰到圓盤的邊`).toEqual([]);
      // 剛好 20 個字的是被切過的：看得出後面還有
      if (state === 'quiz-podium-long') expect.soft(names.filter((n) => [...n.text].length >= 20).every((n) => n.text.endsWith('…')), `${where}：切掉的有「…」`).toBe(true);
      const m = await measure(page);
      expect.soft([...m.out, ...m.clipped, ...m.squeezed, ...m.outside], `${where}：跑出去、被切到或疊到`).toEqual([]);
      await shot(page, `stage-${theme}-${state}-${size.width}`);
    }
  }
});

test('ui-05 舞台問答：選項裡 g、p、y 的下緣沒有被切掉', async ({ page }) => {
  for (const size of SIZES) {
    await page.setViewportSize(size);
    for (const theme of ['roundtable', 'newspaper', 'broadcast', 'ticket']) for (const state of ['quiz-open', 'quiz-open-mid', 'quiz-reveal-long']) {
      await openStage(page, theme, state);
      const over = await page.locator('.quiz-opt .qopt-text').evaluateAll((els) => els.map((el) => {
        const s = getComputedStyle(el);
        const c = document.createElement('canvas').getContext('2d')!;
        c.font = `${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
        const m = c.measureText('gpy');
        // 最後一行的基線＝行框中線往下：字型的上下範圍在行高裡置中
        const lh = parseFloat(s.lineHeight);
        const baseline = (lh - (m.fontBoundingBoxAscent + m.fontBoundingBoxDescent)) / 2 + m.fontBoundingBoxAscent;
        const room = lh - baseline + parseFloat(s.paddingBottom);
        return Math.round((m.actualBoundingBoxDescent - room) * 10) / 10;
      }));
      expect.soft(Math.max(...over), `${theme} ${state} ${size.width}：下緣被切掉的像素`).toBeLessThanOrEqual(0.5);
    }
    await openStage(page, 'roundtable', 'quiz-open-mid');
    await shot(page, `stage-quiz-${size.width}`);
  }
});

async function openConsole(page: Page, o: FakeOptions = {}) {
  await fakeConsole(page, o);
  await page.goto(`${live}/live/console/${FAKE_EVENT}`);
  await expect(page.getByTestId('console-status')).toHaveText('已連線');
}

test('ui-12、16 控台：放 10 張全螢幕圖片，筆電整頁不用捲；手機的圖片區自己捲，不把抽獎推到很下面', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await openConsole(page, { images: 10 });
  await expect(page.getByTestId('scene-image')).toHaveCount(10);
  await openImages(page);
  const m = await page.evaluate(() => ({ h: innerHeight, scroll: document.documentElement.scrollHeight }));
  expect(m.scroll, '整頁不用捲').toBeLessThanOrEqual(m.h);
  await shot(page, 'console-images-1366');
  // 最後一張捲得到、按得到
  await page.getByTestId('scene-image').last().click();
  await expect(page.getByTestId('scene-image').last()).toHaveAttribute('aria-pressed', 'true');
  for (const width of [320, 375, 390]) {
    await page.setViewportSize({ width, height: 812 });
    await seePane(page, 'air');
    expect((await page.locator('.scene-images').boundingBox())!.height, `${width}`).toBeLessThanOrEqual(150);
    await expectMobileLayoutOk(page);
    await page.evaluate(() => scrollTo(0, 0));
    await shot(page, `console-images-${width}`);
  }
});

test('ui-13 控台：只用鍵盤抽完一輪，焦點一路接到下一顆大按鈕；連按兩下不會多走一步，滑鼠操作不搶焦點', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await openConsole(page);
  const panel = page.getByTestId('draw-panel');
  const big = panel.locator('.next button.primary');
  await expect(big).toBeEnabled();
  await big.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('draw-ready')).toBeVisible();
  await expect(big).toBeFocused();
  // 很快地連按兩下：第二下不會按到「確定開始」
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('draw-confirm')).toBeVisible();
  await expect(big).toHaveText('確定開始');
  await expect(big).toBeFocused();
  await expect(page.getByTestId('draw-confirm')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(big).toHaveText('揭曉');
  await expect(big).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('draw-result')).toBeVisible();
  await expect(big).toBeFocused();
  // 下一個獎抽到一半
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('draw-ready')).toBeVisible();
  await expect(big).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(big).toHaveText('確定開始');
  await expect(big).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(big).toHaveText('揭曉');
  // 打開整輪取消：焦點在原因，不是在「確定取消」上
  await page.getByTestId('draw-cancel').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('draw-cancel-confirm').locator('select')).toBeFocused();
  // 滑鼠：按了之後不動焦點
  await page.getByRole('button', { name: '不取消' }).click();
  await page.waitForTimeout(900);
  await expect(big).toHaveText('揭曉');
  await expect(big).not.toBeFocused();
});

test('審查回歸：鍵盤抽完最後一輪，焦點不落在「收起抽獎畫面」，多按一次 Enter 得獎者還在', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await openConsole(page, { prizes: ['頭獎 旅遊券'] });
  const big = page.getByTestId('draw-panel').locator('.next button.primary');
  await expect(big).toBeEnabled();
  await big.focus();
  for (const name of ['開始抽獎', '確定開始', '揭曉']) {
    await page.keyboard.press('Enter');
    await expect(big).toHaveText(name);
    await expect(big).toBeFocused();
  }
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('draw-result')).toBeVisible();
  const close = page.getByRole('button', { name: '收起抽獎畫面' });
  await expect(close).toBeEnabled();
  await page.waitForTimeout(1200);
  await expect(close).not.toBeFocused();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(600);
  await expect(page.getByTestId('draw-result')).toBeVisible();
  await expect(close).toBeVisible();
});

test('ui-17 控台報到分頁：還沒到的人這塊可以用鍵盤捲', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await openConsole(page);
  await page.getByTestId('work-checkin').click();
  const list = page.getByTestId('board-missing');
  await expect(list).toBeVisible();
  // 有的瀏覽器會自己讓捲動區聚焦，有的不會：自己寫明，也要唸得出是什麼
  await expect(list).toHaveAttribute('tabindex', '0');
  await expect(list).toHaveAttribute('aria-label', /.+/);
});

test('ui-18 控台離線（320 寬）：7 個分頁鈕每一顆都至少 44px 寬', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await openConsole(page);
  await openTab(page, 'gear');
  await expect(page.getByTestId('offline-saved')).toBeVisible();
  await page.getByTestId('offline-enter').click();
  await page.getByText(/全部名單都算已到/).click();
  await page.getByTestId('offline-confirm').click();
  await expect(page.getByTestId('offline-area')).toBeAttached();
  const tabs = page.locator('.work-tabs button');
  await expect(tabs).toHaveCount(7);
  // 手機的「流程」在最下面那一列
  await expect(page.getByTestId('work-flow')).toBeHidden();
  await expect(page.locator('.pane-bar button')).toHaveCount(3);
  for (const b of [...await page.locator('.work-tabs button:visible').all(), ...await page.locator('.pane-bar button').all()]) { const r = (await b.boundingBox())!; expect(r.width).toBeGreaterThanOrEqual(44); expect(r.height).toBeGreaterThanOrEqual(44); }
  await expectMobileLayoutOk(page);
  await shot(page, 'console-offline-tabs-320', true);
});

test('ui-11 報到站的搜尋與領獎清單：字和框線之間有內距', async ({ page }) => {
  await openConsole(page);
  const pad = await page.evaluate(() => {
    const ul = Object.assign(document.createElement('ul'), { className: 'list card' });
    document.body.append(ul);
    const s = getComputedStyle(ul);
    return [parseFloat(s.paddingLeft), parseFloat(s.paddingRight)];
  });
  expect(Math.min(...pad)).toBeGreaterThanOrEqual(12);
});

const LONG: FakeAdminOptions = { long: true, people: 12, prizes: 18, questions: 3, intros: 3, status: 'checkin_open' };
async function openEvent(page: Page) {
  await fakeAdmin(page, LONG);
  // 出場頁第一筆放一張橫式照片
  await page.route(/\/api\/events\/[^/]+\/intros$/, async (route) => {
    const wide = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="500"><rect width="1600" height="500" fill="#8ab"/></svg>')}`;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ intros: [{ id: '44444444-2222-4333-8444-000000000000', kind: 'host', name: 'Alexandria Montgomery-Wellington 歐陽菲', title: '亞太區企業客戶暨策略夥伴發展事業群總經理', line: '', photo: wide }] }) });
  });
  await page.goto(`${admin}/app/`);
  await page.getByRole('button', { name: '管理' }).click();
  await expect(page.getByTestId('overview')).toHaveAttribute('data-ready', 'yes');
}
for (const width of [320, 375, 390]) {
  test(`ui-06、07、10 後台（${width} 寬）：題目選項、名單、出場清單都看得完，不用左右捲`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await openEvent(page);
    await openAdmin(page, 'roster');
    const row = page.getByTestId('attendee-row').first();
    await expect(row).toBeVisible();
    expect(await page.locator('.table-wrap', { has: row }).evaluate((el) => el.scrollWidth - el.clientWidth), '名單要左右捲').toBeLessThanOrEqual(1);
    expect((await row.locator('td').nth(2).boundingBox())!.width, '部門欄').toBeGreaterThanOrEqual(200);
    await expectMobileLayoutOk(page);
    await row.scrollIntoViewIfNeeded();
    await shot(page, `admin-roster-${width}`);

    await page.getByTestId('nav-show').click();
    await page.getByTestId('seg-intro').click();
    const intro = page.getByTestId('intro-row').first();
    expect((await intro.locator('.prize-text').boundingBox())!.width, '出場的姓名欄').toBeGreaterThanOrEqual(width - 180);
    await expectMobileLayoutOk(page);
    await intro.scrollIntoViewIfNeeded();
    await shot(page, `admin-intro-${width}`);

    await page.getByTestId('seg-quiz').click();
    await page.getByTestId('quiz-panel').getByRole('button', { name: /^(修改|編輯)/ }).first().click();
    const input = page.locator('.question-option input:not([type="radio"])').first();
    await input.scrollIntoViewIfNeeded();
    expect((await input.boundingBox())!.width, '選項輸入框').toBeGreaterThanOrEqual(width === 320 ? 130 : 180);
    await expectMobileLayoutOk(page);
    await input.scrollIntoViewIfNeeded();
    await shot(page, `admin-quizform-${width}`);
  });
}

test('ui-14 後台獎項：鍵盤按「修改」，焦點到表單第一欄；Esc 關掉表單，焦點回到原本的按鈕', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await openEvent(page);
  await openAdmin(page, 'prizes');
  const edit = page.getByTestId('prize-row').first().getByRole('button', { name: /^修改/ });
  await edit.focus();
  await page.keyboard.press('Enter');
  const form = page.getByTestId('prize-form');
  await expect(form.getByLabel('獎項名稱')).toBeFocused();
  await expect(form.getByLabel('獎項名稱')).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(form).toHaveCount(0);
  await expect(edit).toBeFocused();
  // 改到一半按 Esc 先問，選「取消」就留著
  await page.keyboard.press('Enter');
  await expect(form.getByLabel('獎項名稱')).toBeFocused();
  await page.keyboard.type('改');
  page.once('dialog', (d) => void d.dismiss());
  await page.keyboard.press('Escape');
  await expect(form.getByLabel('獎項名稱')).toHaveValue(/改/);
});
