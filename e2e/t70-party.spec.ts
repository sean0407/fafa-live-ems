import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';
import preact from '@preact/preset-vite';
import { fakeAdmin, serveAdmin } from './fake-admin';
import { FAKE_EVENT, fakeConsole, serveConsole, type FakeOptions, CALLED, RACE } from './fake-console';
import { bingoCard } from '@fafa/core/bingo';
import { expectMobileLayoutOk, openAdmin } from './helpers';

// 團康遊戲（AC-GAM-01～04、10）：後台開關、控台一顆大按鈕走完一場、大螢幕、手機。伺服器是假的。設 SHOTS=資料夾 會存截圖。

const SHOTS = process.env.SHOTS;
const shake = (over: object = {}) => ({ ...base, kind: 'shake', n: 0, left: null, phase: 'open', at: Date.now() - 10, end: Date.now() + 60_000, in: true, ...over });
const THEMES = ['roundtable', 'ticket', 'newspaper', 'broadcast', 'blank'] as const;
let admin: { server: ViteDevServer; base: string }, live: { server: ViteDevServer; base: string }, phone: ViteDevServer, phoneBase = '';
test.beforeAll(async ({}, info) => {
  admin = await serveAdmin();
  live = await serveConsole();
  phone = await createServer({ configFile: false, root: resolve('apps/attendee'), base: '/a/', plugins: [preact()], cacheDir: info.outputPath('vite'), logLevel: 'error', server: { host: '127.0.0.1', port: 0 } });
  await phone.listen();
  const at = phone.httpServer!.address();
  phoneBase = `http://127.0.0.1:${typeof at === 'object' && at ? at.port : 0}`;
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});
test.afterAll(async () => { await admin?.server.close(); await phone?.close(); await live?.server.close(); });
const shot = async (page: Page, name: string) => { if (SHOTS) { await page.waitForTimeout(700); await page.screenshot({ path: `${SHOTS}/t70-${name}.png` }); } };

// ---- 後台 ----
for (const width of [320, 375, 1366]) {
  test(`AC-GAM-01 後台 ${width}：預設關，打開就存`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await fakeAdmin(page, { people: 20 });
    await page.goto(`${admin.base}/app/`);
    await page.getByRole('button', { name: '管理' }).click();
    await expect(page.getByTestId('overview')).toHaveAttribute('data-ready', 'yes');
    await openAdmin(page, 'party');
    await expect(page.getByTestId('party-off')).toHaveAttribute('aria-pressed', 'true');
    await page.getByTestId('party-on').click();
    await expect(page.getByTestId('party-on')).toHaveAttribute('aria-pressed', 'true');
    if (width < 700) await expectMobileLayoutOk(page);
    await shot(page, `admin-${width}`);
  });
}

