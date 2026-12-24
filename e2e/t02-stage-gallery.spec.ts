import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { createServer, type ViteDevServer } from 'vite';
import { worstTextContrast } from './helpers';

// T02b：舞台每一種畫面 × 四種主題，在 1920×1080 與 1280×720 量版面（不用後端，開 apps/live/gallery 的樣張頁）。
// 修的是設計盤點的 #5（姓名下緣被切）、#6（只抽一位時姓名太小）、#7（主色整片底的對比、淡掉的選項）、#9（標示太搶眼）。
// SHOTS=<資料夾> 時存截圖：每個主題的總覽（一頁排很多個畫面）與重點畫面的原尺寸。

const THEMES = ['roundtable', 'newspaper', 'broadcast', 'ticket'] as const;
const SIZES = [{ width: 1920, height: 1080 }, { width: 1280, height: 720 }] as const;
const STATES = [
  'standby', 'standby-long', 'welcome-qr', 'welcome-noqr',
  'draw-ready', 'draw-ready-bonus', 'draw-spin-1', 'draw-spin-10', 'draw-one', 'draw-one-four', 'draw-one-long', 'draw-one-void',
  'draw-3', 'draw-5', 'draw-10', 'draw-20', 'draw-50',
  'x-ready', 'x-ready-50', 'x-ready-60', 'x-ready-60-plain', 'x-reveal-40', 'x-reveal-40-image', 'x-spin-10', 'x-one', 'x-5', 'x-10', 'x-20', 'x-50',
  'quiz-lobby', 'quiz-ready', 'quiz-open', 'quiz-open-long', 'quiz-open-mid', 'quiz-closed', 'quiz-progress', 'quiz-progress-full', 'quiz-progress-3000', 'quiz-reveal', 'quiz-reveal-long',
  'quiz-board', 'quiz-board-15', 'quiz-board-empty', 'quiz-podium-wait', 'quiz-podium', 'quiz-podium-12', 'quiz-ended',
  'quiz-tables', 'quiz-tables-10', 'quiz-tables-15', 'quiz-tables-more', 'x-depts-more', 'x-depts-10', 'quiz-tables-empty', 'quiz-ended-person', 'draw-contest-3',
  'team-lobby', 'team-question', 'team-answer', 'team-scores', 'team-final', 'image-wide', 'image-portrait', 'image-banner', 'blackout', 'rules-claim',
];
/** 這些畫面的字數是一般情況：名字、獎項、題目、選項一個字都不能被截掉（其他是故意塞到上限的，可以用刪節號） */
const NO_ELLIPSIS = ['x-reveal-40', 'x-reveal-40-image', 'x-ready', 'x-ready-50', 'x-ready-60', 'x-ready-60-plain', 'standby', 'welcome-qr', 'welcome-noqr', 'draw-ready', 'draw-spin-1', 'draw-one', 'draw-one-void', 'draw-10', 'draw-50', 'quiz-lobby', 'quiz-open', 'quiz-open-mid', 'quiz-closed', 'quiz-reveal', 'quiz-board', 'quiz-podium', 'quiz-tables', 'quiz-tables-10', 'quiz-tables-15', 'quiz-tables-more', 'quiz-ended-person', 'draw-contest-3', 'team-question', 'team-answer', 'team-final', 'quiz-progress', 'quiz-progress-full', 'rules-claim'];
/** 存原尺寸截圖的重點畫面 */
const KEY_SHOTS = ['standby', 'welcome-qr', 'welcome-long', 'draw-ready', 'x-ready-50', 'x-ready-60', 'x-ready-60-plain', 'quiz-reveal-long', 'x-reveal-40', 'x-reveal-40-image', 'draw-one', 'draw-10', 'draw-50', 'quiz-open', 'quiz-reveal', 'quiz-board-15', 'quiz-tables', 'quiz-tables-10', 'quiz-tables-15', 'quiz-tables-more', 'x-depts-more', 'x-depts-10', 'quiz-tables-empty', 'quiz-ended-person', 'draw-contest-3', 'image-wide', 'image-portrait', 'image-banner', 'quiz-progress', 'quiz-progress-full', 'quiz-progress-3000', 'rules-claim'];
const SHOTS = process.env.SHOTS;

