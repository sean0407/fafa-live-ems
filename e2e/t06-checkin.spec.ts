import { readFile } from 'node:fs/promises';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { addAttendee, createEvent, dbAdmin, loginAndCreateOrg, openAdmin } from './helpers';

// T06：報到站連結與 PIN、掃碼報到（用手動輸入欄模擬掃碼槍）、搜尋、現場新增、取消、定時開放、停用連結、座位卡、匯出。

async function eventIdByName(name: string): Promise<string> {
  const rows = await dbAdmin('select id from events where name = $1 order by created_at desc limit 1', [name]);
  return rows[0]!.id as string;
}

async function createLink(page: Page, label: string): Promise<{ url: string; pin: string }> {
  await openAdmin(page, 'live');
  await page.getByLabel('站別名稱').fill(label);
  await page.getByRole('button', { name: '建立連結' }).click();
  const box = page.getByTestId('new-link');
  await expect(box).toContainText(`「${label}」的連結與 PIN 只會顯示這一次`);
  const url = await page.getByTestId('new-link-url').inputValue();
  const pin = (await page.getByTestId('new-link-pin').textContent())!;
  return { url, pin };
}

async function openStation(browser: Browser, url: string, pin: string, name: string): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 375, height: 720 } });
  const page = await ctx.newPage();
  // 時間照常走，但測試可以快轉（輪詢每 30 秒一次）
  await page.clock.install();
  await page.goto(url);
  await page.getByLabel('這台裝置的名稱').fill(name);
  await page.getByLabel('PIN（6 位數字）').fill(pin);
  await page.getByRole('button', { name: '進入報到站' }).click();
  await expect(page.getByTestId('station-header')).toBeVisible();
  return page;
}

async function scan(station: Page, text: string): Promise<void> {
  await station.getByLabel('用掃碼槍，或貼上個人連結').fill(text);
  await station.getByRole('button', { name: '報到', exact: true }).click();
}

