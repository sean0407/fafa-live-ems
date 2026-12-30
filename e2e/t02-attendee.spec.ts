import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { expectMobileLayoutOk, paintsColor, worstTextContrast } from './helpers';

// T02c：參加者手機頁在四種主題下的每個畫面（報到卡、作答、已作答、公布答案、中獎）。
// 伺服器的回應在這裡假造（換身分、即時連線、得獎清單），所以每個畫面都能直接擺出來、塞到最長的資料；
// 真的流程（報到、作答、計分、中獎通知）由 t07、t10、t12、t13 的流程測試負責。
// 設 SHOTS=資料夾 會存截圖（320 與 375 寬），並排成總覽圖；存完要逐張看過。

const SHOTS = process.env.SHOTS;
const THEMES = ['roundtable', 'newspaper', 'broadcast', 'ticket', 'blank'] as const;
type Theme = (typeof THEMES)[number];
/** 畫面上標的主題：空白借用 LED 牆的排版（data-theme 是 broadcast，另外標 data-blank） */
const mark = (t: Theme): string => (t === 'blank' ? 'broadcast' : t);
const BRAND: Record<Theme, string> = { roundtable: '#d9232e', newspaper: '#c4301b', broadcast: '#ff3b30', ticket: '#c8200f', blank: '#2a5fe8' };
const CODE = 'mockevt01';
const EVENT = '2027 年度全體同仁暨眷屬尾牙晚會與年度績優表揚典禮';
const LONG_NAME = '歐陽菲菲菲菲・Alexandria Montgomery-Wellington';
const LONG_TABLE = '第 12 桌靠舞台左側貴賓區';
const LONG_PRIZE = '董事長臨時加碼：雙人來回機票與五星級飯店住宿券（含稅），另加贈全家福攝影禮券一張';
const OPTS = ['花蓮', '墾丁', '日月潭', '澎湖'];
const OPTS_40 = ['甲', '乙', '丙', '丁'].map((k) => `${k}：大約十年，從第一間辦公室開始算起的年資，創辦人常常提到那段日子，至今仍然難忘`.slice(0, 40));

interface Prize { id: string; prize: string; kind?: string; state: 'won' | 'claimed' | 'void'; claimedAt: string | null; code: string | null }
interface Setup {
  theme: Theme; primary?: string; name?: string; table?: string | null; checkedIn?: boolean; checkin?: 'before' | 'open' | 'closed';
  selfCheckin?: 'off' | 'static' | 'dynamic'; prizes?: Prize[]; scene?: string; quiz?: Record<string, unknown> | null; offline?: boolean;
  /** 舊資料：回應裡沒有主視覺 */
  noLook?: boolean;
}
/** 假的房間憑證：只有前半（誰、何時到期）會被手機讀。 */
const token = () => `${Buffer.from(JSON.stringify({ a: 'attendee-1', x: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.sig`;
const quizView = (over: Record<string, unknown>) => ({ game: 'g1', name: '暖身題', total: 10, step: 0, phase: 'open', idx: 2, round: 3, ...over });
const openQuestion = (options: string[]) => quizView({ at: Date.now() - 2_000, end: Date.now() + 12_500, q: { kind: 'single', options, limit: 20, points: 'standard' } });

