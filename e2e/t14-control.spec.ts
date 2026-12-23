import { expect, test } from '@playwright/test';
import { accessToken, addAttendee, createEvent, dbAdmin, expectMobileLayoutOk, login, loginAndCreateOrg, takeControl, talk, openAdmin, openTab } from './helpers';

// T14：主控權（AC-OFF-07）。兩台電腦（兩個瀏覽器環境）各開一個控台。

test('主控權：開場前都不能操作 → 開場 → 第二台只能看 → 確認後接手 → 舊主控同一瞬間送出的揭曉被擋下 → 重新整理後主控權還在', async ({ browser }) => {
  const ctxA = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctxA.newPage();
  const eventName = `主控 ${Date.now()}`;
  const email = await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  for (const [i, name] of ['王小明', '李小華', '張三豐', '陳大文'].entries()) await addAttendee(page, { name, employeeNo: `K00${i + 1}` });
  const eventId = (await dbAdmin('select id from events where name = $1', [eventName]))[0]!.id as string;
  const panel = page.getByTestId('prizes-panel');
  await openAdmin(page, 'prizes');
  await panel.getByRole('button', { name: '新增獎項' }).click();
  await panel.getByLabel('獎項名稱').fill('頭獎');
  await panel.getByLabel('數量').fill('3');
  await panel.getByLabel('每次抽幾位').fill('1');
  await panel.getByLabel('要已報到（人在現場）才能抽').uncheck();
  await panel.getByRole('button', { name: '新增這個獎項' }).click();
  await expect(panel.getByTestId('prize-row')).toHaveCount(1);
  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');

  const [a] = await Promise.all([ctxA.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(a.getByTestId('console-status')).toHaveText('已連線');
  const [stage] = await Promise.all([ctxA.waitForEvent('page'), a.getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');

  // 還沒有人開場：場景、抽獎、問答都鎖著，舞台是預設畫面
  await expect(a.getByTestId('control-state')).toHaveAttribute('data-holder', 'none');
  await expect(a.getByRole('button', { name: '歡迎牆' })).toBeDisabled();
  await expect(a.getByTestId('control-area')).toHaveJSProperty('disabled', true);
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'standby');
  await takeControl(a);
  await expect(a.getByTestId('control-bar')).toHaveCount(0);
  await a.getByRole('button', { name: '歡迎牆' }).click();
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'welcome');

  // 第二台電腦（同一個帳號在另一個瀏覽器登入）：只能看
  const ctxB = await browser.newContext({ viewport: { width: 375, height: 740 } });
  const pb = await ctxB.newPage();
  await login(pb, email);
  const b = await ctxB.newPage();
  await b.goto(a.url());
  await expect(b.getByTestId('console-status')).toHaveText('已連線');
  await expect(b.getByTestId('control-state')).toHaveAttribute('data-holder', 'other');
  await expect(b.getByTestId('control-state')).toHaveText('只能看');
  await expect(b.getByTestId('control-area')).toHaveJSProperty('disabled', true);
  await expect(b.getByRole('button', { name: '待機' })).toBeDisabled();
  await expect(b.getByTestId('console-scene')).toHaveText('歡迎牆');
  await expectMobileLayoutOk(b);
  // 繞過畫面直接送場景切換：伺服器不切，舞台不變
  const tk = await pb.evaluate(async ({ eventId, token }) => {
    const res = await fetch(`/api/events/${eventId}/room-token`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ role: 'console', device: 'some-other-device-0001' }) });
    return ((await res.json()) as { token: string }).token;
  }, { eventId, token: await accessToken(pb) });
  // 控台一連上，房間就會去讀一次報到人數，讀好才送，會穿插在任何位置：不算進順序
  expect((await talk(pb, `/ws/r/${eventId}`, tk, [{ t: 'scene', s: 'blackout' }])).filter((t) => t !== 'checkin.count')).toEqual(['welcome', 'control', 'scene']);
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'welcome');
  await expect(a.getByTestId('console-scene')).toHaveText('歡迎牆');

  // 主控開始一輪抽獎（還沒揭曉）；第二台看得到進度
  const draw = a.getByTestId('draw-panel');
  await openTab(a, 'draw'); // 按「歡迎牆」時操作區換到了報到
  await draw.getByTestId('draw-prizes').getByRole('button', { name: /頭獎/ }).click();
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await draw.getByRole('button', { name: '確定開始' }).click();
  await expect(draw.getByTestId('draw-spinning')).toBeVisible();
  await expect(b.getByTestId('stage-mini-draw')).toContainText('還沒揭曉');

  // 舊主控按了揭曉，請求還在半路；這時第二台確認接手
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let caught = false;
  await a.route('**/api/live/*/draw/reveal', async (route) => { caught = true; await held; await route.continue(); });
  await draw.getByRole('button', { name: '揭曉' }).click();
  await expect.poll(() => caught).toBe(true);
  await b.getByTestId('control-takeover').click();
  await expect(b.getByRole('alertdialog')).toContainText('確定改由這台主控');
  await expectMobileLayoutOk(b);
  await b.getByTestId('control-takeover-confirm').click();
  await expect(b.getByTestId('control-state')).toHaveAttribute('data-holder', 'me');
  release();
  // 舊主控：揭曉被擋下，畫面變成只能看
  await expect(a.getByTestId('control-state')).toHaveAttribute('data-holder', 'other');
  await expect(a.getByTestId('control-bar')).toContainText('另一台控台正在主控');
  await expect(a.getByTestId('control-area')).toHaveJSProperty('disabled', true);
  expect(await dbAdmin("select count(*)::int as n from draw_actions where event_id = $1 and action = 'reveal'", [eventId])).toEqual([{ n: 0 }]);
  await a.unroute('**/api/live/*/draw/reveal');

  // 新主控接著揭曉
  const drawB = b.getByTestId('draw-panel');
  await openTab(b, 'draw');
  await drawB.getByRole('button', { name: '揭曉' }).click();
  await expect(drawB.getByTestId('draw-winners').locator('li')).toHaveCount(1);
  expect(await dbAdmin("select control_epoch from draw_actions where event_id = $1 and action = 'reveal'", [eventId])).toEqual([{ control_epoch: 2 }]);
  expect(await dbAdmin('select control_epoch from events where id = $1', [eventId])).toEqual([{ control_epoch: 2 }]);

  // 重新整理：主控的還是主控，另一台還是只能看
  await b.reload();
  await expect(b.getByTestId('control-state')).toHaveAttribute('data-holder', 'me');
  await b.getByRole('button', { name: '待機' }).click();
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'standby');
  await a.reload();
  await expect(a.getByTestId('control-state')).toHaveAttribute('data-holder', 'other');
  await expect(a.getByRole('button', { name: '歡迎牆' })).toBeDisabled();

  // 審查回歸：主控在資料庫換人了，但房間沒收到通知（通知丟了、房間重啟）。
  // 房間每次放行場景切換前都問資料庫：舊主控切不動，而且馬上知道自己不是主控了
  await dbAdmin("update events set control_epoch = control_epoch + 1, control_device_hash = repeat('b', 64), control_at = now() where id = $1", [eventId]);
  await expect(b.getByRole('button', { name: '歡迎牆' })).toBeEnabled();
  await b.getByRole('button', { name: '歡迎牆' }).click();
  await expect(b.getByTestId('control-state')).toHaveAttribute('data-holder', 'other');
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'standby');
  await expect(b.getByTestId('console-scene')).toHaveText('待機');
  // 審查回歸：切換離線時房間沒收到通知。之後有控台或舞台連上，房間會跟資料庫對回來，舞台標示離線
  await dbAdmin("update events set offline_since = now(), offline_source = 'synced' where id = $1", [eventId]);
  await expect(stage.getByTestId('offline-mark')).toHaveCount(0);
  await a.reload();
  await expect(a.getByTestId('console-status')).toHaveText('已連線');
  await expect(stage.getByTestId('offline-mark')).toHaveText('離線');
  await expect(a.getByTestId('console-offline')).toBeVisible();
  for (const c of [ctxA, ctxB]) await c.close();
});