// ---- 控台 ----
async function desk(page: Page, o: FakeOptions, width: number) {
  await page.setViewportSize({ width, height: width < 700 ? 800 : 860 });
  const fake = await fakeConsole(page, { people: 120, ...o });
  await page.goto(`${live.base}/live/console/${FAKE_EVENT}`);
  await expect(page.getByTestId('work-draw')).toBeVisible();
  return fake;
}
test('AC-GAM-01 沒打開：控台沒有遊戲分頁', async ({ page }) => {
  await desk(page, {}, 1366);
  await page.waitForTimeout(500);
  await expect(page.getByTestId('work-party')).toHaveCount(0);
});
for (const width of [320, 375, 1280, 1366, 1440]) {
  test(`AC-GAM-02、03 控台 ${width}：選猜拳、投放，一顆按鈕走到贏家`, async ({ page }) => {
    await desk(page, { party: true }, width);
    await page.getByTestId('work-party').click();
    await expect(page.getByTestId('cue').getByTestId('stage-party')).toBeVisible();
    // 分頁的字不能被切掉
    expect(await page.getByTestId('work-party').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await shot(page, `con-${width}-0-setup`);
    await page.getByTestId('party-start').click();
    const main = page.getByTestId('party-main');
    await expect(main).toHaveText('開始第 1 輪');
    await expect(page.getByTestId('console-scene')).toHaveText('遊戲');
    await main.click();
    await expect(main).toHaveText('提前截止', { timeout: 5000 });
    await shot(page, `con-${width}-1-open`);
    // 還沒公布：控台也看不到系統的拳與各選項人數
    await expect(page.getByTestId('party-result')).toHaveCount(0);
    await main.click();
    await expect(main).toHaveText('系統出拳');
    await main.click();
    await expect(page.getByTestId('party-result')).toContainText('系統出剪刀・留下 41 人');
    await shot(page, `con-${width}-2-reveal`);
    await expect(main).toHaveText('開始第 2 輪');
    await main.click();
    await expect(main).toHaveText('提前截止', { timeout: 5000 });
    await main.click();
    await main.click();
    await expect(main).toHaveText('公布贏家');
    await main.click();
    await expect(page.getByTestId('party-winners')).toContainText('歐陽小明');
    if (width < 700) await expectMobileLayoutOk(page);
    await shot(page, `con-${width}-3-final`);
    await main.click();
    await expect(page.getByTestId('party-start')).toBeVisible();
  });
}

// ---- 大螢幕 ----
const base = { game: 'p1', step: 3, round: 1, no: 2, keep: 1, tie: false, left: 48 };
const now = () => Date.now();
const SONG = { ...base, kind: 'song', n: 0, left: null, won: 0, song: { total: 8, buzz: true } };
const VIEWS: [string, () => Record<string, unknown>][] = [
  ['lobby', () => ({ ...base, kind: 'rps', n: 3, no: 0, left: null, phase: 'lobby' })],
  ['ready', () => ({ ...base, kind: 'rps', n: 3, phase: 'ready', readyUntil: now() + 60_000 })],
  ['open', () => ({ ...base, kind: 'rps', n: 3, phase: 'open', at: now() - 10, end: now() + 60_000, count: 30, phones: 48 })],
  ['reveal', () => ({ ...base, kind: 'rps', n: 3, phase: 'reveal', sys: 1, dist: [12, 10, 26], left: 26, void: false })],
  ['void', () => ({ ...base, kind: 'rps', n: 3, phase: 'reveal', sys: 2, dist: [0, 3, 2], left: 5, void: true })],
  ['number10', () => ({ ...base, kind: 'number', n: 10, phase: 'open', at: now() - 10, end: now() + 60_000, count: 30, phones: 48 })],
  ['number8', () => ({ ...base, kind: 'number', n: 8, phase: 'reveal', sys: 6, dist: [9, 1, 2, 3, 4, 5, 12, 12], left: 12, void: false })],
  ['number2', () => ({ ...base, kind: 'number', n: 2, phase: 'reveal', sys: 0, dist: [3, 4], left: 3, void: false })],
  ['shake-ready', () => ({ ...base, kind: 'shake', n: 0, left: null, phase: 'ready', readyUntil: now() + 60_000 })],
  ['shake-open', () => ({ ...base, kind: 'shake', n: 0, left: null, phase: 'open', at: now() - 10, end: now() + 20_000, count: 86, phones: 110, rows: RACE, avg: false })],
  ['shake-few', () => ({ ...base, kind: 'shake', n: 0, left: null, phase: 'closed', count: 9, rows: [['貴賓暨長官親友桌（靠舞台）', 12.5, 1], ['第 2 桌', 0, 2]], avg: true })],
  ['shake-final', () => ({ ...base, kind: 'shake', n: 0, left: null, phase: 'final', rows: RACE, avg: false })],
  ['shake-tie', () => ({ ...base, kind: 'shake', n: 0, left: null, phase: 'final', rows: Array.from({ length: 30 }, (_, i) => [`第 ${i + 1} 桌`, i < 9 ? 160 : 3, i < 9 ? 1 : 10]), avg: false })],
  ['shake-lobby', () => ({ ...base, kind: 'shake', n: 0, no: 0, left: null, phase: 'lobby' })],
  ['bingo-lobby', () => ({ ...base, kind: 'bingo', n: 75, no: 0, left: null, phase: 'lobby', lines: 2, called: [], won: 0 })],
  ['bingo-first', () => ({ ...base, kind: 'bingo', n: 75, no: 1, left: null, phase: 'reveal', lines: 1, called: [42], won: 0, near: 0 })],
  ['bingo-many', () => ({ ...base, kind: 'bingo', n: 75, no: 20, left: null, phase: 'reveal', lines: 1, called: CALLED, won: 0, near: 128 })],
  ['bingo-won', () => ({ ...base, kind: 'bingo', n: 75, no: 20, left: null, phase: 'reveal', lines: 1, called: CALLED, won: 3, near: 41 })],
  ['bingo-final5', () => ({ ...base, kind: 'bingo', n: 75, no: 20, left: null, phase: 'final', called: CALLED, won: 5, winners: Array.from({ length: 5 }, (_, i) => ({ n: i % 2 ? '李○哲' : '亞歷山卓拉小熊維尼', t: `第 ${i + 1} 桌` })) })],
  ['bingo-final20', () => ({ ...base, kind: 'bingo', n: 75, no: 20, left: null, phase: 'final', called: CALLED, won: 20, winners: Array.from({ length: 20 }, (_, i) => ({ n: i % 3 ? '李○哲' : '亞歷山卓拉小熊維尼', t: i % 4 ? String(i + 1) : null })) })],
  ['song-lobby', () => ({ ...SONG, no: 0, phase: 'lobby' })],
  ['song-ready', () => ({ ...SONG, no: 0, phase: 'ready', readyUntil: now() + 60_000 })],
  ['song-open', () => ({ ...SONG, phase: 'open', at: now() - 10, end: now() + 30_000 })],
  ['song-who', () => ({ ...SONG, phase: 'closed', song: { ...SONG.song, who: { n: '亞歷山卓拉小熊維尼', t: '貴賓暨長官親友桌（靠舞台）', ms: 820 } } })],
  ['song-stop', () => ({ ...SONG, phase: 'closed' })],
  ['song-title', () => ({ ...SONG, phase: 'reveal', song: { ...SONG.song, title: '明天會更好', who: { n: '李○哲', t: '3', ms: 820 } } })],
  ['song-long', () => ({ ...SONG, phase: 'reveal', song: { ...SONG.song, title: 'Unchained Melody 現…' } })],
  ['song-final', () => ({ ...SONG, phase: 'final', won: 12, rows: Array.from({ length: 12 }, (_, i) => [i % 3 ? '李○哲' : '亞歷山卓拉小熊維尼', 12 - i, i + 1]) })],
  ['final1', () => ({ ...base, kind: 'rps', n: 3, phase: 'final', winners: [{ n: '歐陽○明', t: '12' }] })],
  ['final3', () => ({ ...base, kind: 'rps', n: 3, phase: 'final', keep: 3, winners: [{ n: '亞歷山卓拉小熊維尼', t: '第 12 桌靠舞台' }, { n: '李○哲', t: null }, { n: 'Alexandra', t: '3' }] })],
];
for (const theme of THEMES) {
  test(`AC-GAM-10 大螢幕 ${theme}：每一步都放得下，不出現「測試」`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    const fake = await fakeConsole(page, { people: 120, party: true, theme, ...(theme === 'blank' ? { solid: true } : {}) } as FakeOptions);
    await page.goto(`${live.base}/live/stage/${FAKE_EVENT}`);
    await expect(page.getByTestId('stage-scene')).toBeVisible();
    await page.waitForTimeout(400);
    for (const [name, v] of VIEWS) {
      await fake.say({ t: 'party', v: v() });
      await fake.say({ t: 'scene', s: 'party' });
      const panel = page.getByTestId('stage-party');
      await expect(panel).toBeVisible();
      await expect(panel).toHaveAttribute('data-phase', (v().phase as string));
      await page.waitForTimeout(700);
      await shot(page, `stage-${theme}-${name}`);
      const out = await panel.evaluate((el) => {
        const f = el.closest('.stage-frame')!.getBoundingClientRect();
        return [...el.querySelectorAll('p, span, .party-opt, svg, li')].filter((x) => { const r = x.getBoundingClientRect(); return r.width > 0 && (r.left < f.left - 1 || r.right > f.right + 1 || r.top < f.top - 1 || r.bottom > f.bottom + 1); }).map((x) => x.className.toString());
      });
      expect(out, `${theme} ${name} 超出畫面`).toEqual([]);
      const inside = await panel.evaluate((el) => [...el.querySelectorAll('.party-opt')].flatMap((x) => { const b = x.getBoundingClientRect(); return [...x.children].filter((c) => { const r = c.getBoundingClientRect(); return r.top < b.top - 1 || r.bottom > b.bottom + 1 || r.left < b.left - 1 || r.right > b.right + 1; }).map((c) => c.textContent); }));
      // 抖抖樂的每一桌各佔一列，不能疊在一起，也不能壓到下面的字
      const race = await panel.evaluate((el) => { const f = el.querySelector('.stage-foot')?.getBoundingClientRect().top ?? 0; const y = [...el.querySelectorAll('.race li')].map((x) => x.getBoundingClientRect()).sort((a, b) => a.top - b.top); return y.filter((r, i) => r.height < 24 || r.bottom > f + 1 || (i > 0 && r.top < y[i - 1]!.bottom - 1)).length; });
      expect(race, `${theme} ${name} 各桌疊在一起`).toBe(0);
      expect(inside, `${theme} ${name} 選項裡的字被擠出去`).toEqual([]);
      await expect(page.locator('body')).not.toContainText('測試');
    }
  });
}