/** 開一支手機：換身分、即時連線、得獎清單都由這裡回答。回傳可以再推訊息給手機的函式。 */
async function openPhone(page: Page, s: Setup): Promise<{ push: (m: unknown) => void; answers: number[]; fonts: string[]; setPrizes: (p: Prize[]) => void }> {
  let prizes = s.prizes ?? [];
  const answers: number[] = [];
  const fonts: string[] = [];
  const sockets: WebSocketRoute[] = [];
  page.on('request', (r) => { if (/\/fonts\//.test(r.url())) fonts.push(r.url()); });
  await page.route(`**/api/a/${CODE}/session`, (route) => route.fulfill({
    json: {
      token: token(), eventId: '00000000-0000-4000-8000-000000000001', shard: 0, eventName: EVENT,
      you: { name: s.name ?? '林志強', table: s.table === undefined ? '12' : s.table },
      ...(s.noLook ? {} : { look: { theme: s.theme, primary: s.primary ?? BRAND[s.theme], onPrimary: '#ffffff', trial: false, rehearsal: false, logo: null, bg: null, bgSmall: null, seatmap: null } }),
      checkedIn: s.checkedIn ?? true, selfCheckin: s.selfCheckin ?? 'static', checkin: s.checkin ?? 'open', prizes,
    },
  }));
  await page.route('**/api/a/prizes', (route) => route.fulfill({ json: { prizes } }));
  await page.routeWebSocket(/\/ws\/a\//, (ws) => {
    sockets.push(ws);
    ws.onMessage((raw) => {
      const m = JSON.parse(String(raw)) as { t: string; c?: number; id?: string };
      if (m.t === 'hello') ws.send(JSON.stringify({ t: 'welcome', now: Date.now(), seq: 1, scene: s.scene ?? 'welcome', quiz: s.quiz ?? null, ...(s.offline ? { offline: { on: true } } : {}) }));
      if (m.t === 'time') ws.send(JSON.stringify({ t: 'time', c: m.c, s: Date.now() }));
      if (m.t === 'ping') ws.send(JSON.stringify({ t: 'pong' }));
      if (m.t === 'answer') { answers.push(m.c!); ws.send(JSON.stringify({ t: 'answer.ok', id: m.id })); }
    });
  });
  await page.goto(`/a/${CODE}#t=personal-code-1`);
  await expect(page.getByTestId('attendee-page')).toHaveAttribute('data-theme', mark(s.theme));
  return { push: (m) => sockets.at(-1)!.send(JSON.stringify(m)), answers, fonts, setPrizes: (p) => { prizes = p; } };
}

const shots: Record<string, string[]> = {};
async function shot(page: Page, theme: Theme, width: number, state: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const file = `${SHOTS}/c-${theme}-${state}-${width}.png`;
  writeFileSync(file, await page.screenshot({ fullPage: true }));
  (shots[`${theme}-${width}`] ??= []).push(file);
}
/** 每個畫面都要過的：手機版面四項裡量得出來的（不橫向捲動、頂端看得到）、字的對比、主色有出現。 */
async function check(page: Page, where: string, brand?: string) {
  await expectMobileLayoutOk(page);
  const worst = await worstTextContrast(page.getByTestId('attendee-page'));
  expect(worst.ratio, `${where}：${JSON.stringify(worst)}`).toBeGreaterThanOrEqual(4.5);
  if (brand) expect(await paintsColor(page.getByTestId('attendee-page'), brand), `${where}：畫面上要有主色`).toBe(true);
  // 沒有字被擠成直排（一行只有一兩個字的長條）
  const squeezed = await page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="attendee-page"] *')).filter((el) => {
    const own = Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent ?? '').join('').trim();
    if ([...own].length < 4) return false;
    const b = el.getBoundingClientRect();
    const size = parseFloat(getComputedStyle(el).fontSize);
    return b.width > 0 && b.width < size * 2.2 && b.height > size * 3;
  }).map((el) => `${el.className}「${(el.textContent ?? '').slice(0, 10)}」`));
  expect(squeezed, `${where}：被擠成直排`).toEqual([]);
  // 審查回歸：字不能被外層（卡片、按鈕）切掉。故意用刪節號的那一行（作答時的中獎條）與只給報讀軟體的字不算
  const clipped = await page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="attendee-page"] *')).filter((el) => {
    const own = Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent ?? '').join('').trim();
    const b = el.getBoundingClientRect();
    if (!own || b.width <= 2 || b.height <= 2 || getComputedStyle(el).textOverflow === 'ellipsis') return false;
    for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) {
      const st = getComputedStyle(up);
      const box = up.getBoundingClientRect();
      if ((up.tagName === 'BUTTON' || /hidden|clip/.test(st.overflowX + st.overflowY)) && (b.left < box.left - 1 || b.right > box.right + 1 || b.top < box.top - 1 || b.bottom > box.bottom + 1)) return true;
    }
    return false;
  }).map((el) => `${el.className}「${(el.textContent ?? '').slice(0, 10)}」`));
  expect(clipped, `${where}：字超出按鈕或被卡片切掉`).toEqual([]);
}