let server: ViteDevServer;
let base = '';
test.beforeAll(async () => {
  server = await createServer({
    configFile: false, root: resolve('apps/live'), publicDir: resolve('apps/api/public'), plugins: [react()], logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, strictPort: false },
  });
  await server.listen();
  const address = server.httpServer!.address();
  if (!address || typeof address === 'string') throw new Error('樣張頁的伺服器沒有開起來');
  base = `http://127.0.0.1:${address.port}/gallery/index.html`;
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});
test.afterAll(async () => { await server?.close(); });

async function open(page: Page, query: Record<string, string>, still = true): Promise<void> {
  await page.goto(`${base}?${new URLSearchParams(query)}`);
  await expect(page.locator('.stage-frame').first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  // 量版面時把動畫停在最後的樣子（轉動中的名字會上下移動、章是蓋下去的）
  if (still) await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; }' });
}

interface Measure { out: string[]; clipped: string[]; squeezed: string[]; ellipsis: string[]; outside: string[]; cutNames: string[]; nameSize: number | null; scroll: boolean }
/** 量一個畫面：有沒有東西跑出畫框、字有沒有被框切到、有沒有被擠成直排、有沒有被刪節號截掉。 */
const measure = (page: Page): Promise<Measure> => page.evaluate(() => {
  const frameEl = document.querySelector('.stage-frame')!;
  const frame = frameEl.getBoundingClientRect();
  const label = (el: Element) => `${el.className || el.tagName}「${(el.textContent ?? '').trim().slice(0, 12)}」`;
  const all = Array.from(frameEl.querySelectorAll('.stage-sheet *, .stage-marks *')).filter((el) => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0 && !el.closest('svg'); });
  const out = all.filter((el) => { const b = el.getBoundingClientRect(); return b.left < frame.left - 1 || b.right > frame.right + 1 || b.top < frame.top - 1 || b.bottom > frame.bottom + 1; });
  const clipped: Element[] = [];
  const ellipsis: Element[] = [];
  const squeezed: Element[] = [];
  for (const el of all) {
    const s = getComputedStyle(el);
    const clamps = s.webkitLineClamp !== 'none' && s.webkitLineClamp !== '';
    const html = el as HTMLElement;
    if (clamps) {
      // 多行截斷：把行數上限拿掉再量一次，變高了就是有字被截掉
      const before = html.clientHeight;
      html.style.setProperty('-webkit-line-clamp', 'unset');
      const full = html.scrollHeight;
      html.style.removeProperty('-webkit-line-clamp');
      if (full > before + parseFloat(s.fontSize) * 0.5) ellipsis.push(el);
      // 截斷後的框至少要有「行數 × 字高 × 1.15」那麼高，最後一行的下緣才不會被切到
      if (before + 1 < Math.round(before / parseFloat(s.lineHeight)) * parseFloat(s.fontSize) * 1.15) clipped.push(el);
      // 框被別的東西擠矮，最後一行只剩半行（例如票根上有照片又有加碼標示）：不讓它縮的話會變高，就是被擠到了
      html.style.setProperty('flex-shrink', '0');
      const natural = html.clientHeight;
      html.style.removeProperty('flex-shrink');
      if (natural > before + 2) clipped.push(el);
    } else {
      // 上下會裁切的框，內容比框高：下緣被切到（「剛報到的人」整排收起來是故意的）
      if ((s.overflowY === 'hidden' || s.overflowY === 'clip') && !el.classList.contains('welcome-recent') && el.scrollHeight > el.clientHeight + 1) clipped.push(el);
      // 名字旁邊的部門是次要資訊，位置不夠時可以截掉；名字本身不行
      if (s.textOverflow === 'ellipsis' && s.overflowX !== 'visible' && el.scrollWidth > el.clientWidth + 1 && !el.matches('.reel small')) ellipsis.push(el);
    }
    // 一行只剩一兩個字、排成好幾行：被擠成直排
    const own = Array.from(el.childNodes).filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent ?? '').join('').trim();
    const box = el.getBoundingClientRect();
    if (own.length >= 4 && s.writingMode === 'horizontal-tb' && box.width < parseFloat(s.fontSize) * 2.2 && box.height > parseFloat(s.fontSize) * 3) squeezed.push(el);
  }
  // 票根、內容、底下那一行裡面的東西，不能超出自己那一塊的上下緣（超出去就會疊到別的東西）
  const outside: Element[] = [];
  for (const box of Array.from(frameEl.querySelectorAll('.stage-panel, .card-stub, .card-body, .stage-foot, .quiz-opt'))) {
    const b = box.getBoundingClientRect();
    for (const el of Array.from(box.querySelectorAll('*'))) {
      // 行內的字（數字放大那種）量到的是字型的行高範圍，不是字本身：看它所在的那一塊就好
      const cs = getComputedStyle(el);
      if (cs.display === 'inline') continue;
      const e = el.getBoundingClientRect();
      if (e.width > 0 && e.height > 0 && (e.top < b.top - 1 || e.bottom > b.bottom + 1)) outside.push(el);
    }
  }
  // 試用、彩排、離線的標示不能蓋到刊頭的活動名稱或 logo
  for (const mark of Array.from(frameEl.querySelectorAll('.stage-marks > *'))) {
    const m = mark.getBoundingClientRect();
    for (const top of Array.from(frameEl.querySelectorAll('.stage-top-left, .stage-meta'))) {
      const t = top.getBoundingClientRect();
      if (t.width > 0 && m.left < t.right - 1 && m.right > t.left + 1 && m.top < t.bottom - 1 && m.bottom > t.top + 1) outside.push(mark);
    }
  }
  // 抽獎的面板：內容（含裝飾）不能比面板高
  const draw = frameEl.querySelector('.stage-panel.draw');
  if (draw && draw.scrollHeight > draw.clientHeight + 1) outside.push(draw);
  const name = frameEl.querySelector('.reel span');
  return {
    out: out.map(label).slice(0, 5), clipped: clipped.map(label).slice(0, 5), squeezed: squeezed.map(label).slice(0, 5), ellipsis: ellipsis.map(label).slice(0, 5),
    outside: [...new Set(outside.map(label))].slice(0, 5),
    cutNames: Array.from(frameEl.querySelectorAll('.reel span')).filter((el) => el.scrollWidth > el.clientWidth + 1).map(label).slice(0, 5),
    nameSize: name ? parseFloat(getComputedStyle(name).fontSize) / frame.height : null,
    scroll: document.documentElement.scrollWidth > document.documentElement.clientWidth,
  };
});