// ---- 手機 ----
const token = () => `${Buffer.from(JSON.stringify({ a: 'attendee-1', x: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.sig`;
async function attend(page: Page, o: { theme?: string; checkedIn?: boolean; first?: object; table?: string | null }, width: number) {
  const sent: { t: string; q?: number; c?: number; id?: string }[] = [];
  const room: { ws: WebSocketRoute | null; ack: boolean } = { ws: null, ack: true };
  await page.setViewportSize({ width, height: 568 });
  await page.route('**/api/a/abcd2345/session', (route) => route.fulfill({ json: {
    token: token(), eventId: '00000000-0000-4000-8000-000000000001', shard: 0, eventName: '2027 春酒晚會', you: { name: '林志強', table: o.table === undefined ? '第 3 桌' : o.table }, seats: null,
    look: { theme: o.theme ?? 'roundtable', primary: '#d9232e', onPrimary: '#ffffff', trial: false, rehearsal: false, logo: null, bg: null, bgSmall: null, seatmap: null },
    checkedIn: o.checkedIn ?? true, selfCheckin: 'static', checkin: 'open', prizes: [] } }));
  await page.route('**/api/a/prizes', (route) => route.fulfill({ json: { prizes: [] } }));
  await page.routeWebSocket(/\/ws\/a\//, (ws) => { room.ws = ws; ws.onMessage((raw) => {
    const m = JSON.parse(String(raw)) as { t: string; c?: number; q?: number; id?: string };
    if (m.t === 'hello') ws.send(JSON.stringify({ t: 'welcome', now: Date.now(), seq: 1, scene: 'party', quiz: null, party: o.first ?? null }));
    if (m.t === 'time') ws.send(JSON.stringify({ t: 'time', c: m.c, s: Date.now() }));
    if (m.t === 'ping') ws.send(JSON.stringify({ t: 'pong' }));
    if (m.t === 'shake' || m.t === 'buzz') sent.push(m);
    if (m.t === 'answer') { sent.push(m); if (room.ack) ws.send(JSON.stringify({ t: 'answer.ok', id: m.id })); }
  }); });
  await page.goto(`${phoneBase}/a/abcd2345#t=personal-code-1`);
  await expect(page.getByTestId('attendee-page')).toBeVisible();
  return { sent, room, say: (m: object) => room.ws!.send(JSON.stringify(m)) };
}
const open = (over: object = {}) => ({ ...base, kind: 'rps', n: 3, phase: 'open', at: Date.now() - 10, end: Date.now() + 60_000, in: true, ...over });

for (const width of [320, 375]) for (const theme of THEMES) {
  test(`AC-GAM-03 手機 ${width} ${theme}：三顆大按鈕，送出後還能改，公布後看得到自己留下了沒`, async ({ page }) => {
    const p = await attend(page, { theme, first: open() }, width);
    const btn = page.getByTestId('party-option');
    await expect(btn).toHaveCount(3);
    for (const b of await btn.all()) { const r = (await b.boundingBox())!; expect(r.height).toBeGreaterThanOrEqual(72); expect(r.y + r.height).toBeLessThanOrEqual(568); }
    await btn.nth(1).click();
    await expect(page.getByTestId('party-chosen')).toHaveText('已選石頭，還能改');
    await btn.nth(2).click();
    await expect(btn.nth(2)).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('party-chosen')).toHaveText('已選布，還能改');
    expect(p.sent.map((m) => m.c)).toEqual([1, 2]);
    expect(new Set(p.sent.map((m) => m.id)).size).toBe(2);
    await expectMobileLayoutOk(page);
    await shot(page, `phone-${theme}-${width}-open`);
    p.say({ t: 'party', v: open({ phase: 'closed', step: 5 }) });
    await expect(page.getByTestId('attendee-party')).toContainText('你出布，等主持人公布');
    p.say({ t: 'party', v: open({ phase: 'reveal', step: 6, sys: 1, void: false, left: 26 }) });
    await expect(page.getByTestId('party-result')).toContainText('你留下來了！');
    await shot(page, `phone-${theme}-${width}-in`);
    p.say({ t: 'party', v: open({ phase: 'reveal', step: 6, sys: 0, void: false, left: 26, in: false }) });
    await expect(page.getByTestId('party-result')).toContainText('請坐下');
    await expectMobileLayoutOk(page);
    await expect(page.locator('body')).not.toContainText('測試');
  });
}

