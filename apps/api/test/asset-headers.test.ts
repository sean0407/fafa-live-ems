import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { pageFiles, securityHeaders } from '../src/page-files';
import { sessionKey } from '@fafa/ui/auth-client';

// 不經過程式、直接由靜態檔服務給的檔案與網頁（速度）：哪些能這樣給、標頭齊不齊。

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
const config = read('../wrangler.jsonc');
const files = pageFiles('https://abc.supabase.co/');
const rules = files._headers.split(/\n(?=\/)/).map((b) => {
  const [path, ...lines] = b.trim().split('\n');
  return { path: path!, lines: lines.map((l) => l.trim()) };
});
/** 這個網址會帶到的標頭（符合的規則全部加起來） */
const sent = (url: string) => rules.filter((r) => (r.path.endsWith('*') ? url.startsWith(r.path.slice(0, -1)) : url === r.path)).flatMap((r) => r.lines);

describe('靜態檔', () => {
  it('只有 API 一定先進程式；沒有用排除的寫法（404 會被留一年）', () => {
    expect(JSON.parse(/"run_worker_first": (\[[^\]]*\])/.exec(config)![1]!)).toEqual(['/api/*']);
  });
  it('網頁帶的安全標頭和程式給的一模一樣，另外不給搜尋引擎收錄', () => {
    for (const url of ['/app', '/live', '/a', '/app/', '/app/platform', '/app/sw.js', '/live/console/x', '/a/abcdefgh']) {
      for (const [k, v] of Object.entries(securityHeaders('https://abc.supabase.co'))) expect(sent(url), url).toContain(`${k}: ${v}`);
      expect(sent(url), url).toContain('x-robots-tag: noindex');
      expect(sent(url).join(), url).not.toContain('cache-control');
    }
    expect(files._headers).toContain("connect-src 'self' https://abc.supabase.co;");
  });
  it('留在瀏覽器的只有程式檔、字型、圖片；同一個標頭不會送兩次；每一行都在上限內', () => {
    for (const a of ['app', 'live', 'a', 'play']) expect(sent(`/${a}/assets/x-1.js`)).toContain('cache-control: public, max-age=31536000, immutable');
    expect(sent('/music/x.m4a')).toContain('cache-control: public, max-age=31536000, immutable');
    for (const a of ['fonts', 'site']) expect(sent(`/${a}/x`)).toContain('cache-control: public, max-age=604800');
    for (const url of ['/app/assets/x.js', '/live/assets/x.js', '/a/assets/x.js', '/play/assets/x.js', '/play/site.js', '/fonts/x', '/site/x', '/music/x.m4a']) {
      const names = sent(url).map((l) => l.split(':')[0]);
      expect(new Set(names).size, url).toBe(names.length);
      expect(names, url).toContain('x-content-type-options');
    }
    for (const l of files._headers.split('\n')) expect(l.length).toBeLessThan(2000);
  });
  it('前端會認的每一種網址都有對應的網頁', () => {
    const web = read('../../web/src/main.tsx'), live = read('../../live/src/main.tsx');
    // 前端多認一種網址時，page-files.ts 的 PAGES 也要加（沒加也打得開，只是比較慢）
    expect([...`${web}${live}`.matchAll(/\/\^\\\/(app|live)\\\/([^\/\\]+)/g)].map((m) => `/${m[1]}/${m[2]}`)).toEqual(['/app/cards', '/app/seats', '/app/summary', '/app/platform', '/live/(console|stage)', '/live/station']);
    expect(files._redirects.trim().split('\n')).toEqual(['/app/platform /app/ 200', '/app/cards/* /app/ 200', '/app/seats/* /app/ 200', '/app/summary/* /app/ 200', '/live/console/* /live/ 200', '/live/stage/* /live/ 200', '/live/station/* /live/ 200']);
  });
  it('前台那一份不能設主機位置：網頁和圖片會跟著繞過去', () => expect(config).not.toContain('"placement"'));
});

it('登入資料放在瀏覽器的同一格：換了名字，已經登入的人全部會被登出', () => {
  expect(sessionKey('https://abcdefgh.supabase.co')).toBe('sb-abcdefgh-auth-token');
  expect(sessionKey('http://127.0.0.1:54321')).toBe('sb-127-auth-token');
});
