import { expect, test, type Page } from '@playwright/test';
import { addAttendee, createEvent, dbAdmin, loginAndCreateOrg, takeControl, openAdmin, OWN_EVENT } from './helpers';

// T11b：後台設定舞台上得獎者的顯示格式（AC-DRW-12）；名單字型檢查。
const shot = async (page: Page, name: string) => { if (process.env.FAFA_SHOT) await page.screenshot({ path: `${process.env.FAFA_SHOT}/${name}.png` }); };
const ODD = '\u{E000}'; // 私人使用區的字：任何字型都沒有，一定顯示不出來

test('後台選「姓名＋員工編號末三碼」並遮名：舞台揭曉時照著顯示，控台一樣是全名；字型檢查列出顯示不出來的字', async ({ browser }) => {
  const organizer = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await organizer.newPage();
  const eventName = `得獎者顯示 ${Date.now()}`;
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  await addAttendee(page, { name: '王小明', employeeNo: 'E00123' });
  await addAttendee(page, { name: `林${ODD}君`, employeeNo: 'E00456' });
  // 真的罕見字：𠮷、龘 一般電腦顯示得出來，不能誤報；U+30000 這一區幾乎沒有字型收錄，要列出來（AC-DRW-12）
  await addAttendee(page, { name: '𠮷田龘', employeeNo: 'E00789' });
  await addAttendee(page, { name: '陳𰀀', employeeNo: 'E00790' });
  const eventId = (await dbAdmin('select id from events where name = $1', [eventName]))[0]!.id as string;
  // 這兩位只給字型檢查用，不參加抽獎
  await dbAdmin("update attendees set lottery_eligible = false where event_id = $1 and employee_no in ('E00789', 'E00790')", [eventId]);

  // 顯示格式：預設姓名＋部門；改成姓名＋末三碼、遮名，範例跟著變
  const card = page.getByTestId('winner-display');
  const sample = page.getByTestId('preview-stage').locator('.draw-grid');
  await openAdmin(page, 'winner');
  await expect(card.getByTestId('winner-show')).toHaveValue('name_dept');
  await expect(sample).toHaveText(/^歐陽志強\s*業務部$/);
  await card.getByTestId('winner-show').selectOption('name_no');
  await card.getByTestId('winner-mask').check();
  await expect(sample).toHaveText(/^歐○○強\s*123$/);
  await expect(card.getByRole('status')).toHaveText('還沒儲存。');
  await card.getByRole('button', { name: '儲存' }).click();
  await expect(card.getByRole('status')).toHaveCount(0);
  expect((await dbAdmin("select settings->'winner' as w from events where id = $1", [eventId]))[0]!.w).toEqual({ show: 'name_no', mask: true });
  // 重新整理後還在
  await page.goto('/app/');
  await page.getByRole('button', { name: OWN_EVENT }).click();
  await openAdmin(page, 'winner');
  await expect(page.getByTestId('winner-show')).toHaveValue('name_no');
  await expect(page.getByTestId('winner-mask')).toBeChecked();

  // 字型檢查：私人使用區的字列為顯示不出來；一般的字不列
  const check = page.getByTestId('font-check');
  await check.getByTestId('font-check-run').click();
  await expect(check.getByTestId('font-check-missing')).toContainText(`${ODD}（U+E000）`);
  await expect(check.getByTestId('font-check-missing')).toContainText('（U+30000）');
  for (const ok of ['𠮷', '龘']) await expect(check.getByTestId('font-check-missing'), ok).not.toContainText(ok);
  await expect(check.getByTestId('font-check-result')).not.toContainText('王');
  await shot(page, 't11b-admin-font-check');

  // 抽獎：兩個名額一次抽完
  const panel = page.getByTestId('prizes-panel');
  await openAdmin(page, 'prizes');
  await panel.getByRole('button', { name: '新增獎項' }).click();
  await panel.getByLabel('獎項名稱').fill('頭獎');
  await panel.getByLabel('數量').fill('2');
  await panel.getByLabel('每次抽幾位').fill('2');
  await panel.getByLabel('要已報到（人在現場）才能抽').uncheck();
  await panel.getByRole('button', { name: '新增這個獎項' }).click();
  await expect(panel.getByTestId('prize-row')).toHaveCount(1);
  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();

  const [consolePage] = await Promise.all([organizer.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const [stagePage] = await Promise.all([organizer.waitForEvent('page'), consolePage.getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');
  const draw = consolePage.getByTestId('draw-panel');
  await draw.getByTestId('draw-prizes').getByRole('button', { name: /頭獎/ }).click();
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await draw.getByRole('button', { name: '確定開始' }).click();
  await draw.getByRole('button', { name: '揭曉' }).click();
  await expect(stagePage.getByTestId('stage-draw')).toHaveAttribute('data-settled', 'true');

  // 舞台：遮名、末三碼；控台：全名
  expect((await stagePage.getByTestId('draw-winner').locator('span').allTextContents()).sort()).toEqual(['林○君', '王○明']);
  expect((await stagePage.getByTestId('winner-no').allTextContents()).sort()).toEqual(['123', '456']);
  await expect(stagePage.getByTestId('stage-draw')).not.toContainText('小');
  await expect(consolePage.getByTestId('draw-panel').getByTestId('draw-winners')).toContainText('王小明');
  await expect(consolePage.getByTestId('draw-panel').getByTestId('draw-winners')).toContainText(`林${ODD}君`);
  await shot(stagePage, 't11b-stage-masked');
  await organizer.close();
});