for (const n of [2, 5, 10]) {
  test(`AC-GAM-04 手機 320：猜號碼 1 到 ${n}，一頁按得到`, async ({ page }) => {
    const p = await attend(page, { first: open({ kind: 'number', n }) }, 320);
    await expect(page.getByTestId('party-option')).toHaveCount(n);
    await page.getByTestId('party-option').last().click();
    await expect(page.getByTestId('party-chosen')).toHaveText(`已選 ${n}，還能改`);
    expect(p.sent.at(-1)?.c).toBe(n - 1);
    const r = (await page.getByTestId('party-option').last().boundingBox())!;
    expect(r.y + r.height).toBeLessThanOrEqual(568);
    await expectMobileLayoutOk(page);
    await shot(page, `phone-number-${n}`);
  });
}

test('AC-GAM-02 還沒報到不能玩；淘汰的人只看得到請坐著看；重新連上照伺服器存的顯示', async ({ page }) => {
  await attend(page, { checkedIn: false, first: open() }, 320);
  await expect(page.getByTestId('attendee-party')).toContainText('先報到才能玩');
  await expect(page.getByTestId('party-option')).toHaveCount(0);
  await page.unrouteAll(); await page.goto('about:blank');
  const p = await attend(page, { first: open({ in: false }) }, 320);
  await expect(page.getByTestId('party-out')).toBeVisible();
  await expect(page.getByTestId('party-option')).toHaveCount(0);
  p.say({ t: 'party', v: open() });
  p.say({ t: 'you.pick', game: 'p1', round: 1, c: 0 });
  await expect(page.getByTestId('party-chosen')).toHaveText('已選剪刀，還能改');
  await expect(page.getByTestId('party-option').first()).toHaveAttribute('aria-pressed', 'true');
  expect(p.sent).toEqual([]);
});

test('網路不穩：沒收到回覆會用同一個編號再送，改了就送新的', async ({ page }) => {
  const p = await attend(page, { first: open() }, 375);
  p.room.ack = false;
  await page.getByTestId('party-option').first().click();
  await expect.poll(() => p.sent.length, { timeout: 6000 }).toBeGreaterThanOrEqual(2);
  expect(new Set(p.sent.map((m) => m.id)).size).toBe(1);
  p.room.ack = true;
  await page.getByTestId('party-option').nth(1).click();
  await expect(page.getByTestId('party-chosen')).toHaveText('已選石頭，還能改');
  expect(p.sent.at(-1)?.c).toBe(1);
});

test('改得太晚：回到伺服器算數的那一個；截止時照伺服器說的，不會顯示沒有選', async ({ page }) => {
  const p = await attend(page, { first: open() }, 320);
  await page.getByTestId('party-option').first().click();
  await expect(page.getByTestId('party-chosen')).toHaveText('已選剪刀，還能改');
  p.room.ack = false;
  await page.getByTestId('party-option').nth(1).click();
  await expect.poll(() => p.sent.at(-1)?.c).toBe(1);
  p.say({ t: 'answer.no', id: p.sent.at(-1)!.id, why: 'late' });
  await expect(page.getByTestId('party-chosen')).toHaveText('沒改到，還是剪刀');
  // 又改了一次、還沒收到回覆就截止：先給畫面，再告訴它真正算數的
  await page.getByTestId('party-option').nth(2).click();
  p.say({ t: 'party', v: { ...open(), phase: 'closed', step: 4 } });
  p.say({ t: 'you.pick', game: 'p1', round: 1, c: 0 });
  await expect(page.getByTestId('attendee-party')).toContainText('你出剪刀');
  p.say({ t: 'you.pick', game: 'p1', round: 1, c: -1 });
  await expect(page.getByTestId('attendee-party')).toContainText('這一輪你沒有選');
});

test('一秒內改很多次：只送最後一個，不會多到被斷線', async ({ page }) => {
  const p = await attend(page, { first: open() }, 320);
  await page.getByTestId('party-option').first().waitFor();
  await page.evaluate(async () => { const b = [...document.querySelectorAll<HTMLElement>('[data-testid=party-option]')]; for (let i = 0; i < 20; i++) { b[i % 3]!.click(); await new Promise((r) => setTimeout(r, 40)); } });
  await expect(page.getByTestId('party-chosen')).toHaveText('已選石頭，還能改');
  expect(p.sent.at(-1)?.c).toBe(1);
  expect(p.sent.length).toBeLessThanOrEqual(5);
});

test('控台連點兩下：第二下不會變成取消倒數', async ({ page }) => {
  await desk(page, { party: true }, 1366);
  await page.getByTestId('work-party').click();
  await page.getByTestId('party-start').click();
  const main = page.getByTestId('party-main');
  await expect(main).toHaveText('開始第 1 輪');
  await expect(main).toBeEnabled();
  await main.click();
  await expect(main).toHaveText('取消倒數');
  await expect(main).toBeDisabled();
  await expect(main).toHaveText('提前截止', { timeout: 6000 });
});

// ---- 手機抖抖樂（AC-GAM-05） ----
for (const width of [320, 1366]) {
  test(`AC-GAM-05 控台 ${width}：抖抖樂選秒數與算法，看得到各桌，公布名次`, async ({ page }) => {
    await desk(page, { party: true }, width);
    await page.getByTestId('work-party').click();
    await page.getByTestId('party-kind-shake').click();
    await expect(page.getByTestId('cue').getByTestId('stage-party')).toContainText('手機抖抖樂');
    await expect(page.getByTestId('party-limit')).toHaveValue('20');
    await page.getByTestId('party-avg').selectOption('1');
    if (width < 700) await expectMobileLayoutOk(page);
    await shot(page, `con-shake-${width}-0`);
    await page.getByTestId('party-start').click();
    const main = page.getByTestId('party-main');
    await main.click();
    await expect(main).toHaveText('提前截止', { timeout: 6000 });
    await expect(page.getByTestId('party-rows')).toContainText('第 12 桌');
    await shot(page, `con-shake-${width}-1`);
    await main.click();
    await expect(main).toHaveText('公布名次');
    await main.click();
    await expect(main).toHaveText('結束這一場');
    if (width < 700) await expectMobileLayoutOk(page);
    await shot(page, `con-shake-${width}-2`);
  });
}

