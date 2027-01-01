import { expect, test } from '@playwright/test';
import { dbAdmin, EVENT_DATE, loginAndCreateOrg, openPrize, openTab, takeControl } from './helpers';

// 從空白活動到結束，全程在控台同一頁（AC-ONE-01）：加名單、加獎項、彩排、正式開始、抽獎、結束、看清冊。對著真的伺服器。

test('從空白活動到結束都在控台：名單、獎項、彩排、正式開始、抽獎、結束、清冊', async ({ browser }) => {
  test.setTimeout(150_000);
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const name = `一頁做完 ${Date.now()}`;
  await loginAndCreateOrg(page, undefined, true);
  await page.getByLabel('活動名稱').fill(name);
  await page.getByLabel('活動日期').fill(EVENT_DATE);
  await page.getByRole('button', { name: '建立活動' }).click();
  // 建好就在控台，之後不再回後台
  await expect(page).toHaveURL(/\/live\/console\/[0-9a-f-]{36}$/);
  const left: string[] = [];
  page.on('framenavigated', (f) => { if (f === page.mainFrame() && !new URL(f.url()).pathname.startsWith('/live/console/')) left.push(f.url()); });
  const id = page.url().split('/').pop()!;
  await expect(page.getByTestId('console-status')).toHaveText('已連線');
  await expect(page.getByTestId('phase-setup')).toHaveAttribute('data-state', 'on');

  // 名單是空的：不能開始，從檢查清單直接去處理
  await page.getByTestId('phase-start').click();
  await page.getByTestId('start-roster').getByRole('button', { name: '去處理' }).click();
  const roster = page.getByTestId('prep-roster-panel');
  for (const [i, n] of ['王小明', '李小華', '陳大文'].entries()) {
    await roster.getByLabel('姓名', { exact: true }).fill(n);
    await roster.getByLabel('員工編號（選填）').fill(`E00${i + 1}`);
    await roster.getByRole('button', { name: '新增', exact: true }).click();
    await expect(roster.getByTestId('roster-list')).toContainText(`名單（${i + 1} 人）`);
  }
  await openTab(page, 'draw');
  await page.getByRole('button', { name: '新增獎項' }).click();
  await page.getByLabel('獎項名稱').fill('頭獎');
  await page.getByRole('button', { name: '新增這個獎項' }).click();
  await expect(page.getByTestId('prize-row').filter({ hasText: '頭獎' })).toHaveCount(1);

  const drawOne = async () => {
    await takeControl(page);
    const draw = page.getByTestId('draw-panel');
    await openPrize(draw, /頭獎/);
    await draw.getByRole('button', { name: '開始抽獎' }).click();
    await draw.getByRole('button', { name: '確定開始' }).click();
    await draw.getByRole('button', { name: '揭曉' }).click();
  };
  const winners = async () => (await dbAdmin('select name from winners where event_id = $1', [id])).map((w) => w.name as string);

  await page.getByTestId('phase-to-rehearsal').click();
  await expect(page.getByTestId('phase-rehearsal')).toHaveAttribute('data-state', 'on');
  await drawOne();
  const clone = page.url().split('/').pop()!;
  expect(clone).not.toBe(id);
  await expect.poll(async () => (await dbAdmin('select count(*)::int as n from winners where event_id = $1', [clone]))[0]!.n).toBe(1);
  expect(await winners()).toEqual([]);

  // 從彩排直接正式開始
  await page.getByTestId('phase-start').click();
  await page.getByTestId('start-go').click();
  await expect(page.getByTestId('phase-live')).toHaveAttribute('data-state', 'on');
  await expect(page).toHaveURL(new RegExp(`/live/console/${id}$`));
  await dbAdmin("select app.checkin_record($1, a.id, gen_random_uuid(), 'search', null, false) from attendees a where a.event_id = $1", [id]);
  await drawOne();
  await expect.poll(async () => (await winners()).length).toBe(1);

  await page.getByTestId('phase-end').click();
  await page.getByTestId('end-go').click();
  await expect(page.getByTestId('end-area')).toContainText((await winners())[0]!);
  expect(left).toEqual([]);

  // 之後要查名單、報到明細：活動資料
  await page.getByTestId('console-back').click();
  await page.getByRole('button', { name: `活動資料：${name}` }).click();
  await page.getByTestId('seg-live').click();
  await expect(page.getByRole('button', { name: '匯出報到明細' })).toBeVisible();
  await page.getByTestId('seg-roster').click();
  await expect(page.getByText('王小明').first()).toBeVisible();
  await ctx.close();
});