test('報到站：PIN 登入、開放前擋下、定時開放、五台同時掃同一人、搜尋、取消、現場新增、停用（AC-CHK-03、05、07）', async ({ page, browser }) => {
  // 五台裝置走完整個流程，慢的機器上一分鐘不夠（每一步自己的等待上限不變）
  test.setTimeout(120_000);
  const eventName = `報到測試尾牙 ${Date.now()}`;
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  await addAttendee(page, { name: '王小明', employeeNo: 'E001', table: 'A1' });
  await addAttendee(page, { name: '李小華', employeeNo: 'E002', table: 'A2' });
  await addAttendee(page, { name: '陳大文', employeeNo: 'E003' });
  await openAdmin(page, 'roster');
  const links = await page.getByTestId('personal-link').evaluateAll((els) => els.map((el) => (el as HTMLAnchorElement).href));
  const rows = await page.getByTestId('attendee-row').allTextContents();
  const linkOf = (name: string) => links[rows.findIndex((r) => r.includes(name))]!;
  const eventId = await eventIdByName(eventName);
  await openAdmin(page, 'live');
  await expect(page.getByTestId('checkin-counts')).toHaveText('已報到 0／3 人');

  // 建立報到站連結：連結與 PIN 只顯示一次，資料庫裡只有雜湊。正在填、還沒儲存的報到設定不會被清掉
  await page.getByLabel('現場新增的來賓可以參加抽獎').check();
  const { url, pin } = await createLink(page, '一樓入口');
  await openAdmin(page, 'live');
  await expect(page.getByLabel('現場新增的來賓可以參加抽獎')).toBeChecked();
  await page.getByLabel('現場新增的來賓可以參加抽獎').uncheck();
  expect(url).toMatch(/\/live\/station\/[a-z0-9]+#k=[A-Za-z0-9_-]{32}$/);
  expect(pin).toMatch(/^\d{6}$/);
  const stored = await dbAdmin('select key_hash, pin_hash from staff_links where event_id = $1', [eventId]);
  expect(JSON.stringify(stored)).not.toContain(pin);
  expect(JSON.stringify(stored)).not.toContain(url.split('#k=')[1]!);
  await page.getByRole('button', { name: '我記下來了' }).click();
  await expect(page.getByTestId('new-link')).toHaveCount(0);

  // 沒有金鑰的網址：進不去
  const stray = await (await browser.newContext()).newPage();
  await stray.goto(url.split('#')[0]!);
  await expect(stray.getByRole('alert')).toContainText('請用主辦提供的報到站連結');
  await stray.context().close();

  // PIN 輸錯：告訴他還剩幾次；輸對才進得去。進去之後網址列上不留金鑰
  const ctx1 = await browser.newContext({ viewport: { width: 375, height: 720 } });
  const s1 = await ctx1.newPage();
  const requested: string[] = [];
  s1.on('request', (r) => requested.push(r.url()));
  await s1.goto(url);
  expect(await s1.evaluate(() => location.hash)).toBe('');
  await s1.getByLabel('這台裝置的名稱').fill('1 號機');
  const wrong = pin === '000000' ? '000001' : '000000';
  await s1.getByLabel('PIN（6 位數字）').fill(wrong);
  await s1.getByRole('button', { name: '進入報到站' }).click();
  await expect(s1.getByRole('alert')).toContainText('PIN 不正確，還可以再試 4 次。');
  await s1.getByLabel('PIN（6 位數字）').fill(pin);
  await s1.getByRole('button', { name: '進入報到站' }).click();
  await expect(s1.getByTestId('station-header')).toContainText('報到站：一樓入口／1 號機');
  await expect(s1.getByTestId('station-counts')).toHaveText('已報到 0／3 人');

  // 還沒開放：掃碼顯示「活動還沒開放報到」，不會留下紀錄
  await expect(s1.getByTestId('not-open')).toContainText('請等主辦開放');
  await scan(s1, linkOf('王小明'));
  await expect(s1.getByTestId('result')).toHaveAttribute('data-kind', 'not_open');
  await expect(s1.getByTestId('result')).toContainText('活動還沒開放報到');
  expect((await dbAdmin('select count(*)::int as n from checkin_events where event_id = $1', [eventId]))[0]!.n).toBe(0);

  // 定時開放：主辦設好時間；時間到了，報到站下一次動作就自動開放（不用有人按）
  await openAdmin(page, 'live');
  const tomorrow = new Date(Date.now() + 8 * 3600_000 + 24 * 3600_000); // 台北時間的明天
  await page.getByLabel('自動開放報到的時間（台北時間，選填）').fill(`${tomorrow.toISOString().slice(0, 10)}T18:00`);
  await page.getByRole('button', { name: '儲存報到設定' }).click();
  await expect(page.getByTestId('checkin-panel').getByRole('status')).toHaveText('報到設定已儲存。');
  await s1.reload();
  await expect(s1.getByTestId('not-open')).toContainText(`預計 ${tomorrow.getUTCMonth() + 1}/${tomorrow.getUTCDate()} 18:00 自動開放`);
  await dbAdmin("update events set checkin_opens_at = now() - interval '1 second' where id = $1", [eventId]);
  await s1.reload();
  await expect(s1.getByTestId('station-header')).toBeVisible();
  await expect(s1.getByTestId('not-open')).toHaveCount(0);
  expect((await dbAdmin('select status from events where id = $1', [eventId]))[0]!.status).toBe('checkin_open');

  // 五台報到站（同一個連結）同時掃同一個人：只有一台成功，其他四台看到「已經報到過」
  const others = await Promise.all([2, 3, 4, 5].map((n) => openStation(browser, url, pin, `${n} 號機`)));
  const stations = [s1, ...others];
  await Promise.all(stations.map((s) => s.getByLabel('用掃碼槍，或貼上個人連結').fill(linkOf('王小明'))));
  await Promise.all(stations.map((s) => s.getByRole('button', { name: '報到', exact: true }).click()));
  for (const s of stations) await expect(s.getByTestId('result')).toContainText('王小明');
  const kinds = await Promise.all(stations.map((s) => s.getByTestId('result').getAttribute('data-kind')));
  expect(kinds.filter((k) => k === 'ok')).toHaveLength(1);
  expect(kinds.filter((k) => k === 'duplicate')).toHaveLength(4);
  expect((await dbAdmin('select count(*)::int as n from checkin_events where event_id = $1', [eventId]))[0]!.n).toBe(1);
  const winner = stations[kinds.indexOf('ok')]!;
  await expect(winner.getByTestId('result')).toContainText('報到成功');
  await expect(winner.getByTestId('result')).toContainText('桌次 A1');
  const loser = stations[kinds.indexOf('duplicate')]!;
  await expect(loser.getByTestId('result')).toContainText('已經報到過');
  await expect(loser.getByTestId('result')).toContainText(/先前在 \d{2}:\d{2} 報到（一樓入口／\d 號機）/);
  await expect(winner.getByTestId('station-counts')).toHaveText('已報到 1／3 人');

  // 無效的 QR：查無此人
  await scan(s1, 'zz-not-a-code');
  await expect(s1.getByTestId('result')).toHaveAttribute('data-kind', 'not_found');

  // 搜尋 → 報到 → 取消報到（要再確認一次）
  await s1.getByRole('button', { name: '搜尋', exact: true }).first().click();
  await s1.getByLabel('姓名、員工編號或部門').fill('李');
  await s1.getByRole('search').getByRole('button', { name: '搜尋' }).click();
  await expect(s1.getByTestId('search-row')).toHaveCount(1);
  await s1.getByTestId('search-row').getByRole('button', { name: '報到' }).click();
  await expect(s1.getByTestId('result')).toHaveAttribute('data-kind', 'ok');
  await expect(s1.getByTestId('search-row')).toContainText('已報到');
  await expect(s1.getByTestId('station-counts')).toHaveText('已報到 2／3 人');
  await s1.getByTestId('search-row').getByRole('button', { name: '取消報到' }).click();
  await s1.getByRole('button', { name: '確定取消報到' }).click();
  await expect(s1.getByTestId('result')).toHaveAttribute('data-kind', 'cancelled');
  await expect(s1.getByTestId('station-counts')).toHaveText('已報到 1／3 人');
  await s1.getByLabel('姓名、員工編號或部門').fill('查無此人的名字');
  await s1.getByRole('search').getByRole('button', { name: '搜尋' }).click();
  await expect(s1.getByTestId('search-empty')).toContainText('現場新增');

  // 現場新增：建立＋報到，並顯示個人 QR 讓來賓掃
  await s1.getByRole('button', { name: '現場新增' }).click();
  await s1.getByLabel('姓名').fill('臨時來賓');
  await s1.getByLabel('桌次（選填）').fill('B9');
  await s1.getByRole('button', { name: '新增並報到' }).click();
  await expect(s1.getByTestId('result')).toContainText('臨時來賓');
  await expect(s1.getByTestId('qr')).toBeVisible();
  await expect(s1.getByTestId('station-counts')).toHaveText('已報到 2／4 人');
  await s1.getByRole('button', { name: '新增下一位' }).click();
  await expect(s1.getByLabel('姓名')).toHaveValue('');

  // 個人碼、連結金鑰、搜尋的姓名都不出現在任何請求的網址裡
  const code = decodeURIComponent(linkOf('王小明').split('#t=')[1]!);
  const key = url.split('#k=')[1]!;
  expect(requested.length).toBeGreaterThan(5);
  for (const u of requested) {
    expect(u).not.toContain(code);
    expect(u).not.toContain(key);
    expect(decodeURIComponent(u)).not.toContain('李');
  }

  // 後台：人數、各站裝置、報到明細匯出
  await openAdmin(page, 'live');
  await page.getByTestId('checkin-panel').getByRole('button', { name: '重新整理' }).click();
  await expect(page.getByTestId('checkin-counts')).toHaveText('已報到 2／4 人');
  await expect(page.getByTestId('link-row')).toContainText('5 台裝置');
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: '匯出報到明細' }).click()]);
  const csv = (await readFile((await download.path())!, 'utf8'));
  expect(csv).toContain('王小明');
  expect(csv).toContain('臨時來賓');
  expect(csv).toContain('取消');
  expect(csv).toMatch(/一樓入口／\d 號機/);
  expect(csv.split('\n')[0]).toContain('時間（台北）');
  for (const word of ['掃個人 QR', '搜尋', '現場新增', '線上']) expect(csv, `報到明細裡要有「${word}」`).toContain(word);
  expect(csv).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);

  // 停用連結：報到站下一個動作就失效，回到登入畫面；再用原本的 PIN 也進不去
  await page.getByTestId('link-row').getByRole('button', { name: '停用' }).click();
  await page.getByRole('button', { name: '確定停用' }).click();
  await expect(page.getByTestId('link-row')).toContainText('已停用');
  // 開著不動的報到站：不用等人操作，輪詢（每 30 秒）發現被停用就自己跳回登入畫面
  const idle = others[1]!;
  await idle.clock.fastForward(31_000);
  await expect(idle.getByRole('status')).toContainText('停用');
  await expect(idle.getByLabel('PIN（6 位數字）')).toBeVisible();
  const s2 = others[0]!;
  await scan(s2, linkOf('陳大文'));
  await expect(s2.getByRole('status')).toContainText('停用');
  await expect(s2.getByLabel('PIN（6 位數字）')).toBeVisible();
  await s2.getByLabel('PIN（6 位數字）').fill(pin);
  await s2.getByRole('button', { name: '進入報到站' }).click();
  await expect(s2.getByRole('alert')).toBeVisible();
  await expect(s2.getByTestId('station-header')).toHaveCount(0);
  expect((await dbAdmin("select count(*)::int as n from checkin_events e join attendees a on a.id = e.attendee_id where a.name = '陳大文' and e.event_id = $1", [eventId]))[0]!.n).toBe(0);

  for (const s of stations) await s.context().close();
});

