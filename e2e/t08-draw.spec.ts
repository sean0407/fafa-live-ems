import { expect, test, type BrowserContext, type Page } from '@playwright/test';
const shot = async (page: Page, name: string) => { if (process.env.FAFA_SHOT) await page.screenshot({ path: `${process.env.FAFA_SHOT}/${name}.png` }); };
import { addAttendee, createEvent, dbAdmin, loginAndCreateOrg, takeControl, openAdmin, OWN_EVENT } from './helpers';

// T08：獎項設定、控台開始與揭曉、舞台拉霸；揭曉之前任何一台裝置都拿不到得獎者（AC-DRW-02、03、04）。

const NAMES = ['王小明', '李小華', '陳大文', '林美玲', '張志豪'];

interface Seen { kind: 'ws' | 'http'; where: string; body: string }
interface Watch { seen: Seen[]; pending: Promise<unknown>[] }
/** 這個分頁是哪一台裝置（同一個瀏覽器裡有後台、控台、舞台三個分頁）。 */
const deviceOf = (label: string, page: Page) => (/\/live\/console\//.test(page.url()) ? '控台' : /\/live\/stage\//.test(page.url()) ? '舞台' : label);
/** 把這個瀏覽器收到的每一則即時訊息、每一個 API 回應都記下來（新開的分頁也算）。 */
function spy(ctx: BrowserContext, label: string, watch: Watch): void {
  const hook = (page: Page) => {
    page.on('websocket', (ws) => ws.on('framereceived', (f) => watch.seen.push({ kind: 'ws', where: deviceOf(label, page), body: String(f.payload) })));
    page.on('response', (res) => {
      const path = new URL(res.url()).pathname;
      if (!path.startsWith('/api/')) return;
      watch.pending.push(res.text().then((body) => watch.seen.push({ kind: 'http', where: `${deviceOf(label, page)} ${path}`, body }), () => undefined));
    });
  };
  ctx.pages().forEach(hook);
  ctx.on('page', hook);
}
/** 物件裡任何一層有沒有這個欄位。 */
function hasKey(value: unknown, key: string): boolean {
  if (Array.isArray(value)) return value.some((v) => hasKey(v, key));
  if (value && typeof value === 'object') return Object.entries(value).some(([k, v]) => k === key || hasKey(v, key));
  return false;
}
/** 拿掉動畫用的那批名字（和結果無關）之後的內容。 */
function withoutSample(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutSample);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([k]) => k !== 'sample').map(([k, v]) => [k, withoutSample(v)]));
  return value;
}
/**
 * 揭曉之前，每一台裝置收到的每一則即時訊息、控台抽獎 API 的每一個回應：
 * 都不能有得獎者欄位；去掉動畫用的名字後，也不能出現任何人的姓名（這個測試裡沒有人報到，即時訊息本來就不該有姓名）。
 * 後台讀名單的 API 本來就有姓名，不在檢查範圍；但任何回應都不能帶得獎者欄位。
 * 控台、舞台各自都要真的攔到抽獎的內容，不然等於沒檢查。
 */
async function expectNoWinners(watch: Watch): Promise<void> {
  await Promise.all(watch.pending);
  const drawSeen = { 控台即時: 0, 舞台即時: 0, 控台回應: 0 };
  for (const s of watch.seen) {
    let json: unknown;
    try { json = JSON.parse(s.body); } catch { continue; }
    expect(hasKey(json, 'winners'), `${s.where} 在揭曉前帶了得獎者欄位`).toBe(false);
    // 離線資料包本來就有整份名單（和後台讀名單一樣），不看姓名；它不能帶得獎者，上面那一行與 offline.test.ts 有檢查
    const live = s.kind === 'ws' || (s.where.includes('/api/live/') && !s.where.includes('/offline/pack'));
    if (!live) continue;
    const text = JSON.stringify(withoutSample(json));
    for (const name of NAMES) expect(text.includes(name), `${s.where} 在揭曉前出現了「${name}」`).toBe(false);
    const m = json as { t?: string; draw?: unknown; d?: unknown };
    const isDraw = s.kind === 'ws' ? (m.t === 'draw' && m.d != null) || (m.t === 'welcome' && m.draw != null) : s.where.includes('/draw/start');
    if (!isDraw) continue;
    if (s.kind === 'http') drawSeen.控台回應 += 1;
    else if (s.where === '控台') drawSeen.控台即時 += 1;
    else if (s.where === '舞台') drawSeen.舞台即時 += 1;
  }
  for (const [who, n] of Object.entries(drawSeen)) expect(n, `應該要攔到${who}的抽獎內容`).toBeGreaterThan(0);
}
const winnersOf = async (eventId: string) =>
  (await dbAdmin('select w.name from winners w join draws d on d.id = w.draw_id where w.event_id = $1 order by d.seq, w.position', [eventId])).map((r) => r.name as string);