for (const width of [320, 375]) {
  for (const theme of THEMES) {
    test(`${width} 寬度・${theme}：報到卡、作答（整頁只留四顆大按鈕）、已作答、公布答案、中獎 @layout`, async ({ browser }) => {
      test.setTimeout(120_000);
      const ctx = await browser.newContext({ viewport: { width, height: 640 }, isMobile: true, hasTouch: true });
      const where = (state: string) => `${theme} ${width} ${state}`;

      // 一、已報到：一張卡，姓名小、桌次最大（盤點 #15）
      let page = await ctx.newPage();
      let phone = await openPhone(page, { theme });
      await expect(page.getByTestId('attendee-checkin')).toHaveText('✓ 已報到');
      await expect(page.getByRole('heading', { name: '林志強，你好' })).toBeVisible();
      await expect(page.getByTestId('attendee-table')).toHaveText('12');
      await expect(page.getByTestId('attendee-scene')).toHaveAttribute('data-scene', 'welcome');
      const sizes = await page.evaluate(() => {
        const px = (id: string) => parseFloat(getComputedStyle(document.querySelector(id)!).fontSize);
        const pass = document.querySelector('[data-testid="attendee-pass"]')!;
        return { table: px('[data-testid="attendee-table"]'), name: px('.pass-name'), inPass: ['attendee-checkin', 'attendee-table', 'attendee-scene'].every((id) => pass.querySelector(`[data-testid="${id}"]`)), cards: document.querySelectorAll('[data-testid="attendee-page"] > section').length };
      });
      expect(sizes.table, '桌次是整頁最大的字').toBeGreaterThanOrEqual(100);
      expect(sizes.table).toBeGreaterThan(sizes.name * 3);
      expect(sizes.inPass, '報到、桌次、進行到哪都在同一張卡').toBe(true);
      expect(sizes.cards, '只有一張卡').toBe(1);
      await check(page, where('已報到'), BRAND[theme]);
      await shot(page, theme, width, '1-checked');
      expect(phone.fonts, '手機頁不抓字型檔').toEqual([]);
      await page.close();

      // 二、還沒報到、最長的姓名與桌次、現場離線的提醒
      page = await ctx.newPage();
      phone = await openPhone(page, { theme, name: LONG_NAME, table: LONG_TABLE, checkedIn: false, scene: 'standby', offline: true });
      await expect(page.getByRole('button', { name: '我到了，報到' })).toBeVisible();
      await expect(page.getByTestId('attendee-offline')).toBeVisible();
      await expect(page.getByTestId('attendee-table')).toHaveText(LONG_TABLE);
      await check(page, where('還沒報到'));
      await shot(page, theme, width, '2-long');
      await page.close();

      // 三、作答：整頁只留題號、倒數與四顆大按鈕，2×2 填滿畫面（盤點 #8）
      page = await ctx.newPage();
      phone = await openPhone(page, { theme, scene: 'quiz', quiz: openQuestion(OPTS) });
      await expect(page.getByTestId('quiz-option')).toHaveCount(4);
      await expect(page.getByTestId('attendee-page')).toHaveAttribute('data-view', 'answer');
      // 朗讀的名稱要照著包含畫面上看得到的字（用語音說出畫面上的字也按得到）
      for (const b of await page.getByTestId('quiz-option').all()) {
        const [letter, text] = [await b.locator('.qopt-letter').innerText(), await b.locator('.qopt-text').innerText()];
        await expect(b).toHaveAccessibleName(`${letter} ${text}`);
      }
      await expect(page.getByTestId('attendee-pass')).toHaveCount(0);
      await expect(page.getByTestId('look-band')).toHaveCount(0);
      await expect(page.getByTestId('quiz-left')).toContainText('第 3／10 題');
      const pad = await page.evaluate(() => {
        const boxes = Array.from(document.querySelectorAll('[data-testid="quiz-option"]')).map((el) => el.getBoundingClientRect());
        const parts = Array.from(document.querySelectorAll('[data-testid="quiz-option"]')).map((el) => ({
          letter: el.querySelector('.qopt-letter')?.textContent, shape: el.querySelector('.qshape')?.getAttribute('data-shape'), text: el.querySelector('.qopt-text')?.textContent, bg: getComputedStyle(el).backgroundColor,
        }));
        return {
          rows: [boxes[0]!.top === boxes[1]!.top, boxes[2]!.top === boxes[3]!.top, boxes[2]!.top > boxes[0]!.bottom], cols: boxes[0]!.right <= boxes[1]!.left && boxes[0]!.left === boxes[2]!.left,
          minH: Math.min(...boxes.map((b) => b.height)), minW: Math.min(...boxes.map((b) => b.width)), top: boxes[0]!.top, bottom: boxes[3]!.bottom,
          view: innerHeight, scrollY: document.documentElement.scrollHeight - innerHeight, parts,
        };
      });
      expect(pad.rows, '兩排').toEqual([true, true, true]);
      expect(pad.cols, '兩欄').toBe(true);
      expect(pad.scrollY, '一個畫面放得完，不用捲').toBeLessThanOrEqual(0);
      expect(pad.bottom, '按鈕排到畫面最下面').toBeGreaterThanOrEqual(pad.view - 16);
      expect((pad.bottom - pad.top) / pad.view, '四顆按鈕佔畫面四分之三以上').toBeGreaterThanOrEqual(0.75);
      expect(pad.minH, '每顆都夠大').toBeGreaterThanOrEqual(200);
      expect(pad.minW).toBeGreaterThanOrEqual(140);
      // 字母、形狀、顏色、文字四樣都在，四個顏色都不一樣
      expect(pad.parts.map((p) => p.letter)).toEqual(['A', 'B', 'C', 'D']);
      expect(pad.parts.map((p) => p.shape)).toEqual(['circle', 'square', 'triangle', 'star']);
      expect(pad.parts.map((p) => p.text)).toEqual(OPTS);
      expect(new Set(pad.parts.map((p) => p.bg)).size).toBe(4);
      await check(page, where('作答'));
      await shot(page, theme, width, '3-pad');

      // 四、選了之後：按鈕收掉，回到「你選了…」與報到卡；公布答案顯示對錯與分數
      await page.getByTestId('quiz-option').nth(1).click();
      await expect(page.getByTestId('quiz-chosen')).toHaveAttribute('data-state', 'ok');
      expect(phone.answers).toEqual([1]);
      await expect(page.getByTestId('attendee-page')).toHaveAttribute('data-view', 'home');
      await expect(page.getByTestId('attendee-pass')).toBeVisible();
      await check(page, where('已作答'));
      await shot(page, theme, width, '4-chosen');
      phone.push({ t: 'quiz', v: quizView({ phase: 'reveal', answer: 0, q: { kind: 'single', options: OPTS, limit: 20, points: 'standard' } }) });
      phone.push({ t: 'you.result', game: 'g1', idx: 2, ok: false, p: 0, s: 1280, r: 14, voided: false });
      await expect(page.getByTestId('quiz-result')).toHaveAttribute('data-ok', 'false');
      await expect(page.getByTestId('quiz-correct')).toContainText('正確答案是 A');
      await check(page, where('答錯'));
      await shot(page, theme, width, '5-wrong');
      phone.push({ t: 'you.result', game: 'g1', idx: 2, ok: true, p: 870, s: 2150, r: 3, voided: false });
      await expect(page.getByTestId('quiz-result')).toHaveAttribute('data-ok', 'true');
      await check(page, where('答對'));
      await shot(page, theme, width, '6-right');
      await page.close();

      // 五、中獎之後又出題：中獎卡收成最上面一條，點了才展開；選項塞到 40 個字
      const won: Prize = { id: 'p1', prize: LONG_PRIZE, state: 'won', claimedAt: null, code: 'FAFA-REDEEM-0123456789' };
      const claimed: Prize = { id: 'p2', prize: '三獎 氣炸鍋', state: 'claimed', claimedAt: '2027-01-22T12:34:00Z', code: null };
      page = await ctx.newPage();
      phone = await openPhone(page, { theme, name: LONG_NAME, table: LONG_TABLE, scene: 'quiz', prizes: [won, claimed], quiz: openQuestion(OPTS_40) });
      await expect(page.getByTestId('quiz-option')).toHaveCount(4);
      await expect(page.getByTestId('attendee-prize')).toHaveCount(1);
      const strip = page.getByTestId('prize-strip');
      await expect(strip).toHaveAttribute('aria-expanded', 'false');
      await expect(strip).toContainText('恭喜中獎');
      await expect(page.getByTestId('redeem-qr')).toHaveCount(0);
      const stripBox = (await strip.boundingBox())!;
      expect(stripBox.height, '收起來只有一條').toBeLessThanOrEqual(64);
      expect(stripBox.y, '在最上面').toBeLessThanOrEqual(16);
      // 最長的選項：整句都看得到（不截斷），四顆都還在
      // （審查回歸：原本量的是文字自己的捲動範圍，永遠會過；改成文字要整塊落在按鈕裡、按鈕自己也沒有捲動）
      const cut = await page.evaluate(() => Array.from(document.querySelectorAll('.quiz-button')).filter((btn) => {
        const box = btn.getBoundingClientRect();
        const t = btn.querySelector('.qopt-text')!.getBoundingClientRect();
        return btn.scrollHeight > btn.clientHeight + 1 || btn.scrollWidth > btn.clientWidth + 1 || t.top < box.top || t.bottom > box.bottom + 1 || t.left < box.left || t.right > box.right + 1;
      }).length);
      expect(cut, '長選項沒有被截掉').toBe(0);
      expect((await page.getByTestId('quiz-option').first().locator('.qopt-text').textContent())!.length, '40 個字整句都在').toBe(40);
      await check(page, where('作答（長選項＋中獎）'));
      await shot(page, theme, width, '7-pad-long');
      await strip.click();
      await expect(page.getByTestId('redeem-qr')).toBeVisible();
      await expect(page.getByTestId('prize-card')).toContainText(LONG_PRIZE);
      // 審查回歸：展開、收起是同一顆按鈕，焦點不會掉；鍵盤也能操作
      await expect(strip).toHaveAttribute('aria-expanded', 'true');
      await expect(strip).toBeFocused();
      await check(page, where('作答時展開中獎卡'));
      // 展開後捲得到最下面的按鈕，收起來回到作答（焦點回到那一條上）
      await page.getByRole('button', { name: '收起來，回到作答' }).click();
      await expect(page.getByTestId('redeem-qr')).toHaveCount(0);
      await expect(strip).toHaveAttribute('aria-expanded', 'false');
      await expect(strip).toBeFocused();
      await expect(page.getByTestId('quiz-option').last()).toBeVisible();
      await page.keyboard.press('Enter');
      await expect(strip).toHaveAttribute('aria-expanded', 'true');
      await expect(page.getByTestId('redeem-qr')).toBeVisible();

      // 六、這一題答完：整張中獎卡（獎項、兌獎 QR）回來，領過的獎一行
      await page.getByTestId('quiz-option').first().click();
      await expect(page.getByTestId('quiz-chosen')).toHaveAttribute('data-state', 'ok');
      await expect(page.getByTestId('redeem-qr')).toBeVisible();
      await expect(page.getByTestId('attendee-prize')).toHaveCount(2);
      await expect(page.getByTestId('prize-strip')).toHaveCount(0);
      await check(page, where('中獎'), BRAND[theme]);
      await shot(page, theme, width, '8-prize');
      // 審查回歸：剛剛展開過兌獎 QR（可能正拿給工作人員掃），下一題開始時還是展開的，不會自己收起來
      phone.push({ t: 'quiz', v: quizView({ idx: 3, round: 4, at: Date.now() - 1_000, end: Date.now() + 15_000, q: { kind: 'truefalse', options: ['對', '不對'], limit: 20, points: 'standard' } }) });
      await expect(page.getByTestId('quiz-option')).toHaveCount(2);
      await expect(page.getByTestId('prize-strip')).toHaveAttribute('aria-expanded', 'true');
      await expect(page.getByTestId('redeem-qr')).toBeVisible();
      expect(phone.fonts, '手機頁不抓字型檔').toEqual([]);
      await page.close();

      // 七、矮的手機（568 高）、兩個與三個選項：一個畫面放得完，每顆都按得到
      for (const options of [['對', '不對'], ['台北', '台中', '高雄']]) {
        const small = await browser.newContext({ viewport: { width, height: 568 }, isMobile: true, hasTouch: true });
        page = await small.newPage();
        await openPhone(page, { theme, scene: 'quiz', quiz: openQuestion(options) });
        await expect(page.getByTestId('quiz-option')).toHaveCount(options.length);
        const fit = await page.evaluate(() => {
          const boxes = Array.from(document.querySelectorAll('[data-testid="quiz-option"]')).map((el) => el.getBoundingClientRect());
          return { over: document.documentElement.scrollHeight - innerHeight, minH: Math.min(...boxes.map((b) => b.height)), minW: Math.min(...boxes.map((b) => b.width)), bottom: Math.max(...boxes.map((b) => b.bottom)), view: innerHeight };
        });
        expect(fit.over, `${options.length} 個選項：不用捲`).toBeLessThanOrEqual(0);
        expect(fit.bottom, '按鈕排到畫面最下面').toBeGreaterThanOrEqual(fit.view - 16);
        expect(fit.minH).toBeGreaterThanOrEqual(112);
        expect(fit.minW).toBeGreaterThanOrEqual(140);
        await check(page, where(`${options.length} 個選項（568 高）`));
        await shot(page, theme, width, `9-pad-${options.length}`);
        await small.close();
      }
      await ctx.close();

      // 總覽圖：這個主題、這個寬度的八張並排（逐張看用）
      if (SHOTS) {
        const sheetCtx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
        const sheet = await sheetCtx.newPage();
        const files = shots[`${theme}-${width}`] ?? [];
        for (const [i, part] of [files.slice(0, 4), files.slice(4, 8), files.slice(8)].entries()) {
          const imgs = part.map((f) => `<figure style="margin:0"><img src="data:image/png;base64,${readFileSync(f).toString('base64')}" style="width:${width}px;display:block;border:1px solid #999"><figcaption style="font:12px sans-serif">${f.split('/').pop()}</figcaption></figure>`).join('');
          await sheet.setContent(`<body style="margin:8px;background:#ddd"><div style="display:flex;gap:12px;align-items:flex-start">${imgs}</div></body>`);
          writeFileSync(`${SHOTS}/c-sheet-${theme}-${width}-${i + 1}.png`, await sheet.screenshot({ fullPage: true }));
        }
        await sheetCtx.close();
      }
    });
  }
}