/**
 * 主要文字（AC-UXD-03）：揭曉的得獎者姓名、題目、作答中的選項與公布後的正解、獎項名稱、平均分排行的名稱與分數。對比至少 7:1、離畫面邊緣至少 5%；題目字高至少 4%。
 * 不算主要文字的：轉動中的名字、已作廢的人、公布後不是正解的選項、底下的資訊列（轉播主題刻意貼著下緣），這些守 4.5:1。
 */
const mainText = (page: Page): Promise<{ text: string; ratio: number; marginPx: number; needX: number; size: number; faded: boolean; kind: string }[]> => page.evaluate(() => {
  const root = document.querySelector('.stage-frame')!;
  const f = root.getBoundingClientRect();
  const parse = (c: string) => /rgba?\(([^)]+)\)/.exec(c)![1]!.split(/[\s,/]+/).filter(Boolean).map(Number);
  const lum = (v: number[]) => { const g = (n: number) => { const x = n / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }; return 0.2126 * g(v[0]!) + 0.7152 * g(v[1]!) + 0.0722 * g(v[2]!); };
  const back = (start: Element): number[] => {
    for (let n: Element | null = start; n; n = n.parentElement) {
      const named = n.getAttribute('data-backdrop');
      if (named) { const h = getComputedStyle(n).getPropertyValue(named).trim(); return [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)); }
      const bg = parse(getComputedStyle(n).backgroundColor);
      if ((bg[3] ?? 1) >= 1) return bg;
    }
    return [255, 255, 255];
  };
  return Array.from(root.querySelectorAll('.reel:not(.spinning) > span, .quiz-text, .quiz-opt:not([data-state="wrong"]) .qopt-text, .draw-prize, .quiz-rows[data-groups] .quiz-name, .quiz-rows[data-groups] .quiz-score'))
    .filter((el) => el.getClientRects().length > 0 && !el.closest('[data-voided]'))
    .map((el) => {
      const s = getComputedStyle(el);
      const [a, b] = [lum(parse(s.color)), lum(back(el))];
      const box = el.getBoundingClientRect();
      return {
        text: (el.textContent ?? '').trim().slice(0, 16), kind: el.matches('.quiz-text') ? '題目' : el.matches('.qopt-text') ? '選項' : el.matches('.draw-prize') ? '獎項' : el.matches('.quiz-name, .quiz-score') ? '排行' : '姓名',
        faded: (parse(s.color)[3] ?? 1) < 1 || (() => { for (let n: Element | null = el; n && n !== root; n = n.parentElement) if (Number(getComputedStyle(n).opacity) < 1) return true; return false; })(), size: parseFloat(s.fontSize) / f.height,
        ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
        // 離 5% 的線還有多少像素（負的就是超出去）
        marginPx: Math.min(box.left - f.left - f.width * 0.05, f.right - box.right - f.width * 0.05, box.top - f.top - f.height * 0.05, f.bottom - box.bottom - f.height * 0.05), needX: f.width * 0.05,
      };
    });
});
/** 這個畫面一定要量得到哪幾種主要文字、至少幾個（改了樣式名稱而量不到時，測試要失敗） */
const MAIN_EXPECTED: Record<string, Record<string, number>> = {
  'draw-ready': { 獎項: 1 }, 'draw-one': { 姓名: 1, 獎項: 1 }, 'draw-10': { 姓名: 9, 獎項: 1 }, 'draw-50': { 姓名: 45 }, 'x-one': { 姓名: 1 },
  'quiz-open': { 題目: 1, 選項: 4 }, 'quiz-open-long': { 題目: 1, 選項: 4 }, 'quiz-reveal': { 題目: 1, 選項: 1 }, 'team-question': { 題目: 1, 選項: 4 },
  'quiz-tables': { 排行: 10 }, 'quiz-tables-15': { 排行: 30 }, 'draw-contest-3': { 姓名: 3, 獎項: 1 },
  'winners-3': { 姓名: 3, 獎項: 1 }, 'winners-x-20': { 姓名: 10, 獎項: 1 },
};
async function expectMainText(page: Page, state: string, where: string): Promise<void> {
  const list = await mainText(page);
  for (const [kind, n] of Object.entries(MAIN_EXPECTED[state] ?? {})) expect.soft(list.filter((t) => t.kind === kind).length, `${where}：量到的${kind}`).toBeGreaterThanOrEqual(n);
  for (const t of list) {
    expect.soft(t.faded, `${where}：「${t.text}」用透明度淡掉`).toBe(false);
    expect.soft(t.ratio, `${where}：「${t.text}」對比`).toBeGreaterThanOrEqual(7);
    expect.soft(t.marginPx, `${where}：「${t.text}」離邊緣要有 5%（${t.needX}px），差`).toBeGreaterThanOrEqual(-1);
    if (t.kind === '題目') expect.soft(t.size, `${where}：題目「${t.text}」字高`).toBeGreaterThanOrEqual(0.04);
  }
}

