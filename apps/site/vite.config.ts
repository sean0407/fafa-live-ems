import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

// 官網的互動（網頁本身由 apps/api/src/site 輸出）。寫的是 React，打包時換成 Preact，和舞台、後台共用同一份元件但檔案小很多。
// 入口檔名固定（網頁直接寫 /play/site.js；首頁開頭另有 /play/early.js），其他檔案帶內容指紋。
export default defineConfig({
  base: '/play/',
  plugins: [preact()],
  build: {
    // 打包進來的第三方程式各自的授權聲明，跟著檔案一起放上網
    license: { fileName: 'license.md' },
    outDir: '../api/public/play', emptyOutDir: true, target: ['safari15', 'chrome100'], modulePreload: { polyfill: false },
    rollupOptions: {
      input: { site: fileURLToPath(new URL('./src/main.tsx', import.meta.url)), early: fileURLToPath(new URL('./src/early.ts', import.meta.url)) },
      output: { entryFileNames: '[name].js', chunkFileNames: 'assets/[name]-[hash].js', assetFileNames: 'assets/[name]-[hash][extname]' },
    },
  },
});
