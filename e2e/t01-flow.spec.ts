import { expect, test } from '@playwright/test';
import { addAttendee, createEvent, loginAndCreateOrg, readLoginLink, talk, uniqueEmail, takeControl, openAdmin, putScene } from './helpers';

// T01 第一條貫穿路徑：登入 → 建活動 → 加參加者 → 手機用個人連結連上 → 控台切場景，舞台與手機同時變。
test('主辦建立活動後，控台切場景，舞台與參加者手機同步變化', async ({ browser }) => {
  const organizer = await browser.newContext();
  const page = await organizer.newPage();
  await loginAndCreateOrg(page);
  await createEvent(page, '2027 尾牙');
  await addAttendee(page, { name: '測試員工甲', employeeNo: '000123', table: '第 5 桌' });
  await expect(page.getByRole('cell', { name: '000123' })).toBeVisible();
  await openAdmin(page, 'roster');
  const link = await page.getByTestId('personal-link').first().getAttribute('href');
  expect(link).toMatch(/\/a\/[a-z0-9]+\?openExternalBrowser=1#t=[0-9a-z]+-[A-Za-z0-9_-]{12}$/);

  // 控台（與後台同一個登入）
  const [consolePage] = await Promise.all([
    organizer.waitForEvent('page'),
    page.getByRole('link', { name: '開啟控台' }).click(),
  ]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);

  // 舞台由控台開啟
  const [stagePage] = await Promise.all([
    organizer.waitForEvent('page'),
    consolePage.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click(),
  ]);
  await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  expect(stagePage.url()).not.toContain('tk=');

  // 參加者手機（另一個瀏覽器環境，沒有登入）
  const phone = await browser.newContext({ viewport: { width: 375, height: 740 }, isMobile: true });
  const phonePage = await phone.newPage();
  await phonePage.goto(link!);
  await expect(phonePage.getByRole('heading', { name: '測試員工甲，你好' })).toBeVisible();
  await expect(phonePage.getByText('第 5 桌')).toBeVisible();
  expect(phonePage.url(), '個人碼讀進來後要從網址拿掉').not.toContain('#t=');
  await expect(phonePage.getByTestId('attendee-scene')).toHaveAttribute('data-scene', 'standby');

  // 控台切到歡迎牆：舞台與手機在 1 秒內同時變
  await putScene(consolePage, '歡迎牆');
  const t0 = Date.now();
  await Promise.all([
    expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'welcome', { timeout: 1000 }),
    expect(phonePage.getByTestId('attendee-scene')).toHaveAttribute('data-scene', 'welcome', { timeout: 1000 }),
  ]);
  expect(Date.now() - t0).toBeLessThan(1500);
  await expect(consolePage.getByTestId('console-scene')).toHaveText('歡迎牆');

  // 控台看得到目前連線人數（AC-LIV-04）
  await expect(consolePage.getByTestId('console-phones')).toHaveText('1 支手機連線中', { timeout: 45_000 });

  // 其他每一個場景也都在 1 秒內生效，控台的小預覽一起變（AC-LIV-01）
  // 抽獎與問答要先有獎項、題庫才播得出來，由各自的流程測試看
  for (const [label, scene] of [['抽獎規則', 'rules'], ['得獎者總覽', 'winners'], ['全黑', 'blackout'], ['待機', 'standby'], ['歡迎牆', 'welcome']] as const) {
    if (label === '全黑' || label === '待機') await consolePage.getByRole('button', { name: label, exact: true }).click();
    else await putScene(consolePage, label);
    await expect(stagePage.getByTestId('stage-scene'), label).toHaveAttribute('data-scene', scene, { timeout: 1000 });
    await expect(consolePage.getByTestId('console-scene')).toHaveText(label);
    await expect(consolePage.getByTestId('stage-mini')).toHaveAttribute('data-scene', scene);
  }

  // 救場（AC-RES-01）：舞台一秒內換，手機說等一下；再按一次回到原本的畫面
  await consolePage.getByTestId('scene-rescue').click();
  await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'hold', { timeout: 1000 });
  await expect(stagePage.getByTestId('stage-panel')).toContainText('稍候片刻');
  await expect(phonePage.getByTestId('attendee-scene')).toHaveText('請稍候，節目馬上繼續。');
  await consolePage.getByTestId('scene-rescue').click();
  await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'welcome', { timeout: 1000 });

  // 手機重新整理後不必再掃，仍回到目前畫面
  await phonePage.reload();
  await expect(phonePage.getByTestId('attendee-scene')).toHaveAttribute('data-scene', 'welcome');

  await phone.close();
  await organizer.close();
});

