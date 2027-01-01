import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { addAttendee, createEvent, expectMobileLayoutOk, loginAndCreateOrg, openStationOffline, openTab, openDesk, takeControl, worstTextContrast, openAdmin } from './helpers';

// T02d：控台與報到站整頁跟著活動的主題（design/theme-spec.md 第 1 節）。
// 設 SHOTS=資料夾 會把截圖存下來（控台 1280 與 375、報到站 320 與 375），存完要逐張看過。

const THEMES = ['newspaper', 'broadcast', 'ticket', 'roundtable', 'blank'] as const;
type Theme = (typeof THEMES)[number];
/** 畫面上標的主題：空白借用 LED 牆的排版（data-theme 是 broadcast，另外標 data-blank） */
const mark = (t: Theme): string => (t === 'blank' ? 'broadcast' : t);
const LABEL: Record<Theme, string> = { roundtable: '宴會廳', newspaper: '號外', broadcast: 'LED 牆', ticket: '摸彩箱', blank: '空白' };
/** 控台與報到站（tool）的底色 */
const BG: Record<Theme, string> = { roundtable: 'rgb(253, 238, 241)', newspaper: 'rgb(242, 237, 225)', broadcast: 'rgb(13, 15, 19)', ticket: 'rgb(243, 236, 217)', blank: 'rgb(16, 29, 61)' };

/** 一頁一頁往下捲著拍（整頁截圖在縮窄視窗後會重複拼接頂端，看不出真正的版面）。 */
async function shot(page: Page, name: string) {
  if (!process.env.SHOTS) return;
  mkdirSync(process.env.SHOTS, { recursive: true });
  const { total, view } = await page.evaluate(() => ({ total: document.documentElement.scrollHeight, view: innerHeight }));
  for (let i = 0, y = 0; y < total && i < 6; i++, y += view) {
    await page.evaluate((top) => scrollTo(0, top), y);
    writeFileSync(`${process.env.SHOTS}/${name}-${i + 1}.png`, await page.screenshot());
  }
  await page.evaluate(() => scrollTo(0, 0));
}
async function saveTheme(page: Page, theme: Theme) {
  await openAdmin(page, 'look');
  await page.getByTestId('theme-picker').getByRole('radio', { name: LABEL[theme] }).check();
  const save = page.getByRole('button', { name: '儲存主題' });
  if (await save.isEnabled()) await save.click();
  await expect(page.getByTestId('theme-unsaved')).toHaveCount(0);
  await expect(save).toBeDisabled();
}
async function createLink(page: Page, label: string): Promise<{ url: string; pin: string }> {
  await openAdmin(page, 'live');
  await page.getByLabel('站別名稱').fill(label);
  await page.getByRole('button', { name: '建立連結' }).click();
  await expect(page.getByTestId('new-link')).toContainText(label);
  return { url: await page.getByTestId('new-link-url').inputValue(), pin: (await page.getByTestId('new-link-pin').textContent())! };
}

