import { expect, test, type Browser } from '@playwright/test';
import { addAttendee, createEvent, dbAdmin, expectMobileLayoutOk, loginAndCreateOrg, takeControl, openTab, openAdmin, OWN_EVENT, openPrize, putScene } from './helpers';

// T14：舞台配對（AC-LIV-02）與彩排（AC-LIV-03）。

async function setup(browser: Browser, name: string) {
  const organizer = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await organizer.newPage();
  await loginAndCreateOrg(page);
  await createEvent(page, name);
  for (const [i, n] of ['王小明', '李小華', '張三豐', '陳大文'].entries()) await addAttendee(page, { name: n, employeeNo: `P00${i + 1}` });
  const eventId = (await dbAdmin('select id from events where name = $1', [name]))[0]!.id as string;
  const panel = page.getByTestId('prizes-panel');
  await openAdmin(page, 'prizes');
  await panel.getByRole('button', { name: '新增獎項' }).click();
  await panel.getByLabel('獎項名稱').fill('頭獎');
  await panel.getByLabel('數量').fill('2');
  await panel.getByLabel('每次抽幾位').fill('1');
  await panel.getByRole('button', { name: '新增這個獎項' }).click();
  await expect(panel.getByTestId('prize-row')).toHaveCount(1);
  return { organizer, page, eventId };
}