/** 假裝手機被搖：一下重、一下輕 */
const wave = (page: Page, times: number) => page.evaluate(async (k) => {
  await new Promise((r) => setTimeout(r, 300)); // 等畫面開始聽動作感應
  for (let i = 0; i < k; i++) for (const x of [15, 0]) {
    // WebKit 不給自己建 DeviceMotionEvent，用一般事件帶同樣的欄位
    window.dispatchEvent(Object.assign(new Event('devicemotion'), { acceleration: { x, y: 0, z: 0 }, accelerationIncludingGravity: null }));
    await new Promise((r) => setTimeout(r, 60));
  }
}, times);
for (const width of [320, 375]) {
  test(`AC-GAM-05 手機 ${width}：搖一下算一下，每秒送總數；點畫面也算；時間到就停，照伺服器算數的顯示`, async ({ page }) => {
    await page.addInitScript(() => { (DeviceMotionEvent as unknown as { requestPermission: () => Promise<string> }).requestPermission = async () => 'granted'; });
    const p = await attend(page, { first: shake() }, width);
    await expect(page.getByTestId('shake-allow')).toHaveCount(0);
    await expect(page.getByTestId('shake-pad')).toBeVisible();
    await wave(page, 5);
    await expect(page.getByTestId('shake-count')).toHaveText('5');
    await page.getByTestId('shake-pad').click();
    await expect(page.getByTestId('shake-count')).toHaveText('6');
    await expect.poll(() => (p.sent.at(-1) as { n?: number } | undefined)?.n, { timeout: 3000 }).toBe(6);
    await shot(page, `phone-shake-${width}-open`);
    await expectMobileLayoutOk(page);
    p.say({ t: 'party', v: shake({ phase: 'closed', step: 5 }) });
    p.say({ t: 'you.pick', game: 'p1', round: 1, c: 4 });
    await expect(page.getByTestId('attendee-party')).toContainText('你搖了 4 下');
    await wave(page, 2);
    await expect(page.getByTestId('attendee-party')).toContainText('你搖了 4 下');
    p.say({ t: 'party', v: shake({ phase: 'final', step: 6, rows: [['第 1 桌', 90, 1], ['第 3 桌', 80, 2]] }) });
    await expect(page.getByTestId('party-result')).toContainText('第 3 桌第 2 名');
    await shot(page, `phone-shake-${width}-final`);
  });
}

test('AC-GAM-05 iPhone 要先按「開始」才能感應；不允許也能點畫面玩', async ({ page }) => {
  await page.addInitScript(() => { (DeviceMotionEvent as unknown as { requestPermission: () => Promise<string> }).requestPermission = async () => (window as unknown as { answer?: string }).answer ?? 'denied'; });
  const p = await attend(page, { first: shake({ phase: 'lobby', at: undefined, end: undefined }) }, 320);
  await shot(page, 'phone-shake-ask');
  await page.getByTestId('shake-allow').click();
  await expect(page.getByTestId('attendee-party')).toContainText('開始後一直點畫面就好');
  p.say({ t: 'party', v: shake({ step: 4 }) });
  await expect(page.getByTestId('shake-pad')).toBeVisible();
  await wave(page, 3);
  await expect(page.getByTestId('shake-count')).toHaveText('0');
  await page.getByTestId('shake-pad').click();
  await expect(page.getByTestId('shake-count')).toHaveText('1');
});

test('AC-GAM-05 重新整理接著算；沒有桌次的人說清楚', async ({ page }) => {
  const p = await attend(page, { first: shake() }, 320);
  p.say({ t: 'you.pick', game: 'p1', round: 1, c: 30 });
  await expect(page.getByTestId('shake-count')).toHaveText('30');
  await page.unrouteAll(); await page.goto('about:blank');
  await attend(page, { first: shake(), table: null }, 320);
  await expect(page.getByTestId('shake-no-table')).toBeVisible();
});

