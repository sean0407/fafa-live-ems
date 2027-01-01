import { expect, test } from '@playwright/test';
import { addAttendee, createEvent, dbAdmin, loginAndCreateOrg, openAdmin, openPrize, takeControl } from './helpers';

// 結束與重新打開的完整流程（AC-ONE-15）：真的抽獎 → 結束，兩台控台都換成清冊、大螢幕不斷；重新打開後紀錄不變、可以接著抽。

test('結束後控台換成清冊、成果、對帳，舞台照常連線；重新打開後紀錄一筆不差，可以接著抽', async ({ browser }) => {
  test.setTimeout(120_000);
  const organizer = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await organizer.newPage();
  const name = `結束流程 ${Date.now()}`;
  await loginAndCreateOrg(page);
  await createEvent(page, name);
  for (const [i, n] of ['王小明', '李小華', '陳大文'].entries()) await addAttendee(page, { name: n, employeeNo: `E00${i + 1}` });
  const id = (await dbAdmin('select id from events where name = $1', [name]))[0]!.id as string;
  const panel = page.getByTestId('prizes-panel');
  await openAdmin(page, 'prizes');
  for (const p of ['頭獎', '二獎']) {
    await panel.getByRole('button', { name: '新增獎項' }).click();
    await panel.getByLabel('獎項名稱').fill(p);
    await panel.getByRole('button', { name: '新增這個獎項' }).click();
    await expect(panel.getByTestId('prize-row').filter({ hasText: p })).toHaveCount(1);
  }

  const consolePage = await organizer.newPage();
  await consolePage.goto(`/live/console/${id}`);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await consolePage.getByTestId('phase-start').click();
  await consolePage.getByTestId('start-go').click();
  await expect(consolePage.getByTestId('phase-live')).toHaveAttribute('data-state', 'on');
  await dbAdmin("select app.checkin_record($1, a.id, gen_random_uuid(), 'search', null, false) from attendees a where a.event_id = $1", [id]);
  await takeControl(consolePage);

  const stage = await organizer.newPage();
  await stage.goto(`/live/stage/${id}`);
  await expect(stage.getByTestId('stage-panel')).toBeVisible();
  const other = await browser.newContext({ storageState: await organizer.storageState(), viewport: { width: 1280, height: 900 } });
  const watch = await other.newPage();
  await watch.goto(`/live/console/${id}`);
  await expect(watch.getByTestId('console-status')).toHaveText('已連線');

  const drawOne = async (prize: RegExp) => {
    const draw = consolePage.getByTestId('draw-panel');
    await openPrize(draw, prize);
    await draw.getByRole('button', { name: '開始抽獎' }).click();
    await draw.getByRole('button', { name: '確定開始' }).click();
    await draw.getByRole('button', { name: '揭曉' }).click();
  };
  const facts = () => dbAdmin(`select (select count(*) from checkin_events where event_id = $1)::int as checkins,
    (select string_agg(w.id::text, ',' order by w.id) from winners w where w.event_id = $1) as winners, (select string_agg(d.id::text, ',' order by d.seq) from draws d where d.event_id = $1) as draws`, [id]);
  await drawOne(/頭獎/);
  await expect.poll(async () => (await facts())[0]!.winners).not.toBeNull();
  const won = (await dbAdmin('select name from winners where event_id = $1', [id]))[0]!.name as string;
  const before = await facts();

  // 結束：寫出還有幾個獎沒領；兩台控台都換成清冊
  await consolePage.getByTestId('phase-end').click();
  await expect(consolePage.getByTestId('end-unclaimed')).toContainText('1');
  await consolePage.getByTestId('end-go').click();
  for (const p of [consolePage, watch]) {
    await expect(p.getByTestId('end-area')).toContainText(won);
    await expect(p.getByTestId('end-area')).toContainText('頭獎');
  }
  await consolePage.getByTestId('end-area').getByRole('button', { name: '成果' }).click();
  await expect(consolePage.getByTestId('end-area')).toContainText('100%');
  await consolePage.getByTestId('end-area').getByRole('button', { name: '對帳' }).click();
  await expect(consolePage.getByTestId('reconcile-none')).toBeVisible();
  expect((await dbAdmin('select status from events where id = $1', [id]))[0]!.status).toBe('ended');
  expect(await facts()).toEqual(before);

  // 大螢幕不斷，還能換散場的畫面
  await consolePage.getByTestId('desk-toggle').click();
  await consolePage.getByRole('button', { name: '全黑' }).click();
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-view', 'blackout');
  await consolePage.getByTestId('desk-toggle').click();

  // 重新打開：紀錄不變，可以接著抽
  await consolePage.getByTestId('phase-reopen').click();
  await consolePage.getByTestId('reopen-go').click();
  for (const p of [consolePage, watch]) await expect(p.getByTestId('phase-live')).toHaveAttribute('data-state', 'on');
  await expect(watch.getByTestId('end-area')).toHaveCount(0);
  expect(await facts()).toEqual(before);
  await drawOne(/二獎/);
  await expect.poll(async () => (await dbAdmin('select count(*)::int as n from winners where event_id = $1', [id]))[0]!.n).toBe(2);

  await other.close();
  await organizer.close();
});
