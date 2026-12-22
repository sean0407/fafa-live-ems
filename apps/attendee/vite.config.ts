import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

export default defineConfig({
  base: '/a/',
  plugins: [preact()],
  build: { outDir: '../api/public/a', emptyOutDir: true, target: ['safari15', 'chrome100'] },
});
