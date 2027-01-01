import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { makePng } from '../apps/api/test/png';
import { accessToken, addAttendee, createEvent, dbAdmin, expectMobileLayoutOk, loginAndCreateOrg, openDesk, takeControl, talk, openTab, openAdmin, putScene, openImages } from './helpers';

// 全螢幕圖片（AC-LIV-01）：後台上傳 → 控台一鍵切換 → 舞台 1 秒內顯示；刪掉後舞台回待機；沒有網路時也能切。
// SHOTS=<資料夾> 時存截圖。

const shot = async (page: Page, name: string) => { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/t25-${name}.png`, fullPage: true }); };
type Rgb = [number, number, number];
/** 邊框和裡面不同色：有沒有整張顯示一眼看得出來。 */
const picture = (name: string, w: number, h: number, c: Rgb) => ({
  name, mimeType: 'image/png', buffer: Buffer.from(makePng(w, h, (x, y) => (x < 12 || y < 12 || x >= w - 12 || y >= h - 12 ? [20, 20, 20] : c))),
});
const upload = async (page: Page, file: ReturnType<typeof picture>, count: number) => {
  await openAdmin(page, 'look');
  await page.getByTestId('stage-images').getByLabel('新增全螢幕圖片（PNG、JPEG 或 WebP）').setInputFiles(file);
  await expect(page.getByTestId('stage-image-row')).toHaveCount(count);
};
const row = (page: Page, name: string) => page.getByTestId('stage-image-row').filter({ hasText: name });
/** 圖片清單平常收著：先打開再找那一張 */
const button = async (page: Page, name: string) => { await openImages(page); return page.getByRole('button', { name: `圖片：${name}` }); };

async function openLive(context: BrowserContext, page: Page): Promise<{ consolePage: Page; stage: Page }> {
  const [consolePage] = await Promise.all([context.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const [stage] = await Promise.all([context.waitForEvent('page'), consolePage.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await stage.setViewportSize({ width: 1920, height: 1080 });
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  return { consolePage, stage };
}

/** 舞台上的圖真的畫出來了，而且整張都在畫框裡。 */
async function expectPicture(stage: Page, ratio: number): Promise<void> {
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'image');
  const read = () => stage.getByTestId('stage-picture').evaluate((el) => {
    const i = el as HTMLImageElement;
    const f = document.querySelector('.stage-frame')!.getBoundingClientRect();
    const b = i.getBoundingClientRect();
    return { ok: i.complete, w: i.naturalWidth, ratio: i.naturalWidth / i.naturalHeight, fit: getComputedStyle(i).objectFit, inside: b.left >= f.left - 1 && b.right <= f.right + 1 && b.top >= f.top - 1 && b.bottom <= f.bottom + 1 };
  });
  // 從另一張圖換過來時，等到真的是這一張（比例不同）
  await expect.poll(async () => Math.abs((await read()).ratio - ratio)).toBeLessThan(0.05);
  const v = await read();
  expect(v).toMatchObject({ ok: true, fit: 'contain', inside: true });
  expect(v.w).toBeGreaterThan(0);
}

test('後台上傳、改名、排序 → 控台一鍵切換，舞台 1 秒內顯示整張圖、小預覽跟著變 → 手機只說請看大螢幕 → 刪掉後舞台回待機（AC-LIV-01）', async ({ browser }) => {
  test.setTimeout(150_000);
  const organizer = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await organizer.newPage();
  await loginAndCreateOrg(page);
  const eventName = `全螢幕圖片 ${Date.now()}`;
  await createEvent(page, eventName);
  const eventId = (await dbAdmin('select id from events where name = $1', [eventName]))[0]!.id as string;
  await addAttendee(page, { name: '王小明' });
  await openAdmin(page, 'roster');
  const link = (await page.getByTestId('personal-link').first().getAttribute('href'))!;
  const { consolePage, stage } = await openLive(organizer, page);
  // 沒有圖片：臨時換畫面那一排不多出東西
  await expect(consolePage.getByRole('button', { name: '全黑', exact: true })).toBeEnabled();
  await expect(consolePage.getByTestId('scene-images-open')).toHaveCount(0);
  await expect(consolePage.getByTestId('scene-image')).toHaveCount(0);

  // 名稱先用檔名；控台開著，不必重新整理就看得到新的圖
  await upload(page, picture('晚宴菜單.png', 540, 960, [230, 190, 90]), 1);
  await upload(page, picture('節目表.png', 1600, 900, [80, 150, 220]), 2);
  await expect(consolePage.getByTestId('scene-image')).toHaveText(['晚宴菜單', '節目表']);
  await row(page, '節目表').getByRole('button', { name: '改名 節目表' }).click();
  await openAdmin(page, 'look');
  await page.getByLabel('圖片名稱').fill('今晚節目');
  await page.getByRole('button', { name: '儲存名稱' }).click();
  await row(page, '今晚節目').getByRole('button', { name: '今晚節目 往前移' }).click();
  await expect(page.getByTestId('stage-image-row').locator('strong')).toHaveText(['今晚節目', '晚宴菜單']);
  await expect(consolePage.getByTestId('scene-image')).toHaveText(['今晚節目', '晚宴菜單']);
  await expect.poll(() => row(page, '今晚節目').locator('img').evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
  await shot(page, 'admin');

  const phone = await browser.newContext({ viewport: { width: 375, height: 700 }, isMobile: true });
  const phonePage = await phone.newPage();
  const phoneImages: string[] = [];
  phonePage.on('request', (r) => { if (r.url().includes('/stage-')) phoneImages.push(r.url()); });
  await phonePage.goto(link);
  await expect(phonePage.getByTestId('attendee-scene')).toHaveAttribute('data-scene', 'standby');

  // 按下去到舞台上「圖已經載入」不超過 1 秒（兩個視窗在同一台電腦，時鐘相同）。
  // 舞台每一格都看：只能是「上一個畫面 → 載入好的這一張」，中間不能閃過待機、空白或還沒載入的圖
  const switchTo = async (name: string, from: string) => {
    const shown = stage.evaluate((want) => new Promise<{ at: number; seen: string[] }>((resolve, reject) => {
      const old = document.querySelector<HTMLImageElement>('[data-testid="stage-picture"]')?.src;
      const until = Date.now() + 10_000;
      const seen: string[] = [];
      const look = () => {
        const img = document.querySelector<HTMLImageElement>('[data-testid="stage-picture"]');
        const loaded = !!img && img.complete && img.naturalWidth > 0;
        const now = `${document.querySelector('[data-testid="stage-scene"]')!.getAttribute('data-scene')}${img ? `${img.src === old ? '・上一張' : '・新的'}${loaded ? '' : '（還沒載入）'}` : ''}`;
        if (seen.at(-1) !== now) seen.push(now);
        if (img && img.src !== old && loaded) { resolve({ at: Date.now(), seen }); return; }
        if (Date.now() > until) { reject(new Error(`舞台沒有換成 ${want}`)); return; }
        requestAnimationFrame(look);
      };
      look();
    }), name);
    const clicked = await (await button(consolePage, name)).evaluate((b: HTMLButtonElement) => { const at = Date.now(); b.click(); return at; });
    const got = await shown;
    expect(got.at - clicked, `切到「${name}」花的時間`).toBeLessThan(1000);
    expect(got.seen, '舞台上依序出現的畫面').toEqual([from, 'image・新的']);
    await expect(consolePage.getByTestId('console-scene')).toHaveText(name);
    await expect(await button(consolePage, name)).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => consolePage.getByTestId('stage-mini-image').evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
  };
  await switchTo('晚宴菜單', 'standby');
  await expectPicture(stage, 540 / 960);
  await expect(stage.getByTestId('trial-mark')).toBeVisible();
  await shot(stage, 'stage-portrait');
  await shot(consolePage, 'console');
  await switchTo('今晚節目', 'image・上一張');
  await expectPicture(stage, 1600 / 900);
  await stage.setViewportSize({ width: 1280, height: 720 });
  await expectPicture(stage, 1600 / 900);
  await shot(stage, 'stage-wide');
  // 透明的 PNG：透明的地方是白底，不是黑底（說明寫在上傳欄位下面）
  const clear = await page.evaluate(() => { const c = document.createElement('canvas'); c.width = 200; c.height = 100; const x = c.getContext('2d')!; x.fillStyle = '#c02020'; x.fillRect(0, 0, 100, 100); return c.toDataURL('image/png').split(',')[1]!; });
  await upload(page, { name: '透明.png', mimeType: 'image/png', buffer: Buffer.from(clear, 'base64') }, 3);
  await openAdmin(page, 'look');
  await expect(page.getByTestId('stage-images')).toContainText('圖片網址是公開的，請不要放名單、電話這類個資。透明的地方會變成白色。');
  const corner = await row(page, '透明').locator('img').evaluate(async (el) => {
    const i = el as HTMLImageElement;
    await i.decode();
    const c = document.createElement('canvas'); c.width = i.naturalWidth; c.height = i.naturalHeight;
    const x = c.getContext('2d')!; x.drawImage(i, 0, 0);
    return Array.from(x.getImageData(i.naturalWidth - 10, 50, 1, 1).data);
  });
  expect(Math.min(...corner), `透明處的顏色 ${corner.join(',')}`).toBeGreaterThan(245);
  await row(page, '透明').getByRole('button', { name: '刪除 透明' }).click();
  await page.getByRole('button', { name: '確定刪除' }).click();
  await openAdmin(page, 'look');
  await expect(page.getByTestId('stage-image-row')).toHaveCount(2);
  // 手機：和抽獎規則一樣只請他看大螢幕，不抓圖
  await expect(phonePage.getByTestId('attendee-scene')).toHaveAttribute('data-scene', 'image');
  await expect(phonePage.getByTestId('attendee-scene')).toHaveText('請看大螢幕。');
  await expectMobileLayoutOk(phonePage);
  expect(phoneImages).toEqual([]);
  // 重新整理舞台與控台：還是同一張
  await stage.reload();
  await expectPicture(stage, 1600 / 900);
  await consolePage.reload();
  await openDesk(consolePage);
  await expect(consolePage.getByTestId('console-scene')).toHaveText('今晚節目');
  // 換到別的場景再換回來
  await consolePage.getByRole('button', { name: '全黑', exact: true }).click();
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'blackout');
  await expect(stage.getByTestId('stage-picture')).toHaveCount(0);
  await switchTo('今晚節目', 'blackout');

  // 只有主控能切；代號格式不對、舞台的憑證、不存在的圖都不行
  const refs = await consolePage.getByTestId('scene-image').locator('img').evaluateAll((els) => els.map((e) => /stage-(.+)$/.exec((e as HTMLImageElement).src)![1]!));
  const tokenOf = async (role: 'console' | 'stage', device?: string) => page.evaluate(async ({ eventId, token, role, device }) =>
    ((await (await fetch(`/api/events/${eventId}/room-token`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ role, ...(device ? { device } : {}) }) })).json()) as { token: string }).token,
  { eventId, token: await accessToken(page), role, device });
  const mine = await consolePage.evaluate(() => localStorage.getItem('fafa-device')!);
  const path = `/ws/r/${eventId}`;
  expect((await talk(page, path, await tokenOf('console', 'some-other-device-0001'), [{ t: 'scene', s: 'image', i: refs[1] }])).filter((t) => t !== 'checkin.count')).toEqual(['welcome', 'control', 'scene']);
  expect((await talk(page, path, await tokenOf('stage'), [{ t: 'scene', s: 'image', i: refs[1] }])).at(-1)).toBe('error:forbidden');
  for (const i of [undefined, 'nope', `${refs[1]}x`]) expect((await talk(page, path, await tokenOf('console', mine), [{ t: 'scene', s: 'image', i }])).at(-1), String(i)).toBe('error:bad_message');
  expect((await talk(page, path, await tokenOf('console', mine), [{ t: 'scene', s: 'image', i: `${crypto.randomUUID()}-0123456789abcdef` }])).filter((t) => t !== 'checkin.count')).toEqual(['welcome', 'images', 'scene']);
  await expectPicture(stage, 1600 / 900);
  await expect(consolePage.getByTestId('console-scene')).toHaveText('今晚節目');

  // 刪掉正在顯示的那一張：舞台回待機，控台也跟著；手機也回待機的說明
  await row(page, '今晚節目').getByRole('button', { name: '刪除 今晚節目' }).click();
  const confirm = page.getByRole('alertdialog', { name: '確認刪除全螢幕圖片' });
  await openAdmin(page, 'look');
  await expect(confirm).toContainText('舞台正在顯示它的話會回到待機');
  await confirm.getByRole('button', { name: '確定刪除' }).click();
  await expect(page.getByTestId('stage-image-row')).toHaveCount(1);
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'standby');
  await expect(stage.getByTestId('stage-picture')).toHaveCount(0);
  await expect(stage.getByTestId('stage-panel')).toContainText(eventName);
  await expect(consolePage.getByTestId('console-scene')).toHaveText('待機');
  await expect(consolePage.getByTestId('scene-image')).toHaveText(['晚宴菜單']);
  await expect(phonePage.getByTestId('attendee-scene')).toHaveAttribute('data-scene', 'standby');
  for (const c of [organizer, phone]) await c.close();
});

test('圖片載得慢：舞台先留著上一個畫面；載不到：回到待機，不留壞圖，之後載到了就換上；刪除的通知沒送到，舞台自己也會發現', async ({ browser }) => {
  test.setTimeout(150_000);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  await loginAndCreateOrg(page);
  const eventName = `載入 ${Date.now()}`;
  await createEvent(page, eventName);
  const eventId = (await dbAdmin('select id from events where name = $1', [eventName]))[0]!.id as string;
  await upload(page, picture('慢.png', 800, 450, [200, 90, 90]), 1);
  await upload(page, picture('壞.png', 800, 450, [90, 200, 90]), 2);
  await upload(page, picture('刪.png', 800, 450, [90, 90, 200]), 3);
  const { consolePage, stage: first } = await openLive(context, page);
  await first.close();
  const [slow, bad, gone] = await consolePage.getByTestId('scene-image').locator('img').evaluateAll((els) => els.map((e) => new URL((e as HTMLImageElement).src).pathname)) as [string, string, string];
  // 另外開一個舞台，圖片的請求由測試控制：第一張扣住、第二張失敗
  const stage = await context.newPage();
  await stage.setViewportSize({ width: 1920, height: 1080 });
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let broken = true;
  await stage.route(`**${slow}`, async (route) => { await gate; await route.continue(); });
  await stage.route(`**${bad}`, (route) => (broken ? route.abort() : route.continue()));
  await consolePage.route(`**${bad}`, (route) => (broken ? route.abort() : route.continue()));
  await consolePage.reload();
  await openDesk(consolePage);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await stage.goto(`/live/stage/${eventId}`);
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');

  await putScene(consolePage, '歡迎牆');
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'welcome');
  await (await button(consolePage, '慢')).click();
  await expect(consolePage.getByTestId('console-scene')).toHaveText('慢');
  await stage.waitForTimeout(1_500);
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'welcome');
  await expect(stage.getByTestId('stage-picture')).toHaveCount(0);
  // 請求一直卡著：不會永遠停在上一個畫面，幾秒後回到待機；之後載到了還是會換上（審查回歸）
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'standby');
  release();
  await expectPicture(stage, 800 / 450);

  await (await button(consolePage, '壞')).click();
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'standby');
  await expect(stage.getByTestId('stage-picture')).toHaveCount(0);
  // 控台不能看起來像已經投出去了（審查回歸）
  await expect(consolePage.getByTestId('stage-mini-failed')).toHaveText('圖片載不下來，舞台會停在待機');
  await expect(consolePage.getByTestId('stage-mini-image')).toHaveCount(0);
  for (const width of [320, 375]) {
    await consolePage.setViewportSize({ width, height: 700 });
    await expectMobileLayoutOk(consolePage);
    if (process.env.SHOTS) await consolePage.getByTestId('stage-mini').screenshot({ path: `${process.env.SHOTS}/t25-mini-failed-${width}.png` });
  }
  await consolePage.setViewportSize({ width: 1280, height: 800 });
  broken = false;
  await expectPicture(stage, 800 / 450);
  await expect(consolePage.getByTestId('stage-mini-failed')).toHaveCount(0);
  await expect(consolePage.getByTestId('stage-mini-image')).toBeVisible();

  // 直接從資料庫刪掉（房間沒收到通知）：控台切過去時房間會發現它不在了，不切
  await dbAdmin('delete from stage_images where event_id = $1 and $2 like \'%\' || id || \'%\'', [eventId, gone]);
  await (await button(consolePage, '刪')).click();
  await expect(consolePage.getByTestId('scene-image')).toHaveText(['慢', '壞']);
  await expect(consolePage.getByTestId('console-scene')).toHaveText('壞');
  await expectPicture(stage, 800 / 450);
  // 正在顯示的那一張也從資料庫刪掉：有人連上時房間會發現，寫回待機並告訴大家（審查回歸）
  await dbAdmin('delete from stage_images where event_id = $1', [eventId]);
  await stage.reload();
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'standby');
  await expect(stage.getByTestId('stage-picture')).toHaveCount(0);
  await expect(consolePage.getByTestId('console-scene')).toHaveText('待機');
  await context.close();
});

test('審查回歸：離線時換的場景，回線補送 —— 等主控確認時又按了別的，以後按的為準；補送出去還沒收到回覆又斷線，下次連上再送', async ({ browser }) => {
  test.setTimeout(180_000);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  await loginAndCreateOrg(page);
  const eventName = `補送 ${Date.now()}`;
  await createEvent(page, eventName);
  await addAttendee(page, { name: '王小明' });
  await upload(page, picture('菜單.png', 540, 960, [230, 190, 90]), 1);
  // 控台的即時連線經過這裡：記下它送出的切換，也可以把切換吃掉（送出去了但房間沒收到）、或切斷
  const picks: string[] = [];
  let down = false;
  let swallow = false;
  const cut: (() => void)[] = [];
  const [consolePage] = await Promise.all([context.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await consolePage.routeWebSocket(/\/ws\/r\//, (ws) => {
    if (down) { void ws.close(); return; }
    const server = ws.connectToServer();
    ws.onMessage((m) => {
      const v = String(m).startsWith('{') ? JSON.parse(String(m)) as { t: string; s?: string } : null;
      if (v?.t === 'scene') { picks.push(v.s!); if (swallow) return; }
      server.send(m);
    });
    cut.push(() => void ws.close());
  });
  await consolePage.reload();
  await openDesk(consolePage);
  const status = consolePage.getByTestId('console-status');
  await expect(status).toHaveText('已連線');
  await takeControl(consolePage);
  await openTab(consolePage, 'gear');
  const card = consolePage.getByTestId('offline-card');
  await expect(card.getByTestId('offline-saved')).toContainText('名單 1 人');
  const disconnect = async () => {
    down = true;
    await context.setOffline(true);
    for (const close of cut.splice(0)) close();
    await expect(status).toHaveText('重新連線中', { timeout: 30_000 });
  };
  const reconnect = async () => { down = false; await context.setOffline(false); await expect(status).toHaveText('已連線', { timeout: 60_000 }); };
  const now = consolePage.getByTestId('console-scene');
  await disconnect();
  await card.getByTestId('offline-enter').click();
  await consolePage.getByText('全部名單都算已到（1 人）').click();
  await consolePage.getByTestId('offline-confirm').click();
  await expect(consolePage.getByTestId('console-offline')).toHaveCount(1, { timeout: 15_000 });

  // 一、離線時選了圖片；回線後主控的確認扣住，這時又按了全黑
  await (await button(consolePage, '菜單')).click();
  await expect(now).toHaveText('菜單');
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let asked = 0;
  await consolePage.route(/\/api\/live\/[0-9a-f-]+\/control$/, async (route) => { asked += 1; await gate; await route.continue().catch(() => undefined); });
  await reconnect();
  await expect.poll(() => asked).toBeGreaterThan(0);
  await consolePage.getByRole('button', { name: '全黑', exact: true }).click();
  await expect(now).toHaveText('全黑');
  release();
  await expect(card.getByTestId('offline-on')).not.toContainText('伺服器還不知道', { timeout: 20_000 });
  await consolePage.waitForTimeout(1_000);
  expect(picks, '只送了後來按的那一個').toEqual(['blackout']);
  await expect(now).toHaveText('全黑');

  // 二、離線時選了圖片；回線後補送的那一則沒到房間就又斷線：下次連上（還重新整理過）再送一次
  await disconnect();
  await (await button(consolePage, '菜單')).click();
  await expect(now).toHaveText('菜單');
  picks.length = 0;
  swallow = true;
  await reconnect();
  await expect.poll(() => picks, { timeout: 20_000 }).toEqual(['image']);
  await disconnect();
  swallow = false;
  await consolePage.reload();
  await openDesk(consolePage);
  await reconnect();
  await expect.poll(() => picks, { timeout: 20_000 }).toEqual(['image', 'image']);
  await expect(now).toHaveText('菜單');
  // 房間回了之後就不再記著：之後斷線重連不會又送一次
  const { stage } = await (async () => { const s = await context.newPage(); await s.setViewportSize({ width: 1920, height: 1080 }); await s.goto(consolePage.url().replace('/console/', '/stage/')); return { stage: s }; })();
  await expectPicture(stage, 540 / 960);
  await disconnect();
  await reconnect();
  await consolePage.waitForTimeout(1_500);
  expect(picks).toEqual(['image', 'image']);
  await context.close();
});

test('沒有網路時：圖片存在這台電腦，控台照樣能切，同一台電腦的舞台視窗也顯示；重開還在；連回來舞台接著顯示同一張（AC-OFF-02）', async ({ browser }) => {
  test.setTimeout(180_000);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  await loginAndCreateOrg(page);
  const eventName = `離線圖片 ${Date.now()}`;
  await createEvent(page, eventName);
  const eventId = (await dbAdmin('select id from events where name = $1', [eventName]))[0]!.id as string;
  await addAttendee(page, { name: '王小明' });
  await upload(page, picture('菜單.png', 540, 960, [230, 190, 90]), 1);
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
  // 開場之後才加的圖也會存到這台電腦（不必等一分鐘一次的更新）
  await upload(page, picture('節目表.png', 1600, 900, [80, 150, 220]), 2);
  const cached = () => consolePage.evaluate(async () => (await (await caches.open('fafa-live-media')).keys()).filter((r) => r.url.includes('/stage-')).length);
  await expect.poll(cached, { timeout: 20_000 }).toBe(2);
  const saved = (key: 'images' | 'media' | 'scene' | 'image') => consolePage.evaluate(({ id, key }) => new Promise<unknown>((resolve) => {
    const open = indexedDB.open('fafa-live');
    open.onsuccess = () => {
      const get = open.result.transaction('events').objectStore('events').get(id);
      get.onsuccess = () => { const r = get.result as { pack: { images: unknown[] }; media: boolean; scene?: string; image?: string } | undefined; open.result.close(); resolve(!r ? null : key === 'images' ? r.pack.images.length : r[key] ?? null); };
    };
  }), { id: eventId, key });
  await expect.poll(() => saved('images')).toBe(2);
  expect(await saved('media')).toBe(true);

  // 網路斷了：切換離線之後照樣切圖
  await context.setOffline(true);
  down = true;
  for (const close of cut) close();
  await expect(consolePage.getByTestId('console-status')).toHaveText('重新連線中', { timeout: 30_000 });
  await card.getByTestId('offline-enter').click();
  await consolePage.getByText('全部名單都算已到（1 人）').click();
  await consolePage.getByTestId('offline-confirm').click();
  await expect(stage.getByTestId('offline-mark')).toHaveText('離線', { timeout: 20_000 });
  await (await button(consolePage, '節目表')).click();
  await expect(consolePage.getByTestId('console-scene')).toHaveText('節目表');
  await expectPicture(stage, 1600 / 900);
  await expect(stage.getByTestId('offline-mark')).toBeVisible();
  await shot(stage, 'stage-offline');
  // 兩個視窗都重開：清單、圖片、現在是哪一張都還在
  await (await button(consolePage, '菜單')).click();
  await expectPicture(stage, 540 / 960);
  await expect.poll(() => saved('scene')).toBe('image');
  await expect.poll(async () => String(await saved('image'))).toMatch(/^[0-9a-f-]{36}-[0-9a-f]{16}$/);
  await consolePage.reload();
  await openDesk(consolePage);
  await expect(consolePage.getByTestId('console-scene')).toHaveText('菜單');
  await expect(consolePage.getByTestId('scene-image')).toHaveText(['菜單', '節目表']);
  await expect.poll(() => consolePage.getByTestId('stage-mini-image').evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
  await stage.reload();
  await expectPicture(stage, 540 / 960);

  // 網路回來：這台選的那一張送給房間；回到線上後舞台還是它
  down = false;
  await context.setOffline(false);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線', { timeout: 60_000 });
  await expect(card.getByTestId('offline-on')).not.toContainText('伺服器還不知道', { timeout: 20_000 });
  await openTab(consolePage, 'gear');
  await card.getByTestId('offline-leave').click();
  await expect(consolePage.getByTestId('console-offline')).toHaveCount(0);
  await expect(stage.getByTestId('offline-mark')).toHaveCount(0, { timeout: 30_000 });
  await expect(consolePage.getByTestId('console-scene')).toHaveText('菜單');
  await expectPicture(stage, 540 / 960);
  await context.close();
});
