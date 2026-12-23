import { expect, test, type Page } from '@playwright/test';
import { addAttendee, createEvent, dbAdmin, loginAndCreateOrg, takeControl, openAdmin } from './helpers';

// T11c：舞台的「抽獎規則」「得獎者總覽」畫面（AC-DRW-13）；後台改規則文字。
const shot = async (page: Page, name: string) => { if (process.env.FAFA_SHOT) await page.screenshot({ path: `${process.env.FAFA_SHOT}/${name}.png` }); };

test('後台看自動產生的規則、改成自己寫；控台切到「抽獎規則」「得獎者總覽」，舞台照著顯示', async ({ browser }) => {
  const organizer = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await organizer.newPage();
  const eventName = `規則與總覽 ${Date.now()}`;
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  await addAttendee(page, { name: '王小明', employeeNo: 'E00123' });
  await addAttendee(page, { name: '林美君', employeeNo: 'E00456' });
  const eventId = (await dbAdmin('select id from events where name = $1', [eventName]))[0]!.id as string;

  const panel = page.getByTestId('prizes-panel');
  await openAdmin(page, 'prizes');
  await panel.getByRole('button', { name: '新增獎項' }).click();
  await panel.getByLabel('獎項名稱').fill('頭獎');
  await panel.getByLabel('數量').fill('2');
  await panel.getByLabel('每次抽幾位').fill('2');
  await panel.getByLabel('要已報到（人在現場）才能抽').uncheck();
  await panel.getByRole('button', { name: '新增這個獎項' }).click();
  await expect(panel.getByTestId('prize-row')).toHaveCount(1);

  // 規則：預設依獎項自動產生；按「依目前的獎項更新」拿到剛加的獎項
  const rules = page.getByTestId('rules-editor');
  await rules.getByRole('button', { name: '依目前的獎項更新' }).click();
  await expect(rules.getByTestId('rules-preview')).toContainText('不在現場也可能中獎。');
  await expect(rules.getByTestId('rules-preview')).toContainText('每人最多中一個獎。');
  // 改成自己寫：從自動產生的開始改
  await rules.getByTestId('rules-mode-custom').check();
  await expect(rules.getByTestId('rules-text')).toHaveValue(/不在現場也可能中獎。/);
  await rules.getByTestId('rules-text').fill('得獎者請到服務台領獎\n\n  每人限領一次  ');
  await expect(rules.getByTestId('rules-count')).toHaveText('2／8 行・16／300 字');
  await rules.getByTestId('rules-save').click();
  await expect(rules.getByRole('status')).toHaveCount(0);
  expect((await dbAdmin("select settings->>'draw_rules' as r from events where id = $1", [eventId]))[0]!.r).toBe('得獎者請到服務台領獎\n每人限領一次');
  await shot(page, 't11c-admin-rules');

  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  const [consolePage] = await Promise.all([organizer.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  // 開發伺服器剛啟動時，第一次連房間要冷啟動
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線', { timeout: 15_000 });
  await takeControl(consolePage);
  const [stagePage] = await Promise.all([organizer.waitForEvent('page'), consolePage.getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true', { timeout: 15_000 });

  // 抽獎規則：舞台顯示自己寫的那兩條
  await consolePage.getByRole('button', { name: '抽獎規則', exact: true }).click();
  await expect(consolePage.getByTestId('console-scene')).toHaveText('抽獎規則');
  await expect(stagePage.getByTestId('rules-list').locator('li')).toHaveText(['得獎者請到服務台領獎', '每人限領一次']);
  await shot(stagePage, 't11c-stage-rules');

  // 得獎者總覽：還沒揭曉時是空的
  await consolePage.getByRole('button', { name: '得獎者總覽', exact: true }).click();
  await expect(stagePage.getByTestId('winners-empty')).toBeVisible();

  // 音效（AC-LIV-05）：瀏覽器要點一下才讓網頁出聲；滑鼠一動出現開關與音量
  const sound = stagePage.getByTestId('stage-sound');
  if ((await sound.getAttribute('data-ready')) !== 'true') {
    await shot(stagePage, 't11d-stage-sound-unlock');
    await stagePage.getByTestId('stage-sound-unlock').click();
  }
  await expect(sound).toHaveAttribute('data-ready', 'true');
  await expect(stagePage.getByTestId('stage-sound-unlock')).toHaveCount(0);
  await stagePage.mouse.move(400, 300);
  await stagePage.mouse.move(420, 320);
  await expect(stagePage.getByTestId('stage-sound-panel')).toHaveAttribute('data-shown', 'true');
  await expect(stagePage.getByTestId('stage-sound-toggle')).toHaveText('音效：開');
  await expect(stagePage.getByTestId('stage-sound-panel')).toHaveCSS('opacity', '1');
  await shot(stagePage, 't11d-stage-sound-panel');

  // 抽完揭曉，再切回總覽：列出兩位
  const draw = consolePage.getByTestId('draw-panel');
  await draw.getByTestId('draw-prizes').getByRole('button', { name: /頭獎/ }).click();
  await draw.getByRole('button', { name: '開始抽獎' }).click();
  await draw.getByRole('button', { name: '確定開始' }).click();
  await draw.getByRole('button', { name: '揭曉' }).click();
  await expect(stagePage.getByTestId('stage-draw')).toHaveAttribute('data-settled', 'true');
  // 滾動時喀喀響、揭曉時響揭曉
  await expect(sound).toHaveAttribute('data-last', 'reveal');
  expect(Number(await sound.getAttribute('data-count'))).toBeGreaterThan(1);
  // 關掉音效後不再出聲（重新整理也記得）
  await stagePage.mouse.move(430, 330);
  await stagePage.getByTestId('stage-sound-toggle').click();
  await expect(stagePage.getByTestId('stage-sound-toggle')).toHaveText('音效：關');
  await expect(sound).toHaveAttribute('data-on', 'false');
  await consolePage.getByRole('button', { name: '得獎者總覽', exact: true }).click();
  await expect(stagePage.getByTestId('winners-prize')).toHaveText('頭獎');
  await expect(stagePage.getByTestId('board-winner')).toHaveCount(2);
  expect((await stagePage.getByTestId('board-winner').locator(':scope > span').allTextContents()).sort()).toEqual(['林美君', '王小明']);
  await shot(stagePage, 't11c-stage-winners');
  await organizer.close();
});
