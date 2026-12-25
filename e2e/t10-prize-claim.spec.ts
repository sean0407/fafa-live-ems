import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { addAttendee, createEvent, dbAdmin, EVENT_DATE, expectMobileLayoutOk, loginAndCreateOrg, takeControl, openAdmin } from './helpers';

// T10：揭曉後得獎者手機 3 秒內顯示中獎與兌獎 QR、報到站掃碼或搜尋後標示已領取、不能重複領取、
// 中獎清冊與抽獎稽核紀錄匯出（AC-DRW-09、10）。

const shot = async (page: Page, name: string) => { if (process.env.FAFA_SHOT) await page.screenshot({ path: `${process.env.FAFA_SHOT}/${name}.png`, fullPage: true }); };
const NAMES = ['王小明', '李小華', '陳大文'];

test('揭曉 → 得獎者手機 3 秒內出現中獎與兌獎 QR → 報到站掃碼領取、不能重複、按錯可取消 → 後台清冊與匯出（AC-DRW-09、10）', async ({ browser }) => {
  const organizer = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  const page = await organizer.newPage();
  const eventName = `領獎流程 ${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  for (const [i, name] of NAMES.entries()) await addAttendee(page, { name, employeeNo: `E00${i + 1}` });
  const eventId = (await dbAdmin('select id from events where name = $1', [eventName]))[0]!.id as string;

  // 獎項：清冊要用的類型、價值、依據、提供者都在後台填
  const panel = page.getByTestId('prizes-panel');
  await openAdmin(page, 'prizes');
  await panel.getByRole('button', { name: '新增獎項' }).click();
  await panel.getByLabel('獎項名稱').fill('頭獎 旅遊券');
  await panel.getByLabel('提供者（選填）').fill('福委會');
  await panel.getByLabel('價值（元，選填）').fill('30000');
  await panel.getByLabel('獎品類型（選填）').selectOption('voucher');
  await panel.getByLabel('價值依據（選填）').selectOption('invoice');
  await panel.getByRole('button', { name: '新增這個獎項' }).click();
  await expect(panel.getByTestId('prize-row')).toContainText('禮券・依發票金額');

  await openAdmin(page, 'live');
  await page.getByLabel('站別名稱').fill('領獎台');
  await page.getByRole('button', { name: '建立連結' }).click();
  const stationUrl = await page.getByTestId('new-link-url').inputValue();
  const pin = (await page.getByTestId('new-link-pin').textContent())!;
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');
  await dbAdmin("select app.checkin_record($1, a.id, gen_random_uuid(), 'search', null, false) from attendees a where a.event_id = $1", [eventId]);

  // 三個人的手機都開著、連上線
  const people = await dbAdmin(
    `select a.name, e.code, app.personal_code(a.event_id, a.short_id, a.code_version) as pc
     from attendees a join events e on e.id = a.event_id where a.event_id = $1 order by a.short_id`, [eventId]) as { name: string; code: string; pc: string }[];
  const phones: { name: string; page: Page; codes: string[] }[] = [];
  for (const p of people) {
    const ctx = await browser.newContext({ viewport: { width: 375, height: 720 }, isMobile: true });
    const phone = await ctx.newPage();
    const codes: string[] = [];
    // 記下這支手機收到的兌獎碼（工作人員掃到的就是這一串）
    phone.on('response', (res) => {
      if (!/\/api\/a\/(prizes|[a-z0-9]+\/session)$/.test(new URL(res.url()).pathname)) return;
      void res.json().then((j: { prizes?: { code: string | null }[] }) => { for (const x of j.prizes ?? []) if (x.code) codes.push(x.code); }, () => undefined);
    });
    await phone.goto(`/a/${p.code}#t=${p.pc}`);
    await expect(phone.getByTestId('attendee-scene')).not.toHaveAttribute('data-scene', '');
    await expect(phone.getByTestId('attendee-prize')).toHaveCount(0);
    phones.push({ name: p.name, page: phone, codes });
  }

  const [consolePage] = await Promise.all([organizer.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const draw = consolePage.getByTestId('draw-panel');
  await draw.getByTestId('draw-prizes').getByRole('button', { name: /頭獎 旅遊券/ }).click();
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await draw.getByRole('button', { name: '確定開始' }).click();
  await expect(draw.getByRole('button', { name: '揭曉' })).toBeVisible();
  // 還沒揭曉：每一支手機都沒有任何中獎畫面
  for (const p of phones) await expect(p.page.getByTestId('attendee-prize')).toHaveCount(0);

  // 結果在按下開始時就寫進資料庫了：先查出是誰（只有測試看得到），計時才不會夾著這一趟查詢
  const winnerName = ((await dbAdmin('select w.name from winners w where w.event_id = $1', [eventId]))[0]!.name) as string;
  const winner = phones.find((p) => p.name === winnerName)!;
  // 從按下揭曉的那一刻起算，3 秒內：得獎者的手機出現中獎與兌獎 QR
  const pressedAt = Date.now();
  await draw.getByRole('button', { name: '揭曉' }).click();
  await expect(winner.page.getByTestId('redeem-qr')).toBeVisible({ timeout: 3000 });
  expect(Date.now() - pressedAt).toBeLessThan(3000);
  const card = winner.page.getByTestId('attendee-prize');
  await expect(card).toHaveAttribute('data-state', 'won');
  await expect(card).toContainText('恭喜中獎');
  await expect(card).toContainText('頭獎 旅遊券');
  await expectMobileLayoutOk(winner.page);
  await shot(winner.page, 't10-phone-won');
  // 沒中獎的人：什麼都沒有
  for (const p of phones.filter((x) => x !== winner)) await expect(p.page.getByTestId('attendee-prize')).toHaveCount(0);
  expect(winner.codes.length).toBeGreaterThan(0);
  const code = winner.codes.at(-1)!;
  expect(code).toMatch(/^P\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{16}$/);
  // 重新整理手機：中獎畫面還在（不靠當下那一則通知）
  await winner.page.reload();
  await expect(winner.page.getByTestId('redeem-qr')).toBeVisible();

  // 報到站「領獎」：用掃碼槍掃兌獎 QR（內容打進輸入欄）
  const stationCtx = await browser.newContext({ viewport: { width: 375, height: 720 } });
  const station = await stationCtx.newPage();
  // 時間照常走，但測試可以快轉（斷線超過一分鐘的遮蔽）
  await station.clock.install();
  await station.goto(stationUrl);
  await station.getByLabel('這台裝置的名稱').fill('平板 A');
  await station.getByLabel('PIN（6 位數字）').fill(pin);
  await station.getByRole('button', { name: '進入報到站' }).click();
  await expect(station.getByTestId('station-header')).toBeVisible();
  await station.getByRole('button', { name: '領獎', exact: true }).click();
  const box = station.getByLabel(/得獎者的姓名、員工編號或部門/);
  const result = station.getByTestId('claim-result');
  // 先掃到一張查不到的個人 QR，查詢還沒回來就掃到得獎者的兌獎 QR：晚到的「查無此人」不能蓋掉這一位的結果
  let releaseLookup = (): void => undefined;
  const lookupHeld = new Promise<void>((r) => { releaseLookup = r; });
  await station.route('**/api/station/prizes', async (route) => { await lookupHeld; await route.continue(); });
  await box.fill('1-AAAAAAAAAAAA');
  await box.press('Enter');
  await box.fill(code);
  await box.press('Enter');
  await expect(result).toHaveAttribute('data-claim', 'claimed');
  const lateLookup = station.waitForResponse('**/api/station/prizes');
  releaseLookup();
  await lateLookup;
  await station.unroute('**/api/station/prizes');
  await station.waitForTimeout(300);
  await expect(result).toHaveAttribute('data-claim', 'claimed');
  await expect(result).toContainText('頭獎 旅遊券');
  await expect(result).toContainText(winnerName);
  await expectMobileLayoutOk(station);
  await shot(station, 't10-station-claimed');
  // 得獎者的手機：變成已領取，QR 收掉
  await expect(card).toHaveAttribute('data-state', 'claimed', { timeout: 5000 });
  await expect(winner.page.getByTestId('redeem-qr')).toHaveCount(0);
  await expect(card).toContainText('已領取');

  // 同一個 QR 再掃一次：已經領過，資料庫仍然只有一筆
  await box.fill(code);
  await station.getByRole('search').getByRole('button', { name: '搜尋' }).click();
  await expect(result).toHaveAttribute('data-claim', 'duplicate');
  await expect(result).toContainText('先前在');
  await expect(result).toContainText('（領獎台）');
  // 紀錄上只有主辦取的站別名稱，沒有工作人員替裝置取的名字
  expect(await dbAdmin('select kind, station_label from prize_claims where event_id = $1', [eventId])).toEqual([{ kind: 'claim', station_label: '領獎台' }]);
  // 亂打的 QR：查無此獎
  await box.fill(`${code.slice(0, -1)}${code.endsWith('A') ? 'B' : 'A'}`);
  await station.getByRole('search').getByRole('button', { name: '搜尋' }).click();
  await expect(result).toHaveAttribute('data-claim', 'not_found');

  // 搜尋姓名：看得到已領取；按錯可以取消領取（要再確認一次），手機變回兌獎 QR；再標示一次
  await box.fill(winnerName);
  await station.getByRole('search').getByRole('button', { name: '搜尋' }).click();
  const row = station.getByTestId('claim-row');
  await expect(row).toHaveCount(1);
  await expect(row).toHaveAttribute('data-state', 'claimed');
  await row.getByRole('button', { name: /^取消領取/ }).click();
  await expect(row.getByRole('button', { name: '確定取消領取' })).toBeVisible();
  await expectMobileLayoutOk(station);
  await row.getByRole('button', { name: '確定取消領取' }).click();
  await expect(result).toHaveAttribute('data-claim', 'unclaimed');
  await expect(row).toHaveAttribute('data-state', 'won');
  await expect(winner.page.getByTestId('redeem-qr')).toBeVisible({ timeout: 5000 });

  // 標示的請求還沒回來，報到站就斷線超過一分鐘（畫面遮蔽、這個分頁被收起來）：恢復之後按鈕不能一直鎖著
  let releaseClaim = (): void => undefined;
  const claimHeld = new Promise<void>((r) => { releaseClaim = r; });
  await station.route('**/api/station/claim', async (route) => { await claimHeld; await route.abort(); });
  await station.route('**/api/station/state', (route) => route.abort());
  await row.getByRole('button', { name: /^標示已領取/ }).click();
  await expect(result).toHaveAttribute('data-claim', 'pending');
  for (let i = 0; i < 4; i++) { await station.clock.fastForward(31_000); await station.waitForTimeout(200); }
  await expect(station.getByTestId('station-stale')).toBeVisible();
  releaseClaim();
  await station.waitForTimeout(1500);
  await station.unroute('**/api/station/claim');
  await station.unroute('**/api/station/state');
  await station.getByRole('button', { name: '重新連線' }).click();
  await expect(station.getByTestId('station-stale')).toHaveCount(0);
  await expect(station.getByRole('button', { name: '領獎', exact: true })).toBeEnabled();
  await station.getByRole('button', { name: '領獎', exact: true }).click();
  await station.getByLabel(/得獎者的姓名、員工編號或部門/).fill(winnerName);
  await station.getByRole('search').getByRole('button', { name: '搜尋' }).click();
  await expect(row).toHaveAttribute('data-state', 'won');
  // 同一瞬間連按兩下「標示已領取」：只送一次，畫面是「已領取」而不是「已經領過」
  let claimPosts = 0;
  station.on('request', (req) => { if (new URL(req.url()).pathname === '/api/station/claim') claimPosts += 1; });
  await row.getByRole('button', { name: /^標示已領取/ }).evaluate((b: HTMLButtonElement) => { b.click(); b.click(); });
  await expect(result).toHaveAttribute('data-claim', 'claimed');
  await expect(row).toHaveAttribute('data-state', 'claimed');
  expect(claimPosts).toBe(1);
  await expect(card).toHaveAttribute('data-state', 'claimed', { timeout: 5000 });
  // 沒得獎的人：搜尋不到
  const loser = phones.find((p) => p !== winner)!;
  await box.fill(loser.name);
  await station.getByRole('search').getByRole('button', { name: '搜尋' }).click();
  await expect(station.getByTestId('claim-empty')).toBeVisible();
  expect((await dbAdmin('select kind, method from prize_claims where event_id = $1 order by seq', [eventId])))
    .toEqual([{ kind: 'claim', method: 'qr' }, { kind: 'cancel', method: 'search' }, { kind: 'claim', method: 'search' }]);

  // 後台的得獎清冊：看得到領取狀態；匯出兩份檔案
  const winnersPanel = page.getByTestId('winners-panel');
  await openAdmin(page, 'results');
  await winnersPanel.getByRole('button', { name: '重新整理' }).click();
  for (const [id, text] of [['claimed', '已領取 1'], ['won', '未領取 0'], ['void', '已作廢 0']]) await expect(winnersPanel.getByTestId(`winners-${id}`)).toHaveText(text!);
  await expect(winnersPanel.getByTestId('winner-row')).toContainText(winnerName);
  await expect(winnersPanel.getByTestId('winner-row')).toContainText('已領取');
  await winnersPanel.scrollIntoViewIfNeeded();
  await shot(page, 't10-admin-winners');
  await openAdmin(page, 'results');
  const [d1] = await Promise.all([page.waitForEvent('download'), winnersPanel.getByRole('button', { name: '匯出中獎清冊' }).click()]);
  const roster = await readFile((await d1.path())!, 'utf8');
  const [head, line] = roster.replace(/^﻿/, '').split('\r\n');
  expect(head).toBe('活動,日期,輪次,獎項,姓名,員工編號,部門,身分類別,獎品類型,價值（元）,價值依據,提供者,抽出方式,狀態,領取時間（台北）,領取站別,來源');
  expect(line).toContain(`${eventName},${EVENT_DATE},1,頭獎 旅遊券,${winnerName},`);
  expect(line).toMatch(/,員工,禮券,30000,發票,福委會,抽獎,已領取,\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2},領獎台,線上$/);
  expect(roster).not.toMatch(/身分證|身份證/);
  const [d2] = await Promise.all([page.waitForEvent('download'), winnersPanel.getByRole('button', { name: '匯出抽獎稽核紀錄' }).click()]);
  const audit = await readFile((await d2.path())!, 'utf8');
  expect(audit).toContain('獎池人數,獎池指紋,規則快照');
  expect(audit.split('\r\n').slice(1).filter(Boolean).map((l) => l.split(',')[1])).toEqual(['抽獎', '揭曉', '領取', '取消領取', '領取']);
  expect(audit).not.toMatch(/身分證|身份證/);
  expect((await dbAdmin("select action from audit_log where event_id = $1 and action in ('winners.export', 'draw_audit.export') order by id", [eventId])).map((r) => r.action))
    .toEqual(['winners.export', 'draw_audit.export']);

  // 已經領取的不能作廢：控台會說明原因
  await draw.getByTestId('draw-winners').getByRole('button', { name: '作廢' }).first().click();
  await draw.getByRole('button', { name: '確定作廢' }).click();
  await expect(draw.getByTestId('draw-void-error')).toContainText('已經領獎了');
  expect(await dbAdmin('select 1 as x from winner_actions where event_id = $1', [eventId])).toEqual([]);

  // 手機收到通知但讀不到最新狀態（網路斷斷續續）：試幾次之後照實說「可能不是最新的」，網路好了按一下就更新
  await winner.page.route('**/api/a/prizes', (route) => route.abort());
  await box.fill(winnerName);
  await station.getByRole('search').getByRole('button', { name: '搜尋' }).click();
  await expect(row).toHaveAttribute('data-state', 'claimed');
  await row.getByRole('button', { name: /^取消領取/ }).click();
  await row.getByRole('button', { name: '確定取消領取' }).click();
  await expect(result).toHaveAttribute('data-claim', 'unclaimed');
  await expect(winner.page.getByTestId('prize-stale')).toBeVisible({ timeout: 20_000 });
  await expect(card).toHaveAttribute('data-state', 'claimed');
  await expectMobileLayoutOk(winner.page);
  await winner.page.unroute('**/api/a/prizes');
  await winner.page.getByRole('button', { name: '重新讀取' }).click();
  await expect(winner.page.getByTestId('redeem-qr')).toBeVisible();
  await expect(winner.page.getByTestId('prize-stale')).toHaveCount(0);

  // 主辦重新產生了這個人的個人碼：這支手機下一次讀取時，舊的得獎畫面與兌獎 QR 收掉，請他重新報到
  await dbAdmin('update attendees set code_version = code_version + 1 where event_id = $1 and name = $2', [eventId, winnerName]);
  await row.getByRole('button', { name: /^標示已領取/ }).click();
  await expect(result).toHaveAttribute('data-claim', 'claimed');
  await expect(winner.page.getByText('這支手機原本的 QR 已經失效，請重新報到。')).toBeVisible({ timeout: 10_000 });
  await expect(winner.page.getByTestId('redeem-qr')).toHaveCount(0);
  await expect(winner.page.getByTestId('attendee-prize')).toHaveCount(0);

  for (const p of phones) await p.page.context().close();
  await stationCtx.close();
  await organizer.close();
});
