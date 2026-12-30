import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ADDON_SCOPE, ADDONS, EARLY_BIRD_END, GROUP_MIN, isListed, ntd, scorePoints, TIERS, type TierKey } from '@fafa/core';
import { RUN_SHEET, runTime, stationsFor } from '@fafa/core/planner';
import { app } from '../src/app.js';
import type { Env } from '../src/env.js';
import { contactPage } from '../src/site/contact-page.js';
import { ARTICLES, articlePage } from '../src/site/articles.js';
import { SITE_FONT_CHARS } from '../src/site/font-chars.js';
import { GUIDE_BUTTONS, guidePage } from '../src/site/guide.js';
import { homePage } from '../src/site/home.js';
import { OFFLINE_SCOPE } from '@fafa/core/offline-scope';
import { DEFAULT_SITE_STYLE, SHOUTS, SITE_STYLES, sceneText } from '@fafa/core/site-style';
import { siteCache, type SiteState } from '../src/site/cache.js';
import { articleData, GUIDE_LINKS, homeData, indexable, robotsTxt, siteAt, SITE_PATHS, sitemapXml, TRAINING_BOTS } from '../src/site/seo.js';
import { SHARE, SHOTS } from '../src/site/shots.js';
import { notFoundPage } from '../src/site/layout.js';
import { BACKUP_DAYS, dataProcessingPage, privacyPage, termsPage } from '../src/site/legal.js';

// T20（AC-PLT-10、AC-PLT-14）：官網與法務頁是伺服器輸出的完整 HTML。不需要資料庫。

