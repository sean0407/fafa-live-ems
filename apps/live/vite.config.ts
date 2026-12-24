import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { shellWorker } from '../../scripts/shell-worker';

export default defineConfig({
  base: '/live/',
  plugins: [react(), shellWorker({ name: 'live', root: __dirname })],
  build: {
    // 打包進來的第三方程式各自的授權聲明，跟著檔案一起放上網
    license: { fileName: 'license.md' }, outDir: '../api/public/live', emptyOutDir: true },
});
