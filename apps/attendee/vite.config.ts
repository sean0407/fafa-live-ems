import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

export default defineConfig({
  base: '/a/',
  plugins: [preact()],
  build: {
    // 打包進來的第三方程式各自的授權聲明，跟著檔案一起放上網
    license: { fileName: 'license.md' }, outDir: '../api/public/a', emptyOutDir: true, target: ['safari15', 'chrome100'] },
});
