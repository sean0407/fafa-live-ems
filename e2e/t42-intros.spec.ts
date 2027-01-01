import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { makePng } from '../apps/api/test/png';
import { accessToken, addAttendee, createEvent, dbAdmin, expectMobileLayoutOk, loginAndCreateOrg, openAdmin, openDesk, openTab, takeControl, talk } from './helpers';
import { RECOMMENDED, SOUND_FILES } from '../packages/core/src/music';

// 出場頁：後台新增 → 控台按「下一位」→ 舞台 1 秒內換好（照片一起）→ 手機只請他看大螢幕 → 刪掉正在放的那一頁回待機；
// 沒有網路時同一台電腦的舞台視窗照樣能放。

const portrait = (r: number, g: number, b: number) => ({ name: '照片.png', mimeType: 'image/png', buffer: Buffer.from(makePng(600, 800, (x, y) => (x < 20 || y < 20 || x >= 580 || y >= 780 ? [20, 20, 20] : [r, g, b]))) });
async function add(page: Page, v: { kind: '主持人' | '表演' | '貴賓'; name: string; title?: string; line?: string; photo?: ReturnType<typeof portrait> }) {
  await openAdmin(page, 'intro');
  const rows = page.getByTestId('intro-row');
  await expect(page.getByRole('button', { name: '新增出場' })).toBeEnabled();
  const before = await rows.count();
  await page.getByRole('button', { name: '新增出場' }).click();
  const form = page.getByTestId('intro-form');
  await form.getByRole('button', { name: v.kind, exact: true }).click();
  await form.getByLabel('名稱').fill(v.name);
  if (v.title) await form.getByLabel(v.kind === '表演' ? '節目（選填）' : '職稱（選填）').fill(v.title);
  if (v.line) await form.getByLabel('一句介紹（選填）').fill(v.line);
  if (v.photo) {
    await form.getByLabel(/^照片/).setInputFiles(v.photo);
    await expect(form.locator('.pv .intro-photo')).toBeVisible();
  }
  await form.getByRole('button', { name: '新增', exact: true }).click();
  await expect(rows).toHaveCount(before + 1);
}
async function openLive(context: BrowserContext, page: Page) {
  const [consolePage] = await Promise.all([context.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const [stage] = await Promise.all([context.waitForEvent('page'), consolePage.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await stage.setViewportSize({ width: 1920, height: 1080 });
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  await openTab(consolePage, 'intro');
  return { consolePage, stage };
}
const panel = (stage: Page) => stage.locator('.stage-panel');
/** 舞台正在放哪一首背景音樂（曲子的代號；安靜時是空的） */
const playing = (stage: Page) => expect(stage.locator('[data-bgm]'));
/** 控台上的一首曲子（推薦的後面多了「推薦」兩個字） */
const track = (page: Page, name: string) => page.locator('.con-track').filter({ hasText: new RegExp(`^${name}(推薦|入場|抽獎|揭曉|問答|頒獎|出場|散場)?$`) });
const photoReady = (stage: Page) => stage.locator('.stage-frame .intro-photo').evaluate((el) => { const i = (el.matches('img') ? el : el.querySelector('img')) as HTMLImageElement; return i.complete && i.naturalWidth > 0; });

test('後台新增、排序 → 控台「下一位」，舞台 1 秒內換好 → 手機只說請看大螢幕 → 刪掉正在放的那一頁回待機（AC-ENT-01、02、03）', async ({ browser }) => {
  test.setTimeout(150_000);
  const organizer = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await organizer.newPage();
  await loginAndCreateOrg(page);
  const eventName = `出場 ${Date.now()}`;
  await createEvent(page, eventName);
  const eventId = (await dbAdmin('select id from events where name = $1', [eventName]))[0]!.id as string;
  await addAttendee(page, { name: '王小明' });
  await openAdmin(page, 'roster');
  const link = (await page.getByTestId('personal-link').first().getAttribute('href'))!;
  // 開著控台再新增：不必重新整理就看得到
  const { consolePage, stage } = await openLive(organizer, page);
  await openTab(consolePage, 'intro');
  await expect(consolePage.getByTestId('intro-next')).toHaveText('還沒有出場頁');
  await add(page, { kind: '主持人', name: '陳大文' });
  await add(page, { kind: '貴賓', name: '林美華', title: '總經理', line: '感謝大家這一年的努力', photo: portrait(230, 190, 90) });
  await add(page, { kind: '表演', name: '勁舞社', title: '開場熱舞' });
  const names = consolePage.locator('.scene-intro-name');
  await expect(names).toHaveText(['陳大文', '林美華', '勁舞社']);
  await page.getByRole('button', { name: '勁舞社 往前移' }).click();
  await expect(names).toHaveText(['陳大文', '勁舞社', '林美華']);

  const phone = await browser.newContext({ viewport: { width: 375, height: 700 }, isMobile: true });
  const phonePage = await phone.newPage();
  const phonePhotos: string[] = [];
  phonePage.on('request', (r) => { if (r.url().includes('/intro-')) phonePhotos.push(r.url()); });
  await phonePage.goto(link);
  await expect(phonePage.getByTestId('attendee-scene')).toHaveAttribute('data-scene', 'standby');

  // 只填名稱：沒有照片的空洞，用身分當小字
  const next = consolePage.getByTestId('intro-next');
  const cued = consolePage.getByTestId('cue-name');
  await openTab(consolePage, 'intro');
  await expect(cued).toHaveText('陳大文');
  await next.click();
  await expect(panel(stage)).toContainText('陳大文');
  await expect(panel(stage)).toContainText('主持人');
  await expect(stage.locator('.stage-frame .intro-photo')).toHaveCount(0);
  await expect(consolePage.getByTestId('console-scene')).toHaveText('陳大文');
  // 背景音樂跟著換；控台暫停、換首、音效都經過真的房間到舞台（AC-BGM-03、04、06）
  await playing(stage).toHaveAttribute('data-bgm', RECOMMENDED.host[0]);
  await openTab(consolePage, 'music');
  await consolePage.getByTestId('music-play').click();
  await playing(stage).toHaveAttribute('data-bgm', '');
  await consolePage.getByTestId('music-play').click();
  await playing(stage).toHaveAttribute('data-bgm', RECOMMENDED.host[0]);
  await track(consolePage, '搶答').click();
  await playing(stage).toHaveAttribute('data-bgm', 'quickfire');
  // 後台指定下一位的曲子：開著的控台與舞台馬上照新的
  await openAdmin(page, 'music');
  await page.getByLabel('勁舞社', { exact: true }).selectOption({ label: '星光' });
  await stage.mouse.click(900, 500);
  await expect(consolePage.getByTestId('music-trouble')).toHaveCount(0);
  await consolePage.getByTestId('sfx-applause').click();
  await playing(stage).toHaveAttribute('data-sfx', 'applause');
  await openTab(consolePage, 'intro');
  await next.click();
  await playing(stage).toHaveAttribute('data-bgm', 'starlight');
  await expect(panel(stage)).toContainText('開場熱舞');

  // 有照片的那一頁：按下去到照片和名字都在，不超過 1 秒（兩個視窗在同一台電腦，時鐘相同）
  await expect(cued).toHaveText('林美華');
  await expect(next).toBeEnabled();
  const shown = stage.evaluate(() => new Promise<{ at: number; seen: string[] }>((resolve, reject) => {
    const until = Date.now() + 10_000;
    const seen: string[] = [];
    const look = () => {
      const box = document.querySelector('[data-testid="stage-intro"]');
      const photo = document.querySelector('.stage-frame .intro-photo');
      const img = photo?.matches('img') ? photo as HTMLImageElement : photo?.querySelector('img');
      const now = box?.textContent?.includes('林美華') ? (img?.complete && img.naturalWidth > 0 ? '新的' : '新的，照片還沒好') : box?.textContent?.includes('勁舞社') ? '上一頁' : `別的（${document.querySelector('[data-testid="stage-scene"]')?.getAttribute('data-scene')}）`;
      if (seen.at(-1) !== now) seen.push(now);
      if (now === '新的') { resolve({ at: Date.now(), seen }); return; }
      if (Date.now() > until) { reject(new Error(`舞台沒有換好：${seen.join('、')}`)); return; }
      requestAnimationFrame(look);
    };
    look();
  }));
  const clicked = await next.evaluate((b: HTMLButtonElement) => { const at = Date.now(); b.click(); return at; });
  const got = await shown;
  expect(got.at - clicked, '換到有照片的那一頁花的時間').toBeLessThan(1000);
  expect(got.seen, '舞台上依序出現的畫面').toEqual(['上一頁', '新的']);
  await expect(panel(stage)).toContainText('感謝大家這一年的努力');
  await openTab(consolePage, 'intro');
  await expect(next).toHaveText('都出場過了');

  // 臨時多一位：在控台加一頁、放上大螢幕，再放回剛剛那一頁（AC-ENT-02）
  await consolePage.getByTestId('intro-add').click();
  const quick = consolePage.getByTestId('intro-form');
  await quick.getByLabel('名稱').fill('臨時嘉賓');
  await quick.getByLabel(/^照片/).setInputFiles(portrait(120, 200, 160));
  await expect(quick.getByAltText('選好的照片')).toBeVisible();
  await quick.getByRole('button', { name: '新增', exact: true }).click();
  await expect(names).toHaveText(['陳大文', '勁舞社', '林美華', '臨時嘉賓']);
  await expect(cued).toHaveText('臨時嘉賓');
  await next.click();
  await expect(panel(stage)).toContainText('臨時嘉賓');
  await expect.poll(() => photoReady(stage)).toBe(true);
  // 點清單只換預覽，按播出才上大螢幕
  await consolePage.getByTestId('scene-intro').nth(2).click();
  await expect(cued).toHaveText('林美華');
  await expect(panel(stage)).toContainText('臨時嘉賓');
  await next.click();
  await expect(panel(stage)).toContainText('林美華');
  // 每一位都播過了：預覽準備流程的下一項，不會回頭再放一次臨時嘉賓
  await expect(cued).toHaveText('得獎者總覽');

  await expect(phonePage.getByTestId('attendee-scene')).toHaveAttribute('data-scene', 'intro');
  await expect(phonePage.getByTestId('attendee-scene')).toHaveText('請看大螢幕。');
  await expectMobileLayoutOk(phonePage);
  expect(phonePhotos).toEqual([]);

  // 重新整理舞台與控台：還是同一頁，也記得放到哪裡
  await stage.reload();
  await expect(panel(stage)).toContainText('林美華');
  await expect.poll(() => photoReady(stage)).toBe(true);
  await consolePage.reload();
  await openDesk(consolePage);
  await expect(consolePage.getByTestId('console-scene')).toHaveText('林美華');
  await openTab(consolePage, 'intro');
  await expect(cued).toHaveText('臨時嘉賓');

  // 只有主控能換；舞台的憑證、不存在的、格式不對的都不行
  const ids = (await dbAdmin('select id from intros where event_id = $1 order by position', [eventId])).map((r) => r.id as string);
  const tokenOf = async (role: 'console' | 'stage', device?: string) => page.evaluate(async ({ eventId, token, role, device }) =>
    ((await (await fetch(`/api/events/${eventId}/room-token`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ role, ...(device ? { device } : {}) }) })).json()) as { token: string }).token,
  { eventId, token: await accessToken(page), role, device });
  const mine = await consolePage.evaluate(() => localStorage.getItem('fafa-device')!);
  const path = `/ws/r/${eventId}`;
  expect((await talk(page, path, await tokenOf('console', 'some-other-device-0001'), [{ t: 'scene', s: 'intro', i: ids[0] }])).filter((t) => t !== 'checkin.count')).toEqual(['welcome', 'control', 'scene']);
  expect((await talk(page, path, await tokenOf('stage'), [{ t: 'scene', s: 'intro', i: ids[0] }])).at(-1)).toBe('error:forbidden');
  for (const i of [undefined, 'nope', `${ids[0]}x`]) expect((await talk(page, path, await tokenOf('console', mine), [{ t: 'scene', s: 'intro', i }])).at(-1), String(i)).toBe('error:bad_message');
  await expect(panel(stage)).toContainText('林美華');

  // 後台改字：正在放的那一頁先不動，控台按「更新大螢幕」才換（AC-ONE-09）
  await openAdmin(page, 'intro');
  await page.getByRole('button', { name: '修改 林美華' }).click();
  await page.getByTestId('intro-form').getByLabel('職稱（選填）').fill('執行長');
  await page.getByTestId('intro-form').getByRole('button', { name: '儲存' }).click();
  await expect(consolePage.getByTestId('air-update')).toBeVisible();
  await expect(panel(stage)).not.toContainText('執行長');
  await consolePage.getByTestId('air-update').click();
  await expect(panel(stage)).toContainText('執行長');
  // 刪掉正在放的那一頁：舞台、控台、手機都回待機
  await page.getByRole('button', { name: '刪除 林美華' }).click();
  await expect(page.getByRole('alertdialog', { name: '確認刪除出場頁' })).toContainText('舞台正在顯示它的話會回到待機');
  await page.getByRole('button', { name: '確定刪除' }).click();
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'standby');
  await expect(panel(stage)).toContainText(eventName);
  await expect(consolePage.getByTestId('console-scene')).toHaveText('待機');
  await expect(names).toHaveText(['陳大文', '勁舞社', '臨時嘉賓']);
  await expect(phonePage.getByTestId('attendee-scene')).toHaveAttribute('data-scene', 'standby');
  for (const c of [organizer, phone]) await c.close();
});

