import { expect, test } from '@playwright/test';
import { addAttendee, createEvent, dbAdmin, expectMobileLayoutOk, loginAndCreateOrg, openAdmin, takeControl } from './helpers';

// 顧場畫面：真的開控台、舞台、報到站，看得到每一台；程式錯誤送得回來；關掉的那台分得出來。

test('顧場：控台、舞台、報到站開著就看得到，錯誤只留種類與位置，關掉的舞台標出來', async ({ page, browser }) => {
  const name = `顧場 ${Date.now()}`;
  await loginAndCreateOrg(page);
  await createEvent(page, name);
  await addAttendee(page, { name: '王小明' });
  const [ev] = await dbAdmin('select id, code from events where name = $1', [name]);
  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  await expect(page.getByTestId('event-status')).toHaveText('已開放報到');
  await openAdmin(page, 'watch');
  await expect(page.getByTestId('watch-missing')).toHaveText('沒有控台和舞台連著，請現場開啟。');

  const [con] = await Promise.all([page.context().waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(con.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(con);
  const [stage] = await Promise.all([con.context().waitForEvent('page'), con.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await expect(stage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');

  // 報到站：另一個瀏覽器
  const link = await page.evaluate(async (id) => {
    const key = Object.keys(localStorage).find((k) => k.endsWith('-auth-token'))!;
    const { access_token } = JSON.parse(localStorage.getItem(key)!) as { access_token: string };
    const res = await fetch(`/api/events/${id}/staff-links`, { method: 'POST', headers: { authorization: `Bearer ${access_token}`, 'content-type': 'application/json' }, body: JSON.stringify({ label: '入口' }) });
    return ((await res.json()) as { link: { url: string; pin: string } }).link;
  }, ev!.id as string);
  const other = await browser.newContext();
  await other.request.post(`/api/station/${ev!.code as string}/login`, { data: { key: link.url.split('#k=')[1], pin: link.pin, name: '門口 A' } });

  // 控台的程式出錯：訊息裡的姓名不能留下
  await con.evaluate(() => {
    window.dispatchEvent(new ErrorEvent('error', { filename: `${location.origin}/live/assets/index-e2e.js`, lineno: 3, colno: 14, error: new TypeError('王小明 is not a function') }));
  });
  await expect.poll(async () => (await dbAdmin('select name, place from device_errors where event_id = $1', [ev!.id])), { timeout: 15_000 })
    .toEqual([{ name: 'TypeError', place: 'index-e2e.js:3:14' }]);

  await page.bringToFront();
  const again = () => page.getByTestId('watch-panel').getByRole('button', { name: '重新整理' }).click();
  await again();
  const row = (kind: string) => page.locator(`[data-testid="watch-device"][data-kind="${kind}"]`);
  await expect(row('console')).toContainText('主控的控台');
  await expect(row('console')).toHaveAttribute('data-state', 'online');
  await expect(row('console').getByTestId('watch-errors')).toContainText('程式錯誤 1 次');
  await expect(row('stage')).toHaveAttribute('data-state', 'online');
  await expect(row('station')).toContainText('門口 A');
  await expect(page.getByTestId('watch-sum')).toHaveText('3 台連著');
  await expect(page.getByTestId('watch-missing')).toHaveCount(0);
  await expect(page.getByTestId('watch-panel')).not.toContainText('王小明');
  for (const width of [320, 375]) { await page.setViewportSize({ width, height: 700 }); await expectMobileLayoutOk(page); }

  await stage.close();
  await expect(async () => { await again(); await expect(row('stage')).toHaveAttribute('data-state', 'closed', { timeout: 1_000 }); }).toPass({ timeout: 20_000 });
  await expect(page.getByTestId('watch-missing')).toHaveText('沒有舞台連著，請現場開啟。');
  await other.close();
});