test('座位卡：3,000 人依桌次分批，一批 300 張 10 秒內可列印；重新產生後 QR 換新（AC-CHK-02）', async ({ page, context }) => {
  const eventName = `座位卡測試 ${Date.now()}`;
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  const eventId = await eventIdByName(eventName);
  await dbAdmin('update events set activated_at = now(), attendee_limit = 3000 where id = $1', [eventId]);
  // 直接灌 3,000 人（300 人一桌，另外 20 人沒填桌次；名字裡放罕見字與很長的名字）
  await dbAdmin(
    `insert into attendees (org_id, event_id, short_id, employee_no, name, department, table_label, source)
     select e.org_id, e.id, g, 'E' || lpad(g::text, 5, '0'),
            case when g % 50 = 0 then '歐陽𠮷龘・Alexandria Montgomery-Wellington 三世' || g when g = 7 then repeat('龘', 100) else '同仁' || g end,
            case when g = 7 then repeat('亞太區企業客戶暨策略夥伴發展事業群', 3) else '第' || (g % 7 + 1) || '事業處' end, case when g <= 2980 then '第 ' || ((g - 1) / 300 + 1) || ' 桌' end, 'import'
       from events e, generate_series(1, 3000) g where e.id = $1`, [eventId]);

  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '列出座位卡' }).click();
  const batches = page.getByTestId('card-batches').getByRole('link');
  await expect(batches).toHaveCount(11);
  await expect(batches.first()).toHaveText('第 1 桌（300 張）');
  await expect(batches.last()).toHaveText('沒有填桌次（20 張）');

  const started = Date.now();
  const [cards] = await Promise.all([context.waitForEvent('page'), batches.first().click()]);
  await expect(cards.getByTestId('seat-card')).toHaveCount(300);
  await expect(cards.getByTestId('qr')).toHaveCount(300);
  await expect(cards.getByRole('button', { name: '列印' })).toBeEnabled();
  const seconds = (Date.now() - started) / 1000;
  expect(seconds, `一批 300 張花了 ${seconds.toFixed(1)} 秒`).toBeLessThan(10);
  await expect(cards.getByTestId('card-count')).toHaveText('300');
  await expect(cards).toHaveTitle(`座位卡－${eventName}－第 1 桌`);

  // 列印版面：A4 一頁 10 張（2 欄 × 5 列），每張卡片都在紙張寬度內，QR 夠大（至少 25mm）
  await cards.emulateMedia({ media: 'print' });
  const print = await cards.evaluate(() => {
    const list = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="seat-card"]')).slice(0, 12).map((el) => el.getBoundingClientRect());
    const qr = document.querySelector('[data-testid="qr"]')!.getBoundingClientRect();
    return {
      columns: new Set(list.map((r) => Math.round(r.left))).size,
      heightMm: list[0]!.height / 96 * 25.4,
      qrMm: qr.width / 96 * 25.4,
      barHidden: getComputedStyle(document.querySelector('.cards-bar')!).display === 'none',
    };
  });
  // 十張一頁，自己換頁；最長的名字（100 個字）加很長的部門也不會被裁掉
  const pages = await cards.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('[data-testid="sheet-page"]')).map((el) => ({
    cards: el.children.length, heightMm: el.getBoundingClientRect().height / 96 * 25.4, breakAfter: getComputedStyle(el).breakAfter,
  })));
  expect(pages).toHaveLength(30);
  expect(pages.every((p) => p.cards === 10 && p.heightMm <= 277)).toBe(true);
  expect(pages[0]!.breakAfter).toBe('page');
  const clipped = await cards.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('[data-testid="seat-card"]'))
    .filter((el) => {
      const box = el.getBoundingClientRect();
      return ['.seat-name', '.seat-table'].some((sel) => {
        const part = el.querySelector(sel)?.getBoundingClientRect();
        return part && (part.top < box.top - 0.5 || part.bottom > box.bottom + 0.5 || part.right > box.right + 0.5);
      });
    }).map((el) => el.textContent!.slice(0, 30)));
  expect(clipped, '有座位卡的名字或桌次被裁掉').toEqual([]);
  expect(print.columns).toBe(2);
  expect(Math.round(print.heightMm)).toBe(55);
  expect(print.qrMm).toBeGreaterThanOrEqual(25);
  expect(print.barHidden).toBe(true);
  await cards.emulateMedia({ media: 'screen' });

  // 同一個部門超過 300 人：拆成好幾批
  await openAdmin(page, 'live');
  await page.getByLabel('座位卡分批方式').selectOption('department');
  await page.getByRole('button', { name: '列出座位卡' }).click();
  await expect(batches.filter({ hasText: '第1事業處' }).first()).toHaveText('第1事業處（第 1–300 張）');

  // 匯出每人連結
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: '匯出每人連結' }).click()]);
  const csv = await readFile((await download.path())!, 'utf8');
  expect(csv.trim().split('\n')).toHaveLength(3001);
  expect(csv).toContain('#t=');

  // 重新產生全部個人 QR：兩步確認，舊的 QR 失效
  const before = await cards.getByTestId('seat-card').first().getByTestId('qr').locator('path').getAttribute('d');
  await page.getByRole('button', { name: '重新產生全部個人 QR' }).click();
  await expect(page.getByTestId('codes-panel')).toContainText('已經印好的座位卡、已經發出去的連結全部失效');
  await page.getByRole('button', { name: '確定重新產生' }).click();
  await expect(page.getByTestId('codes-panel').getByRole('status')).toContainText('已重新產生 3000 人的個人 QR');
  await cards.reload();
  await expect(cards.getByTestId('seat-card')).toHaveCount(300);
  expect(await cards.getByTestId('seat-card').first().getByTestId('qr').locator('path').getAttribute('d')).not.toBe(before);
});