test('作答中收合的中獎條也標出獎怎麼來的：加碼、指定頒獎、問答頒獎；四種寬度都不擠扁 @layout', async ({ browser }) => {
  test.setTimeout(120_000);
  const won = (id: string, kind?: string): Prize => ({ id, prize: LONG_PRIZE, state: 'won', claimedAt: null, code: `FAFA-${id}`, ...(kind ? { kind } : {}) });
  const ctx = await browser.newContext({ viewport: { width: 320, height: 780 } });
  for (const theme of THEMES) {
    const page = await ctx.newPage();
    await openPhone(page, { theme, scene: 'quiz', prizes: [won('p1', 'bonus'), won('p2', 'assigned'), won('p3', 'contest'), won('p4')], quiz: openQuestion(OPTS) });
    const strips = page.getByTestId('prize-strip');
    await expect(strips).toHaveCount(4);
    for (const [i, tag] of ['加碼', '指定頒獎', '問答頒獎'].entries()) await expect(strips.nth(i).getByTestId('prize-source')).toHaveText(tag);
    await expect(strips.nth(3).getByTestId('prize-source')).toHaveCount(0);
    for (const width of [320, 375, 390, 1366]) {
      await page.setViewportSize({ width, height: width < 500 ? 780 : 860 });
      await check(page, `${theme} ${width} 中獎條`);
      for (let i = 0; i < 4; i++) {
        expect((await strips.nth(i).boundingBox())!.height, '收起來只有一條').toBeLessThanOrEqual(64);
        // 有標示的，獎項名稱自己一行，至少看得到前面幾個字
        if (i < 3) expect((await strips.nth(i).locator('.prize-name').boundingBox())!.width, `${theme} ${width}`).toBeGreaterThanOrEqual(130);
      }
      if (process.env.STRIP_SHOTS) await page.screenshot({ path: `${process.env.STRIP_SHOTS}/strip-${theme}-${width}.png` });
    }
    await page.close();
  }
  await ctx.close();
});

