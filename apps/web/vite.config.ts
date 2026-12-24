import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  base: '/app/',
  plugins: [react()],
  build: {
    // 打包進來的第三方程式各自的授權聲明，跟著檔案一起放上網
    license: { fileName: 'license.md' }, outDir: '../api/public/app', emptyOutDir: true },
});
