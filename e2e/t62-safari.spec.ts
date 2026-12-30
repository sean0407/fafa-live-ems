import { expect, test } from '@playwright/test';
import { fakeAdmin, serveAdmin } from './fake-admin';
import { expectMobileLayoutOk } from './helpers';

// iPhone 只有 Safari 的引擎（WebKit）；其他檢查都用 Chrome，這裡補看兩邊算法不同的地方。
test.use({ browserName: 'webkit', channel: '', launchOptions: {} });

for (const width of [320, 375]) {
  test(`Safari（${width} 寬）：「?」在圓圈正中間；日期欄和其他欄位一樣寬、一樣高 @layout`, async ({ browser }) => {
    const admin = await serveAdmin();
    const context = await browser.newContext({ viewport: { width, height: 812 }, locale: 'zh-TW', timezoneId: 'Asia/Taipei' });
    try {
      const page = await context.newPage();
      await fakeAdmin(page, { people: 30, prizes: 3 });
      await page.goto(`${admin.base}/app/`);
      await expect(page.getByRole('button', { name: '管理' }).first()).toBeVisible();
      const marks = page.locator('.help-btn');
      expect(await marks.count()).toBeGreaterThan(1);
      for (const mark of await marks.all()) {
        await mark.scrollIntoViewIfNeeded();
        const b = (await mark.boundingBox())!;
        // 按鈕正中央 26px 見方：圓圈（18px）與「?」都要在裡面，左右、上下對稱
        const clip = { x: b.x + b.width / 2 - 13, y: b.y + b.height / 2 - 13, width: 26, height: 26 };
        const png = (await page.screenshot({ clip })).toString('base64');
        const ink = await page.evaluate(async (data) => {
          const img = new Image(); img.src = `data:image/png;base64,${data}`; await img.decode();
          const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
          const g = c.getContext('2d')!; g.drawImage(img, 0, 0);
          const p = g.getImageData(0, 0, c.width, c.height).data; const xs: number[] = [], ys: number[] = [];
          for (let i = 0; i < p.length; i += 4) if (Math.abs(p[i]! - p[0]!) + Math.abs(p[i + 1]! - p[1]!) + Math.abs(p[i + 2]! - p[2]!) > 150) { xs.push((i / 4) % c.width); ys.push(Math.floor(i / 4 / c.width)); }
          return { left: Math.min(...xs), right: c.width - 1 - Math.max(...xs), top: Math.min(...ys), bottom: c.height - 1 - Math.max(...ys) };
        }, png);
        for (const [side, gap] of Object.entries(ink)) { expect(gap, side).toBeGreaterThanOrEqual(3); expect(gap, side).toBeLessThanOrEqual(6); }
      }
      const name = (await page.getByLabel('活動名稱').first().boundingBox())!, date = page.getByLabel('活動日期').first(), at = (await date.boundingBox())!;
      expect([at.x, at.width, at.height]).toEqual([name.x, name.width, name.height]);
      // iPhone 的日期欄有自己的外觀，不照寬度走；桌機版的 Safari 引擎量不出來，所以直接看有沒有拿掉
      expect(await date.evaluate((el) => getComputedStyle(el).appearance)).toBe('none');
      await expectMobileLayoutOk(page);
    } finally { await context.close(); await admin.server.close(); }
  });
}