test('舞台配對：另一台電腦顯示 6 碼配對碼 → 控台輸入後才顯示、只能顯示 → 重新整理還在 → 解除後 1 分鐘內停止顯示（AC-LIV-02）', async ({ browser }) => {
  const { organizer, page, eventId } = await setup(browser, `配對 ${Date.now()}`);
  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  const [consolePage] = await Promise.all([organizer.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  await putScene(consolePage, '歡迎牆');

  // 另一台電腦：沒有登入，直接開舞台網址
  await openTab(consolePage, 'gear');
  await consolePage.getByTestId('pair-open').click();
  const url = (await consolePage.getByTestId('pair-url').textContent())!;
  expect(url).toContain(`/live/stage/${eventId}`);
  const otherPc = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const stage = await otherPc.newPage();
  const sockets: string[] = [];
  stage.on('websocket', (ws) => sockets.push(ws.url()));
  await stage.goto(url);
  await expect(stage.getByTestId('stage-pairing')).toBeVisible();
  await expect(stage.getByTestId('pair-code')).toHaveText(/^\d{3} \d{3}$/);
  // 還沒配對：看不到舞台畫面，也沒有連進房間
  await expect(stage.getByTestId('stage-scene')).toHaveCount(0);
  expect(sockets).toEqual([]);
  expect(await stage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && document.documentElement.scrollHeight <= window.innerHeight)).toBe(true);
  // 配對畫面在小螢幕也不超出畫面
  for (const width of [320, 375]) {
    await stage.setViewportSize({ width, height: 700 });
    await expectMobileLayoutOk(stage);
  }
  await stage.setViewportSize({ width: 1920, height: 1080 });
  const code = (await stage.getByTestId('pair-code').textContent())!.replace(/\s/g, '');
  // 審查回歸：還在等控台輸入時重新整理，接著用同一組配對碼（不會每整理一次就多要一組）
  await stage.reload();
  await expect(stage.getByTestId('pair-code')).toHaveText(`${code.slice(0, 3)} ${code.slice(3)}`);
  expect(await dbAdmin('select count(*)::int as n from stage_pairings where event_id = $1', [eventId])).toEqual([{ n: 1 }]);

  // 控台輸錯一次：講清楚；輸對：配對成功
  const pair = consolePage.getByTestId('pair-panel');
  const wrong = String((Number(code) + 1) % 1000000).padStart(6, '0');
  await pair.getByLabel('配對碼').fill(wrong);
  await pair.getByRole('button', { name: '配對', exact: true }).click();
  await expect(pair.getByRole('alert')).toContainText('配對碼不對');
  await expect(stage.getByTestId('stage-pairing')).toBeVisible();
  await pair.getByLabel('配對碼').fill(code);
  await pair.getByRole('button', { name: '配對', exact: true }).click();
  await expect(pair.getByRole('status')).toContainText('配對好了');
  await expect(pair.getByTestId('pair-list').locator('li')).toHaveCount(1);
  // 審查回歸：清單看得出每一台最後什麼時候連線（認不得的那一台可以解除）
  await expect(pair.getByTestId('pair-list').locator('li')).toContainText(/最後連線 \d{2}:\d{2}|還沒連線過/);

  // 那台電腦開始顯示，而且跟著控台換場景；歡迎牆的 QR 也拿得到
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'welcome');
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  await expect(stage.getByTestId('welcome-qr')).toBeVisible();
  await consolePage.getByRole('button', { name: '待機' }).click();
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'standby');
  // 只能顯示：這台電腦沒有登入，開不了控台、後台
  const sneak = await otherPc.newPage();
  await sneak.goto(`/live/console/${eventId}`);
  await expect(sneak.getByRole('alert')).toContainText('請先在後台登入');
  await sneak.close();
  // 用它手上的憑證送場景切換：伺服器不理
  const tried = await stage.evaluate(async (eventId) => {
    const pair = JSON.parse(localStorage.getItem(`fafa-stage-pair:${eventId}`)!) as { id: string; secret: string };
    const s = await (await fetch('/api/stage/pair/status', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(pair) })).json() as { token: string };
    const board = await fetch(`/api/live/${eventId}/draw/board`, { method: 'POST', headers: { authorization: `Room ${s.token}`, 'content-type': 'application/json' }, body: '{}' });
    const take = await fetch(`/api/live/${eventId}/control/take`, { method: 'POST', headers: { authorization: `Room ${s.token}`, 'content-type': 'application/json' }, body: '{}' });
    return new Promise<{ board: number; take: number; got: string[] }>((resolve) => {
      const ws = new WebSocket(`${location.origin.replace('http', 'ws')}/ws/r/${eventId}`);
      const got: string[] = [];
      ws.onopen = () => { ws.send(JSON.stringify({ t: 'hello', v: 1, tk: s.token })); };
      ws.onmessage = (ev) => {
        const m = JSON.parse(String(ev.data)) as { t: string; code?: string };
        got.push(m.t === 'error' ? `error:${m.code}` : m.t);
        if (m.t === 'welcome') { ws.send(JSON.stringify({ t: 'scene', s: 'blackout' })); setTimeout(() => { ws.close(); resolve({ board: board.status, take: take.status, got }); }, 800); }
      };
    });
  }, eventId);
  expect(tried.board).toBe(401);
  expect(tried.take).toBe(401);
  expect(tried.got.filter((t) => t === 'scene')).toEqual([]);
  await expect(consolePage.getByTestId('console-scene')).toHaveText('待機');

  // 重新整理那台電腦：不必再配對
  await stage.reload();
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  await expect(stage.getByTestId('stage-pairing')).toHaveCount(0);

  // 救場影片在那台電腦選（沒有登入也行）；控台按救場就播，收起回到原本的畫面（AC-RES-01、03）
  await stage.keyboard.press('KeyS');
  await stage.getByTestId('stage-rescue-open').click();
  await stage.getByTestId('rescue-file').setInputFiles('e2e/fixtures/rescue.mp4');
  await expect(stage.getByTestId('rescue-name')).toHaveText('rescue.mp4');
  await stage.getByTestId('rescue-dialog').getByRole('button', { name: '關閉' }).click();
  await consolePage.getByTestId('scene-rescue').click();
  await expect(stage.getByTestId('stage-rescue')).toHaveAttribute('data-on', 'true');
  await consolePage.getByTestId('scene-rescue').click();
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'standby');
  await expect(stage.getByTestId('stage-rescue')).not.toHaveAttribute('data-on', 'true');

  // 解除配對：那台電腦停止顯示（回到配對畫面，換了一組新的碼）
  await putScene(consolePage, '歡迎牆');
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'welcome');
  // 換大螢幕的場景時，操作區會跟著換到用得到的面板：回到設備
  await openTab(consolePage, 'gear');
  const at = Date.now();
  await pair.getByRole('button', { name: '解除配對' }).click();
  await pair.getByRole('button', { name: '確定解除' }).click();
  await expect(pair.getByRole('status')).toContainText('已解除配對');
  await expect(stage.getByTestId('stage-pairing')).toBeVisible({ timeout: 60_000 });
  expect(Date.now() - at).toBeLessThan(60_000);
  await expect(stage.getByTestId('pair-revoked')).toBeVisible();
  await expect(stage.getByTestId('stage-scene')).toHaveCount(0);
  await expect(stage.getByTestId('pair-code')).toHaveText(/^\d{3} \d{3}$/);
  expect((await stage.getByTestId('pair-code').textContent())!.replace(/\s/g, '')).not.toBe(code);
  await expect(pair.getByTestId('pair-list')).toHaveCount(0);
  // 舊的配對碼不能再用
  await pair.getByLabel('配對碼').fill(code);
  await pair.getByRole('button', { name: '配對', exact: true }).click();
  await expect(pair.getByRole('alert')).toContainText('配對碼不對');

  // 控台的配對面板在手機寬度不超出畫面
  for (const width of [320, 375]) {
    await consolePage.setViewportSize({ width, height: 700 });
    await expectMobileLayoutOk(consolePage);
  }
  for (const c of [organizer, otherPc]) await c.close();
});

