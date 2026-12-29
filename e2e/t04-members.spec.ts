import { expect, test, type Page } from '@playwright/test';
import { accessToken, addAttendee, createEvent, dbAdmin, expectMobileLayoutOk, login, loginAndCreateOrg, talk, uniqueEmail, takeControl, openAdmin, OWN_EVENT } from './helpers';

// T04：成員邀請與移除（AC-PLT-01）、即時連線的組織隔離（AC-PLT-02）、操作紀錄（AC-PLT-08）。

function eventIdOf(url: string, page: Page): Promise<string> {
  // 活動頁沒有把編號放在網址：從「開啟控台」的連結讀
  void url;
  return page.locator('a[href^="/live/console/"]').getAttribute('href').then((h) => h!.split('/').pop()!);
}

async function roomToken(page: Page, eventId: string, role: 'console' | 'stage') {
  return page.request.post(`/api/events/${eventId}/room-token`, {
    headers: { authorization: `Bearer ${await accessToken(page)}` },
    data: { role },
  });
}

test('邀請、接受、移除：被移除的人開著的控台與後台馬上不能用', async ({ browser }) => {
  const ownerCtx = await browser.newContext({ viewport: { width: 320, height: 640 }, isMobile: true });
  const owner = await ownerCtx.newPage();
  const ownerEmail = await loginAndCreateOrg(owner);
  await createEvent(owner, '成員測試尾牙');
  const eventId = await eventIdOf(owner.url(), owner);

  // 擁有者邀請
  const memberEmail = uniqueEmail('a.member.with.a.very.long.email.address.for.layout');
  await owner.getByRole('button', { name: '← 回活動列表' }).click();
  await owner.getByRole('button', { name: '成員', exact: true }).click();
  await owner.getByLabel('對方的 Email').fill(memberEmail);
  await owner.getByRole('button', { name: '邀請', exact: true }).click();
  await expect(owner.getByTestId('invite-row')).toContainText(memberEmail);
  await expect(owner.getByRole('status')).toContainText('系統不會寄信');

  // 受邀的人用同一個 Email 登入就看到邀請
  const memberCtx = await browser.newContext({ viewport: { width: 320, height: 640 }, isMobile: true });
  const member = await memberCtx.newPage();
  await login(member, memberEmail);
  await expect(member.getByTestId('pending-invite')).toContainText('測試活動公司');
  await expectMobileLayoutOk(member);
  await member.getByRole('button', { name: '接受' }).click();
  await expect(member.getByRole('status').filter({ hasText: '已加入' })).toBeVisible();
  await member.getByRole('button', { name: OWN_EVENT }).click();
  const [consolePage] = await Promise.all([memberCtx.waitForEvent('page'), member.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const oldToken = ((await (await roomToken(member, eventId, 'console')).json()) as { token: string }).token;

  // 擁有者看到他加入了，然後移除
  await owner.reload();
  await owner.getByRole('button', { name: '成員', exact: true }).click();
  const row = owner.getByTestId('member-row').filter({ hasText: memberEmail });
  await expect(row).toContainText('成員');
  // 320 寬度：長 Email 加上一排按鈕不能超出畫面，確認移除的兩顆按鈕也是
  await expectMobileLayoutOk(owner);
  // 加入組織的紀錄：他還是成員時顯示 Email
  await owner.getByRole('button', { name: '操作紀錄' }).click();
  await expect(owner.getByTestId('audit-row').filter({ hasText: '加入組織' })).toContainText(memberEmail);
  await expectMobileLayoutOk(owner);
  await owner.getByRole('button', { name: '成員', exact: true }).click();
  await row.getByRole('button', { name: '移除' }).click();
  await expectMobileLayoutOk(owner);
  const removedAt = Date.now();
  await row.getByRole('button', { name: '確定移除' }).click();
  await expect(owner.getByRole('status')).toContainText('最晚 1 分鐘內會失效');
  await expect(owner.getByTestId('member-row')).toHaveCount(1);

  // 他開著的控台被切斷，而且換不到新憑證（AC-PLT-01：1 分鐘內）
  await expect(consolePage.getByTestId('console-status')).toHaveText('已斷線', { timeout: 20_000 });
  await expect(consolePage.getByRole('alert')).toContainText('你不是這個組織的成員');
  expect(Date.now() - removedAt).toBeLessThan(60_000);
  // 移除前拿到、還沒過期的憑證也不能用來重連
  expect(await talk(member, `/ws/r/${eventId}`, oldToken, [])).toEqual(['error:revoked']);
  expect((await roomToken(member, eventId, 'console')).status()).toBe(403);

  // 他開著的後台：下一個動作就被擋，回到沒有組織的畫面
  await member.getByRole('button', { name: '← 回活動列表' }).click();
  await expect(member.getByRole('status').filter({ hasText: '你已經不是這個組織的成員' })).toBeVisible();
  await expect(member.getByRole('heading', { name: '建立你的組織' })).toBeVisible();

  // 操作紀錄留下三件事
  await owner.getByRole('button', { name: '操作紀錄' }).click();
  const rows = owner.getByTestId('audit-row');
  // 看得出是誰移除了誰；人離開後只顯示編號，不顯示信箱
  await expect(rows.filter({ hasText: '移除成員' })).toContainText('已離開的成員');
  await expect(rows.filter({ hasText: '移除成員' })).toContainText(ownerEmail);
  await expect(rows.filter({ hasText: '邀請成員' })).toHaveCount(1);
  await expect(rows.filter({ hasText: '加入組織' })).not.toContainText(memberEmail);
  await expectMobileLayoutOk(owner);
  const [file] = await Promise.all([owner.waitForEvent('download'), owner.getByRole('button', { name: '匯出 CSV' }).click()]);
  expect(file.suggestedFilename()).toBe('操作紀錄.csv');

  await ownerCtx.close();
  await memberCtx.close();
});

test('控台拿不到別場活動的連線憑證', async ({ browser }) => {
  const ctxA = await browser.newContext();
  const a = await ctxA.newPage();
  await loginAndCreateOrg(a);
  await createEvent(a, '甲公司尾牙');
  const eventA = await eventIdOf(a.url(), a);

  const ctxB = await browser.newContext();
  const b = await ctxB.newPage();
  await loginAndCreateOrg(b);
  await createEvent(b, '乙公司尾牙');
  const eventB = await eventIdOf(b.url(), b);

  // 乙公司的人換不到甲公司活動的憑證
  for (const role of ['console', 'stage'] as const) expect((await roomToken(b, eventA, role)).status()).toBe(404);
  // 拿自己活動的憑證去連甲公司的房間也進不去
  const own = ((await (await roomToken(b, eventB, 'console')).json()) as { token: string }).token;
  expect(await talk(b, `/ws/r/${eventA}`, own, [{ t: 'scene', s: 'blackout' }])).toEqual(['error:unauthorized']);
  // 自己的房間正常
  expect((await talk(b, `/ws/r/${eventB}`, own, []))[0]).toBe('welcome');

  // 甲公司的控台沒有被動到
  const [consoleA] = await Promise.all([ctxA.waitForEvent('page'), a.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consoleA.getByTestId('console-scene')).toHaveText('待機');

  await ctxA.close();
  await ctxB.close();
});

test('移除的通知沒送到房間時，房間自己會在 1 分鐘內切斷他的控台', async ({ browser }) => {
  test.setTimeout(120_000);
  const ownerCtx = await browser.newContext();
  const owner = await ownerCtx.newPage();
  await loginAndCreateOrg(owner);
  await createEvent(owner, '定期確認測試');
  const eventId = await eventIdOf(owner.url(), owner);
  const memberEmail = uniqueEmail('member');
  await owner.getByRole('button', { name: '← 回活動列表' }).click();
  await owner.getByRole('button', { name: '成員', exact: true }).click();
  await owner.getByLabel('對方的 Email').fill(memberEmail);
  await owner.getByRole('button', { name: '邀請', exact: true }).click();
  await expect(owner.getByTestId('invite-row')).toContainText(memberEmail);

  const memberCtx = await browser.newContext();
  const member = await memberCtx.newPage();
  await login(member, memberEmail);
  await member.getByRole('button', { name: '接受' }).click();
  await member.getByRole('button', { name: OWN_EVENT }).click();
  const [consolePage] = await Promise.all([memberCtx.waitForEvent('page'), member.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  // 擁有者自己的控台也開著，待會確認沒有被誤切
  const [ownerConsole] = await Promise.all([ownerCtx.waitForEvent('page'), (async () => {
    await owner.getByRole('button', { name: '活動', exact: true }).click();
    await owner.getByRole('button', { name: OWN_EVENT }).click();
    await owner.getByRole('link', { name: '開啟控台' }).click();
  })()]);
  await expect(ownerConsole.getByTestId('console-status')).toHaveText('已連線');
  // 被移除的那位是主控；擁有者的控台只能看（主控權同時只有一台）
  await expect(ownerConsole.getByTestId('control-state')).toHaveAttribute('data-holder', 'other');

  // 直接從資料庫拿掉成員資格：API 沒經手，所以房間不會收到任何通知
  const removed = await dbAdmin(
    'delete from org_members where user_id = (select id from auth.users where email = $1) returning user_id', [memberEmail]);
  expect(removed).toHaveLength(1);
  const removedAt = Date.now();

  await expect(consolePage.getByTestId('console-status')).toHaveText('已斷線', { timeout: 60_000 });
  expect(Date.now() - removedAt).toBeLessThan(60_000);
  await expect(consolePage.getByRole('alert')).toContainText('你不是這個組織的成員');
  await expect(ownerConsole.getByTestId('console-status')).toHaveText('已連線');
  void eventId;

  await ownerCtx.close();
  await memberCtx.close();
});

test('參加者第一次換憑證遇到「人數較多」會自己重試，不會停在錯誤畫面', async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await loginAndCreateOrg(page);
  await createEvent(page, '限流重試測試');
  await addAttendee(page, { name: '測試員工丙' });
  await openAdmin(page, 'roster');
  const link = (await page.getByTestId('personal-link').first().getAttribute('href'))!;

  const phone = await browser.newContext({ viewport: { width: 320, height: 640 }, isMobile: true });
  const phonePage = await phone.newPage();
  let calls = 0;
  await phonePage.route('**/api/a/*/session', async (route) => {
    calls += 1;
    if (calls <= 2) {
      await route.fulfill({ status: 429, headers: { 'retry-after': '1', 'content-type': 'application/json' }, body: JSON.stringify({ error: '現在人數較多，請稍等幾秒，畫面會自動重試。', code: 'rate_limited' }) });
    } else {
      await route.continue();
    }
  });
  await phonePage.goto(link);
  await expect(phonePage.getByTestId('attendee-waiting')).toContainText('現在人數較多');
  await expectMobileLayoutOk(phonePage);
  await expect(phonePage.getByRole('alert')).toHaveCount(0);
  await expect(phonePage.getByTestId('attendee-scene')).toBeVisible({ timeout: 15_000 });
  expect(calls).toBe(3);

  await phone.close();
  await ctx.close();
});
