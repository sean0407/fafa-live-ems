import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';
import preact from '@preact/preset-vite';
import { fakeAdmin, serveAdmin } from './fake-admin';
import { FAKE_EVENT, fakeConsole, serveConsole, type FakeOptions } from './fake-console';
import { expectMobileLayoutOk, openAdmin } from './helpers';

// 團康遊戲（AC-GAM-01～04、10）：後台開關、控台一顆大按鈕走完一場、大螢幕、手機。伺服器是假的。設 SHOTS=資料夾 會存截圖。

const SHOTS = process.env.SHOTS;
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
const VIEWS: [string, () => Record<string, unknown>][] = [
  ['lobby', () => ({ ...base, kind: 'rps', n: 3, no: 0, left: null, phase: 'lobby' })],
  ['ready', () => ({ ...base, kind: 'rps', n: 3, phase: 'ready', readyUntil: now() + 60_000 })],
  ['open', () => ({ ...base, kind: 'rps', n: 3, phase: 'open', at: now() - 10, end: now() + 60_000, count: 30, phones: 48 })],
  ['reveal', () => ({ ...base, kind: 'rps', n: 3, phase: 'reveal', sys: 1, dist: [12, 10, 26], left: 26, void: false })],
  ['void', () => ({ ...base, kind: 'rps', n: 3, phase: 'reveal', sys: 2, dist: [0, 3, 2], left: 5, void: true })],
  ['number10', () => ({ ...base, kind: 'number', n: 10, phase: 'open', at: now() - 10, end: now() + 60_000, count: 30, phones: 48 })],
  ['number8', () => ({ ...base, kind: 'number', n: 8, phase: 'reveal', sys: 6, dist: [9, 1, 2, 3, 4, 5, 12, 12], left: 12, void: false })],
  ['number2', () => ({ ...base, kind: 'number', n: 2, phase: 'reveal', sys: 0, dist: [3, 4], left: 3, void: false })],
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
      expect(inside, `${theme} ${name} 選項裡的字被擠出去`).toEqual([]);
      await expect(page.locator('body')).not.toContainText('測試');
    }
  });
}

// ---- 手機 ----
const token = () => `${Buffer.from(JSON.stringify({ a: 'attendee-1', x: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.sig`;
async function attend(page: Page, o: { theme?: string; checkedIn?: boolean; first?: object }, width: number) {
  const sent: { t: string; q?: number; c?: number; id?: string }[] = [];
  const room: { ws: WebSocketRoute | null; ack: boolean } = { ws: null, ack: true };
  await page.setViewportSize({ width, height: 568 });
  await page.route('**/api/a/abcd2345/session', (route) => route.fulfill({ json: {
    token: token(), eventId: '00000000-0000-4000-8000-000000000001', shard: 0, eventName: '2027 春酒晚會', you: { name: '林志強', table: '第 3 桌' }, seats: null,
    look: { theme: o.theme ?? 'roundtable', primary: '#d9232e', onPrimary: '#ffffff', trial: false, rehearsal: false, logo: null, bg: null, bgSmall: null, seatmap: null },
    checkedIn: o.checkedIn ?? true, selfCheckin: 'static', checkin: 'open', prizes: [] } }));
  await page.route('**/api/a/prizes', (route) => route.fulfill({ json: { prizes: [] } }));
  await page.routeWebSocket(/\/ws\/a\//, (ws) => { room.ws = ws; ws.onMessage((raw) => {
    const m = JSON.parse(String(raw)) as { t: string; c?: number; q?: number; id?: string };
    if (m.t === 'hello') ws.send(JSON.stringify({ t: 'welcome', now: Date.now(), seq: 1, scene: 'party', quiz: null, party: o.first ?? null }));
    if (m.t === 'time') ws.send(JSON.stringify({ t: 'time', c: m.c, s: Date.now() }));
    if (m.t === 'ping') ws.send(JSON.stringify({ t: 'pong' }));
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
