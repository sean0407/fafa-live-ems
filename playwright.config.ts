import { defineConfig } from '@playwright/test';

// 雲端主機（Linux）沒有設語系時，Chrome 下載的中文檔名會變成 download：補上 UTF-8 語系。Mac 不用。
const env = process.platform === 'linux' && !/utf-?8/i.test(process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || '')
  ? { ...process.env, LC_ALL: 'C.UTF-8' } as Record<string, string>
  : undefined;

// 用本機已安裝的 Chrome，不另外下載瀏覽器。
export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  // 畫面上等某個狀態出現最多等 15 秒（預設 5 秒）：開發伺服器剛起來的第一次連線、機器忙的時候會超過 5 秒。只放寬等待時間，檢查的內容不變
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  use: {
    baseURL: 'http://127.0.0.1:8787',
    channel: 'chrome',
    headless: true,
    locale: 'zh-TW',
    timezoneId: 'Asia/Taipei',
    // 立體場景關掉：這些檢查量的是平面版（電腦演不動時的樣子），也省下沒有顯示卡的主機用軟體算 3D 的時間。
    // 量立體場景的檔案自己打開（e2e/scene-on.ts）
    launchOptions: { env, args: ['--disable-3d-apis'] },
  },
  webServer: {
    command: 'npm run dev',
    url: 'http://127.0.0.1:8787/api/health',
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