test('舞台樣張・摸彩券：章蓋下去的整個過程都在票面裡（動畫第一格也不超出抽獎面板）', async ({ page }) => {
  for (const { width, height } of SIZES) {
    await page.setViewportSize({ width, height });
    await open(page, { theme: 'ticket', state: 'draw-one' }, false);
    const gap = await page.evaluate(() => {
      const stamp = document.querySelector('.draw-stamp')!;
      // 把章的動畫停在第一格（最大的時候）再量
      const running = stamp.getAnimations();
      for (const a of running) { a.pause(); a.currentTime = 0; }
      const s = stamp.getBoundingClientRect();
      const p = document.querySelector('.stage-panel.draw')!.getBoundingClientRect();
      return { animated: running.length, top: s.top - p.top, right: p.right - s.right, size: s.width };
    });
    expect(gap.animated, `${width}：章有動畫`).toBeGreaterThan(0);
    expect(gap.size, `${width}：章有畫出來`).toBeGreaterThan(width * 0.08);
    expect(gap.top, `${width}：章的上緣在面板裡`).toBeGreaterThanOrEqual(0);
    expect(gap.right, `${width}：章的右緣在面板裡`).toBeGreaterThanOrEqual(0);
  }
});

test('審查回歸：舞台樣張・圓桌：抽中一位時，桌上的盤子會落下（動畫掛在真的有畫盤子的那一層）', async ({ page }) => {
  await open(page, { theme: 'roundtable', state: 'draw-one' }, false);
  const plate = await page.evaluate(() => {
    const s = getComputedStyle(document.querySelector('.stage-sheet')!, '::before');
    return { animation: s.animationName, drawn: s.backgroundImage.includes('radial-gradient') };
  });
  expect(plate).toEqual({ animation: 'plate-land', drawn: true });
});

