import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { accessToken, addAttendee, createEvent, dbAdmin, loginAndCreateOrg, takeControl, openAdmin } from './helpers';

// T24：全站自動無障礙檢查（AC-UXD-05，axe，WCAG 2.1 A／AA）。
// 色彩對比（color-contrast）也要過（AC-UXD-03）：四種主題的文字組合另外在 core 的 theme.test.ts 逐組量。

async function axe(page: Page, where: string): Promise<string[]> {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  return r.violations.map((v) => `${where}｜${v.id}（${v.impact}）：${v.nodes.slice(0, 3).map((n) => `${n.target.join(' ')} ${(n.any[0]?.data as { contrastRatio?: number } | undefined)?.contrastRatio ?? ''}`.trim()).join('、')}`);
}

/** 觸控目標至少 44×44（AC-UXD-05）：按鈕、選單、輸入欄、獨立的連結。勾選框看它所在的標籤；夾在句子裡的連結不算。 */
async function smallTargets(page: Page, where: string): Promise<string[]> {
  const size = page.viewportSize();
  await page.setViewportSize({ width: 375, height: 700 });
  const bad = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('button, select, textarea, input:not([type=hidden]):not([type=file]), summary, a[href]'))
    .map((el) => (el.matches('input[type=checkbox], input[type=radio]') ? el.closest('label') ?? el : el))
    .filter((el) => {
      const b = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      // 平常藏在畫面外、用鍵盤移到才出現的（跳到內容）不是給手指點的
      if (b.right <= 0 || b.bottom + window.scrollY <= 0) return false;
      if (b.width <= 1 || b.height <= 1 || s.visibility === 'hidden' || el.closest('.sr-only')) return false;
      if (el.matches('a[href]') && s.display === 'inline') return false;
      return b.width < 43.5 || b.height < 43.5;
    })
    .map((el) => { const b = el.getBoundingClientRect(); return `${el.tagName.toLowerCase()}.${el.className}「${(el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 16)}」${Math.round(b.width)}×${Math.round(b.height)}`; }));
  if (size) await page.setViewportSize(size);
  return [...new Set(bad)].slice(0, 12).map((x) => `${where}｜觸控目標太小：${x}`);
}

test('全站無障礙檢查：登入、後台、平台、參加者、控台、舞台、報到站（AC-UXD-05）', async ({ browser }) => {
  test.setTimeout(180_000);
  const found: string[] = [];
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  for (const path of ['/', '/guide', '/terms', '/privacy', '/data-processing']) {
    await page.goto(path);
    found.push(...await axe(page, `官網 ${path}`), ...await smallTargets(page, `官網 ${path}`));
  }
  await page.goto('/app/');
  await expect(page.getByLabel('Email')).toBeVisible();
  found.push(...await axe(page, '登入'), ...await smallTargets(page, '登入'));

  const email = await loginAndCreateOrg(page);
  found.push(...await axe(page, '活動清單'), ...await smallTargets(page, '活動清單'));
  const name = `無障礙 ${Date.now()}`;
  await createEvent(page, name);
  await addAttendee(page, { name: '王小明', employeeNo: 'A001' });
  for (const tab of ['home', 'roster', 'prizes', 'quiz', 'look', 'live', 'settings'] as const) {
    await openAdmin(page, tab);
    await page.waitForLoadState('networkidle');
    found.push(...await axe(page, `活動頁（${tab}）`), ...await smallTargets(page, `活動頁（${tab}）`));
  }
  const eventId = (await dbAdmin('select id from events where name = $1', [name]))[0]!.id as string;
  await openAdmin(page, 'roster');
  const link = await page.getByTestId('personal-link').first().evaluate((e) => (e as HTMLAnchorElement).href);

  await openAdmin(page, 'live');
  await page.getByLabel('站別名稱').fill('入口');
  await page.getByRole('button', { name: '建立連結' }).click();
  const stationUrl = await page.getByTestId('new-link-url').inputValue();
  const pin = (await page.getByTestId('new-link-pin').textContent())!;

  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  const [consolePage] = await Promise.all([ctx.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  found.push(...await axe(consolePage, '控台'), ...await smallTargets(consolePage, '控台'));
  const [stagePage] = await Promise.all([ctx.waitForEvent('page'), consolePage.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  found.push(...await axe(stagePage, '舞台'));

  const phoneCtx = await browser.newContext({ viewport: { width: 375, height: 700 }, isMobile: true });
  const phone = await phoneCtx.newPage();
  await phone.goto(link);
  await expect(phone.getByTestId('attendee-scene')).toBeVisible();
  found.push(...await axe(phone, '參加者頁'), ...await smallTargets(phone, '參加者頁'));

  const stationCtx = await browser.newContext({ viewport: { width: 375, height: 720 } });
  const station = await stationCtx.newPage();
  await station.goto(stationUrl);
  found.push(...await axe(station, '報到站登入'), ...await smallTargets(station, '報到站登入'));
  await station.getByLabel('這台裝置的名稱').fill('一號機');
  await station.getByLabel('PIN（6 位數字）').fill(pin);
  await station.getByRole('button', { name: '進入報到站' }).click();
  await expect(station.getByTestId('station-header')).toBeVisible();
  found.push(...await axe(station, '報到站'), ...await smallTargets(station, '報到站'));

  // 四種主題都檢查（顏色、字型、框線都不一樣）
  for (const theme of ['newspaper', 'broadcast', 'ticket', 'roundtable']) {
    const saved = await page.request.put(`/api/events/${eventId}/look`, { headers: { authorization: `Bearer ${await accessToken(page)}` }, data: { theme } });
    expect(saved.ok(), await saved.text()).toBe(true);
    for (const [p, where, ready] of [[phone, '參加者頁', phone.getByTestId('attendee-page')], [station, '報到站', station.locator('html')], [stagePage, '舞台', stagePage.getByTestId('stage-scene')]] as const) {
      await p.reload();
      await expect(ready).toHaveAttribute('data-theme', theme);
      found.push(...await axe(p, `${where}（${theme}）`));
    }
  }

  const [u] = await dbAdmin('select id from auth.users where email = $1', [email]) as { id: string }[];
  await dbAdmin('insert into platform_admins (user_id) values ($1) on conflict do nothing', [u!.id]);
  await page.goto('/app/platform');
  await expect(page.getByTestId('platform-today')).toBeVisible();
  found.push(...await axe(page, '平台'), ...await smallTargets(page, '平台'));

  console.log(found.length ? found.join('\n') : '沒有無障礙問題（含色彩對比）');
  expect(found).toEqual([]);
  for (const c of [ctx, phoneCtx, stationCtx]) await c.close();
});
