import { expect, test, type Page } from '@playwright/test';
import { addAttendee, createEvent, dbAdmin, loginAndCreateOrg, openAdmin, openPrize, takeControl } from './helpers';

// 退回並清除的完整流程（AC-ONE-10～13）：真的報到、中獎 → 退回 → 手機與另一台控台都清空 → 復原；再退回、重新開始，抽獎照常看得到。

const NAMES = ['王小明', '李小華', '陳大文'];

test('中獎之後退回：手機不再有得獎、另一台控台跟著清空；復原後手機上的獎回來；再退回重新開始，新的抽獎照常送到', async ({ browser }) => {
  test.setTimeout(150_000);
  const organizer = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await organizer.newPage();
  const name = `退回流程 ${Date.now()}`;
  await loginAndCreateOrg(page);
  await createEvent(page, name);
  for (const [i, n] of NAMES.entries()) await addAttendee(page, { name: n, employeeNo: `E00${i + 1}` });
  const id = (await dbAdmin('select id from events where name = $1', [name]))[0]!.id as string;
  const panel = page.getByTestId('prizes-panel');
  await openAdmin(page, 'prizes');
  await panel.getByRole('button', { name: '新增獎項' }).click();
  await panel.getByLabel('獎項名稱').fill('頭獎');
  await panel.getByRole('button', { name: '新增這個獎項' }).click();
  await expect(panel.getByTestId('prize-row')).toHaveCount(1);

  const consolePage = await organizer.newPage();
  await consolePage.goto(`/live/console/${id}`);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  const start = async () => {
    await consolePage.getByTestId('phase-start').click();
    await consolePage.getByTestId('start-go').click();
    await expect(consolePage.getByTestId('phase-live')).toHaveAttribute('data-state', 'on');
    await dbAdmin("select app.checkin_record($1, a.id, gen_random_uuid(), 'search', null, false) from attendees a where a.event_id = $1", [id]);
  };
  await start();
  await takeControl(consolePage);

  const people = await dbAdmin('select a.name, e.code, app.personal_code(a.event_id, a.short_id, a.code_version) as pc from attendees a join events e on e.id = a.event_id where a.event_id = $1', [id]) as { name: string; code: string; pc: string }[];
  const phones: { name: string; page: Page }[] = [];
  for (const p of people) {
    const phone = await (await browser.newContext({ viewport: { width: 375, height: 720 }, isMobile: true })).newPage();
    await phone.goto(`/a/${p.code}#t=${p.pc}`);
    await expect(phone.getByTestId('attendee-scene')).not.toHaveAttribute('data-scene', '');
    phones.push({ name: p.name, page: phone });
  }
  // 另一台只是看的控台：整段都不重新整理
  const other = await browser.newContext({ storageState: await organizer.storageState(), viewport: { width: 1280, height: 900 } });
  const watch = await other.newPage();
  await watch.goto(`/live/console/${id}`);
  await expect(watch.getByTestId('console-status')).toHaveText('已連線');

  const drawOne = async () => {
    const draw = consolePage.getByTestId('draw-panel');
    await openPrize(draw, /頭獎/);
    await draw.getByRole('button', { name: '開始抽獎' }).click();
    await draw.getByRole('button', { name: '確定開始' }).click();
    await draw.getByRole('button', { name: '揭曉' }).click();
    const won = (await dbAdmin('select w.name from winners w where w.event_id = $1', [id]))[0]!.name as string;
    const phone = phones.find((p) => p.name === won)!.page;
    await expect(phone.getByTestId('redeem-qr')).toBeVisible();
    await expect(watch.locator('body')).toContainText(won);
    return { won, phone };
  };
  const retreat = async () => {
    await consolePage.getByTestId('phase-back-setup').click();
    await expect(consolePage.getByTestId('retreat-red')).toContainText('3 人的報到');
    await expect(consolePage.getByTestId('retreat-red')).toContainText('1 位得獎者');
    await consolePage.getByTestId('retreat-name').fill(name);
    await consolePage.getByTestId('retreat-go').click();
    await expect(consolePage.getByTestId('phase-setup')).toHaveAttribute('data-state', 'on');
  };

  const first = await drawOne();
  await retreat();
  await expect(first.phone.getByTestId('attendee-prize')).toHaveCount(0);
  await expect(watch.getByTestId('phase-setup')).toHaveAttribute('data-state', 'on');
  expect((await dbAdmin('select (select count(*) from checkin_events where event_id = $1)::int as c, (select count(*) from winners where event_id = $1)::int as w', [id]))[0]).toEqual({ c: 0, w: 0 });

  // 復原：手機上的獎回來
  await consolePage.getByTestId('cleared').locator('summary').click();
  await consolePage.getByTestId('cleared-restore').click();
  await consolePage.getByTestId('cleared-go').click();
  await expect(consolePage.getByTestId('phase-live')).toHaveAttribute('data-state', 'on');
  await expect(first.phone.getByTestId('redeem-qr')).toBeVisible();

  // 再退回、重新開始：抽獎從頭算，手機和一直開著的另一台控台照樣收得到
  await retreat();
  await start();
  await takeControl(consolePage);
  await drawOne();

  for (const p of phones) await p.page.context().close();
  await other.close();
  await organizer.close();
});
