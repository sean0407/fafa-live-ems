import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { shellWorker } from '../../scripts/shell-worker';

export default defineConfig({
  base: '/live/',
  // 編輯設定要有網路才能存：用到才下載，不放進離線包（AC-ONE-18）
  plugins: [react(), shellWorker({ name: 'live', root: __dirname, skip: /^assets\/(console-setup|console-prep|RosterImport|IntroForm|QuestionForm|TaskList|supabase|xlsx)-/ })],
  build: {
    // 打包進來的第三方程式各自的授權聲明，跟著檔案一起放上網
    license: { fileName: 'license.md' }, outDir: '../api/public/live', emptyOutDir: true },
});