const root = new URL('../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const home = async (open: TierKey[] = [], now = EARLY_BIRD_END - 1) => String(await homePage({ open: new Set(open), now }));
const text = (page: string) => page.replace(/<style>[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ');
const articles = async (site?: Parameters<typeof articlePage>[1]) => Object.fromEntries(await Promise.all(ARTICLES.map(async (a) => [a.path, String(await articlePage(a, site))] as const)));
const all = async (): Promise<Record<string, string>> => ({
  '/': await home(['t100']),
  '/guide': String(await guidePage()),
  ...await articles(),
  '/contact': String(await contactPage()),
  '/terms': String(await termsPage()),
  '/privacy': String(await privacyPage()),
  '/data-processing': String(await dataProcessingPage()),
});

describe('官網（T20）', () => {
  it('每一頁不載程式也讀得到全部內容、有標題與說明、還是草稿時不給搜尋引擎收錄，頁尾連得到三份法務頁', async () => {
    for (const [path, page] of Object.entries(await all())) {
      expect(page, path).toMatch(/^<!doctype html>/);
      // 只有首頁和指南多一支自己的程式（把示範換成能操作的），首頁開頭再多一小支（先決定首屏高度）；沒有寫在網頁裡的程式碼
      const play = path === '/' || path.startsWith('/guides/');
      expect(page.match(/<script[\s\S]*?<\/script>/g) ?? [], path).toEqual([...(path === '/' ? ['<script src="/play/early.js"></script>'] : []), ...(play ? ['<script type="module" src="/play/site.js"></script>'] : [])]);
      expect(page.match(/<script/gi) ?? [], path).toHaveLength(path === '/' ? 2 : play ? 1 : 0);
      expect(page, path).not.toMatch(/\son[a-z]+=|javascript:/i);
      expect(page, path).toMatch(/<title>[^<]{5,}<\/title>/);
      expect(page, path).toMatch(/<meta name="description" content="[^"]{10,}">/);
      expect(page, path).toContain('<meta name="robots" content="noindex">');
      expect(page.match(/<h1[ >]/g), path).toHaveLength(1);
      for (const link of ['/terms', '/privacy', '/data-processing']) expect(page, path).toContain(`href="${link}"`);
      // 樣板漏帶值、把物件或陣列直接印出來
      expect(text(page), path).not.toMatch(/undefined|\[object|NaN|&lt;|&quot;/);
    }
  });

  it('首頁每一段示範都先輸出文字或圖片，程式載不到時不會空白', async () => {
    const page = await home();
    // 只取那一個區塊自己的內容（數巢狀的 div 找到結尾），後面區塊的字不算
    const inside = (name: string) => {
      const start = page.indexOf('>', page.indexOf(`data-play="${name}"`)) + 1;
      let depth = 1;
      for (const m of page.slice(start).matchAll(/<(\/?)div\b/g)) { depth += m[1] ? -1 : 1; if (depth === 0) return page.slice(start, start + m.index); }
      throw new Error(`${name} 沒有結尾`);
    };
    const parts = [...page.matchAll(/data-play="(\w+)"/g)].map((m) => m[1]!);
    expect(parts).toEqual(['hero', 'show', 'log', 'look', 'offline', 'price', 'keep']);
    for (const name of parts) expect(text(inside(name)).trim().length + (inside(name).match(/<img [^>]*alt="[^"]{8,}"/g) ?? []).length * 8, name).toBeGreaterThan(8);
    // 斷網時能用和不能用的，純文字版一項都不少
    for (const [what, works] of OFFLINE_SCOPE) expect(page).toContain(`<li data-ok="${works}"><b>${what}</b>`);
  });

  it('價格表和 core 的價格一致；沒開放的級距顯示「請洽詢」，全部沒開放時照實說；超過 300 人只寫客製洽談', async () => {
    const page = await home(['t100', 't500']);
    for (const t of TIERS.filter((x) => !isListed(x))) { expect(page).not.toContain(`data-tier="${t.key}"`); expect(page).not.toContain(ntd(t.price)); }
    expect(page).toMatch(/<tr data-tier="custom"><th scope="row">超過 300 人<\/th><td colspan="2"><a href="\/contact">客製洽談<\/a><\/td>/);
    for (const t of TIERS.filter(isListed)) {
      const row = new RegExp(`<tr data-tier="${t.key}" data-open="(true|false)">([\\s\\S]*?)</tr>`).exec(page)!;
      const open = t.key === 't100';
      expect(row[1]).toBe(String(open));
      expect(row[2]).toContain(t.label);
      expect(row[2]).toContain(ntd(t.price));
      expect(row[2]).toContain(open ? '線上下單' : '請洽詢');
      expect(row[2]).not.toContain(open ? '請洽詢' : '線上下單');
    }
    // 價格還沒定案：起價、價格表、加購、搜尋摘要都標暫定
    expect(page).toMatch(/起，每場，含稅，暫定價格。/);
    expect([...page.matchAll(/<caption>[^<]*含稅，暫定價格<\/caption>/g)]).toHaveLength(2);
    expect(page).toMatch(/<meta name="description" content="[^"]*起，暫定價格，/);
    // 加購對照表：每一格都和 core 一致，價格也是
    const scope = /<table class="scope"[\s\S]*?<\/table>/.exec(page)![0];
    const rows = [...scope.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((m) => [...m[1]!.matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)].map((c) => c[1]!.replace(/<span aria-hidden="true">.*?<\/span>/g, '').replace(/<[^>]+>/g, '')));
    expect(rows).toEqual([
      ['', ...ADDONS.map((a) => a.short)],
      ...ADDON_SCOPE.map((r) => [r.task, ...ADDONS.map((a) => { const v = r.by[a.key]; return v === true ? '有' : v === false ? '沒有' : v; })]),
      ['每場（NT$）', ...ADDONS.map((a) => a.price.toLocaleString('en-US'))],
    ]);
    expect(page).not.toContain('目前還沒有開放線上下單');
    expect(await home(['t500'])).toContain('目前還沒有開放線上下單');
  });

  it('開放的級距和風格：短時間只問一次；問不到或太久沒回應時沿用上次的結果，頁面不會卡住', async () => {
    let t = 0;
    let asked = 0;
    const cache = siteCache({ keepMs: 100, timeoutMs: 30, now: () => t });
    const ok = async () => { asked += 1; return { open: new Set<TierKey>(['t100']), style: 'wall' } satisfies SiteState; };
    const broken = async (): Promise<SiteState> => { asked += 1; throw new Error('db'); };
    const stuck = () => { asked += 1; return new Promise<SiteState>(() => undefined); };
    const seen = async (ask: () => Promise<SiteState>) => { const s = await cache(ask); return [...s.open, s.style]; };
    // 從來沒問到過：當成都沒開放，而且不會馬上又去問
    expect(await seen(broken)).toEqual([DEFAULT_SITE_STYLE]);
    expect(await seen(ok)).toEqual([DEFAULT_SITE_STYLE]);
    expect(asked).toBe(1);
    t = 100;
    expect(await seen(ok)).toEqual(['t100', 'wall']);
    t = 150;
    await cache(ok);
    expect(asked).toBe(2);
    // 之後資料庫出錯、或卡住不回：沿用上次的
    t = 200;
    expect(await seen(broken)).toEqual(['t100', 'wall']);
    t = 300;
    const waiting = seen(stuck);
    // 有人正在問的時候，其他請求馬上拿到上次的結果，不會再去問
    expect(await seen(ok)).toEqual(['t100', 'wall']);
    expect(asked).toBe(4);
    expect(await waiting).toEqual(['t100', 'wall']);
  });

  it('主機剛啟動、還沒問到過：只有前幾個請求同時去問，再多的先用預設，不會全部擠去連資料庫', async () => {
    let asked = 0;
    let answer = (_: SiteState) => {};
    const reply = new Promise<SiteState>((r) => { answer = r; });
    const cache = siteCache({ keepMs: 100, timeoutMs: 1_000, now: () => 0 });
    const all = Array.from({ length: 20 }, () => cache(() => { asked += 1; return reply; }));
    expect(asked).toBe(3);
    answer({ open: new Set<TierKey>(), style: 'wall' });
    expect((await Promise.all(all)).filter((s) => s.style === 'wall')).toHaveLength(3);
  });

  it('用網址預覽風格的頁面，正式開放收錄之後也不給收錄', () => {
    expect([indexable({ index: true }, undefined), indexable({ index: true }, 'wall'), indexable({ index: true }, ''), indexable({ index: false }, undefined)]).toEqual([true, false, false, false]);
  });

  it('三種風格：看得到的字、連結和順序都一樣，只有外觀不同；沒指定就用預設的', async () => {
    const at = (style?: (typeof SITE_STYLES)[number]['key']) => ({ origin: 'https://fafa.example', index: true, ...(style ? { style } : {}) });
    const page = async (style?: (typeof SITE_STYLES)[number]['key']) => String(await homePage({ open: new Set<TierKey>(['t100']), now: EARLY_BIRD_END - 1, site: at(style) }));
    const body = (p: string) => p.slice(p.indexOf('<body')).replace(/<p class="shout"[\s\S]*?<\/p>/, '');
    const plain = await page();
    expect(plain).toContain(`data-style="${DEFAULT_SITE_STYLE}"`);
    const colors = new Set<string>();
    for (const s of SITE_STYLES) {
      const p = await page(s.key);
      expect(p, s.key).toContain(`<html lang="zh-Hant-TW" data-style="${s.key}">`);
      expect(body(p), s.key).toBe(body(plain));
      // 首屏的大字是裝飾，搜尋引擎和報讀軟體看到的標題是同一句
      expect(p).toContain(`<p class="shout" aria-hidden="true">${SHOUTS[s.key].map((x) => `<span>${x}</span>`).join('')}</p>`);
      expect(p.slice(0, p.indexOf('<style>')).replace(/<meta name="theme-color"[^>]*>|<link rel="preload"[^>]*>|data-style="\w+"/g, '')).toBe(plain.slice(0, plain.indexOf('<style>')).replace(/<meta name="theme-color"[^>]*>|<link rel="preload"[^>]*>|data-style="\w+"/g, ''));
      colors.add(/<meta name="theme-color" content="([^"]+)">/.exec(p)![1]!);
      // 其他頁也跟著換
      for (const other of [guidePage(at(s.key)), termsPage(at(s.key)), articlePage(ARTICLES[0]!, at(s.key)), notFoundPage(s.key)]) expect(String(await other)).toContain(`data-style="${s.key}"`);
    }
    expect(colors.size).toBe(SITE_STYLES.length);
  });

  it('早鳥折扣過了期限就不再出現', async () => {
    expect(await home([], EARLY_BIRD_END - 1)).toContain('場次費 8 折');
    expect(await home([], EARLY_BIRD_END)).not.toContain('8 折');
  });

  it('三份法務頁都標草稿；保存期限、備份、離線資料沒有加密都照實寫', async () => {
    const pages = await all();
    for (const path of ['/terms', '/privacy', '/data-processing'] as const) expect(pages[path]).toContain('草稿，待法務確認');
    const privacy = text(pages['/privacy']);
    for (const say of ['90 天', '3 月 31 日', '30 天', `最多還會保留 ${BACKUP_DAYS} 天`, '沒有加密', 'PIN 只擋住畫面', '24 小時', '代客設定']) expect(privacy).toContain(say);
    // 正式環境的機房還沒決定，不能寫成定案
    expect(privacy).toContain('正式環境的位置待確認');
    // 退款與改期（2026-12-22 定案）
    const terms = text(pages['/terms']);
    for (const say of ['已經匯款的全額退還', '不退款，但可以免費改期一次', '還沒開放報到時改', '原本活動日的一年後']) expect(terms).toContain(say);
    // 加購的人力服務（2026-12-24）：條款逐項寫出做什麼、不做什麼
    const item = (name: string) => { const at = pages['/terms']!.indexOf(`<li><strong>${name}：</strong>`); expect(at, name).toBeGreaterThan(0); return pages['/terms']!.slice(at, pages['/terms']!.indexOf('</li>', at)); };
    // 審查回歸：對照表勾了的工作，條款那一項也要寫到（到場控台原本只寫了操作與彩排）
    for (const say of ['匯入名單', '設定獎項與題目', '不含活動當天的支援']) expect(item('代客設定')).toContain(say);
    for (const say of ['不到現場', '彩排一次', '入席前 1 小時', '排除問題', '中獎清冊']) expect(item('當晚遠端顧場')).toContain(say);
    for (const say of ['操作控台', '彩排一次', '入席前 1 小時', '排除問題', '中獎清冊', '交通費另計']) expect(item('到場控台人員')).toContain(say);
    // 審查回歸：遠端接手控台會讓現場那台的斷網備援停用，要先講
    expect(item('當晚遠端顧場')).toContain('斷網備援也會停用');
    for (const say of ['以活動進行 3 小時估算', '下單前先確認檔期', '得獎爭議的決定', '只能以電話協助', '看得到組織裡所有活動']) expect(terms).toContain(say);
    expect(terms).not.toContain('得獎清冊');
    // 快速上手也要寫 PIN 不是加密（AC-OFF-03）
    expect(text(pages['/guide'])).toContain('PIN 只擋住畫面，不是加密');
  });

  it('備份最久留幾天：隱私頁、備份工具、手冊三處一樣', async () => {
    const tool = /export const MAX_AGE_DAYS = (\d+);/.exec(read('scripts/ops/backup.mjs'))?.[1];
    const manual = /\*\*最多留 \d+ 份，最久 (\d+) 天\*\*/.exec(read('docs/runbook/production.md'))?.[1];
    const page = /資料庫的備份最多還會保留 (\d+) 天/.exec(text((await all())['/privacy']))?.[1];
    expect({ page, manual }).toEqual({ page: tool, manual: tool });
    expect(tool).toBe('30');
  });

  it('官網時間軸的天數（core 的 keepDates）和資料庫實際刪除的規則一致', () => {
    const sql = readdirSync(new URL('supabase/migrations/', root)).sort().map((f) => read(`supabase/migrations/${f}`)).join('\n');
    const last = (name: string) => sql.slice(sql.lastIndexOf(`function app.${name}(`)).slice(0, 500);
    expect(last('usable_until')).toMatch(/p_date \+ 8/); // 第 7 天結束＝第 8 天 00:00
    expect(last('purge_due')).toMatch(/\+ 91/); // 第 90 天結束＝第 91 天 00:00
    expect(last('winners_due')).toMatch(/4, 1|04-01/); // 3/31 結束＝4/1 00:00
  });

  it('快速上手寫的按鈕，畫面上真的有（改了按鈕名稱會擋下來）', async () => {
    const guide = String(await guidePage());
    const src = ['apps/web/src', 'apps/live/src']
      .flatMap((d) => readdirSync(new URL(`${d}/`, root)).filter((f) => f.endsWith('.tsx')).map((f) => read(`${d}/${f}`)))
      .join('\n');
    for (const b of GUIDE_BUTTONS) {
      expect(guide, b).toContain(`「${b}」`);
      expect(src, b).toContain(b);
    }
  });

  it('產品畫面：每一張都有檔案、有替代文字、寫好寬高、都捲到附近才載；單張 80 KB、全部 500 KB 以內', async () => {
    const dir = new URL('apps/api/public/site/', root);
    const files = Object.values(SHOTS).flat();
    // 資料夾裡的就是頁面用到的這些，沒有換下來忘了刪的
    expect(readdirSync(dir).sort()).toEqual([...files.map((f) => f.file), SHARE.file, 'icon.svg'].sort());
    let total = 0;
    for (const { file, width, height } of files) {
      const body = readFileSync(new URL(file, dir));
      total += body.length;
      expect(body.length, file).toBeLessThan(80 * 1024);
      // 瀏覽器會留一個星期：內容變了檔名就要變，所以檔名最後是內容的指紋（重跑 scripts/site-shots.mjs 會換）
      expect(file).toMatch(new RegExp(`^[a-z-]+-${width}-${createHash('sha256').update(body).digest('hex').slice(0, 8)}\\.webp$`));
      // 寬高和檔案一致，圖還沒到時留的位置才對、不變形（WebP 帶色彩描述的格式：寬高減一放在第 24、27 個位元組）
      expect(body.toString('latin1', 8, 16), file).toBe('WEBPVP8X');
      expect([body.readUIntLE(24, 3) + 1, body.readUIntLE(27, 3) + 1], file).toEqual([width, height]);
    }
    expect(total).toBeLessThan(500 * 1024);
    const assets = read('design/ASSETS.md');
    for (const name of [...Object.keys(SHOTS), 'share', 'icon.svg']) expect(assets, name).toContain(`\`${name}\``);

    const page = await home(['t100']);
    const imgs = [...page.matchAll(/<img [^>]*>/g)].map(([m]) => m!);
    const used = new Set<string>();
    for (const img of imgs) {
      const src = /src="\/site\/([^"]+)"/.exec(img)?.[1];
      const shot = files.find((f) => f.file === src);
      expect(shot, img).toBeDefined();
      expect(img).toContain(`width="${shot!.width}" height="${shot!.height}"`);
      expect(/ alt="([^"]*)"/.exec(img)?.[1]?.length, img).toBeGreaterThan(9);
      for (const [, f] of img.matchAll(/\/site\/([a-z0-9-]+\.webp)/g)) used.add(f!);
    }
    // 每一張都用到了
    expect([...used].sort()).toEqual(files.map((f) => f.file).sort());
    expect(imgs.map((i) => i.includes('loading="lazy"'))).toEqual(imgs.map(() => true));
  });

  it('官網不連到別的網站：樣式、圖片、字型都是自己的', async () => {
    for (const [path, page] of Object.entries(await all())) {
      const urls = [...page.matchAll(/(?:src=|href=|url\()["']?([^"')\s>]+)/g)].map(([, u]) => u!);
      expect(urls.length, path).toBeGreaterThan(5);
      for (const u of urls) expect(u, path).toMatch(/^(\/(?!\/)|#|data:)/);
      for (const [, set] of page.matchAll(/srcset="([^"]+)"/g)) for (const u of set!.split(', ')) expect(u, path).toMatch(/^\/site\//);
      // 網頁裡用到的檔案真的有
      for (const u of urls.filter((x) => /^\/(fonts|site)\//.test(x))) expect(() => readFileSync(new URL(`apps/api/public${u}`, root)), u).not.toThrow();
    }
  });

  it('標題用到的字，官網的小字型檔都有收（少一個字，那個字會變細）', async () => {
    const has = new Set(SITE_FONT_CHARS);
    const missing = new Set<string>();
    for (const page of [...Object.values(await all()), String(await notFoundPage())]) {
      const parts = [
        ...page.matchAll(/<(h1|h2|h3)[ >][\s\S]*?<\/\1>/g),
        ...page.matchAll(/<(div|span|a) class="(?:big|stamp|q|mark)"[^>]*>[\s\S]*?<\/\1>/g),
        ...page.matchAll(/<ul class="opts">[\s\S]*?<\/ul>/g),
        ...page.matchAll(/<div class="look"[\s\S]*?<figcaption>/g),
      ];
      // <i> 裡的字（「正確答案」）用內文字型，不算
      for (const [m] of parts) for (const ch of text(m!.replace(/<i>.*?<\/i>/g, '')).replace(/\s/g, '')) if (ch > '~' && !has.has(ch)) missing.add(ch);
    }
    // 動畫裡的字（大螢幕、燈牆、摸彩券上的名字），還有摸彩箱風格裡也用標題字型的步驟與抽獎紀錄
    const steps = [...(await home()).matchAll(/<ol class="steps">[\s\S]*?<\/ol>/g)].flatMap(([m]) => [...m!.matchAll(/<b>(.*?)<\/b>/g)].map((x) => x[1]!)).join('');
    expect(steps.length).toBeGreaterThan(10);
    const log = [...read('apps/site/src/draws.ts').matchAll(/line\([`'](.*?)[`'],/g)].map((m) => m[1]!.replace(/\$\{.*?\}/g, '')).join('');
    expect(log.length).toBeGreaterThan(10);
    for (const ch of `${sceneText()}${steps}${log}`.replace(/\s/g, '')) if (ch > '~' && !has.has(ch)) missing.add(ch);
    expect([...missing].join('')).toBe('');
  });
});

describe('尾牙指南', () => {
  it('官網的每一頁都登記在組織隔離測試的公開清單（那個測試要資料庫，只在雲端跑）', () => {
    const list = read('apps/api/test/api-isolation.test.ts');
    const site = app.routes.filter((r) => r.method === 'GET' && !r.path.startsWith('/api/') && !r.path.includes('*'));
    expect(site.map((r) => r.path)).toEqual(expect.arrayContaining(ARTICLES.map((a) => a.path)));
    for (const r of site) expect(list, r.path).toContain(`  'GET ${r.path}': '`);
  });

  const read1 = async (path: string) => text((await articles())[path]!).replace(/\s+/g, ' ');

  it('四頁都連得到：首頁、每一頁的頁尾、彼此之間；結尾有試用；第一段就是答案', async () => {
    expect(ARTICLES.map((a) => a.path)).toEqual(GUIDE_LINKS.map(([path]) => path));
    for (const [path, page] of Object.entries(await all())) {
      const foot = page.slice(page.indexOf('<footer'));
      const main = page.slice(page.indexOf('<main'), page.indexOf('</main>'));
      for (const a of ARTICLES) {
        expect(foot, path).toContain(`href="${a.path}"`);
        if (path === '/' || (path.startsWith('/guides/') && path !== a.path)) expect(main, path).toContain(`href="${a.path}"`);
      }
      if (!path.startsWith('/guides/')) continue;
      expect(main, path).toMatch(/<\/h1>\s*<p class="by">[\s\S]*?<\/p>\s*<p class="answer">[^<]{40,}<\/p>/);
      expect(main, path).toContain('<a class="btn" href="/app/">免費試用</a>');
    }
  });

  it('寫的數字和系統一致：分數、上榜人數、報到站、流程表的時間都由同一份算式來', async () => {
    const quiz = await read1('/guides/quiz');
    for (const s of [1, 5, 10, 15, 20]) expect(quiz).toContain(`${s} 秒 ${scorePoints(true, s * 1000, 20_000, 'standard')} 分`);
    expect(scorePoints(true, 20_000, 20_000, 'standard') * 2, '最後一秒有一半').toBe(scorePoints(true, 0, 20_000, 'standard'));
    expect(quiz).toContain(`有 ${GROUP_MIN} 個人以上作答就列入`);
    const checkin = await read1('/guides/check-in');
    for (const n of [100, 300, 500, 1000, 2000, 3000]) expect(checkin).toContain(`${n.toLocaleString('en-US')} 人 ${stationsFor(n, 30, 10)} 站`);
    expect(checkin).toContain('是我們的估計');
    const run = await read1('/guides/run-sheet');
    for (const r of RUN_SHEET) expect(run).toContain(`${runTime('18:00', r.at)} ${r.what}`);
  });

  it('報到站試算與流程表的時刻：剛好整除、多一人、不合理的數字、跨過午夜', () => {
    expect([stationsFor(180, 30, 10), stationsFor(181, 30, 10), stationsFor(1, 30, 10), stationsFor(3000, 30, 10)]).toEqual([1, 2, 1, 17]);
    for (const bad of [[0, 30, 10], [300, 0, 10], [300, 30, 0], [NaN, 30, 10], [1.5, 30, 10]] as const) expect(stationsFor(...bad)).toBeNull();
    expect([runTime('18:00', -60), runTime('00:30', -60), runTime('22:30', 180), runTime('12:05', 0)]).toEqual(['17:00', '23:30', '01:30', '12:05']);
    for (const bad of ['', '24:00', '18:60', '8:00']) expect(runTime(bad, 0), bad).toBeNull();
    // 由早到晚排，沒有兩列同一個時間
    for (const [i, r] of RUN_SHEET.entries()) if (i > 0) expect(r.at).toBeGreaterThan(RUN_SHEET[i - 1]!.at);
  });

  it('流程表照得上自己寫的原則：兩輪抽獎隔 30 分鐘以上，頭獎是最後一個抽的', async () => {
    const draws = RUN_SHEET.map((r, i) => ({ ...r, end: RUN_SHEET[i + 1]?.at ?? r.at })).filter((r) => r.screen.split('、').includes('抽獎'));
    for (const [i, d] of draws.entries()) if (i > 0) expect(d.at - draws[i - 1]!.end, d.what).toBeGreaterThanOrEqual(30);
    expect(draws.at(-1)!.what).toContain('頭獎放最後');
    expect(RUN_SHEET.filter((r) => /加碼/.test(r.what)).every((r) => r.at <= draws.at(-1)!.at)).toBe(true);
  });

  it('少講就會出事的步驟都有寫，沒有的功能不寫', async () => {
    const [checkin, quiz, run] = await Promise.all(['/guides/check-in', '/guides/quiz', '/guides/run-sheet'].map(read1));
    // 賓客手機上只有兌獎 QR，沒有報到用的 QR
    expect(checkin).not.toContain('手機上的 QR');
    expect(checkin).toContain('截圖超過 1 分鐘就不能用');
    expect(quiz).toContain('在報到站報到的人');
    expect(quiz).toContain('公布答案後');
    // 平均分只用來顯示；頒獎給前幾名只算個人
    expect(quiz).toMatch(/平均分只顯示在大螢幕.*「指定頒獎」/);
    expect(run).toContain('控台顯示「離線就緒」，大螢幕從控台那台電腦開啟');
    expect(run).toContain('每台報到站都下載離線名單');
  });

  it('提到的按鈕、大螢幕畫面，控台上真的有', async () => {
    const src = readdirSync(new URL('apps/live/src/', root)).filter((f) => /\.tsx?$/.test(f)).map((f) => read(`apps/live/src/${f}`)).join('\n');
    for (const b of ['確定開始', '指定頒獎', '活動還沒開放報到', '離線就緒']) {
      expect((await Promise.all(ARTICLES.map((a) => read1(a.path)))).join(' '), b).toContain(`「${b}」`);
      expect(src, b).toContain(b);
    }
    for (const name of new Set(RUN_SHEET.flatMap((r) => r.screen.split('、')))) if (!name.startsWith('全螢幕圖片')) expect(src, name).toContain(`'${name}'`);
  });

  it('不寫查不到來源的話：沒有客戶評價、使用場次、排名、百分比', async () => {
    for (const a of ARTICLES) expect(await read1(a.path), a.path).not.toMatch(/\d+(\.\d+)?\s*[%％]|客戶(說|推薦|好評)|第一名的系統|業界最|全台最|研究(顯示|指出)|根據統計/);
  });

  it('結構化資料和頁面上看得到的一樣：標題、作者、更新日期', async () => {
    const site = { origin: 'https://fafa.example', index: true };
    for (const a of ARTICLES) {
      const page = (await articles(site))[a.path]!;
      const raw = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(page)![1]!;
      expect(raw).toBe(articleData(site, { ...a, h1: a.h1.join('') }));
      expect(raw).not.toContain('<');
      const data = JSON.parse(raw);
      expect(data).toMatchObject({ '@type': 'Article', headline: a.h1.join(''), description: a.description, dateModified: a.updated, mainEntityOfPage: `${site.origin}${a.path}`, author: { name: '發發互動' } });
      expect(/<h1>([\s\S]*?)<\/h1>/.exec(page)![1]!.replace(/<[^>]+>/g, '')).toBe(data.headline);
      expect(page).toContain(`<time datetime="${data.dateModified}">`);
      expect(raw).not.toMatch(/"(aggregateRating|review)"/);
    }
  });
});

describe('搜尋引擎與分享預覽', () => {
  const own = 'https://fafa.example';
  const live = { origin: own, index: true };

  it('只有法務頁審過、而且從正式網域打開時才給收錄；staging、別的網址、設定寫錯都不給', () => {
    expect(siteAt(`${own}/guide`, own, false)).toEqual(live);
    expect(siteAt(`${own}/guide`, own, true)).toEqual({ origin: own, index: false });
    expect(siteAt('https://x.workers.dev/', own, false)).toEqual({ origin: own, index: false });
    expect(siteAt('https://x.workers.dev/', undefined, false)).toEqual({ origin: 'https://x.workers.dev', index: false });
    for (const bad of ['', 'fafa.example', 'http://fafa.example', `${own}/`, `${own}/x"><script>`]) expect(siteAt('https://x.workers.dev/', bad, false), bad).toEqual({ origin: 'https://x.workers.dev', index: false });
  });

  it('每一頁有自己的標題、描述、標準網址與分享圖；給收錄時才拿掉 noindex；圖片檔真的有，尺寸正確', async () => {
    const pages: Record<string, string> = { '/': String(await homePage({ open: new Set<TierKey>(), now: 0, site: live })), '/guide': String(await guidePage(live)), ...await articles(live), '/contact': String(await contactPage(live)), '/terms': String(await termsPage(live)), '/privacy': String(await privacyPage(live)), '/data-processing': String(await dataProcessingPage(live)) };
    expect(Object.keys(pages)).toEqual([...SITE_PATHS]);
    const seen = { title: new Set<string>(), description: new Set<string>() };
    for (const [path, page] of Object.entries(pages)) {
      expect(page, path).not.toContain('noindex');
      expect(page, path).toContain(`<link rel="canonical" href="${own}${path}">`);
      expect(page, path).toContain(`<meta property="og:url" content="${own}${path}">`);
      expect(page, path).toContain(`<meta property="og:image" content="${own}/site/${SHARE.file}">`);
      const title = /<title>([^<]+)</.exec(page)![1]!;
      const description = /<meta name="description" content="([^"]+)"/.exec(page)![1]!;
      expect(page).toContain(`<meta property="og:title" content="${title}">`);
      expect(description.length, path).toBeLessThanOrEqual(110);
      seen.title.add(title); seen.description.add(description);
    }
    expect([seen.title.size, seen.description.size]).toEqual([10, 10]);
    for (const word of ['尾牙', '春酒', '報到系統', '大螢幕抽獎', '問答遊戲']) expect(pages['/']!.slice(0, pages['/']!.indexOf('<style>')), word).toContain(word);
    const jpg = readFileSync(new URL(`apps/api/public/site/${SHARE.file}`, root));
    expect(jpg.length).toBeLessThan(200 * 1024);
    const sof = jpg.indexOf(Buffer.from([0xff, 0xc0]));
    expect([jpg.readUInt16BE(sof + 7), jpg.readUInt16BE(sof + 5)]).toEqual([1200, 630]);
    expect(SHARE.file).toContain(createHash('sha256').update(jpg).digest('hex').slice(0, 8));
    // 沒有設正式網域時（預設）照樣不收錄
    expect(String(await guidePage(siteAt('https://x.workers.dev/guide', undefined, false)))).toContain('<meta name="robots" content="noindex">');
  });

  it('結構化資料和頁面上寫的一致，沒有評分與評論；寫在網頁裡不會提早結束標籤', async () => {
    const page = String(await homePage({ open: new Set<TierKey>(), now: 0, site: live }));
    const raw = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(page)![1]!;
    expect(raw).toBe(homeData(live));
    expect(raw).not.toContain('<');
    const app = JSON.parse(raw)['@graph'].find((x: { '@type': string }) => x['@type'] === 'SoftwareApplication');
    expect(app.offers).toMatchObject({ priceCurrency: 'TWD', lowPrice: TIERS[0]!.price, highPrice: TIERS[1]!.price, offerCount: 2 });
    for (const p of [app.offers.lowPrice, app.offers.highPrice]) expect(text(page)).toContain(ntd(p));
    expect(raw).not.toMatch(/"(aggregateRating|review)"/);
    // 其他頁沒有
    expect(String(await guidePage(live))).not.toContain('ld+json');
  });

  it('robots.txt：可以抓、可以被搜尋與引用，只擋訓練用的；網站地圖等給收錄時才列', () => {
    const txt = robotsTxt(live);
    const groups = txt.split('\n\n').map((g) => g.split('\n').filter((l) => l && !l.startsWith('#')));
    expect(groups[0]).toEqual(['User-agent: *', 'Allow: /']);
    expect(groups[1]).toEqual([...TRAINING_BOTS.map((b) => `User-agent: ${b}`), 'Disallow: /']);
    for (const search of ['OAI-SearchBot', 'Claude-SearchBot', 'PerplexityBot', 'Googlebot', 'bingbot']) expect(txt).not.toContain(search);
    expect(txt).toContain(`Sitemap: ${own}/sitemap.xml`);
    expect(robotsTxt({ origin: own, index: false })).not.toContain('Sitemap');
    expect([...sitemapXml(live).matchAll(/<loc>([^<]+)</g)].map(([, u]) => u)).toEqual(SITE_PATHS.map((p) => own + p));
  });

  it('找不到的頁：說得出原因、連得回首頁，不收錄', async () => {
    const page = String(await notFoundPage());
    expect(page).toContain('<meta name="robots" content="noindex">');
    expect(page).toContain('href="/"');
    expect(text(page)).toContain('找不到這一頁');
  });

  it('網址：後台、控台、賓客的頁面不收錄；多一個斜線會轉到同一頁；打錯時人看到說明、程式看到原本的 404', async () => {
    const env = (site?: string) => ({
      SUPABASE_URL: 'https://db.example', ...(site ? { SITE_ORIGIN: site } : {}),
      ASSETS: { fetch: async (r: Request) => (new URL(r.url).pathname === '/live/' ? new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }) : new Response('not found', { status: 404 })) },
    }) as unknown as Env;
    const get = (path: string, accept = 'text/html', site?: string) => app.request(`${own}${path}`, { headers: { accept } }, env(site));
    for (const path of ['/live/', '/live/console/x', '/guide', ...ARTICLES.map((a) => a.path)]) {
      const r = await get(path);
      expect([r.status, r.headers.get('x-robots-tag')], path).toEqual([200, 'noindex']);
      expect(r.headers.get('content-security-policy'), path).toContain("script-src 'self'");
      // 救場影片存在舞台電腦上（blob:）：少了這條，現場按救場會播不出來
      expect(r.headers.get('content-security-policy'), path).toContain("media-src 'self' blob:");
    }
    // 法務頁還是草稿：設了正式網域也不收錄、沒有網站地圖
    expect((await get('/guide', 'text/html', own)).headers.get('x-robots-tag')).toBe('noindex');
    expect((await get('/sitemap.xml', '*/*', own)).status).toBe(404);
    const robots = await get('/robots.txt', '*/*', own);
    expect([robots.status, await robots.text()]).toEqual([200, robotsTxt({ origin: own, index: false })]);
    const moved = await get('/guide/');
    expect([moved.status, moved.headers.get('location')]).toEqual([301, '/guide']);
    const lost = await get('/no-such-page');
    expect([lost.status, lost.headers.get('x-robots-tag')]).toEqual([404, 'noindex']);
    expect(await lost.text()).toContain('找不到這一頁');
    // 換版後不見的程式檔：回網頁的話瀏覽器會當成壞掉的程式，整頁空白（2026-12-24 部署後遇到）
    for (const path of ['/app/assets/old-1.js', '/live/assets/old-1.js', '/a/assets/old-1.js']) expect((await get(path, '*/*')).status, path).toBe(404);
    for (const [path, accept] of [['/no-such.webp', 'image/avif,image/webp'], ['/api/no-such', 'application/json']] as const) {
      const r = await get(path, accept);
      expect(r.status, path).not.toBe(200);
      expect(await r.text(), path).not.toContain('<!doctype html>');
    }
  });
});