/** 圖片實際畫出來的範圍（object-fit: contain 算出來的），和畫框比。 */
const pictureBox = (page: Page) => page.getByTestId('stage-picture').evaluate((el) => {
  const img = el as HTMLImageElement;
  const f = document.querySelector('.stage-frame')!.getBoundingClientRect();
  const b = img.getBoundingClientRect();
  const k = Math.min(b.width / img.naturalWidth, b.height / img.naturalHeight);
  const [w, h] = [img.naturalWidth * k, img.naturalHeight * k];
  const sheet = getComputedStyle(document.querySelector('.stage-sheet')!);
  return {
    loaded: img.complete && img.naturalWidth > 0, fit: getComputedStyle(img).objectFit, sameBox: Math.abs(b.width - f.width) < 1 && Math.abs(b.height - f.height) < 1 && Math.abs(b.left - f.left) < 1 && Math.abs(b.top - f.top) < 1,
    // 畫出來的圖至少有一邊剛好頂到畫框，兩邊都不超出
    fills: Math.max(w / f.width, h / f.height), ground: sheet.backgroundColor, want: getComputedStyle(document.querySelector('.stage-frame')!).getPropertyValue('--ground').trim(),
  };
});

for (const theme of THEMES) {
  test(`舞台樣張・${theme}：舞台圖片整張看得到、不裁切不變形，四周是主題底色（有背景圖也一樣），標示都在畫框裡（AC-LIV-01）`, async ({ page }) => {
    for (const size of SIZES) {
      await page.setViewportSize(size);
      for (const state of ['image-wide', 'image-portrait', 'image-banner']) {
        for (const bg of ['0', '1']) {
          const where = `${theme} ${state} ${size.width} 背景圖 ${bg}`;
          await open(page, { theme, state, bg, marks: '1' });
          const box = await pictureBox(page);
          expect(box, where).toMatchObject({ loaded: true, fit: 'contain', sameBox: true });
          expect(box.fills, where).toBeCloseTo(1, 2);
          expect(box.ground, where).toBe(`rgb(${[1, 3, 5].map((i) => parseInt(box.want.slice(i, i + 2), 16)).join(', ')})`);
          await expect(page.locator('.stage-top')).toHaveCount(0);
          for (const mark of ['rehearsal-mark', 'offline-mark', 'trial-mark']) {
            await expect(page.getByTestId(mark), where).toBeVisible();
            const m = (await page.getByTestId(mark).boundingBox())!;
            expect(m.x >= 0 && m.y >= 0 && m.x + m.width <= size.width && m.y + m.height <= size.height, `${where} ${mark} 在畫框裡`).toBe(true);
          }
          const worst = await worstTextContrast(page.getByTestId('stage-scene'));
          expect(worst.ratio, where).toBeGreaterThanOrEqual(4.5);
          if (SHOTS && bg === '1') await page.screenshot({ path: `${SHOTS}/b-${theme}-${state}-bg-${size.width}.png` });
        }
      }
    }
  });

  test(`舞台樣張・${theme}：待機畫面的 logo 底板跟著 logo 的形狀，正方形的不會被拉成長條`, async ({ page }) => {
    for (const size of SIZES) {
      await page.setViewportSize(size);
      for (const [logo, ratio] of [['square', 1], ['1', 320 / 120]] as const) {
        await open(page, { theme, state: 'standby', logo });
        const m = await page.getByTestId('stage-logo').evaluate((el) => { const c = getComputedStyle(el); const w = parseFloat(c.width) - 2 * parseFloat(c.paddingLeft); const h = parseFloat(c.height) - 2 * parseFloat(c.paddingTop); return { w, h }; });
        expect(m.h, `${logo} ${size.width}`).toBeGreaterThan(20);
        expect(m.w / m.h / ratio, `${logo} ${size.width}：${m.w}×${m.h}`).toBeLessThan(1.03); // 太長的會被欄寬擋住而變窄，只抓被撐寬的
        if (SHOTS) await page.screenshot({ path: `${SHOTS}/logo-${theme}-${logo}-${size.width}.png` });
      }
    }
  });

  test(`舞台樣張・${theme}：每個畫面在 1920×1080 與 1280×720 都放得進畫框，字沒被切到、沒被擠成直排`, async ({ page }) => {
    test.setTimeout(240_000);
    const report: (Measure & { state: string; width: number })[] = [];
    for (const size of SIZES) {
      await page.setViewportSize(size);
      for (const state of STATES) {
        const where = `${theme} ${state} ${size.width}`;
        await open(page, { theme, state, logo: state.includes('long') || state === 'standby' ? '1' : '0', marks: state === 'draw-one' || state === 'blackout' || state.startsWith('image-') || state.includes('long') ? '1' : '0' });
        const m = await measure(page);
        report.push({ state, width: size.width, ...m });
        await expectMainText(page, state, where);
        expect.soft(m.scroll, `${where}：可以橫向捲動`).toBe(false);
        expect.soft(m.out, `${where}：跑出畫框`).toEqual([]);
        expect.soft(m.clipped, `${where}：字的下緣被切到`).toEqual([]);
        expect.soft(m.squeezed, `${where}：被擠成直排`).toEqual([]);
        expect.soft(m.outside, `${where}：超出自己那一塊`).toEqual([]);
        if (NO_ELLIPSIS.includes(state)) expect.soft(m.ellipsis, `${where}：字被截掉`).toEqual([]);
        // 得獎者的名字在任何人數下都不能被截掉（旁邊的部門可以）
        if (!state.startsWith('x-')) expect.soft(m.cutNames, `${where}：名字被截掉`).toEqual([]);
        // 名字的字高至少是畫面高度的 4%；只抽一位（三、四個字的姓名）至少 20%（盤點 #6）
        if (m.nameSize !== null) expect.soft(m.nameSize, `${where}：名字太小`).toBeGreaterThanOrEqual(state === 'draw-one' || state === 'draw-one-four' || state === 'draw-one-void' ? 0.2 : 0.04);
        if (state === 'blackout') {
          await expect(page.locator('.stage-sheet')).toHaveCount(0);
          await expect(page.getByTestId('trial-mark')).toBeVisible();
        }
        if (SHOTS && KEY_SHOTS.includes(state)) await page.screenshot({ path: `${SHOTS}/b-${theme}-${state}-${size.width}.png` });
      }
    }
    if (SHOTS) writeFileSync(`${SHOTS}/b-measure-${theme}.json`, JSON.stringify(report, null, 1));
  });

  test(`舞台樣張・${theme}：主辦主色換成各種顏色、加背景圖，每個畫面的字對比都在 4.5 以上`, async ({ page }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 1280, height: 720 });
    for (const primary of ['', '#123e9c', '#ffff00', '#ffffff', '#000000']) {
      for (const state of [...STATES, 'winners-3', 'winners-x-20']) {
        await open(page, { theme, state, primary, logo: '1', bg: primary === '#123e9c' ? '1' : '0', marks: '1' });
        const worst = await worstTextContrast(page.getByTestId('stage-scene'));
        expect.soft(worst.ratio, `${theme} ${state} 主色「${primary || '預設'}」：${worst.text}（${worst.color} 在 ${worst.background} 上）`).toBeGreaterThanOrEqual(4.5);
        await expectMainText(page, state, `${theme} ${state} 主色「${primary || '預設'}」`);
        // 得獎者總覽放不下的部門會整個收起來，量法不同，版面在 t11 檢查
        if (primary === '#123e9c' && !state.startsWith('winners-')) {
          const m = await measure(page);
          expect.soft([...m.out, ...m.clipped, ...m.squeezed, ...m.outside], `${theme} ${state} 有背景圖`).toEqual([]);
        }
      }
    }
    // 公布答案：錯的選項不用透明度淡掉（字還是看得清楚），正解有「正解」兩個字
    await open(page, { theme, state: 'quiz-reveal' });
    const wrong = page.locator('.quiz-opt[data-state="wrong"]').first();
    expect(await wrong.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
    expect(await page.getByTestId('stage-quiz-right').evaluate((el) => getComputedStyle(el, '::after').content)).toContain('正解');
    // 四個選項：字母、形狀、顏色三樣都在
    await open(page, { theme, state: 'quiz-open' });
    await expect(page.locator('.quiz-opt .qopt-letter')).toHaveText(['A', 'B', 'C', 'D']);
    expect(await page.locator('.quiz-opt .qshape').evaluateAll((els) => els.map((e) => e.getAttribute('data-shape')))).toEqual(['circle', 'square', 'triangle', 'star']);
    expect(new Set(await page.locator('.quiz-key').evaluateAll((els) => els.map((e) => getComputedStyle(e).backgroundColor))).size).toBe(4);

    if (SHOTS) {
      // 總覽：一頁排 12 個畫面（每個是原畫面等比例縮小），逐張打開看
      await page.setViewportSize({ width: 1920, height: 1080 });
      for (let i = 0; i < STATES.length; i += 12) {
        await open(page, { theme, sheet: STATES.slice(i, i + 12).join(','), cols: '3', logo: '1', marks: i === 0 ? '1' : '0' });
        await page.screenshot({ path: `${SHOTS}/b-sheet-${theme}-${i / 12 + 1}.png`, fullPage: true });
      }
      await open(page, { theme, sheet: ['standby', 'welcome-qr', 'draw-one', 'draw-50', 'quiz-open', 'quiz-reveal'].join(','), cols: '3', logo: '1', bg: '1', primary: '#123e9c' });
      await page.screenshot({ path: `${SHOTS}/b-sheet-${theme}-bg.png`, fullPage: true });
    }
  });
}