test('報到站：換入口要重新輸入 PIN、登出、處理中不顯示上一位、斷線重送不重複、連不上就遮蔽', async ({ page, browser }) => {
  const eventName = `報到站穩定性 ${Date.now()}`;
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  await addAttendee(page, { name: '王小明', employeeNo: 'E001', table: 'A1' });
  await addAttendee(page, { name: '李小華', employeeNo: 'E002', table: 'A2' });
  await openAdmin(page, 'roster');
  const links = await page.getByTestId('personal-link').evaluateAll((els) => els.map((el) => (el as HTMLAnchorElement).href));
  const rows = await page.getByTestId('attendee-row').allTextContents();
  const linkOf = (name: string) => links[rows.findIndex((r) => r.includes(name))]!;
  const eventId = await eventIdByName(eventName);
  const first = await createLink(page, '一樓入口');
  const second = await createLink(page, '二樓入口');
  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');

  const s = await openStation(browser, first.url, first.pin, '共用手機');
  await expect(s.getByTestId('station-header')).toContainText('一樓入口／共用手機');

  // 同一支手機改開二樓入口的連結：不能沿用一樓的登入，要輸入二樓的 PIN
  await s.goto(second.url);
  await s.reload();
  await expect(s.getByLabel('PIN（6 位數字）')).toBeVisible();
  await expect(s.getByTestId('station-header')).toHaveCount(0);
  await s.getByLabel('PIN（6 位數字）').fill(second.pin);
  await s.getByRole('button', { name: '進入報到站' }).click();
  await expect(s.getByTestId('station-header')).toContainText('二樓入口／共用手機');

  // 處理中：上一位的「報到成功」先收掉，回應回來才顯示這一位
  await scan(s, linkOf('王小明'));
  await expect(s.getByTestId('result')).toContainText('王小明');
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  await s.route('**/api/station/checkin', async (route) => { await held; await route.continue(); });
  await scan(s, linkOf('李小華'));
  await expect(s.getByTestId('result')).toHaveAttribute('data-kind', 'pending');
  await expect(s.getByTestId('result')).not.toContainText('王小明');
  await expect(s.getByRole('button', { name: '搜尋', exact: true })).toBeDisabled();
  release();
  await expect(s.getByTestId('result')).toContainText('李小華');
  await expect(s.getByTestId('result')).toHaveAttribute('data-kind', 'ok');
  await s.unroute('**/api/station/checkin');

  // 現場新增時回應沒回來（伺服器其實做完了）：自動重送與再按一次都用同一個編號，只會有一位來賓
  let dropped = 0;
  await s.route('**/api/station/walk-in', async (route) => {
    if (dropped < 2) { dropped += 1; await route.fetch(); await route.abort(); return; }
    await route.continue();
  });
  await s.getByRole('button', { name: '現場新增' }).click();
  await s.getByLabel('姓名').fill('斷線來賓');
  await s.getByRole('button', { name: '新增並報到' }).click();
  await expect(s.getByTestId('result')).toHaveAttribute('data-kind', 'error');
  await expect(s.getByText('同一位來賓不會被新增兩次')).toBeVisible();
  await s.getByRole('button', { name: '新增並報到' }).click();
  await expect(s.getByTestId('qr')).toBeVisible();
  expect(dropped).toBe(2);
  expect((await dbAdmin("select count(*)::int as n from attendees where event_id = $1 and name = '斷線來賓'", [eventId]))[0]!.n).toBe(1);
  // 切到別的分頁再回來，這位來賓的個人 QR 還在
  await s.getByRole('button', { name: '掃描' }).click();
  await s.getByRole('button', { name: '現場新增' }).click();
  await expect(s.getByTestId('qr')).toBeVisible();
  await s.unroute('**/api/station/walk-in');

  // 連不上伺服器超過一分鐘：把畫面上的個資收起來；恢復後按重新連線
  await s.route('**/api/station/state', (route) => route.abort());
  for (let i = 0; i < 4; i++) { await s.clock.fastForward(31_000); await s.waitForTimeout(200); }
  await expect(s.getByTestId('station-stale')).toBeVisible();
  await expect(s.getByTestId('qr')).toHaveCount(0);
  await expect(s.getByTestId('result')).toHaveCount(0);
  await s.unroute('**/api/station/state');
  await s.getByRole('button', { name: '重新連線' }).click();
  await expect(s.getByTestId('station-stale')).toHaveCount(0);

  // 登出這台裝置：憑證與連結金鑰都清掉，重新整理也進不來
  await s.getByRole('button', { name: '登出這台裝置' }).click();
  await s.getByRole('button', { name: '確定登出' }).click();
  await expect(s.getByRole('status')).toContainText('已登出這台裝置');
  expect(await s.evaluate(() => Object.keys(localStorage).filter((k) => /station\.(key|token)/.test(k)))).toEqual([]);
  await s.reload();
  await expect(s.getByRole('alert')).toContainText('請用主辦提供的報到站連結');
  await s.context().close();
});
