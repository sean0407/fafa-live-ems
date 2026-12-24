import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { sessionKey } from '@fafa/ui/auth-client';

// 不經過程式、直接由靜態檔服務給的檔案（速度）：哪些能這樣給、標頭齊不齊。

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
const config = read('../wrangler.jsonc');
const rules = JSON.parse(/"run_worker_first": (\[[^\]]*\])/.exec(config)![1]!) as string[];
const direct = rules.filter((r) => r.startsWith('!')).map((r) => r.slice(1));
const headers = new Map(read('../public/_headers').split(/\n(?=\/)/).slice(1).map((b) => {
  const [path, ...lines] = b.split('\n').filter((l) => l && !l.startsWith('#'));
  return [path!, lines.map((l) => l.trim())];
}));

describe('靜態檔', () => {
  it('網頁本身都要經過程式（安全標頭在那裡加）：只有程式檔、字型、圖片的資料夾可以直接給', () => {
    expect(rules).toContain('/*');
    for (const p of direct) expect(p).toMatch(/^\/(?:(?:app|live|a|play)\/assets|fonts|site)\/\*$/);
  });
  it('直接給的資料夾都有自己的標頭，沒有多也沒有少', () => {
    expect([...headers.keys()].sort()).toEqual([...direct].sort());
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
