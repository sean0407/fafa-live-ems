import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { shellWorker } from '../../scripts/shell-worker';

export default defineConfig({
  base: '/app/',
  // 立體場景與 Excel 讀寫很大、不一定用得到：用到再下載
  plugins: [react(), shellWorker({ name: 'app', root: __dirname, skip: /^assets\/(stage-(hall|box|wall)|paper|show|xlsx)-|^license/ })],
  build: {
    // 打包進來的第三方程式各自的授權聲明，跟著檔案一起放上網
    license: { fileName: 'license.md' }, outDir: '../api/public/app', emptyOutDir: true },
});