test('主辦主色換成各種顏色：四種主題的手機頁每個畫面字都看得清楚', async ({ browser }) => {
  test.setTimeout(180_000);
  const ctx = await browser.newContext({ viewport: { width: 375, height: 640 }, isMobile: true });
  const won: Prize = { id: 'p1', prize: '頭獎 旅遊券', state: 'won', claimedAt: null, code: null };
  for (const theme of THEMES) {
    for (const primary of ['#ffffff', '#000000', '#ffff00', '#123e9c', '#777777']) {
      for (const [state, setup] of Object.entries({
        已報到: { checkedIn: true, prizes: [won] }, 還沒報到: { checkedIn: false }, 作答: { scene: 'quiz', quiz: openQuestion(OPTS), prizes: [won] },
      } satisfies Record<string, Partial<Setup>>)) {
        const page = await ctx.newPage();
        await openPhone(page, { theme, primary, ...setup });
        if (state === '作答') await expect(page.getByTestId('quiz-option')).toHaveCount(4);
        else await expect(page.getByTestId('attendee-pass')).toBeVisible();
        const worst = await worstTextContrast(page.getByTestId('attendee-page'));
        expect.soft(worst.ratio, `${theme} ${primary} ${state}：${JSON.stringify(worst)}`).toBeGreaterThanOrEqual(4.5);
        expect.soft(await paintsColor(page.getByTestId('attendee-page'), primary), `${theme} ${primary} ${state}：畫面上要有主色`).toBe(true);
        await page.close();
      }
    }
  }
  await ctx.close();
});

