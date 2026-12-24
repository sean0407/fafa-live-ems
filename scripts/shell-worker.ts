import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type { Plugin } from 'vite';

/**
 * 建置完成後產生 /<name>/sw.js：把這一版的檔案清單與版本（內容的指紋）填進該 App 的 sw.template.js。
 * skip：不必先存好的檔案（很大、不一定用得到，用到再下載）。版本仍然看全部的檔案。
 */
export function shellWorker({ name, root, skip }: { name: string; root: string; skip?: RegExp }): Plugin {
  const out = resolve(root, `../api/public/${name}`);
  return {
    name: 'fafa-shell-worker',
    apply: 'build',
    closeBundle() {
      const walk = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
        const p = join(dir, f);
        return statSync(p).isDirectory() ? walk(p) : [p];
      });
      const files = walk(out).map((p) => relative(out, p).split('\\').join('/')).filter((f) => f !== 'sw.js' && !f.endsWith('.map')).sort();
      const hash = createHash('sha256');
      for (const f of files) hash.update(f).update('\0').update(readFileSync(join(out, f))).update('\0');
      const template = readFileSync(resolve(root, 'sw.template.js'), 'utf8');
      hash.update(template);
      // 頁面本身用資料夾網址（/live/）：/live/index.html 會被靜態檔服務轉址
      const urls = files.filter((f) => !skip?.test(f)).map((f) => (f === 'index.html' ? `/${name}/` : `/${name}/${f}`));
      writeFileSync(join(out, 'sw.js'), template.replaceAll('__VERSION__', hash.digest('hex').slice(0, 16)).replace('__FILES__', JSON.stringify(urls)));
    },
  };
}
