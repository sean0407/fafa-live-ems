import { expect, test, type Browser, type Page } from '@playwright/test';
import { makePng } from '../apps/api/test/png';
import { addAttendee, createEvent, dbAdmin, loginAndCreateOrg, takeControl, openAdmin, OWN_EVENT } from './helpers';

// T09：整輪取消、作廢與重抽（AC-DRW-05）、現場加碼（AC-DRW-06）、指定頒獎（AC-DRW-07）。

const shot = async (page: Page, name: string) => { if (process.env.FAFA_SHOT) await page.screenshot({ path: `${process.env.FAFA_SHOT}/${name}.png` }); };
const NAMES = ['王小明', '李小華', '陳大文', '林美玲', '張志豪'];

/** 建一場已開放報到的活動（5 個人）、一個獎項，打開控台與 1920 的舞台。 */
async function setup(browser: Browser, prize: { name: string; quantity: number; perDraw: number } | null) {
  const organizer = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await organizer.newPage();
  const eventName = `作廢重抽 ${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  for (const [i, name] of NAMES.entries()) await addAttendee(page, { name, employeeNo: `E00${i + 1}` });
  const eventId = (await dbAdmin('select id from events where name = $1', [eventName]))[0]!.id as string;
  if (prize) {
    const panel = page.getByTestId('prizes-panel');
    await openAdmin(page, 'prizes');
    await panel.getByRole('button', { name: '新增獎項' }).click();
    await panel.getByLabel('獎項名稱').fill(prize.name);
    await panel.getByLabel('數量').fill(String(prize.quantity));
    await panel.getByLabel('每次抽幾位').fill(String(prize.perDraw));
    await panel.getByLabel('要已報到（人在現場）才能抽').uncheck();
    await panel.getByRole('button', { name: '新增這個獎項' }).click();
    await expect(panel.getByTestId('prize-row')).toHaveCount(1);
  }
  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');
  // 加碼的獎項要已報到才抽得到：五個人都報到
  await dbAdmin("select app.checkin_record($1, a.id, gen_random_uuid(), 'search', null, false) from attendees a where a.event_id = $1", [eventId]);
  const [consolePage] = await Promise.all([organizer.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const [stagePage] = await Promise.all([organizer.waitForEvent('page'), consolePage.getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await stagePage.setViewportSize({ width: 1920, height: 1080 });
  await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  return { page, consolePage, stagePage, eventId, draw: consolePage.getByTestId('draw-panel'), stage: stagePage.getByTestId('stage-draw') };
}

/** 舞台的抽獎畫面沒有東西跑出畫框、沒有被面板裁掉。 */
async function expectStageFits(stagePage: Page, label: string): Promise<void> {
  const m = await stagePage.evaluate(() => {
    const frame = document.querySelector('.stage-frame')!.getBoundingClientRect();
    const panel = document.querySelector('.stage-panel.draw')!;
    const box = panel.getBoundingClientRect();
    const bad = Array.from(panel.querySelectorAll('*')).filter((el) => {
      const b = el.getBoundingClientRect();
      return b.width > 0 && (b.left < frame.left - 1 || b.right > frame.right + 1 || b.bottom > box.bottom + 1 || b.top < box.top - 1);
    });
    return { bad: bad.map((el) => el.className || el.tagName).slice(0, 5), overflow: panel.scrollHeight - panel.clientHeight, inFrame: box.top >= frame.top - 1 && box.bottom <= frame.bottom + 1 };
  });
  expect(m.bad, `${label}：有東西跑出去或被裁掉`).toEqual([]);
  expect(m.overflow, `${label}：面板內容比面板高`).toBeLessThanOrEqual(1);
  expect(m.inFrame, `${label}：面板超出畫框`).toBe(true);
}
const drawsOf = (eventId: string) =>
  dbAdmin(`select d.kind, d.round, (select x.action from draw_actions x where x.draw_id = d.id) as state,
             (select array_agg(w.name order by w.position) from winners w where w.draw_id = d.id) as names
           from draws d where d.event_id = $1 order by d.seq`, [eventId]) as Promise<{ kind: string; round: number; state: string | null; names: string[] }[]>;

test('整輪取消 → 重新抽 → 揭曉後作廢一位 → 重抽補缺額：舞台標明重抽與作廢，原紀錄都留著（AC-DRW-05）', async ({ browser }) => {
  const { consolePage, stagePage, eventId, draw, stage } = await setup(browser, { name: '頭獎 旅遊券', quantity: 2, perDraw: 2 });
  // 記下控台收到的每一個取消回應：裡面不能有名單
  const cancelBodies: string[] = [];
  consolePage.on('response', (res) => { if (res.url().includes('/draw/cancel')) void res.text().then((t) => cancelBodies.push(t), () => undefined); });

  await draw.getByTestId('draw-prizes').getByRole('button', { name: /頭獎 旅遊券/ }).click();
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await draw.getByRole('button', { name: '確定開始' }).click();
  await expect(stage).toHaveAttribute('data-phase', 'spinning');
  // 還沒揭曉：控台沒有名單，也就沒有任何「作廢」可以按；只能整輪取消
  await expect(draw.getByTestId('draw-winners')).toHaveCount(0);
  await expect(draw.getByRole('button', { name: '作廢' })).toHaveCount(0);
  const hidden = (await drawsOf(eventId))[0]!.names;
  expect(hidden).toHaveLength(2);

  // 整輪取消要再確認一次；按「不取消」什麼都不會發生
  await draw.getByTestId('draw-cancel').click();
  await expect(draw.getByTestId('draw-cancel-confirm')).toBeVisible();
  await shot(consolePage, 't09-console-cancel');
  await draw.getByRole('button', { name: '不取消' }).click();
  expect((await drawsOf(eventId))[0]!.state).toBeNull();
  await draw.getByTestId('draw-cancel').click();
  // 取消要選原因（預設「操作錯誤」），留在稽核紀錄
  await expect(draw.getByLabel('取消的原因（會留在稽核紀錄）')).toHaveValue('mistake');
  await draw.getByLabel('取消的原因（會留在稽核紀錄）').selectOption({ label: '主持人要求重來' });
  await draw.getByRole('button', { name: '確定取消這一輪' }).click();
  await expect.poll(async () => (await dbAdmin("select x.reason from draw_actions x where x.event_id = $1 and x.action = 'cancel'", [eventId])).map((r) => r.reason)).toEqual(['host']);
  // 舞台回到這個獎項的準備畫面，兩個名額都還在
  await expect(stage).toHaveAttribute('data-phase', 'ready');
  await expect(stagePage.getByTestId('draw-ready-text')).toContainText('5');
  await expect(draw.getByTestId('draw-ready')).toBeVisible();
  await expect.poll(() => cancelBodies.length).toBe(1);
  expect(cancelBodies[0]).not.toMatch(/winners/);
  for (const n of NAMES) expect(cancelBodies[0]).not.toContain(n);
  // 取消的那一輪與它的名單都還在紀錄裡，只是標成取消
  expect(await drawsOf(eventId)).toEqual([{ kind: 'draw', round: 1, state: 'cancel', names: hidden }]);
  expect(await dbAdmin("select count(*)::int as n from audit_log where event_id = $1 and action = 'draw.cancel'", [eventId])).toEqual([{ n: 1 }]);

  // 重新抽一輪並揭曉
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await draw.getByRole('button', { name: '確定開始' }).click();
  await expect(draw.getByTestId('draw-spinning')).toBeVisible();
  await draw.getByRole('button', { name: '揭曉' }).click();
  await expect(stage).toHaveAttribute('data-settled', 'true');
  const second = (await drawsOf(eventId))[1]!.names;
  expect(await stagePage.getByTestId('draw-winner').locator('span').allTextContents()).toEqual(second);
  // 已經揭曉的不能整輪取消：畫面上沒有那個按鈕
  await expect(draw.getByTestId('draw-cancel')).toHaveCount(0);

  // 作廢第一位：選原因、不放回獎池
  const row = draw.getByTestId('draw-winners').locator('li').filter({ hasText: second[0]! });
  await row.getByRole('button', { name: '作廢' }).click();
  await expect(draw.getByTestId('draw-void-form')).toBeVisible();
  await draw.getByTestId('draw-void-form').getByRole('combobox').selectOption('declined');
  await shot(consolePage, 't09-console-void');
  await draw.getByRole('button', { name: '確定作廢' }).click();
  await expect(row.getByTestId('draw-voided')).toBeVisible();
  // 舞台：那一位留在畫面上，劃掉並寫明已作廢；另一位不變
  const voided = stagePage.locator('[data-testid="draw-winner"][data-voided="true"]');
  await expect(voided).toHaveCount(1);
  await expect(voided).toContainText(second[0]!);
  await expect(voided).toContainText('已作廢');
  await expect(stagePage.getByTestId('draw-winner')).toHaveCount(2);
  await expectStageFits(stagePage, '作廢後');
  await shot(stagePage, 't09-stage-voided');
  expect(await dbAdmin('select reason, return_to_pool from winner_actions where event_id = $1', [eventId])).toEqual([{ reason: 'declined', return_to_pool: false }]);
  // 原本的得獎紀錄沒有被改
  expect((await drawsOf(eventId))[1]).toEqual({ kind: 'draw', round: 2, state: 'reveal', names: second });

  // 重抽補缺額：舞台標明「重抽」
  await draw.getByTestId('draw-redraw').click();
  await expect(stage).toHaveAttribute('data-phase', 'ready');
  await expect(stage).toHaveAttribute('data-kind', 'redraw');
  await expect(stagePage.getByTestId('draw-label')).toHaveText('重抽');
  await expect(stagePage.getByTestId('draw-ready-text')).toContainText('重抽補上 1 位');
  await expectStageFits(stagePage, '重抽準備');
  await draw.getByRole('button', { name: '開始重抽' }).click();
  await expect(draw.getByTestId('draw-confirm')).toContainText('重抽');
  await draw.getByRole('button', { name: '確定開始' }).click();
  await expect(stage).toHaveAttribute('data-phase', 'spinning');
  await expect(stagePage.getByTestId('draw-label')).toHaveText('重抽');
  await draw.getByRole('button', { name: '揭曉' }).click();
  await expect(stage).toHaveAttribute('data-settled', 'true');
  await expect(stagePage.getByTestId('draw-label')).toHaveText('重抽');
  await shot(stagePage, 't09-stage-redraw');
  const all = await drawsOf(eventId);
  expect(all.map((d) => [d.kind, d.state])).toEqual([['draw', 'cancel'], ['draw', 'reveal'], ['redraw', 'reveal']]);
  // 重抽出來的不是被作廢的人，也不是另一位得獎者
  expect(all[2]!.names).toHaveLength(1);
  expect(second).not.toContain(all[2]!.names[0]);
  await expect(stagePage.getByTestId('draw-winner').locator('span')).toHaveText(all[2]!.names);

  // 缺額補完：這個獎項抽完了；從「得獎者／作廢」看得到每一輪與作廢的標記
  await expect(draw.getByTestId('draw-prizes').getByRole('button', { name: /頭獎 旅遊券/ })).toContainText('已抽完');
  await expect(draw.getByTestId('draw-redraw')).toHaveCount(0);
  await draw.getByRole('button', { name: '得獎者／作廢' }).click();
  const history = draw.getByTestId('draw-history');
  await expect(history.getByTestId('draw-winners')).toHaveCount(2);
  await expect(history.getByTestId('draw-voided')).toHaveCount(1);
  await expect(history).toContainText('重抽');
  await shot(consolePage, 't09-console-history');
});

test('現場加碼：從按下「現場加碼」到舞台公布得獎者不到 30 秒；舞台先出加碼公告；清單標示加碼（AC-DRW-06）', async ({ browser }) => {
  const { page, consolePage, stagePage, eventId, draw, stage } = await setup(browser, null);
  const began = Date.now();
  await draw.getByTestId('draw-bonus-open').click();
  const form = draw.getByTestId('draw-bonus-form');
  await form.getByLabel('獎項名稱').fill('董事長加碼紅包');
  await form.getByLabel('數量').fill('2');
  await form.getByLabel('提供者（可不填）').fill('董事長');
  await shot(consolePage, 't09-console-bonus');
  await form.getByRole('button', { name: '加碼並顯示在舞台' }).click();
  // 舞台的加碼公告：獎項、提供者、抽幾位
  await expect(stage).toHaveAttribute('data-kind', 'bonus');
  await expect(stage).toHaveAttribute('data-phase', 'ready');
  await expect(stagePage.getByTestId('draw-label')).toHaveText('加碼！');
  await expect(stagePage.getByTestId('draw-prize')).toHaveText('董事長加碼紅包');
  await expect(stagePage.getByTestId('draw-provider')).toHaveText('由 董事長 提供');
  await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'draw');
  await expectStageFits(stagePage, '加碼公告');
  await shot(stagePage, 't09-stage-bonus');
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await draw.getByRole('button', { name: '確定開始' }).click();
  await expect(draw.getByTestId('draw-spinning')).toBeVisible();
  await draw.getByRole('button', { name: '揭曉' }).click();
  await expect(stage).toHaveAttribute('data-settled', 'true');
  await expect(stagePage.getByTestId('draw-winner')).toHaveCount(2);
  const elapsed = Date.now() - began;
  expect(elapsed, `加碼整段花了 ${elapsed} 毫秒`).toBeLessThan(30_000);
  await expect(stagePage.getByTestId('draw-label')).toHaveText('加碼');

  // 資料庫：獎項類型是加碼，那一輪記下的也是；控台清單與後台清單都標示加碼
  expect(await dbAdmin("select kind, provider, quantity from prizes where event_id = $1", [eventId])).toEqual([{ kind: 'bonus', provider: '董事長', quantity: 2 }]);
  expect(await dbAdmin("select rules->'prize'->>'kind' as kind from draws where event_id = $1", [eventId])).toEqual([{ kind: 'bonus' }]);
  await expect(draw.getByTestId('draw-prizes').locator('li').first()).toContainText('加碼');
  await page.goto('/app/');
  await page.getByRole('button', { name: OWN_EVENT }).click();
  await openAdmin(page, 'prizes');
  await expect(page.getByTestId('prize-row')).toContainText('董事長加碼紅包');
  await expect(page.getByTestId('prize-bonus')).toHaveText('加碼');
});

test('指定頒獎：搜尋選人、確認後舞台直接顯示「指定頒獎」，沒有抽獎動畫；紀錄標明指定（AC-DRW-07）', async ({ browser }) => {
  const { consolePage, stagePage, eventId, draw, stage } = await setup(browser, null);
  // 舞台收到的每一則抽獎訊息是哪個階段
  const phases: string[] = [];
  stagePage.on('websocket', (ws) => ws.on('framereceived', (f) => {
    try { const m = JSON.parse(String(f.payload)) as { t?: string; d?: { phase?: string } | null }; if (m.t === 'draw' && m.d?.phase) phases.push(m.d.phase); } catch { /* 不是 JSON */ }
  }));
  await stagePage.reload();
  await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');

  await draw.getByTestId('draw-assign-open').click();
  const form = draw.getByTestId('draw-assign-form');
  // 還沒選人不能送出
  await form.getByLabel('獎項名稱').fill('年度特別貢獻獎');
  await expect(form.getByRole('button', { name: '確定頒獎並顯示在舞台' })).toBeDisabled();
  await form.getByLabel('提供者（可不填）').fill('總經理');
  await form.getByLabel('頒給誰（姓名、員工編號或部門）').fill('李小華');
  await form.getByRole('button', { name: '搜尋' }).click();
  await expect(form.getByTestId('draw-assign-people').locator('li')).toHaveCount(1);
  await form.getByTestId('draw-assign-people').getByRole('button', { name: /李小華/ }).click();
  await expect(form.getByTestId('draw-assign-picked')).toContainText('李小華');
  // 選了人之後改搜尋的字：剛剛選的不算數，不能送出（不會頒給畫面上已經看不到的人）
  await form.getByLabel('頒給誰（姓名、員工編號或部門）').fill('王小明');
  await expect(form.getByTestId('draw-assign-picked')).toHaveCount(0);
  await expect(form.getByRole('button', { name: '確定頒獎並顯示在舞台' })).toBeDisabled();
  await form.getByLabel('頒給誰（姓名、員工編號或部門）').fill('李小華');
  await form.getByRole('button', { name: '搜尋' }).click();
  await form.getByTestId('draw-assign-people').getByRole('button', { name: /李小華/ }).click();
  await expect(form.getByTestId('draw-assign-picked')).toContainText('年度特別貢獻獎');
  await expect(form.getByTestId('draw-assign-picked')).toContainText('李小華');
  // 確認的那一行帶員工編號（同名的人分得出來）
  await expect(form.getByTestId('draw-assign-picked')).toContainText('E002');
  // 從這裡開始盯著舞台：只要出現過在轉的格子、或播過拉霸的動畫，都記下來
  await stagePage.evaluate(() => {
    const w = window as unknown as { __spin: number; __anim: string[] };
    w.__spin = 0;
    w.__anim = [];
    new MutationObserver(() => { if (document.querySelector('.reel.spinning')) w.__spin += 1; })
      .observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
    document.addEventListener('animationstart', (e) => w.__anim.push(e.animationName), true);
  });
  await shot(consolePage, 't09-console-assign');
  await form.getByRole('button', { name: '確定頒獎並顯示在舞台' }).click();

  await expect(stage).toHaveAttribute('data-kind', 'assigned');
  await expect(stage).toHaveAttribute('data-settled', 'true');
  await expect(stagePage.getByTestId('draw-label')).toHaveText('指定頒獎');
  await expect(stagePage.getByTestId('draw-prize')).toHaveText('年度特別貢獻獎');
  await expect(stagePage.getByTestId('draw-winner').locator('span')).toHaveText(['李小華']);
  await expect(stage).toContainText('由 總經理 頒發');
  await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'draw');
  await expectStageFits(stagePage, '指定頒獎');
  await shot(stagePage, 't09-stage-assigned');
  // 沒有抽獎動畫：舞台從頭到尾沒收到「轉動中」，畫面上也沒有在轉的格子
  expect(phases).toEqual(['revealed']);
  await expect(stagePage.locator('.reel.spinning')).toHaveCount(0);
  // 連一個畫面都沒有：沒出現過在轉的格子，也沒播過拉霸的轉動或停輪動畫
  const seen = await stagePage.evaluate(() => { const w = window as unknown as { __spin: number; __anim: string[] }; return { spin: w.__spin, anim: w.__anim.filter((n) => n.startsWith('reel-')) }; });
  expect(seen).toEqual({ spin: 0, anim: [] });
  // 控台也標明是指定頒獎；它不會出現在可以抽的獎項清單裡
  await expect(draw.getByTestId('draw-result')).toContainText('指定頒獎');
  await expect(draw.getByTestId('draw-prizes')).toHaveCount(0);
  expect(await dbAdmin(
    `select d.kind, d.rng, p.kind as prize_kind, w.name from draws d join prizes p on p.id = d.prize_id join winners w on w.draw_id = d.id where d.event_id = $1`, [eventId],
  )).toEqual([{ kind: 'assigned', rng: 'none (assigned)', prize_kind: 'assigned', name: '李小華' }]);

  // 指定頒獎也可以作廢：舞台劃掉、寫明已作廢，不再寫「恭喜獲獎」
  await draw.getByTestId('draw-winners').getByRole('button', { name: /^作廢 李小華/ }).click();
  await draw.getByRole('button', { name: '確定作廢 李小華' }).click();
  await expect(stagePage.locator('[data-testid="draw-winner"][data-voided="true"]')).toHaveCount(1);
  await expect(stage).toContainText('這次頒獎已作廢');
  await expect(stage).not.toContainText('恭喜');
  await expectStageFits(stagePage, '指定頒獎作廢後');
});

test('加碼的回應沒回來：提醒先看清單，照原內容重送不會多建；有圖片、長名稱、長提供者的加碼公告不超出畫框', async ({ browser }) => {
  const { page, consolePage, stagePage, eventId, draw, stage } = await setup(browser, null);
  // 第一次送出：伺服器收到也處理了，但回應在半路不見
  let sent = 0;
  await consolePage.route('**/draw/bonus', async (route) => {
    sent += 1;
    if (sent === 1) { await route.fetch(); await route.abort(); } else await route.continue();
  });
  const longName = '董事長臨時加碼：超長獎項名稱－雙人來回機票與五星級飯店住宿券（含稅）';
  const longProvider = '亞太區企業客戶暨策略夥伴發展事業群總經理室暨全球營運總部永續發展與企業社會責任推動委員會主任委員辦公室';
  await draw.getByTestId('draw-bonus-open').click();
  const form = draw.getByTestId('draw-bonus-form');
  await form.getByLabel('獎項名稱').fill(longName);
  await form.getByLabel('數量').fill('2');
  await form.getByLabel('提供者（可不填）').fill(longProvider);
  await form.getByRole('button', { name: '加碼並顯示在舞台' }).click();
  // 錯誤寫在表單裡（不是面板最底下），而且說明這一次可能已經建立了
  await expect(form.getByTestId('draw-tool-error')).toContainText('可能已經建立');
  await expect(form).toBeVisible();
  const bonuses = () => dbAdmin("select count(*)::int as n from prizes where event_id = $1 and kind = 'bonus'", [eventId]);
  expect(await bonuses()).toEqual([{ n: 1 }]);
  // 內容沒改、再按一次：用的是同一個編號，不會多建一個
  await form.getByRole('button', { name: '加碼並顯示在舞台' }).click();
  await expect(stage).toHaveAttribute('data-kind', 'bonus');
  await expect(form).toHaveCount(0);
  expect(sent).toBe(2);
  expect(await bonuses()).toEqual([{ n: 1 }]);
  await expectStageFits(stagePage, '加碼公告（長名稱、長提供者）');

  // 後台替這個加碼獎項補上圖片，控台再選它：公告還是放得下
  await page.goto('/app/');
  await page.getByRole('button', { name: OWN_EVENT }).click();
  await openAdmin(page, 'prizes');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: /^上傳圖片：/ }).click()]);
  await chooser.setFiles({ name: 'prize.png', mimeType: 'image/png', buffer: Buffer.from(makePng(600, 600, (x, y) => [x % 256, y % 256, 90])) });
  await expect(page.getByRole('button', { name: /^換圖片：/ })).toBeVisible();
  await draw.getByTestId('draw-reload').click();
  await draw.getByRole('button', { name: '收起抽獎畫面' }).click();
  await draw.getByTestId('draw-prizes').getByRole('button', { name: new RegExp(longName.slice(0, 8)) }).click();
  await expect(stage).toHaveAttribute('data-image', 'true');
  await expect(stage).toHaveAttribute('data-kind', 'bonus');
  await expect.poll(() => stagePage.evaluate(() => (document.querySelector('.draw-image') as HTMLImageElement | null)?.naturalWidth ?? 0)).toBeGreaterThan(0);
  await expect(stagePage.getByTestId('draw-label')).toHaveText('加碼！');
  await expect(stagePage.getByTestId('draw-ready-text')).toBeVisible();
  await expectStageFits(stagePage, '加碼公告（有圖片、長名稱、長提供者）');
  await shot(stagePage, 't09-stage-bonus-image');
});

test('兩台控台：這一台開著「整輪取消」的確認時，另一台取消並開始了下一輪——確認框會收掉，重新打開時寫明是哪一輪', async ({ browser }) => {
  const { page, consolePage, eventId, draw } = await setup(browser, { name: '二獎', quantity: 3, perDraw: 1 });
  const [other] = await Promise.all([page.context().waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(other.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(other);
  const drawB = other.getByTestId('draw-panel');
  await draw.getByTestId('draw-prizes').getByRole('button', { name: /二獎/ }).click();
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await draw.getByRole('button', { name: '確定開始' }).click();
  await draw.getByTestId('draw-cancel').click();
  await expect(draw.getByTestId('draw-cancel-confirm')).toContainText('「二獎」第 1 輪');
  // 另一台：取消第一輪，馬上開始第二輪
  await drawB.getByTestId('draw-cancel').click();
  await drawB.getByRole('button', { name: '確定取消這一輪' }).click();
  await drawB.getByRole('button', { name: '開始抽獎' }).click();
  await drawB.getByRole('button', { name: '確定開始' }).click();
  await expect(drawB.getByTestId('draw-spinning')).toBeVisible();
  // 這一台：為第一輪開的確認框不見了，不會一按就取消到第二輪
  await expect(draw.getByTestId('draw-spinning')).toContainText('第 2 輪');
  await expect(draw.getByTestId('draw-cancel-confirm')).toHaveCount(0);
  await draw.getByTestId('draw-cancel').click();
  await expect(draw.getByTestId('draw-cancel-confirm')).toContainText('「二獎」第 2 輪');
  expect((await drawsOf(eventId)).map((d) => [d.round, d.state])).toEqual([[1, 'cancel'], [2, null]]);
  await consolePage.close();
});
