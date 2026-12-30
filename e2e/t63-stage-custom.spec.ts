import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { fakeAdmin, serveAdmin } from './fake-admin';
import { expectMobileLayoutOk, openAdmin } from './helpers';

// 大螢幕外觀自訂（AC-CUS）：後台改標題文字，預覽馬上跟著變。伺服器是假的。設 SHOTS=資料夾 會存截圖。

const SHOTS = process.env.SHOTS;
let admin: { server: ViteDevServer; base: string };
test.beforeAll(async () => { admin = await serveAdmin(); if (SHOTS) mkdirSync(SHOTS, { recursive: true }); });
test.afterAll(async () => { await admin?.server.close(); });
const shot = async (page: Page, name: string) => { if (SHOTS) { await page.waitForTimeout(300); await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }); } };

async function open(page: Page): Promise<unknown[]> {
  const sent: unknown[] = [];
  page.on('request', (r) => { if (r.method() === 'PUT' && r.url().endsWith('/look')) sent.push(r.postDataJSON()); });
  await fakeAdmin(page);
  await page.goto(`${admin.base}/app/`);
  await page.getByRole('button', { name: '管理' }).click();
  await expect(page.getByTestId('overview')).toHaveAttribute('data-ready', 'yes');
  await openAdmin(page, 'look');
  await page.getByTestId('look-texts').click();
  return sent;
}

test('改六處文字：改哪一處預覽就放哪個畫面，還沒存也看得到；存的是整份；改回預設', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const sent = await open(page);
  const stage = page.getByTestId('preview-stage');
  const field = (k: string) => page.getByTestId(`text-${k}`);
  await expect(page.getByTestId('texts-save')).toBeDisabled();
  for (const [k, text, view] of [['title', '沃克思之夜', 'standby'], ['sub', '六點半開席', 'standby'], ['welcome', '歡迎回家', 'welcome'], ['rules', '今晚怎麼抽', 'rules'], ['winners', '今晚的幸運兒', 'winners'], ['cheer', '{人數} 位幸運兒上台！', 'draw']] as const) {
    await field(k).fill(text);
    await expect(stage).toHaveAttribute('data-view', view);
    await expect(stage).toContainText(k === 'cheer' ? '1 位幸運兒上台！' : text);
    await shot(page, `t63-text-${k}-1280`);
  }
  // 太長：說清楚、不能存，預覽不會被撐破
  await field('welcome').fill('字'.repeat(17));
  await expect(page.getByTestId('text-welcome-count')).toHaveClass(/error/);
  await expect(page.getByTestId('texts-save')).toBeDisabled();
  await field('welcome').fill('歡迎回家');
  await page.getByTestId('texts-save').click();
  await expect(page.getByTestId('texts-save')).toBeDisabled();
  expect(sent).toEqual([{ texts: { title: '沃克思之夜', sub: '六點半開席', welcome: '歡迎回家', rules: '今晚怎麼抽', winners: '今晚的幸運兒', cheer: '{人數} 位幸運兒上台！' } }]);
  // 主視覺的大預覽也是新的字
  await page.getByTestId('look-main').click();
  await expect(stage).toContainText('沃克思之夜');
  await page.getByTestId('look-texts').click();
  await page.getByTestId('texts-reset').click();
  await field('title').focus();
  await expect(stage).not.toContainText('沃克思之夜');
  await page.getByTestId('texts-save').click();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).toEqual({ texts: {} });
});

for (const width of [320, 375]) test(`手機寬 ${width}：六格都改得到，沒有東西超出去`, async ({ page }) => {
  await page.setViewportSize({ width, height: 740 });
  await open(page);
  await page.getByTestId('text-title').fill('感謝每一位夥伴把今年最難的事都做完了今晚請放心吃喝玩樂抽大獎明年我們再一起出發喔');
  await page.getByTestId('text-cheer').fill('恭喜 {人數} 位幸運夥伴請上台領獎');
  await expectMobileLayoutOk(page);
  // 分頁的字不能被擠成直排
  for (const h of await page.locator('[data-testid="look-editor"] > .seg button').evaluateAll((els) => els.map((e) => { const r = document.createRange(); r.selectNodeContents(e); return r.getClientRects().length; }))) expect(h).toBe(1);
  await page.getByTestId('texts-save').scrollIntoViewIfNeeded();
  await expect(page.getByTestId('texts-save')).toBeInViewport();
  await shot(page, `t63-text-${width}`);
});
