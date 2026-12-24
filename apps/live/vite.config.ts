import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const OUT = resolve(__dirname, '../api/public/live');

/** 建置完成後產生 /live/sw.js：把這一版所有檔案的清單與版本（內容的指紋）填進 sw.template.js。 */
function offlineWorker(): Plugin {
  return {
    name: 'fafa-offline-worker',
    apply: 'build',
    closeBundle() {
      const walk = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
        const p = join(dir, f);
        return statSync(p).isDirectory() ? walk(p) : [p];
      });
      const files = walk(OUT).map((p) => relative(OUT, p).split('\\').join('/')).filter((f) => f !== 'sw.js' && !f.endsWith('.map')).sort();
      const hash = createHash('sha256');
      for (const f of files) hash.update(f).update('\0').update(readFileSync(join(OUT, f))).update('\0');
      const template = readFileSync(resolve(__dirname, 'sw.template.js'), 'utf8');
      hash.update(template);
      // 頁面本身用資料夾網址（/live/）：/live/index.html 會被靜態檔服務轉址
      const urls = files.map((f) => (f === 'index.html' ? '/live/' : `/live/${f}`));
      const out = template.replaceAll('__VERSION__', hash.digest('hex').slice(0, 16)).replace('__FILES__', JSON.stringify(urls));
      writeFileSync(join(OUT, 'sw.js'), out);
    },
  };
}

export default defineConfig({
  base: '/live/',
  plugins: [react(), offlineWorker()],
  build: {
    // 打包進來的第三方程式各自的授權聲明，跟著檔案一起放上網
    license: { fileName: 'license.md' }, outDir: '../api/public/live', emptyOutDir: true },
});