test('沒有網路時：出場頁和照片存在這台電腦，控台照樣按下一位，同一台電腦的舞台視窗也換（AC-SHW-01）', async ({ browser }) => {
  test.setTimeout(150_000);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  await loginAndCreateOrg(page);
  await createEvent(page, `離線出場 ${Date.now()}`);
  await addAttendee(page, { name: '王小明' });
  await add(page, { kind: '主持人', name: '陳大文' });
  await add(page, { kind: '貴賓', name: '林美華', photo: portrait(90, 150, 220) });
  const cut: (() => void)[] = [];
  let down = false;
  await context.routeWebSocket(/\/ws\/r\//, (ws) => {
    if (down) { void ws.close(); return; }
    ws.connectToServer();
    cut.push(() => void ws.close());
  });
  const { consolePage, stage } = await openLive(context, page);
  await openTab(consolePage, 'gear');
  const card = consolePage.getByTestId('offline-card');
  await expect(card.getByTestId('offline-saved')).toContainText('名單 1 人');
  await expect.poll(() => consolePage.evaluate(async () => (await (await caches.open('fafa-live-media')).keys()).filter((r) => r.url.includes('/intro-')).length), { timeout: 20_000 }).toBe(1);
  // 每一首曲子、音效與提示音也都先存好（AC-BGM-04 斷網照放）
  await expect.poll(() => consolePage.evaluate(async () => (await (await caches.open('fafa-live-music')).keys()).length), { timeout: 60_000 }).toBe(SOUND_FILES.length);
  await context.setOffline(true);
  down = true;
  for (const close of cut) close();
  await expect(consolePage.getByTestId('console-status')).toHaveText('重新連線中', { timeout: 30_000 });
  await card.getByTestId('offline-enter').click();
  await consolePage.getByText('全部名單都算已到（1 人）').click();
  await consolePage.getByTestId('offline-confirm').click();
  await expect(stage.getByTestId('offline-mark')).toHaveText('離線', { timeout: 20_000 });
  await openTab(consolePage, 'intro');
  await consolePage.getByTestId('intro-next').click();
  await expect(panel(stage)).toContainText('陳大文');
  await consolePage.getByTestId('intro-next').click();
  await expect(panel(stage)).toContainText('林美華');
  await expect.poll(() => photoReady(stage)).toBe(true);
  await playing(stage).toHaveAttribute('data-bgm', RECOMMENDED.guest[0]);
  await openTab(consolePage, 'music');
  await track(consolePage, '搶答').click();
  await playing(stage).toHaveAttribute('data-bgm', 'quickfire');
  // 兩個視窗都重開：現在是哪一頁還在
  await consolePage.reload();
  await openDesk(consolePage);
  await expect(consolePage.getByTestId('console-scene')).toHaveText('林美華');
  await stage.reload();
  await expect(panel(stage)).toContainText('林美華');
  await playing(stage).toHaveAttribute('data-bgm', 'quickfire');
  // 網路回來：這台放的那一頁送給房間
  down = false;
  await context.setOffline(false);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線', { timeout: 60_000 });
  await openTab(consolePage, 'gear');
  await expect(card.getByTestId('offline-on')).not.toContainText('伺服器還不知道', { timeout: 20_000 });
  await card.getByTestId('offline-leave').click();
  await expect(consolePage.getByTestId('console-offline')).toHaveCount(0);
  await expect(consolePage.getByTestId('console-scene')).toHaveText('林美華');
  // 斷網時換的曲子也送給房間了
  await stage.reload();
  await playing(stage).toHaveAttribute('data-bgm', 'quickfire');
  await context.close();
});