test('彩排：用真名單試抽，舞台與控台標示「彩排」；結束彩排一鍵清除，正式紀錄是空的（AC-LIV-03）', async ({ browser }) => {
  const { organizer, page, eventId } = await setup(browser, `彩排 ${Date.now()}`);
  const rehearsal = page.getByTestId('rehearsal-panel');
  await openAdmin(page, 'rehearsal');
  await expect(rehearsal).toContainText('結果不進正式紀錄');
  for (const width of [320, 375]) {
    await page.setViewportSize({ width, height: 700 });
    await expectMobileLayoutOk(page);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  // 正式活動先有一份題庫：彩排會複製過去，才能試玩問答（T16）
  const org = (await dbAdmin('select org_id from events where id = $1', [eventId]))[0]!.org_id as string;
  const quizId = (await dbAdmin('insert into quizzes (org_id, event_id, name, position) values ($1, $2, $3, 1) returning id', [org, eventId, '彩排試玩題']))[0]!.id as string;
  await dbAdmin(`insert into questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points)
    values ($1, $2, $3, 1, 'single', '彩排第一題？', '["甲","乙"]', 0, 20, 'standard')`, [org, eventId, quizId]);
  await openAdmin(page, 'rehearsal');
  await rehearsal.getByRole('button', { name: '開始彩排' }).click();
  await expect(rehearsal.getByTestId('rehearsal-on')).toBeVisible();
  const clone = (await dbAdmin('select id from events where rehearsal_of = $1', [eventId]))[0]!.id as string;

  // 彩排控台：標示彩排；開場、試抽
  const [consolePage] = await Promise.all([organizer.waitForEvent('page'), rehearsal.getByRole('link', { name: '開啟彩排控台' }).click()]);
  expect(consolePage.url()).toContain(clone);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await expect(consolePage.getByTestId('console-place')).toHaveAttribute('data-k', 'rehearsal');
  await expect(consolePage.getByTestId('console-place')).toContainText('彩排中');
  await takeControl(consolePage);
  const [stage] = await Promise.all([organizer.waitForEvent('page'), consolePage.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await stage.setViewportSize({ width: 1920, height: 1080 });
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  await expect(stage.getByTestId('rehearsal-mark')).toHaveText('彩排');
  const draw = consolePage.getByTestId('draw-panel');
  await openPrize(draw, /頭獎/);
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  // 名單上 4 個人都算已報到，所以「要已報到」的獎項抽得到
  await expect(draw.getByTestId('draw-confirm')).toContainText('頭獎');
  await draw.getByRole('button', { name: '確定開始' }).click();
  await draw.getByRole('button', { name: '揭曉' }).click();
  await expect(draw.getByTestId('draw-winners').locator('li')).toHaveCount(1);
  // 問答也能試玩（AC-LIV-03）：場次記在分身，舞台照樣標示彩排
  await openTab(consolePage, 'quiz');
  const quiz = consolePage.getByTestId('quiz-console');
  await quiz.getByTestId('quiz-pick').scrollIntoViewIfNeeded();
  await expect(quiz.getByTestId('quiz-pick')).toContainText('彩排試玩題');
  await quiz.getByTestId('quiz-start').click();
  await expect(quiz.getByTestId('quiz-now')).toBeVisible();
  await expect(stage.getByTestId('rehearsal-mark')).toBeVisible();
  expect(await dbAdmin('select (select count(*) from quiz_games where event_id = $1)::int as clone, (select count(*) from quiz_games where event_id = $2)::int as real', [clone, eventId]))
    .toEqual([{ clone: 1, real: 0 }]);
  await quiz.getByRole('button', { name: '結束問答' }).click();
  await quiz.getByRole('button', { name: /確定結束/ }).click();
  await openTab(consolePage, 'quiz');
  await expect(quiz.getByTestId('quiz-start')).toBeEnabled();
  // 抽獎、黑畫面時也標示彩排；標示不超出畫面
  await expect(stage.getByTestId('rehearsal-mark')).toBeVisible();
  await consolePage.getByRole('button', { name: '全黑', exact: true }).click();
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'blackout');
  await expect(stage.getByTestId('rehearsal-mark')).toBeVisible();
  const box = (await stage.getByTestId('rehearsal-mark').boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(1920);
  expect(await dbAdmin('select count(*)::int as n from winners where event_id = $1', [clone])).toEqual([{ n: 1 }]);

  // 彩排的活動頁：橫幅講清楚；手機寬度不超出畫面
  await rehearsal.getByRole('button', { name: '彩排的報到與名單' }).click();
  await expect(page.getByTestId('rehearsal-banner')).toContainText('不會進正式紀錄');
  await expect(page.getByTestId('rehearsal-tag')).toBeVisible();
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');
  for (const width of [320, 375]) {
    await page.setViewportSize({ width, height: 700 });
    await expectMobileLayoutOk(page);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  // 活動列表不列分身
  await page.getByRole('button', { name: '← 回活動列表' }).click();
  await expect(page.getByRole('button', { name: OWN_EVENT })).toHaveCount(1);
  await page.getByRole('button', { name: OWN_EVENT }).click();

  // 正式活動的舞台沒有彩排標示
  const real = await organizer.newPage();
  await real.goto(`/live/console/${eventId}`);
  await expect(real.getByTestId('console-status')).toHaveText('已連線');
  await expect(real.getByTestId('console-place')).not.toHaveAttribute('data-k', 'rehearsal');
  await expect(real.getByTestId('control-state')).toHaveAttribute('data-holder', 'none');
  await real.close();

  // 彩排控台把分身的名單存到這個瀏覽器了
  const saved = (id: string) => page.evaluate((key) => new Promise<boolean>((resolve) => {
    const open = indexedDB.open('fafa-live');
    open.onsuccess = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains('events')) { db.close(); resolve(false); return; }
      const get = db.transaction('events').objectStore('events').get(key);
      get.onsuccess = () => { db.close(); resolve(get.result !== undefined); };
    };
    open.onerror = () => resolve(false);
  }), id);
  await expect.poll(() => saved(clone), { timeout: 20_000 }).toBe(true);
  // 結束彩排：要確認；清除後彩排的控台與舞台停止，正式紀錄是空的
  await openAdmin(page, 'rehearsal');
  await page.getByTestId('rehearsal-panel').getByRole('button', { name: '結束彩排並清除…' }).click();
  await expect(page.getByRole('alertdialog')).toContainText('全部清除');
  await page.getByRole('button', { name: '確定結束彩排並清除' }).click();
  await expect(page.getByRole('status')).toContainText('彩排結束了');
  await openAdmin(page, 'rehearsal');
  await expect(page.getByTestId('rehearsal-panel').getByRole('button', { name: '開始彩排' })).toBeVisible();
  // 審查回歸：這個瀏覽器存的彩排名單副本也清掉了
  expect(await saved(clone)).toBe(false);
  expect(await dbAdmin('select count(*)::int as n from events where id = $1', [clone])).toEqual([{ n: 0 }]);
  expect(await dbAdmin(`select (select count(*) from draws where event_id = $1)::int as draws, (select count(*) from winners where event_id = $1)::int as winners,
    (select count(*) from checkin_events where event_id = $1)::int as checkins, (select count(*) from quiz_games where event_id = $1)::int as games,
    (select status from events where id = $1) as status, (select control_epoch from events where id = $1) as epoch`, [eventId]))
    .toEqual([{ draws: 0, winners: 0, checkins: 0, games: 0, status: 'draft', epoch: 0 }]);
  await expect(consolePage.getByRole('alert').first()).toBeVisible({ timeout: 30_000 });
  await expect(stage.getByTestId('stage-scene')).toHaveCount(0, { timeout: 30_000 });
  await organizer.close();
});