// 審查回歸：答案鈕直接排在整頁的底上。主辦主色剛好選了跟某個選項一樣（或很接近）的顏色時，
// 摸彩券的底就是那個顏色，那一顆要有一圈邊線才看得出是按鈕
test('主辦主色跟選項同色：答案鈕跟底還是分得開', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 375, height: 640 }, isMobile: true });
  for (const theme of THEMES) {
    for (const primary of ['#1c2f7a', '#c4381f', '#35b98a', '#f4c534', '#213bac', '#ffe45c']) {
      const page = await ctx.newPage();
      await openPhone(page, { theme, primary, scene: 'quiz', quiz: openQuestion(OPTS) });
      await expect(page.getByTestId('quiz-option')).toHaveCount(4);
      const lost = await page.evaluate(() => {
        const lum = (rgb: string) => {
          const [r, g, b] = rgb.match(/[\d.]+/g)!.slice(0, 3).map((v) => { const c = Number(v) / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
          return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
        };
        const ratio = (a: string, b: string) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi! + 0.05) / (lo! + 0.05); };
        const ground = getComputedStyle(document.body).backgroundColor;
        return Array.from(document.querySelectorAll('[data-testid="quiz-option"]')).filter((el) => {
          const st = getComputedStyle(el);
          const ring = (st.boxShadow.match(/rgba?\([^)]+\)[^,]*?3px/g) ?? []).map((part) => part.match(/rgba?\([^)]+\)/)![0]);
          return ratio(st.backgroundColor, ground) < 1.5 && !ring.some((c) => ratio(c, ground) >= 3);
        }).map((el) => el.querySelector('.qopt-letter')?.textContent);
      });
      expect.soft(lost, `${theme} ${primary}：這幾顆跟底分不開`).toEqual([]);
      await page.close();
    }
  }
  await ctx.close();
});