// ---- 支援前線（AC-GAM-07、12）：不用手機，斷線也能玩 ----
const TEAM = (over: object = {}) => ({ game: 'g1', kind: 'supply', name: '支援前線', total: 10, step: 2, phase: 'question', idx: 1, at: now() - 5000, teams: Array.from({ length: 24 }, (_, i) => `${i + 1}`), totals: Array.from({ length: 24 }, (_, i) => 90 - i * 3), q: { kind: 'task', text: '三樣有公司 Logo 的東西', options: [], image: null, limit: 60, points: 'standard' }, ...over });
for (const theme of THEMES) {
  test(`AC-GAM-07 大螢幕 ${theme}：開場、出題倒數、時間到、比分都放得下`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    const fake = await fakeConsole(page, { people: 120, party: true, theme, ...(theme === 'blank' ? { solid: true } : {}) } as FakeOptions);
    await page.goto(`${live.base}/live/stage/${FAKE_EVENT}`);
    await page.waitForTimeout(800);
    fake.say({ t: 'scene', s: 'quiz' });
    const long = '三樣有公司 Logo 的東西（不能是識別證）喔';
    const VIEWS: [string, object][] = [
      ['lobby', { phase: 'lobby', idx: -1, q: undefined, at: undefined }], ['ask', {}],
      ['long', { q: { kind: 'task', text: long, options: [], image: null, limit: 60, points: 'double' }, teams: Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 桌`) }],
      ['over', { at: now() - 70_000 }], ['scores', { phase: 'scores', gained: Array.from({ length: 24 }, (_, i) => (i === 2 ? 10 : 0)) }], ['final', { phase: 'final' }],
    ];
    for (const [name, over] of VIEWS) {
      fake.say({ t: 'team', v: TEAM({ step: VIEWS.findIndex((x) => x[0] === name) + 1, ...over }) });
      const panel = page.getByTestId('stage-team');
      await expect(panel).toBeVisible();
      await page.waitForTimeout(900);
      if (name === 'ask') await expect(page.getByTestId('stage-team-left')).toHaveText(/^\d\d$/);
      if (name === 'over') await expect(panel).toContainText('時間到');
      await expect(page.locator('body')).not.toContainText('測試');
      // 每一塊都在畫面裡、字沒有被切掉
      expect(await panel.evaluate((el) => [...el.querySelectorAll('*')].filter((x) => { const r = x.getBoundingClientRect(); return r.width > 0 && !x.closest('[hidden]') && (r.right > innerWidth + 1 || r.bottom > innerHeight + 1 || r.left < -1 || r.top < -1); }).map((x) => x.className || x.tagName))).toEqual([]);
      if (['ask', 'long', 'over'].includes(name)) expect(await panel.evaluate((el) => { const a = el.querySelector('.quiz-text')!.getBoundingClientRect(), b = el.querySelector('.quiz-clock')!.getBoundingClientRect(), f = el.querySelector('.stage-foot')!.getBoundingClientRect(); return a.right <= b.left + 1 && a.bottom <= f.top + 1; })).toBe(true);
      await shot(page, `sup-${theme}-${name}`);
    }
  });
}
for (const width of [320, 375, 1366]) {
  test(`AC-GAM-07 控台 ${width}：投放、出題、點最快的桌、下一項、結束`, async ({ page }) => {
    await desk(page, { party: true, long: width < 700 }, width);
    await page.getByTestId('work-party').click();
    await page.getByTestId('party-kind-supply').click();
    await expect(page.getByTestId('cue').getByTestId('stage-team')).toBeVisible();
    await shot(page, `sup-con-${width}-0`);
    await page.getByTestId('party-start').click();
    const main = page.getByTestId('team-main');
    await expect(main).toHaveText('出第 1 項');
    await main.click();
    await expect(main).toHaveText('計分');
    await expect(page.getByTestId('work-party')).toHaveAttribute('aria-selected', 'true');
    await shot(page, `sup-con-${width}-1`);
    await page.getByRole('checkbox', { name: '第 3 桌 完成', exact: true }).check();
    await main.click();
    await expect(main).toHaveText('出第 2 項');
    if (width < 700) await expectMobileLayoutOk(page);
    await shot(page, `sup-con-${width}-2`);
    // 遊戲還在進行：問答分頁不能開始另一場，也說得出原因
    await page.getByTestId('work-quiz').click();
    await expect(page.getByTestId('quiz-start')).toBeDisabled();
    await page.getByTestId('work-party').click();
    await page.getByRole('button', { name: '結束這一場' }).click();
    await page.getByRole('button', { name: /確定結束/ }).click();
    await expect(main).toHaveText('結束這一場');
    await main.click();
    await expect(page.getByTestId('party-start')).toBeVisible();
  });
}
test('AC-GAM-12 離線：遊戲分頁只剩支援前線，計分存在這台', async ({ page }) => {
  const fake = await desk(page, { party: true }, 1366);
  await page.getByTestId('work-gear').click();
  await page.getByTestId('offline-enter').click();
  await page.getByText(/全部名單都算已到/).click();
  await page.getByTestId('offline-confirm').click();
  await expect(page.getByTestId('offline-area')).toBeAttached();
  await page.getByTestId('work-party').click();
  await expect(page.getByTestId('party-kind-supply')).toBeVisible();
  await expect(page.getByTestId('party-kind-rps')).toHaveCount(0);
  await shot(page, 'sup-off-0');
  await page.getByTestId('offline-game-start').click();
  const main = page.getByTestId('team-main');
  await main.click();
  await expect(main).toHaveText('計分');
  await page.getByRole('checkbox', { name: '第 3 桌 完成', exact: true }).check();
  await main.click();
  await expect(main).toHaveText('出第 2 項');
  await shot(page, 'sup-off-1');
  // 沒有網路時重新整理也接得上
  fake.room.down = true;
  await page.reload();
  await expect(page.getByTestId('team-main')).toHaveText('出第 2 項');
  await expect(page.getByTestId('work-party')).toHaveAttribute('aria-selected', 'true');
});
for (const width of [320, 375, 1366]) {
  test(`AC-GAM-07 後台 ${width}：清單可以改、加、刪，存了還在`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await fakeAdmin(page, { people: 20, long: width < 700 });
    await page.goto(`${admin.base}/app/`);
    await page.getByRole('button', { name: '管理' }).click();
    await expect(page.getByTestId('overview')).toHaveAttribute('data-ready', 'yes');
    await openAdmin(page, 'party');
    await expect(page.getByTestId('task-list')).toHaveCount(0);
    await page.getByTestId('party-on').click();
    await expect(page.getByTestId('task-row')).toHaveCount(3);
    await page.getByRole('button', { name: '加一項' }).click();
    await page.getByRole('button', { name: '儲存清單' }).click();
    await expect(page.getByTestId('task-list')).toContainText('第 4 項：還沒填');
    await page.getByLabel('第 4 項', { exact: true }).fill('一把雨傘');
    await page.getByLabel('第 4 項的秒數').selectOption('90');
    await page.getByRole('button', { name: '刪除第 1 項' }).click();
    if (width < 700) await expectMobileLayoutOk(page);
    await shot(page, `sup-admin-${width}`);
    await page.getByRole('button', { name: '儲存清單' }).click();
    await expect(page.getByTestId('task-list')).toContainText('已儲存。');
    await expect(page.getByLabel('第 3 項', { exact: true })).toHaveValue('一把雨傘');
  });
}

test('審查回歸：同分的桌超過放得下的數量，大螢幕說還有幾桌', async ({ page }) => {
  const fake = await fakeConsole(page, { people: 120, party: true, theme: 'roundtable' } as FakeOptions);
  await page.goto(`${live.base}/live/stage/${FAKE_EVENT}`);
  await expect(page.getByTestId('stage-scene')).toBeVisible();
  await page.waitForTimeout(400);
  await fake.say({ t: 'party', v: { ...base, kind: 'shake', n: 0, left: null, phase: 'final', rows: Array.from({ length: 15 }, (_, i) => [`第 ${i + 1} 桌`, 160, 1]), avg: false } });
  await fake.say({ t: 'scene', s: 'party' });
  await expect(page.getByTestId('stage-party')).toContainText('另外 3 桌同分');
});

// ---- 賓果連線（AC-GAM-06） ----
for (const width of [320, 375, 1366]) {
  test(`AC-GAM-06 控台 ${width}：設幾條線、開號、有人賓果可以先收、公布贏家`, async ({ page }) => {
    await desk(page, { party: true }, width);
    await page.getByTestId('work-party').click();
    await page.getByTestId('party-kind-bingo').click();
    await page.getByTestId('party-lines').selectOption('2');
    await page.getByTestId('party-keep').selectOption('3');
    if (width < 700) await expectMobileLayoutOk(page);
    await shot(page, `con-bingo-${width}-0`);
    await page.getByTestId('party-start').click();
    const main = page.getByTestId('party-main');
    await expect(main).toHaveText('開第 1 個號碼');
    for (const n of [2, 3, 4]) { await expect(main).toBeEnabled(); await main.click(); await expect(main).toHaveText(`開第 ${n} 個號碼`); }
    await expect(page.getByTestId('party-called').locator('li').first()).toHaveText('75');
    await expect(page.getByText('提早結束')).toHaveCount(0);
    if (width < 700) await expectMobileLayoutOk(page);
    await shot(page, `con-bingo-${width}-1`);
    await page.getByTestId('party-wrap').click();
    if (width < 700) await expectMobileLayoutOk(page);
    await shot(page, `con-bingo-${width}-wrap`);
    await page.getByTestId('party-wrap-yes').click();
    await expect(main).toHaveText('結束這一場');
    await expect(page.getByTestId('party-winners')).toContainText('歐陽小明');
    await shot(page, `con-bingo-${width}-2`);
  });
}
for (const width of [320, 375]) for (const theme of THEMES) {
  test(`AC-GAM-06 手機 ${width} ${theme}：號碼自動標記，差幾個、賓果都對；重新整理是同一張`, async ({ page }) => {
    const card = bingoCard('g', 'attendee-1'), row = card.slice(0, 5);
    const v = (over: object) => ({ ...base, kind: 'bingo', n: 75, left: null, lines: 1, in: true, card, phase: 'reveal', won: 0, ...over });
    const p = await attend(page, { first: v({ phase: 'lobby', no: 0, called: [] }), theme }, width);
    await expect(page.getByTestId('bingo-card').locator('li')).toHaveCount(25);
    await expect(page.getByTestId('bingo-card').locator('li[data-on]')).toHaveCount(1);
    p.say({ t: 'party', v: v({ step: 4, no: 4, called: row.slice(0, 4) }) });
    await expect(page.getByTestId('bingo-left')).toHaveText('還差 1 個號碼');
    await expect(page.getByTestId('bingo-last')).toHaveText(String(row[3]));
    await expectMobileLayoutOk(page);
    await shot(page, `phone-bingo-${width}-${theme}-near`);
    p.say({ t: 'party', v: v({ step: 5, no: 5, called: row, won: 1 }) });
    await expect(page.getByTestId('attendee-party')).toHaveAttribute('data-won', '');
    await shot(page, `phone-bingo-${width}-${theme}-won`);
    p.say({ t: 'party', v: v({ step: 6, no: 5, called: row, won: 1, phase: 'final' }) });
    await expect(page.getByTestId('bingo-left')).toHaveText('恭喜，請上台！');
    await expect(page.locator('body')).not.toContainText('測試');
  });
}
test('AC-GAM-06 開始後才報到的人：請等下一場，不給卡', async ({ page }) => {
  await attend(page, { first: { ...base, kind: 'bingo', n: 75, left: null, lines: 1, in: false, phase: 'reveal', no: 3, called: [1, 2, 3], won: 0 } }, 320);
  await expect(page.getByTestId('bingo-wait')).toHaveText('這一場已經開始了，下一場再一起玩。');
  await expect(page.getByTestId('bingo-card')).toHaveCount(0);
});

// ---- 前奏搶答（AC-GAM-08） ----
const LIST = [{ id: 'my-0000000a', name: '月亮代表我的心' }, { id: 'my-0000000b', name: 'Unchained Melody 現…' }, { id: 'my-0000000c', name: '暖場音樂' }];
for (const width of [320, 375, 1280, 1366]) {
  test(`AC-GAM-08 控台 ${width}：選歌、勾授權、放、搶到、答錯、答對、公布名次`, async ({ page }) => {
    const fake = await desk(page, { party: true }, width);
    await page.getByTestId('work-party').click();
    await page.getByTestId('party-kind-song').click();
    await expect(page.getByTestId('song-none')).toBeVisible();
    await expect(page.getByTestId('party-start')).toBeDisabled();
    fake.say({ t: 'songs', v: LIST });
    await expect(page.getByTestId('song-pick')).toHaveCount(3);
    await page.getByTestId('song-pick').nth(2).uncheck();
    await expect(page.getByTestId('party-start')).toBeDisabled();
    await page.getByTestId('song-licensed').check();
    if (width < 700) await expectMobileLayoutOk(page);
    await shot(page, `con-song-${width}-0`);
    await page.getByTestId('party-start').click();
    const main = page.getByTestId('party-main');
    await expect(main).toHaveText('放第 1 首');
    await main.click();
    await expect(main).toHaveText('停');
    await expect(page.getByTestId('song-title')).toHaveText('這首是月亮代表我的心');
    await shot(page, `con-song-${width}-1`);
    await main.click();
    await expect(page.getByTestId('song-who')).toContainText('歐陽小明');
    await expect(main).toHaveText('答對');
    if (width < 700) await expectMobileLayoutOk(page);
    await shot(page, `con-song-${width}-2`);
    await page.getByTestId('song-wrong').click();
    await expect(main).toHaveText('停');
    await main.click();
    await expect(main).toHaveText('答對');
    await main.click();
    await expect(main).toHaveText('放第 2 首');
    await shot(page, `con-song-${width}-3`);
    await page.getByTestId('party-wrap').click();
    await page.getByTestId('party-ask-yes').click();
    await expect(page.getByTestId('party-rows')).toContainText('歐陽小明');
    await expect(main).toHaveText('結束這一場');
    await main.click();
    await expect(page.getByTestId('party-start')).toBeVisible();
  });
}
for (const width of [320, 375]) for (const theme of THEMES) {
  test(`AC-GAM-08 手機 ${width} ${theme}：開始才能按，按一次就好；輪到自己、答過了都說得清楚`, async ({ page }) => {
    const v = (phase: string, over: object = {}, song: object = {}) => ({ ...SONG, phase, in: true, song: { ...SONG.song, ...song }, ...over });
    const p = await attend(page, { theme, first: v('open', { at: Date.now() - 500, end: Date.now() + 30_000 }) }, width);
    const pad = page.getByTestId('song-pad');
    const box = (await pad.boundingBox())!;
    expect(box.height).toBeGreaterThan(200); expect(box.y + box.height).toBeLessThanOrEqual(568);
    await shot(page, `phone-song-${width}-${theme}-open`);
    await pad.click();
    await pad.click();
    await expect(pad).toContainText('搶了！');
    await expect.poll(() => p.sent.filter((m) => m.t === 'buzz').length).toBeGreaterThan(1);
    expect(new Set(p.sent.filter((m) => m.t === 'buzz').map((m) => JSON.stringify(m))).size).toBe(1);
    p.say({ t: 'party', v: v('closed', { step: 4 }, { mine: true }) });
    await expect(page.getByTestId('party-result')).toContainText('你最快！');
    await expectMobileLayoutOk(page);
    await shot(page, `phone-song-${width}-${theme}-mine`);
    p.say({ t: 'party', v: v('open', { step: 5, round: 2, at: Date.now() - 100, end: Date.now() + 30_000 }, { tried: true }) });
    await expect(page.getByTestId('song-tried')).toBeVisible();
    await expect(pad).toHaveCount(0);
    p.say({ t: 'party', v: v('reveal', { step: 6 }, { title: '月亮代表我的心' }) });
    await expect(page.getByTestId('party-result')).toContainText('月亮代表我的心');
    await expect(page.locator('body')).not.toContainText('測試');
  });
}
test('AC-GAM-08 離線：不用手機也能玩，歌名公布前大螢幕看不到；重新整理接得上', async ({ page, context, browserName }) => {
  // 測試用的 WebKit 存不了檔案（IndexedDB 不收 Blob），歌放不進去；一般的 Safari 可以
  test.skip(browserName === 'webkit');
  const fake = await desk(page, { party: true }, 1366);
  await page.getByTestId('work-music').click();
  await page.getByTestId('song-file').setInputFiles(['e2e/fixtures/song-a.mp3', 'e2e/fixtures/song-b.mp3']);
  await expect(page.getByTestId('song-row')).toHaveCount(2);
  await page.getByTestId('work-gear').click();
  await page.getByTestId('offline-enter').click();
  await page.getByText(/全部名單都算已到/).click();
  await page.getByTestId('offline-confirm').click();
  await expect(page.getByTestId('offline-area')).toBeAttached();
  const stage = await context.newPage();
  await stage.setViewportSize({ width: 1280, height: 720 });
  await stage.addInitScript(() => {
    const real = window.Audio, all: HTMLAudioElement[] = [];
    (window as unknown as { songs: HTMLAudioElement[] }).songs = all;
    window.Audio = function (src?: string) { const a = new real(src); if (src) all.push(a); return a; } as unknown as typeof Audio;
  });
  const other = await fakeConsole(stage, { people: 120, party: true, report: true });
  other.room.down = true;
  await stage.goto(`${live.base}/live/stage/${FAKE_EVENT}`);
  const playing = () => stage.evaluate(() => (window as unknown as { songs: HTMLAudioElement[] }).songs.filter((a) => !a.paused).length);
  await page.getByTestId('work-party').click();
  await page.getByTestId('party-kind-song').click();
  await page.getByTestId('song-licensed').check();
  await shot(page, 'song-off-0');
  await page.getByTestId('offline-game-start').click();
  const main = page.getByTestId('party-main');
  await expect(stage.getByTestId('stage-party')).toHaveAttribute('data-phase', 'lobby');
  await main.click();
  await expect(main).toHaveText('停', { timeout: 10_000 });
  await expect(stage.getByTestId('stage-party')).toHaveAttribute('data-phase', 'open');
  await stage.mouse.click(640, 360);
  await expect.poll(playing).toBe(1);
  await expect(stage.getByTestId('stage-scene')).not.toContainText('song-a');
  await shot(stage, 'song-off-stage');
  await main.click();
  await expect.poll(playing).toBe(0);
  await page.getByTestId('song-wrong').click();
  await expect.poll(playing).toBe(1);
  fake.room.down = true;
  await page.reload();
  await expect(main).toHaveText('停');
  await main.click();
  await expect(main).toHaveText('公布歌名');
  await expect(main).toBeEnabled();
  await main.click();
  await expect(stage.getByTestId('stage-song-title')).toHaveText('song-a');
  await expect(main).toHaveText('放第 2 首');
  await shot(page, 'song-off-1');
});
