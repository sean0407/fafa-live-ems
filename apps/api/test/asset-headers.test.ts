import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { sessionKey } from '@fafa/ui/auth-client';

// 不經過程式、直接由靜態檔服務給的檔案（速度）：哪些能這樣給、標頭齊不齊。

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
const config = read('../wrangler.jsonc');
const rules = JSON.parse(/"run_worker_first": (\[[^\]]*\])/.exec(config)![1]!) as string[];
const headers = new Map(read('../public/_headers').split(/\n(?=\/)/).slice(1).map((b) => {
  const [path, ...lines] = b.split('\n').filter((l) => l && !l.startsWith('#'));
  return [path!, lines.map((l) => l.trim())];
}));

describe('靜態檔', () => {
  it('網頁與離線外殼一定經過程式（安全標頭在那裡加）；沒有用排除的寫法（404 會被留一年）', () => {
    for (const app of ['app', 'live', 'a']) for (const p of ['', '/', '/index', '/index.html']) expect(rules).toContain(`/${app}${p}`);
    for (const p of ['/api/*', '/app/sw.js', '/live/sw.js']) expect(rules).toContain(p);
    expect(rules.filter((r) => r.startsWith('!'))).toEqual([]);
  });
  it('留在瀏覽器的只有程式檔、字型、圖片的資料夾', () => {
    expect([...headers.keys()].sort()).toEqual(['/a/assets/*', '/app/assets/*', '/fonts/*', '/live/assets/*', '/play/assets/*', '/site/*']);
    for (const [path, lines] of headers) {
      expect(lines, path).toContain('X-Content-Type-Options: nosniff');
      expect(lines, path).toContain(path.includes('/assets/') ? 'Cache-Control: public, max-age=31536000, immutable' : 'Cache-Control: public, max-age=604800');
    }
  });
  it('程式在資料庫旁邊跑', () => expect(config).toContain('"placement": { "region": "aws:ap-northeast-1" }'));
});

it('登入資料放在瀏覽器的同一格：換了名字，已經登入的人全部會被登出', () => {
  expect(sessionKey('https://abcdefgh.supabase.co')).toBe('sb-abcdefgh-auth-token');
  expect(sessionKey('http://127.0.0.1:54321')).toBe('sb-127-auth-token');
});