test('控台與報到站跟著活動主題：底色、選中項目、字都看得清楚；報到結果卡先蓋在相機上；離線備援收在狀態鈕', async ({ page, browser }) => {
  test.setTimeout(240_000);
  await loginAndCreateOrg(page);
  await createEvent(page, '工具主題測試尾牙暨年度表揚大會（名稱很長很長很長）');
  await addAttendee(page, { name: '歐陽春花', table: '第 12 桌' });
  await openAdmin(page, 'roster');
  const personal = (await page.getByTestId('personal-link').first().getAttribute('href'))!;
  const { url, pin } = await createLink(page, '一樓大廳東側入口靠近電梯旁的長桌');

  const ctx = page.context();
  const [consolePage] = await Promise.all([ctx.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);

  const phone = await browser.newContext({ viewport: { width: 375, height: 720 }, isMobile: true });
  const station = await phone.newPage();
  await station.goto(url);
  await station.getByLabel('這台裝置的名稱').fill('手機 A');
  await station.getByLabel('PIN（6 位數字）').fill(pin);
  await station.getByRole('button', { name: '進入報到站' }).click();
  await expect(station.getByTestId('station-header')).toBeVisible();

  for (const theme of THEMES) {
    await saveTheme(page, theme);

    // 控台：整頁換底色，標上主題；選中的舞台場景用主要按鈕的顏色；字的對比都在 4.5 以上
    await consolePage.setViewportSize({ width: 1280, height: 900 });
    await consolePage.reload();
    await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
    await openDesk(consolePage);
    const html = consolePage.locator('html');
    await expect(html).toHaveAttribute('data-theme', mark(theme));
    await expect(html).toHaveAttribute('data-mode', 'tool');
    await expect(consolePage.locator('body')).toHaveCSS('background-color', BG[theme]);
    await consolePage.getByRole('button', { name: '待機' }).click();
    const pressed = consolePage.locator('.air-quick button[aria-pressed="true"]');
    await expect(pressed).toHaveText('待機');
    const nowBg = await consolePage.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--primary').trim());
    await expect(pressed).toHaveCSS('background-color',
      `rgb(${parseInt(nowBg.slice(1, 3), 16)}, ${parseInt(nowBg.slice(3, 5), 16)}, ${parseInt(nowBg.slice(5, 7), 16)})`);
    // 控台會自己更新離線資料，這時按鈕短暫停用、字淡掉（「更新中…」），算不出對比：等更新完再量，標準不變
    for (const tab of ['draw', 'quiz', 'gear', 'checkin'] as const) {
      await openTab(consolePage, tab);
      await expect(async () => {
        const worstConsole = await worstTextContrast(consolePage.locator('main'), '.stage-live .stage-panel:is(.standby, .welcome) .stage-title, .stage-live .welcome-count strong');
        expect(worstConsole.ratio, `控台 ${theme} ${tab}：${JSON.stringify(worstConsole)}`).toBeGreaterThanOrEqual(4.5);
      }).toPass({ timeout: 15_000 });
    }
    await shot(consolePage, `d-console-${theme}-1280`);
    await consolePage.setViewportSize({ width: 375, height: 800 });
    await expectMobileLayoutOk(consolePage);
    await shot(consolePage, `d-console-${theme}-375`);

    // 報到站：同一個主題；記在這台（下次登入畫面也用它）
    await station.reload();
    await expect(station.getByTestId('station-header')).toBeVisible();
    await expect(station.locator('html')).toHaveAttribute('data-theme', mark(theme));
    await expect(station.locator('body')).toHaveCSS('background-color', BG[theme]);
    expect(JSON.parse((await station.evaluate((k) => localStorage.getItem(k), `fafa.station.look.${url.split('/station/')[1]!.split('#')[0]}`))!)).toMatchObject({ theme });
    // 離線備援平常收起來，點狀態鈕才展開
    await expect(station.getByTestId('station-offline')).toBeHidden();
    await openStationOffline(station);
    await expect(station.getByTestId('station-download')).toBeVisible();
    await station.getByTestId('station-offline-toggle').click();
    await expect(station.getByTestId('station-offline')).toBeHidden();
    // 相機區固定黑底（半透明黑字幕疊在影片上），不跟主題走，所以量其他區塊
    // 「報到」按鈕在沒輸入時是停用（淡掉）的，先輸入讓它可以按再量
    await station.getByLabel('用掃碼槍，或貼上個人連結').fill('ABC');
    for (const part of ['station-header', 'station-tabs', 'station-manual', 'station-foot']) {
      const worst = await worstTextContrast(station.getByTestId(part));
      expect(worst.ratio, `報到站 ${theme} ${part}：${JSON.stringify(worst)}`).toBeGreaterThanOrEqual(4.5);
    }
    await station.getByLabel('用掃碼槍，或貼上個人連結').fill('');
    for (const width of [320, 375]) {
      await station.setViewportSize({ width, height: 720 });
      await expectMobileLayoutOk(station);
      await shot(station, `d-station-${theme}-${width}`);
    }
  }

  // 掃描結果（這場還沒開放報到，出現的是「還沒開放」卡）：先蓋在相機上（同一格），2 秒後落回相機下面；結果卡固定淺色底，字讀得到
  await station.clock.install();
  await station.getByLabel('用掃碼槍，或貼上個人連結').fill(personal);
  await station.getByRole('button', { name: '報到', exact: true }).click();
  const result = station.getByTestId('result');
  await expect(result).toHaveAttribute('data-kind', 'not_open');
  const stack = station.getByTestId('scan-stack');
  await expect(stack).toHaveAttribute('data-over', '');
  const camera = await station.locator('.scanner').boundingBox();
  const card = await result.boundingBox();
  expect(Math.abs(card!.y - camera!.y)).toBeLessThan(2);
  const worstResult = await worstTextContrast(result);
  expect(worstResult.ratio, JSON.stringify(worstResult)).toBeGreaterThanOrEqual(4.5);
  await shot(station, 'd-station-result-over');
  await station.clock.runFor(2_100);
  await expect(stack).not.toHaveAttribute('data-over', '');
  const below = await result.boundingBox();
  const cam2 = await station.locator('.scanner').boundingBox();
  expect(below!.y).toBeGreaterThanOrEqual(cam2!.y + cam2!.height);
  await expect(result).toHaveAttribute('data-kind', 'not_open');
  await phone.close();
});
