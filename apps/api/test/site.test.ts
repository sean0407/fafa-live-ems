import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ADDONS, EARLY_BIRD_END, ntd, TIERS, type TierKey } from '@fafa/core';
import { SITE_FONT_CHARS } from '../src/site/font-chars.js';
import { GUIDE_BUTTONS, guidePage } from '../src/site/guide.js';
import { homePage } from '../src/site/home.js';
import { OFFLINE_SCOPE } from '@fafa/core/offline-scope';
import { openTierCache } from '../src/site/tiers.js';
import { SHOTS } from '../src/site/shots.js';
import { BACKUP_DAYS, dataProcessingPage, privacyPage, termsPage } from '../src/site/legal.js';

// T20（AC-PLT-10、AC-PLT-14）：官網與法務頁是伺服器輸出的完整 HTML。不需要資料庫。

const root = new URL('../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const home = async (open: TierKey[] = [], now = EARLY_BIRD_END - 1) => String(await homePage({ open: new Set(open), now }));
const text = (page: string) => page.replace(/<style>[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ');
const all = async () => ({
  '/': await home(['t100']),
  '/guide': String(await guidePage()),
  '/terms': String(await termsPage()),
  '/privacy': String(await privacyPage()),
  '/data-processing': String(await dataProcessingPage()),
});

describe('官網（T20）', () => {
  it('每一頁不載程式也讀得到全部內容、有標題與說明、還是草稿時不給搜尋引擎收錄，頁尾連得到三份法務頁', async () => {
    for (const [path, page] of Object.entries(await all())) {
      expect(page, path).toMatch(/^<!doctype html>/);
      // 只有首頁多一支自己的程式（把示範換成能操作的）；沒有寫在網頁裡的程式碼
      expect(page.match(/<script[\s\S]*?<\/script>/g) ?? [], path).toEqual(path === '/' ? ['<script type="module" src="/play/site.js"></script>'] : []);
      expect(page.match(/<script/gi) ?? [], path).toHaveLength(path === '/' ? 1 : 0);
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

  it('價格表和 core 的價格一致；沒開放的級距顯示「請洽詢」，全部沒開放時照實說', async () => {
    const page = await home(['t100', 't300']);
    for (const t of TIERS) {
      const row = new RegExp(`<tr data-tier="${t.key}" data-open="(true|false)">([\\s\\S]*?)</tr>`).exec(page)!;
      const open = t.key === 't100' || t.key === 't300';
      expect(row[1]).toBe(String(open));
      expect(row[2]).toContain(t.label);
      expect(row[2]).toContain(ntd(t.price));
      expect(row[2]).toContain(open ? '線上下單' : '請洽詢');
      expect(row[2]).not.toContain(open ? '請洽詢' : '線上下單');
    }
    for (const a of ADDONS) {
      expect(page).toContain(a.label);
      expect(page).toContain(ntd(a.price));
    }
    expect(page).not.toContain('目前還沒有開放線上下單');
    expect(await home([])).toContain('目前還沒有開放線上下單');
  });

  it('開放的級距：短時間只問一次；問不到或太久沒回應時沿用上次的結果，頁面不會卡住', async () => {
    let t = 0;
    let asked = 0;
    const cache = openTierCache({ keepMs: 100, timeoutMs: 30, now: () => t });
    const ok = async () => { asked += 1; return new Set<TierKey>(['t100']); };
    const broken = async (): Promise<Set<TierKey>> => { asked += 1; throw new Error('db'); };
    const stuck = () => { asked += 1; return new Promise<Set<TierKey>>(() => undefined); };
    // 從來沒問到過：當成都沒開放，而且不會馬上又去問
    expect([...await cache(broken)]).toEqual([]);
    expect([...await cache(ok)]).toEqual([]);
    expect(asked).toBe(1);
    t = 100;
    expect([...await cache(ok)]).toEqual(['t100']);
    t = 150;
    await cache(ok);
    expect(asked).toBe(2);
    // 之後資料庫出錯、或卡住不回：沿用上次的
    t = 200;
    expect([...await cache(broken)]).toEqual(['t100']);
    t = 300;
    const waiting = cache(stuck);
    // 有人正在問的時候，其他請求馬上拿到上次的結果，不會再去問
    expect([...await cache(ok)]).toEqual(['t100']);
    expect(asked).toBe(4);
    expect([...await waiting]).toEqual(['t100']);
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
    expect(BACKUP_DAYS).toBe(7);
    // 正式環境的機房與備份方案還沒決定，不能寫成定案
    expect(privacy).toContain('正式環境的位置待確認');
    expect(privacy).toContain('備份天數待正式環境確認');
    // 退款與改期（2026-12-22 定案）
    const terms = text(pages['/terms']);
    for (const say of ['已經匯款的全額退還', '不退款，但可以免費改期一次', '還沒開放報到時改', '原本活動日的一年後']) expect(terms).toContain(say);
    // 快速上手也要寫 PIN 不是加密（AC-OFF-03）
    expect(text(pages['/guide'])).toContain('PIN 只擋住畫面，不是加密');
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
    expect(readdirSync(dir).sort()).toEqual(files.map((f) => f.file).sort());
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
    for (const name of Object.keys(SHOTS)) expect(assets, name).toContain(`\`${name}\``);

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
    for (const page of Object.values(await all())) {
      const parts = [
        ...page.matchAll(/<(h1|h2|h3)[ >][\s\S]*?<\/\1>/g),
        ...page.matchAll(/<(div|span|a) class="(?:big|stamp|q|mark)"[^>]*>[\s\S]*?<\/\1>/g),
        ...page.matchAll(/<ul class="opts">[\s\S]*?<\/ul>/g),
        ...page.matchAll(/<div class="look"[\s\S]*?<figcaption>/g),
      ];
      // <i> 裡的字（「正確答案」）用內文字型，不算
      for (const [m] of parts) for (const ch of text(m!.replace(/<i>.*?<\/i>/g, '')).replace(/\s/g, '')) if (ch > '~' && !has.has(ch)) missing.add(ch);
    }
    expect([...missing].join('')).toBe('');
  });
});