test('抽獎：後台設定獎項 → 控台選獎項、確認後開始、揭曉 → 舞台拉霸；揭曉前控台、舞台、手機都拿不到得獎者；分輪抽完（AC-DRW-02、03、04）', async ({ browser }) => {
  const organizer = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const watch: Watch = { seen: [], pending: [] };
  spy(organizer, '後台', watch);
  const page = await organizer.newPage();
  const eventName = `抽獎 ${Date.now()}`;
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  for (const [i, name] of NAMES.entries()) await addAttendee(page, { name, employeeNo: `E00${i + 1}` });
  await openAdmin(page, 'roster');
  const link = (await page.getByTestId('personal-link').first().getAttribute('href'))!;
  const eventId = (await dbAdmin('select id from events where name = $1', [eventName]))[0]!.id as string;

  // 後台：新增獎項（3 個，每次抽 2 位，不必在場）
  const panel = page.getByTestId('prizes-panel');
  await openAdmin(page, 'prizes');
  await panel.getByRole('button', { name: '新增獎項' }).click();
  await panel.getByLabel('獎項名稱').fill('頭獎 旅遊券');
  await panel.getByLabel('數量').fill('3');
  await panel.getByLabel('每次抽幾位').fill('2');
  await panel.getByLabel('提供者（選填）').fill('董事長');
  await panel.getByLabel('要已報到（人在現場）才能抽').uncheck();
  await panel.getByRole('button', { name: '新增這個獎項' }).click();
  await expect(panel.getByTestId('prize-row')).toHaveCount(1);
  await expect(panel.getByTestId('prize-eligible')).toContainText('5');
  await expect(panel.getByTestId('prize-row')).toContainText('不必在場');
  // 修改：限定身分類別後符合人數跟著變（名單都是員工 → 限來賓就是 0 人），再改回來
  await panel.getByRole('button', { name: '修改 頭獎 旅遊券' }).click();
  await panel.getByLabel('來賓').check();
  await panel.getByRole('button', { name: '儲存獎項' }).click();
  await expect(panel.getByTestId('prize-eligible')).toContainText('0');
  await panel.getByRole('button', { name: '修改 頭獎 旅遊券' }).click();
  await panel.getByLabel('來賓').uncheck();
  // 舞台動畫改成翻牌牆（T11，AC-DRW-11）
  await expect(panel.getByLabel('舞台動畫')).toHaveValue('slot');
  await panel.getByLabel('舞台動畫').selectOption('cards');
  await panel.getByRole('button', { name: '儲存獎項' }).click();
  await expect(panel.getByTestId('prize-eligible')).toContainText('5');
  await expect(panel.getByTestId('prize-row')).toContainText('翻牌牆');

  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');

  const [consolePage] = await Promise.all([organizer.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const [stagePage] = await Promise.all([organizer.waitForEvent('page'), consolePage.getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');

  // 參加者的手機
  const phoneCtx = await browser.newContext({ viewport: { width: 375, height: 740 }, isMobile: true });
  spy(phoneCtx, '手機', watch);
  const phone = await phoneCtx.newPage();
  await phone.goto(link);
  await expect(phone.getByTestId('attendee-scene')).toBeVisible();

  // 選獎項：舞台切到抽獎畫面，顯示獎項與符合人數
  const draw = consolePage.getByTestId('draw-panel');
  await draw.getByTestId('draw-prizes').getByRole('button', { name: /頭獎 旅遊券/ }).click();
  await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'draw');
  await expect(stagePage.getByTestId('stage-draw')).toHaveAttribute('data-phase', 'ready');
  await expect(stagePage.getByTestId('draw-prize')).toHaveText('頭獎 旅遊券');
  await expect(stagePage.getByTestId('draw-ready-text')).toContainText('2');
  await expect(stagePage.getByTestId('draw-ready-text')).toContainText('5');
  await expect(consolePage.getByTestId('stage-mini-draw')).toContainText('準備抽');
  await shot(stagePage, 't08-stage-ready');
  await expect(phone.getByTestId('attendee-scene')).toHaveAttribute('data-scene', 'draw');

  // 開始要再確認一次（AC-LIV-04）；按「先不要」什麼都不會發生
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await expect(draw.getByTestId('draw-confirm')).toBeVisible();
  await draw.getByRole('button', { name: '先不要' }).click();
  expect(await winnersOf(eventId)).toEqual([]);
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await draw.getByRole('button', { name: '確定開始' }).click();
  await expect(stagePage.getByTestId('stage-draw')).toHaveAttribute('data-phase', 'spinning');
  await expect(draw.getByTestId('draw-spinning')).toBeVisible();
  // 後台選的翻牌牆，舞台照著演：轉動時是一面牌
  await expect(stagePage.getByTestId('stage-draw')).toHaveAttribute('data-anim', 'cards');
  await expect(stagePage.getByTestId('flip-wall').locator('li')).toHaveCount(2);
  await shot(stagePage, 't08-stage-spin');
  await shot(consolePage, 't08-console-spin');

  // 結果在開始的當下就寫進資料庫了；這時候三台裝置收到的東西都沒有得獎者
  const first = await winnersOf(eventId);
  expect(first).toHaveLength(2);
  await expect(stagePage.getByTestId('draw-winner')).toHaveCount(0);

  // 控台重新整理：還是「還沒揭曉」，一樣拿不到得獎者
  await consolePage.reload();
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await expect(consolePage.getByTestId('draw-spinning')).toBeVisible();
  await expect(consolePage.getByTestId('stage-mini-draw')).toContainText('還沒揭曉');
  // 舞台重新整理：繼續顯示抽獎中
  await stagePage.reload();
  await expect(stagePage.getByTestId('stage-draw')).toHaveAttribute('data-phase', 'spinning');
  await expectNoWinners(watch);
  expect(watch.seen.filter((s) => s.where === '手機' && s.kind === 'ws').some((s) => /"t":"draw"|"draw":\{/.test(s.body)), '手機不該收到抽獎的內容').toBe(false);

  // 揭曉：舞台與控台顯示的就是開始當下抽出的那兩位
  await consolePage.getByTestId('draw-panel').getByRole('button', { name: '揭曉' }).click();
  await expect(stagePage.getByTestId('stage-draw')).toHaveAttribute('data-settled', 'true');
  expect(await stagePage.getByTestId('draw-winner').locator('span').allTextContents()).toEqual(first);
  await shot(stagePage, 't08-stage-2');
  await expect(consolePage.getByTestId('draw-panel').getByTestId('draw-winners').locator('li')).toHaveCount(2);
  for (const name of first) await expect(consolePage.getByTestId('draw-panel').getByTestId('draw-winners')).toContainText(name);

  // 同一個獎項再抽一輪：只剩 1 個名額；中過獎的不會再中
  const again = consolePage.getByTestId('draw-panel');
  await again.getByRole('button', { name: /再抽一輪（剩 1 個）/ }).click();
  await expect(stagePage.getByTestId('stage-draw')).toHaveAttribute('data-phase', 'ready');
  await expect(stagePage.getByTestId('draw-ready-text')).toContainText('3'); // 符合資格剩 3 人
  await again.getByRole('button', { name: '開始抽獎' }).click();
  await again.getByRole('button', { name: '確定開始' }).click();
  await expect(again.getByTestId('draw-spinning')).toBeVisible();
  await again.getByRole('button', { name: '揭曉' }).click();
  await expect(stagePage.getByTestId('stage-draw')).toHaveAttribute('data-settled', 'true');
  const all = await winnersOf(eventId);
  expect(all).toHaveLength(3);
  expect(new Set(all).size).toBe(3);
  await expect(stagePage.getByTestId('draw-winner').locator('span')).toHaveText([all[2]!]);
  await expect(again.getByTestId('draw-prizes').getByRole('button', { name: /頭獎 旅遊券/ })).toContainText('已抽完');
  await expect(again.getByTestId('draw-prizes').getByRole('button', { name: /頭獎 旅遊券/ })).toBeDisabled();

  // 收起抽獎畫面後切回待機
  await again.getByRole('button', { name: '收起抽獎畫面' }).click();
  await consolePage.getByRole('button', { name: '待機' }).click();
  await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'standby');

  // 後台：已抽過的獎項不能刪
  await page.goto('/app/');
  await page.getByRole('button', { name: OWN_EVENT }).click();
  await openAdmin(page, 'prizes');
  await expect(page.getByTestId('prize-row')).toContainText('已抽出 3 位');
  await expect(page.getByRole('button', { name: '刪除 頭獎 旅遊券' })).toHaveCount(0);
});

test('舞台 1920：一次抽出 120 位自動分頁；換一輪從第 1 頁開始；1、10、20、50 位都放得進畫面，名字夠大（AC-DRW-04）', async ({ browser }) => {
  test.setTimeout(120_000);
  const organizer = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await organizer.newPage();
  const eventName = `大量抽獎 ${Date.now()}`;
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  await addAttendee(page, { name: '王小明' });
  const event = (await dbAdmin('select id, org_id from events where name = $1', [eventName]))[0]! as { id: string; org_id: string };
  // 試用活動有人數上限：這場改成已開通的活動再放 130 人
  await dbAdmin('update events set activated_at = now(), attendee_limit = 500 where id = $1', [event.id]);
  await dbAdmin(
    `insert into attendees (org_id, event_id, short_id, name, department, category, source)
     select $1, $2, 1000 + g, '歐陽菲菲菲菲・Alexandria Montgomery-Wellington ' || g, '亞太區企業客戶暨策略夥伴發展事業群', 'employee', 'manual' from generate_series(1, 130) g`,
    [event.org_id, event.id],
  );
  await dbAdmin('update events set short_id_seq = 1200 where id = $1', [event.id]);
  const panel = page.getByTestId('prizes-panel');
  const form = panel.getByTestId('prize-form');
  // 每個獎項都可以重複中獎、不必在場：同一批人可以一直抽
  const addPrize = async (name: string, count: number) => {
    await openAdmin(page, 'prizes');
    await panel.getByRole('button', { name: '新增獎項' }).click();
    await form.getByLabel('獎項名稱').fill(name);
    await form.getByLabel('數量').fill(String(count));
    await form.getByLabel('每次抽幾位').fill(String(count));
    await form.getByLabel('要已報到（人在現場）才能抽').uncheck();
    await form.getByLabel('已經中過獎的人不再抽').uncheck();
    await form.getByRole('button', { name: '新增這個獎項' }).click();
    await expect(form).toHaveCount(0);
  };
  const LONG = '：超商禮券伍佰元（每位同仁限領一份，請於活動結束前至服務台兌換）';
  await addPrize(`普獎${LONG}`, 120);
  await addPrize(`六十獎${LONG}`, 60);
  await addPrize(`單獎${LONG}`, 1);
  await addPrize(`五獎${LONG}`, 5);
  await addPrize(`十獎${LONG}`, 10);
  await addPrize(`二十獎${LONG}`, 20);
  await openAdmin(page, 'prizes');
  await expect(panel.getByTestId('prize-row')).toHaveCount(6);
  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');

  const [consolePage] = await Promise.all([organizer.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const [stagePage] = await Promise.all([organizer.waitForEvent('page'), consolePage.getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await stagePage.setViewportSize({ width: 1920, height: 1080 });
  await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');

  /** 抽獎畫面有沒有東西跑出畫框、面板的內容有沒有被裁掉、名字的字有多大（佔畫面高度的比例）。 */
  const measure = async () => stagePage.evaluate(() => {
    const frame = document.querySelector('.stage-frame')!.getBoundingClientRect();
    const panelEl = document.querySelector('.stage-panel.draw')!;
    const out = Array.from(document.querySelectorAll('.stage-panel.draw, .stage-panel.draw *')).filter((el) => {
      const b = el.getBoundingClientRect();
      return b.width > 0 && (b.left < frame.left - 1 || b.right > frame.right + 1 || b.top < frame.top - 1 || b.bottom > frame.bottom + 1);
    });
    // 面板自己會把超出的內容藏起來：比面板的可視範圍大，就是有東西被裁掉
    const box = panelEl.getBoundingClientRect();
    const clipped = Array.from(panelEl.querySelectorAll('*')).filter((el) => {
      const b = el.getBoundingClientRect();
      return b.width > 0 && (b.bottom > box.bottom + 1 || b.top < box.top - 1);
    });
    const name = document.querySelector('.reel span');
    return {
      out: out.map((el) => el.className).slice(0, 5),
      clipped: clipped.map((el) => el.className || el.tagName).slice(0, 5),
      overflow: panelEl.scrollHeight - panelEl.clientHeight,
      nameSize: name ? parseFloat(getComputedStyle(name).fontSize) / frame.height : null,
    };
  });
  const expectFits = async (label: string) => {
    const m = await measure();
    expect(m.out, `${label}：跑出畫框`).toEqual([]);
    expect(m.clipped, `${label}：被面板裁掉`).toEqual([]);
    expect(m.overflow, `${label}：面板內容比面板高`).toBeLessThanOrEqual(1);
    // 名字的字高至少是畫面高度的 4%
    if (m.nameSize !== null) expect(m.nameSize, `${label}：名字太小`).toBeGreaterThanOrEqual(0.04);
  };

  const draw = consolePage.getByTestId('draw-panel');
  const stage = stagePage.getByTestId('stage-draw');
  /** 選獎項 → 開始 → 揭曉，每一步都檢查版面。 */
  const round = async (prize: RegExp, label: string) => {
    await draw.getByRole('button', { name: prize }).click();
    await expect(stage).toHaveAttribute('data-phase', 'ready');
    await expectFits(`${label} 準備`);
    await draw.getByRole('button', { name: '開始抽獎' }).click();
    await draw.getByRole('button', { name: '確定開始' }).click();
    await expect(stage).toHaveAttribute('data-phase', 'spinning');
    await expectFits(`${label} 轉動`);
    await draw.getByRole('button', { name: '揭曉' }).click();
    await expect(stage).toHaveAttribute('data-settled', 'true');
  };

  await round(/^普獎/, '120 位');
  await expect(stagePage.getByTestId('draw-winner')).toHaveCount(50);
  await expect(stagePage.getByTestId('draw-page')).toHaveText('（第 1／3 頁）');
  await shot(stagePage, 't08-stage-50');
  await shot(consolePage, 't08-console-120');
  await expectFits('50 位一頁');
  // 控台列出全部 120 位，可以捲
  await expect(consolePage.getByTestId('draw-panel').getByTestId('draw-winners').locator('li')).toHaveCount(120);
  // 自動換頁
  await expect(stagePage.getByTestId('draw-page')).toHaveText('（第 2／3 頁）', { timeout: 15_000 });

  // 停在第 2 頁的時候換下一輪（60 位、兩頁）：要從第 1 頁開始，不是接著上一輪的頁碼
  await round(/^六十獎/, '60 位');
  await expect(stagePage.getByTestId('draw-page')).toHaveText('（第 1／2 頁）');
  await expect(stagePage.getByTestId('draw-winner')).toHaveCount(50);
  await expect(stagePage.getByTestId('draw-page')).toHaveText('（第 2／2 頁）', { timeout: 15_000 });
  await expect(stagePage.getByTestId('draw-winner')).toHaveCount(10);
  await expectFits('最後一頁 10 位');

  for (const [prize, n] of [[/^單獎/, 1], [/^五獎/, 5], [/^十獎/, 10], [/^二十獎/, 20]] as const) {
    await round(prize, `${n} 位`);
    await expect(stagePage.getByTestId('draw-winner')).toHaveCount(n);
    await expectFits(`${n} 位揭曉`);
    await shot(stagePage, `t08-stage-${n}`);
  }
});

test('控台按了開始但沒收到回應（伺服器其實已經抽了）：畫面跟著舞台變成「還沒揭曉」，不會抽第二次；下一輪是新的一輪', async ({ browser }) => {
  const organizer = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await organizer.newPage();
  const eventName = `回應遺失 ${Date.now()}`;
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  for (const name of NAMES) await addAttendee(page, { name });
  const eventId = (await dbAdmin('select id from events where name = $1', [eventName]))[0]!.id as string;
  const panel = page.getByTestId('prizes-panel');
  await openAdmin(page, 'prizes');
  await panel.getByRole('button', { name: '新增獎項' }).click();
  await panel.getByLabel('獎項名稱').fill('二獎');
  await panel.getByLabel('數量').fill('2');
  await panel.getByLabel('要已報到（人在現場）才能抽').uncheck();
  await panel.getByRole('button', { name: '新增這個獎項' }).click();
  await expect(panel.getByTestId('prize-row')).toHaveCount(1);
  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');
  const [consolePage] = await Promise.all([organizer.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);

  // 第一次「開始」：伺服器照常處理，但回應在半路掉了
  let dropped = 0;
  await consolePage.route('**/api/live/*/draw/start', async (route) => {
    if (dropped > 0) return route.continue();
    dropped += 1;
    await route.fetch();
    await route.abort();
  });
  const draw = consolePage.getByTestId('draw-panel');
  await draw.getByTestId('draw-prizes').getByRole('button', { name: /二獎/ }).click();
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await draw.getByRole('button', { name: '確定開始' }).click();
  // 即時連線告訴控台已經在抽了
  await expect(draw.getByTestId('draw-spinning')).toBeVisible();
  expect(await winnersOf(eventId)).toHaveLength(1);
  await draw.getByRole('button', { name: '揭曉' }).click();
  await expect(draw.getByTestId('draw-winners').locator('li')).toHaveCount(1);

  // 下一輪：是新的一次抽獎（抽出第二位），不是把上一輪再送一次
  await draw.getByRole('button', { name: /再抽一輪/ }).click();
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await draw.getByRole('button', { name: '確定開始' }).click();
  await expect(draw.getByTestId('draw-spinning')).toBeVisible();
  const all = await winnersOf(eventId);
  expect(all).toHaveLength(2);
  expect(new Set(all).size).toBe(2);
  expect((await dbAdmin('select count(*)::int as n from draws where event_id = $1', [eventId]))[0]!.n).toBe(2);
});

/** 建一場有五個人、一個獎項（不必在場）的活動並開放報到，開好控台。 */
async function openConsole(browser: import('@playwright/test').Browser, prize: { name: string; quantity: number; perDraw: number }) {
  const organizer = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await organizer.newPage();
  const eventName = `控台 ${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  for (const [i, name] of NAMES.entries()) await addAttendee(page, { name, employeeNo: `E00${i + 1}` });
  const eventId = (await dbAdmin('select id from events where name = $1', [eventName]))[0]!.id as string;
  const panel = page.getByTestId('prizes-panel');
  const form = panel.getByTestId('prize-form');
  const addPrize = async (p: { name: string; quantity: number; perDraw: number }) => {
    await openAdmin(page, 'prizes');
    await panel.getByRole('button', { name: '新增獎項' }).click();
    await form.getByLabel('獎項名稱').fill(p.name);
    await form.getByLabel('數量').fill(String(p.quantity));
    await form.getByLabel('每次抽幾位').fill(String(p.perDraw));
    await form.getByLabel('要已報到（人在現場）才能抽').uncheck();
    await form.getByRole('button', { name: '新增這個獎項' }).click();
    await expect(form).toHaveCount(0);
  };
  await addPrize(prize);
  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');
  const [consolePage] = await Promise.all([organizer.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  return { organizer, page, eventId, consolePage, addPrize, draw: consolePage.getByTestId('draw-panel') };
}
const drawCount = async (eventId: string) => (await dbAdmin('select count(*)::int as n from draws where event_id = $1', [eventId]))[0]!.n as number;

test('確認框開著時別台控台換了獎項：確認框收掉，不會抽到別的獎；人數變了伺服器不抽，重新確認後才抽', async ({ browser }) => {
  const { organizer, eventId, consolePage, addPrize, draw, page } = await openConsole(browser, { name: '甲獎', quantity: 5, perDraw: 5 });
  await addPrize({ name: '乙獎', quantity: 1, perDraw: 1 });
  await draw.getByTestId('draw-reload').click();
  await draw.getByTestId('draw-prizes').getByRole('button', { name: /甲獎/ }).click();
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await expect(draw.getByTestId('draw-confirm')).toContainText('甲獎');
  await expect(draw.getByTestId('draw-confirm')).toContainText('5');

  // 第二台控台改選乙獎
  const second = await organizer.newPage();
  await second.goto(consolePage.url());
  await expect(second.getByTestId('console-status')).toHaveText('已連線');
  await second.getByTestId('draw-panel').getByTestId('draw-prizes').getByRole('button', { name: /乙獎/ }).click();
  await expect(draw.getByTestId('draw-confirm')).toHaveCount(0);
  await expect(draw.getByRole('alert')).toContainText('剛剛變了');
  await expect(draw.getByTestId('draw-ready')).toContainText('乙獎');
  expect(await drawCount(eventId)).toBe(0);
  await second.close();

  // 回到甲獎，打開確認框（抽 5 位）；這時名單上有一個人被改成不參加抽獎
  await draw.getByTestId('draw-prizes').getByRole('button', { name: /甲獎/ }).click();
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await expect(draw.getByTestId('draw-confirm')).toContainText('5');
  await dbAdmin("update attendees set lottery_eligible = false where event_id = $1 and name = '王小明'", [eventId]);
  await draw.getByRole('button', { name: '確定開始' }).click();
  await expect(draw.getByRole('alert')).toContainText('再確認一次');
  expect(await drawCount(eventId)).toBe(0);
  // 重新按開始：確認框顯示新的人數，確認後才抽
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await expect(draw.getByTestId('draw-confirm')).toContainText('4');
  await draw.getByRole('button', { name: '確定開始' }).click();
  await expect(draw.getByTestId('draw-spinning')).toBeVisible();
  expect(await winnersOf(eventId)).toHaveLength(4);
  expect(await winnersOf(eventId)).not.toContain('王小明');
  void page;
});

test('晚到的舊回應不會把已揭曉退回轉動中；舞台沒收到時控台照實說並可以重送；後台新增的獎項按重新讀取就出現', async ({ browser }) => {
  const { organizer, eventId, consolePage, addPrize, draw } = await openConsole(browser, { name: '三獎', quantity: 2, perDraw: 1 });

  // 選獎項的回應說舞台沒收到：不能寫「舞台已經顯示」，要有重送
  let fake = true;
  await consolePage.route('**/api/live/*/draw/select', async (route) => {
    const res = await route.fetch();
    const json = await res.json() as Record<string, unknown>;
    await route.fulfill({ response: res, json: fake ? { ...json, stage: false } : json });
  });
  await draw.getByTestId('draw-prizes').getByRole('button', { name: /三獎/ }).click();
  await expect(draw.getByTestId('draw-synced')).toHaveText('舞台還沒有顯示這個獎項。');
  await expect(draw.getByRole('alert')).toContainText('舞台沒有收到');
  fake = false;
  await draw.getByRole('button', { name: '重送到舞台' }).click();
  await expect(draw.getByTestId('draw-synced')).toHaveText('舞台已經顯示這個獎項。');
  await expect(draw.getByRole('button', { name: '重送到舞台' })).toHaveCount(0);

  // 「開始」的回應卡在半路；這段時間另一台控台已經揭曉
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  await consolePage.route('**/api/live/*/draw/start', async (route) => {
    const res = await route.fetch();
    await held;
    await route.fulfill({ response: res });
  });
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await draw.getByRole('button', { name: '確定開始' }).click();
  await expect(draw.getByTestId('draw-spinning')).toBeVisible();
  const second = await organizer.newPage();
  await second.goto(consolePage.url());
  await expect(second.getByTestId('console-status')).toHaveText('已連線');
  await second.getByTestId('draw-panel').getByRole('button', { name: '揭曉' }).click();
  await expect(draw.getByTestId('draw-winners').locator('li')).toHaveCount(1);
  // 這時「開始」的舊回應才到：畫面要留在已揭曉
  release();
  await expect(draw.getByRole('button', { name: /再抽一輪/ })).toBeEnabled();
  await expect(draw.getByTestId('draw-winners').locator('li')).toHaveCount(1);
  await expect(draw.getByTestId('draw-spinning')).toHaveCount(0);
  await expect(consolePage.getByTestId('stage-mini-draw')).toContainText('已揭曉');
  expect(await drawCount(eventId)).toBe(1);

  // 後台新增獎項：控台按「重新讀取」就看得到
  await expect(draw.getByTestId('draw-prizes').getByRole('button', { name: /四獎/ })).toHaveCount(0);
  await addPrize({ name: '四獎', quantity: 1, perDraw: 1 });
  await draw.getByTestId('draw-reload').click();
  await expect(draw.getByTestId('draw-prizes').getByRole('button', { name: /四獎/ })).toBeVisible();
});

test('伺服器一直不回應：十幾秒後按鈕解鎖並說明，再按一次揭曉成功；控台的登入失效後面板收起來', async ({ browser }) => {
  test.setTimeout(90_000);
  const { eventId, consolePage, draw } = await openConsole(browser, { name: '五獎', quantity: 2, perDraw: 1 });
  await draw.getByTestId('draw-prizes').getByRole('button', { name: /五獎/ }).click();
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await draw.getByRole('button', { name: '確定開始' }).click();
  await expect(draw.getByTestId('draw-spinning')).toBeVisible();

  // 揭曉的請求卡住不回
  let stuck = true;
  await consolePage.route('**/api/live/*/draw/reveal', async (route) => { if (stuck) return; await route.continue(); });
  await draw.getByRole('button', { name: '揭曉' }).click();
  await expect(draw.getByRole('button', { name: '揭曉' })).toBeDisabled();
  await expect(draw.getByRole('alert')).toContainText('等太久沒有回應', { timeout: 20_000 });
  await expect(draw.getByRole('button', { name: '揭曉' })).toBeEnabled();
  stuck = false;
  await consolePage.unroute('**/api/live/*/draw/reveal');
  await draw.getByRole('button', { name: '揭曉' }).click();
  await expect(draw.getByTestId('draw-winners').locator('li')).toHaveCount(1);
  expect(await winnersOf(eventId)).toHaveLength(1);

  // 控台的憑證到期要換新的時候，伺服器說這個人已經沒有權限：面板收起來，不再顯示得獎者
  await consolePage.route('**/api/events/*/room-token', (route) => route.fulfill({ status: 403, json: { error: '你已經不是這家公司的成員。' } }));
  await consolePage.clock.install();
  await consolePage.clock.fastForward('09:00');
  await draw.getByTestId('draw-reload').click();
  await expect(draw.getByRole('alert')).toContainText('不是這家公司的成員');
  await expect(draw.getByTestId('draw-winners')).toHaveCount(0);
  // 舞台縮圖也一起收起來，不留得獎者
  await expect(consolePage.getByTestId('stage-live')).toHaveCount(0);
  await expect(draw.getByTestId('draw-reload')).toHaveCount(0);
});

test('後台：別人先改了同一個獎項，後存的不會蓋掉；名單變了符合人數跟著更新；名單沒有部門時仍可取消部門限制', async ({ page }) => {
  const eventName = `獎項衝突 ${Date.now()}`;
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  await addAttendee(page, { name: '王小明' });
  await addAttendee(page, { name: '李小華' });
  const eventId = (await dbAdmin('select id from events where name = $1', [eventName]))[0]!.id as string;
  const panel = page.getByTestId('prizes-panel');
  const form = panel.getByTestId('prize-form');
  await openAdmin(page, 'prizes');
  await panel.getByRole('button', { name: '新增獎項' }).click();
  await form.getByLabel('獎項名稱').fill('原本的獎');
  await form.getByLabel('要已報到（人在現場）才能抽').uncheck();
  await form.getByRole('button', { name: '新增這個獎項' }).click();
  await expect(panel.getByTestId('prize-eligible')).toContainText('2');
  // 名單多一個人：不必重新整理，符合人數自己更新
  await addAttendee(page, { name: '陳大文' });
  await openAdmin(page, 'prizes');
  await expect(panel.getByTestId('prize-eligible')).toContainText('3');

  await panel.getByRole('button', { name: '修改 原本的獎' }).click();
  await form.getByLabel('數量').fill('7');
  // 這時另一個人把名稱改了
  await dbAdmin("update prizes set name = '別人改的獎', version = version + 1 where event_id = $1", [eventId]);
  await form.getByRole('button', { name: '儲存獎項' }).click();
  await expect(panel.getByRole('alert')).toContainText('被別人改過');
  await expect(panel.getByTestId('prize-row')).toContainText('別人改的獎');
  await expect(panel.getByTestId('prize-row')).toContainText('共 1 個');
  await expect(form.getByLabel('數量')).toHaveValue('7');
  // 看過之後再按一次才存
  await form.getByRole('button', { name: '儲存獎項' }).click();
  await expect(form).toHaveCount(0);
  await expect(panel.getByTestId('prize-row')).toContainText('共 7 個');

  // 規則裡留著一個名單上已經沒有的部門（名單現在完全沒有部門）：表單仍然看得到，可以取消
  await dbAdmin(`update prizes set rules = jsonb_set(rules, '{departments}', '["已經裁撤的部門"]'), version = version + 1 where event_id = $1`, [eventId]);
  await page.goto('/app/');
  await page.getByRole('button', { name: OWN_EVENT }).click();
  await openAdmin(page, 'prizes');
  await expect(panel.getByTestId('prize-eligible')).toContainText('0');
  await panel.getByRole('button', { name: /^修改 / }).click();
  await expect(form.getByLabel('已經裁撤的部門')).toBeChecked();
  // 取消之後這個選項就不見了（名單上已經沒有這個部門）
  await form.getByLabel('已經裁撤的部門').click();
  await expect(form.getByLabel('已經裁撤的部門')).toHaveCount(0);
  await form.getByRole('button', { name: '儲存獎項' }).click();
  await expect(panel.getByTestId('prize-eligible')).toContainText('3');
});
