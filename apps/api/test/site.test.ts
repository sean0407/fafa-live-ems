import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ADDONS, EARLY_BIRD_END, ntd, TIERS, type TierKey } from '@fafa/core';
import { SITE_FONT_CHARS } from '../src/site/font-chars.js';
import { GUIDE_BUTTONS, guidePage } from '../src/site/guide.js';
import { homePage } from '../src/site/home.js';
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
  it('每一頁都不靠 JavaScript、有標題與說明、還是草稿時不給搜尋引擎收錄，頁尾連得到三份法務頁', async () => {
    for (const [path, page] of Object.entries(await all())) {
      expect(page, path).toMatch(/^<!doctype html>/);
      expect(page, path).not.toMatch(/<script|\son[a-z]+=|javascript:/i);
      expect(page, path).toMatch(/<title>[^<]{5,}<\/title>/);
      expect(page, path).toMatch(/<meta name="description" content="[^"]{10,}">/);
      expect(page, path).toContain('<meta name="robots" content="noindex">');
      expect(page.match(/<h1[ >]/g), path).toHaveLength(1);
      for (const link of ['/terms', '/privacy', '/data-processing']) expect(page, path).toContain(`href="${link}"`);
      // 樣板漏帶值、把物件或陣列直接印出來
      expect(text(page), path).not.toMatch(/undefined|\[object|NaN|&lt;|&quot;/);
    }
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

  it('早鳥折扣過了期限就不再出現', async () => {
    expect(await home([], EARLY_BIRD_END - 1)).toContain('場次費 8 折');
    expect(await home([], EARLY_BIRD_END)).not.toContain('8 折');
  });

  it('三份法務頁都標草稿；保存期限、備份、離線資料沒有加密都照實寫', async () => {
    const pages = await all();
    for (const path of ['/terms', '/privacy', '/data-processing'] as const) expect(pages[path]).toContain('草稿，待法務確認');
    const privacy = text(pages['/privacy']);
    for (const say of ['90 天', '3 月 31 日', '30 天', `最多還會保留 ${BACKUP_DAYS} 天`, '沒有加密', 'PIN 只擋住畫面', '24 小時', '代客設定']) expect(privacy).toContain(say);
    // 快速上手也要寫 PIN 不是加密（AC-OFF-03）
    expect(text(pages['/guide'])).toContain('PIN 只擋住畫面，不是加密');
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