// 審查回歸：舊資料沒有主視覺時用預設的圓桌——卡片與整頁的底色要是同一組（原本底色留在預設的米色，跟卡片對不上）
test('舊資料沒有主視覺：整頁照圓桌的顏色', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 640 });
  await openPhone(page, { theme: 'roundtable', noLook: true });
  await expect(page.getByTestId('attendee-pass')).toBeVisible();
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(249, 185, 198)');
  const worst = await worstTextContrast(page.getByTestId('attendee-page'));
  expect(worst.ratio, JSON.stringify(worst)).toBeGreaterThanOrEqual(4.5);
});

test('手機頁・作答：英文與中英混排的選項，自動無障礙檢查沒有問題', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await openPhone(page, { theme: 'roundtable', scene: 'quiz', quiz: openQuestion(['Employee Stock Ownership Program', 'Customer Loyalty Program Upgrade 2027', '年度員工旅遊補助 Program 申請', '春酒']) });
  await expect(page.getByTestId('quiz-option')).toHaveCount(4);
  await expect(page.getByTestId('quiz-option').first()).toHaveAccessibleName('A Employee Stock Ownership Program');
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(violations.map((v) => `${v.id}：${v.nodes.map((n) => n.target.join(' ')).join('、')}`)).toEqual([]);
});