test('個人碼被竄改時進不去，也不會洩漏任何人的資料', async ({ page }) => {
  await page.goto('/a/abcdefgh#t=5-AAAAAAAAAAAA');
  await expect(page.getByRole('alert')).toContainText('網址不正確');
});

test('個人碼無效但活動存在時，請他重新報到，畫面上沒有任何人的資料', async ({ page, browser }) => {
  await loginAndCreateOrg(page);
  await createEvent(page, '失效的個人碼');
  await addAttendee(page, { name: '測試員工丙', employeeNo: 'E777', table: '第 9 桌' });
  await openAdmin(page, 'roster');
  const link = (await page.getByTestId('personal-link').first().getAttribute('href'))!;
  const phone = await browser.newContext({ viewport: { width: 375, height: 740 }, isMobile: true });
  const phonePage = await phone.newPage();
  await phonePage.goto(link.replace(/#t=(\d+)-.*$/, '#t=$1-AAAAAAAAAAAA'));
  await expect(phonePage.getByRole('status')).toContainText('原本的 QR 已經失效');
  await expect(phonePage.getByText('測試員工丙')).toHaveCount(0);
  await expect(phonePage.getByText('第 9 桌')).toHaveCount(0);
  await phone.close();
});

/** 建一場活動與一位參加者，回傳參加者的連線資訊。 */
async function attendeeSession(page: import('@playwright/test').Page, eventName: string) {
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  await addAttendee(page, { name: '測試員工乙' });
  await openAdmin(page, 'roster');
  const link = (await page.getByTestId('personal-link').first().getAttribute('href'))!;
  const eventCode = /\/a\/([a-z0-9]+)/.exec(link)![1];
  const code = link.split('#t=')[1];
  const res = await page.request.post(`/api/a/${eventCode}/session`, { data: { code } });
  return (await res.json()) as { token: string; eventId: string; shard: number };
}

test('參加者不能切換舞台場景，也不能直接連主房間', async ({ browser }) => {
  const organizer = await browser.newContext();
  const page = await organizer.newPage();
  const { token, eventId, shard } = await attendeeSession(page, '權限測試活動');
  expect(await talk(page, `/ws/a/${eventId}/${shard}`, token, [{ t: 'scene', s: 'blackout' }])).toEqual(['welcome', 'error:forbidden']);
  expect(await talk(page, `/ws/r/${eventId}`, token, [])).toEqual(['error:forbidden']);
  await organizer.close();
});

test('參加者只能連憑證指定的分片', async ({ browser }) => {
  const organizer = await browser.newContext();
  const page = await organizer.newPage();
  const { token, eventId, shard } = await attendeeSession(page, '分片測試活動');
  expect(await talk(page, `/ws/a/${eventId}/${(shard + 1) % 32}`, token, [])).toEqual(['error:unauthorized']);
  await organizer.close();
});

// 有題目在作答中時「先存起來再回覆已收到」由 t12-quiz.spec.ts 驗證
test('沒有作答中的題目時，答案不收（回覆不收，不會存起來）', async ({ browser }) => {
  const organizer = await browser.newContext();
  const page = await organizer.newPage();
  const { token, eventId, shard } = await attendeeSession(page, '作答測試活動');
  const got = await talk(page, `/ws/a/${eventId}/${shard}`, token, [
    { t: 'answer', q: 1, c: 2, id: 'a1' },
    { t: 'answer', q: 1, c: 3, id: 'a2' },
  ]);
  expect(got).toEqual(['welcome', 'answer.no', 'answer.no']);
  await organizer.close();
});

test('一條連線一秒內送超過 5 則訊息就被關閉', async ({ browser }) => {
  const organizer = await browser.newContext();
  const page = await organizer.newPage();
  const { token, eventId, shard } = await attendeeSession(page, '頻率測試活動');
  const sends = Array.from({ length: 6 }, (_, i) => ({ t: 'answer', q: i, c: 0, id: `r${i}` }));
  const got = await talk(page, `/ws/a/${eventId}/${shard}`, token, sends);
  expect(got).toContain('error:rate_limited');
  await organizer.close();
});

test('頁面與 API 都帶安全標頭，而且頁面沒有違反內容安全政策', async ({ page }) => {
  const violations: string[] = [];
  page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) violations.push(m.text()); });
  for (const path of ['/app/', '/live/console/00000000-0000-0000-0000-000000000000', '/a/abcdefgh']) {
    const res = await page.goto(path);
    const h = res!.headers();
    expect(h['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(h['x-content-type-options']).toBe('nosniff');
    expect(h['referrer-policy']).toBe('no-referrer');
    expect(h['content-security-policy'], '不能允許連到任意主機的 WebSocket').not.toMatch(/connect-src[^;]*\bwss?:(?!\/\/)/);
    await page.waitForLoadState('networkidle');
  }
  const api = await page.request.get('/api/health');
  // 要查資料庫的請求真的轉給靠近資料庫的那一份：設定壞了時前台會自己處理，畫面看不出來
  expect((await page.request.get('/api/pricing')).headers()['x-fafa-near']).toBe('1');
  expect(api.headers()['x-content-type-options']).toBe('nosniff');
  expect(violations).toEqual([]);
});

for (const kind of ['r', 'a'] as const) test(`連上後不送 hello 的連線，10 秒後被斷開（${kind === 'r' ? '主房間' : '分片'}）`, async ({ page }) => {
  await page.goto('/app/');
  const result = await page.evaluate(
    (kind) =>
      new Promise<{ code: number; ms: number }>((resolve) => {
        const started = Date.now();
        const id = `00000000-0000-4000-8000-${String(Date.now()).slice(-12)}`;
        const ws = new WebSocket(`ws://${location.host}/ws/${kind}/${id}${kind === 'a' ? '/3' : ''}`);
        ws.onclose = (e) => resolve({ code: e.code, ms: Date.now() - started });
        setTimeout(() => resolve({ code: -1, ms: Date.now() - started }), 25_000);
      }),
    kind,
  );
  expect(result.code, '連線沒有被斷開').toBe(1008);
  expect(result.ms).toBeGreaterThanOrEqual(9_000);
});

test('手機存的個人碼已失效時，清掉舊碼', async ({ page }) => {
  await page.goto('/a/abcdefgh');
  await page.evaluate(() => localStorage.setItem('fafa:pc:abcdefgh', '5-AAAAAAAAAAAA'));
  await page.reload();
  await expect(page.getByRole('alert')).toContainText('重新掃描 QR');
  expect(await page.evaluate(() => localStorage.getItem('fafa:pc:abcdefgh'))).toBeNull();
});

// 測試環境用免費方案的預設信件，信裡只有登入連結，沒有驗證碼；點連結也要能登入。
test('點登入信裡的連結也能登入後台', async ({ page }) => {
  const email = uniqueEmail('link');
  await page.goto('/app/');
  await page.getByLabel('Email').fill(email);
  const sentAt = Date.now();
  await page.getByRole('button', { name: '寄驗證碼給我' }).click();
  await expect(page.getByText('登入信已寄到')).toBeVisible();
  const link = await readLoginLink(email, sentAt);
  await page.goto(link);
  await expect(page).toHaveURL(/\/app\/?(#.*)?$/);
  await expect(page.getByLabel('組織名稱')).toBeVisible();
});
