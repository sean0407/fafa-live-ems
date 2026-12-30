import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { STAGE_FONT_KEYS, STAGE_FONT_URLS, STAGE_FONTS, THEMES, themeFontUrls } from '@fafa/core';

// 字型檔（U129 選 a）：檔案都在、都登記、樣式表宣告正確；參加者手機頁不引用。不需要資料庫。

const root = new URL('../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');

describe('字型檔', () => {
  it('每個主題列的字型檔都在、都登記在素材表、樣式表都有宣告，而且是 swap', () => {
    const assets = read('design/ASSETS.md');
    const css = read('packages/ui/src/fonts.css');
    const all = new Set<string>();
    for (const theme of THEMES) {
      for (const url of themeFontUrls(theme)) {
        all.add(url);
        expect(existsSync(new URL(`apps/api/public${url}`, root)), url).toBe(true);
        expect(assets, url).toContain(url.replace('/fonts/', ''));
        expect(css, url).toContain(`url("${url}")`);
      }
    }
    // 主辦可以選的六種，和挑選時的字樣小檔（AC-CUS-03）
    for (const k of STAGE_FONT_KEYS) {
      for (const url of [STAGE_FONT_URLS[k], `/fonts/fafa-sample-${k}-1.woff2`]) {
        all.add(url);
        expect(assets, url).toContain(url.replace('/fonts/', ''));
        expect(css, url).toContain(`url("${url}")`);
      }
      expect(css).toContain(`[data-font="${k}"][data-fonts="web"] { --f-head: "${STAGE_FONTS[k].family}"`);
      // 選了字體，舞台只下載那一個中文字型
      for (const theme of THEMES) expect(themeFontUrls(theme, 'box', k).filter((u) => statSync(new URL(`apps/api/public${u}`, root)).size > 100_000)).toEqual([STAGE_FONT_URLS[k]]);
    }
    // 樣式表裡宣告的字型檔就是這幾個，每一個都是 swap（字型沒到之前先用系統字型）
    const faces = css.match(/@font-face\s*{[^}]*}/g) ?? [];
    expect(faces).toHaveLength(all.size);
    for (const face of faces) expect(face).toContain('font-display: swap');
    // 官網標題自己的小字型檔（只收標題用字，site.test.ts 會檢查有沒有漏字）
    for (const f of ['fafa-site-900-5.woff2', 'fafa-site-serif-900-1.woff2']) { all.add(`/fonts/${f}`); expect(assets).toContain(f); }
    // 資料夾裡的字型檔都有登記、也都有主題在用（沒有多放的）；授權檔跟字型放在一起
    const dir = new URL('apps/api/public/fonts/', root);
    const files = readdirSync(dir);
    expect(files.filter((f) => f.endsWith('.woff2')).map((f) => `/fonts/${f}`).sort()).toEqual([...all].sort());
    expect(files.filter((f) => /^(OFL|LICENSE)/.test(f)).length).toBeGreaterThanOrEqual(3);
    // 兩個中文大檔各 1 MB 上下，兩個英數小檔 20 KB 以內（變大了要回頭看是不是收錯字表）
    const size = (f: string) => statSync(new URL(f, dir)).size;
    expect(size('fafa-serif-900.woff2')).toBeLessThan(1.3 * 1024 * 1024);
    expect(size('fafa-sans-900.woff2')).toBeLessThan(1.0 * 1024 * 1024);
    for (const f of ['fafa-round-400.woff2', 'fafa-kai-700.woff2', 'fafa-hand-400.woff2', 'fafa-poster-400.woff2']) expect(size(f), f).toBeLessThan(1.8 * 1024 * 1024);
    for (const k of STAGE_FONT_KEYS) expect(size(`fafa-sample-${k}-1.woff2`), k).toBeLessThan(4 * 1024);
    expect(size('fafa-condensed-600.woff2')).toBeLessThan(20 * 1024);
    expect(size('fafa-site-900-5.woff2')).toBeLessThan(90 * 1024);
    expect(size('fafa-site-serif-900-1.woff2')).toBeLessThan(120 * 1024);
    expect(size('fafa-slab-800.woff2')).toBeLessThan(20 * 1024);
  });

  it('字型檔的內容沒有被同名換掉：控台與舞台存過的字型不會更新，要換內容就換檔名（並更新這裡的指紋）', () => {
    const KNOWN: Record<string, string> = {
      'fafa-hand-400.woff2': '78331cd0229a2fd6',
      'fafa-kai-700.woff2': '9c1630248815d7e3',
      'fafa-poster-400.woff2': '2ccb0801125612ab',
      'fafa-round-400.woff2': 'd1ff8102bb12ae69',
      'fafa-sample-hand-1.woff2': 'fdf8f644dc70c343',
      'fafa-sample-kai-1.woff2': 'ea3bdea1607c46c0',
      'fafa-sample-poster-1.woff2': '05f5690509ff150c',
      'fafa-sample-round-1.woff2': '1e8a55dcc5a9edff',
      'fafa-sample-sans-1.woff2': '80afe662259730f7',
      'fafa-sample-serif-1.woff2': '4b551180b596e10b',
      'fafa-condensed-600.woff2': 'bc51df5a56e9e222',
      'fafa-sans-900.woff2': '3abda3c6c772c3a1',
      'fafa-serif-900.woff2': '5ba51ea73f37c32a',
      'fafa-site-900-5.woff2': '05968f0e0916149a',
      'fafa-site-serif-900-1.woff2': 'e36cf9ba8f1d9145',
      'fafa-slab-800.woff2': '6f1707b0feb45180',
    };
    const dir = new URL('apps/api/public/fonts/', root);
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.woff2'))) {
      expect(createHash('sha256').update(readFileSync(new URL(file, dir))).digest('hex').slice(0, 16), file).toBe(KNOWN[file]);
    }
  });

  it('參加者手機頁不引用字型檔：樣式與程式裡都沒有 /fonts/，也不載入 fonts.css', () => {
    const files = ['apps/attendee/index.html', 'packages/ui/src/base.css', 'packages/core/src/color.ts', 'packages/core/src/quiz-look.ts', 'packages/core/src/theme.ts',
      ...readdirSync(new URL('apps/attendee/src/', root)).map((f) => `apps/attendee/src/${f}`)];
    for (const file of files) {
      const text = read(file);
      expect(text, file).not.toContain('/fonts/');
      expect(text, file).not.toContain('fonts.css');
      // 舞台的整套樣式只給大螢幕與後台的預覽用，手機頁不載入（體積）
      expect(text, file).not.toContain('stage.css');
      expect(text, file).not.toContain('@font-face');
      expect(text, file).not.toContain('theme-apply');
      expect(text, file).not.toMatch(/from '@fafa\/core'/);
    }
  });

  it('控台、舞台、報到站與後台才載入字型樣式', () => {
    for (const file of ['apps/live/src/main.tsx', 'apps/web/src/main.tsx']) expect(read(file), file).toContain("import '@fafa/ui/fonts.css'");
    for (const file of ['apps/live/src/main.tsx', 'apps/web/src/main.tsx']) expect(read(file), file).toContain("import '@fafa/ui/stage.css'");
    expect(read('packages/ui/src/stage.css')).not.toContain('@font-face');
  });
});
