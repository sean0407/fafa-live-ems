import { describe, expect, it } from 'vitest';
import { buildLook, contrast, DEFAULT_THEME, lookColors, normalizeHex, normalizeTheme, publicLook, THEME_PRIMARY, THEMES } from '../src/color';
import { blankContrast, blankShadeFor, MIN_TEXT_CONTRAST, photoStyle, photoVars, popColor, scenePhoto, worstOver, showVars, themeTextPairs, themeVars, type ThemeMode } from '../src/theme';
import { applyTheme, claimWebFont, resetWebFontClaim, THEME_FONTS, themeFontUrls } from '../src/theme-apply';
import { OPTION_PALETTES, optionLook } from '../src/quiz-look';

const MODES: ThemeMode[] = ['tool', 'admin'];
/** 掃過 4,096 種主色（#000 到 #fff 每個頻道 16 階）。 */
const sweep = () => Array.from({ length: 4096 }, (_, n) => normalizeHex(`#${n.toString(16).padStart(3, '0')}`)!);
const EXTREME = ['#ffffff', '#000000', '#ffff00', '#00ff00', '#ff0000', '#0000ff', '#ff00ff', '#00ffff', '#777777', '#fefefe', '#010101', '#808000', '#e4572e', '#757575', '#767676', '#f6efdd', '#f2ede1', '#0d0f13'];

describe('主題名稱', () => {
  it('四種主題，預設圓桌；不認得的值（舊資料、亂填）一律當圓桌', () => {
    expect([...THEMES]).toEqual(['roundtable', 'newspaper', 'broadcast', 'ticket', 'blank']);
    expect(DEFAULT_THEME).toBe('roundtable');
    for (const t of THEMES) expect(normalizeTheme(t)).toBe(t);
    for (const bad of [undefined, null, '', 'Ticket', 'festive', 'newspaper ', 3, {}, ['ticket'], 'constructor', '__proto__']) expect(normalizeTheme(bad), String(bad)).toBe('roundtable');
  });

  it('主視覺資料帶主題；舊資料沒有主題時是圓桌；公開給舞台與手機的也有', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    expect(buildLook(id, { theme: 'broadcast' }).theme).toBe('broadcast');
    expect(buildLook(id, { primary: '#000080' }).theme).toBe('roundtable');
    expect(buildLook(id, null).theme).toBe('roundtable');
    expect(buildLook(id, { theme: 'javascript:alert(1)' }).theme).toBe('roundtable');
    expect(publicLook(buildLook(id, { theme: 'newspaper' })).theme).toBe('newspaper');
  });

  it('主辦沒選主色時用這個主題的預設主色；選了就用選的', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    for (const t of THEMES) {
      expect(buildLook(id, { theme: t, flat: true })).toMatchObject({ primary: THEME_PRIMARY[t], custom: false });
      expect(buildLook(id, { theme: t, primary: '#123456' })).toMatchObject({ primary: '#123456', custom: true });
      expect(lookColors(null, t).primary).toBe(THEME_PRIMARY[t]);
      expect(normalizeHex(THEME_PRIMARY[t])).toBe(THEME_PRIMARY[t]);
    }
  });
});

describe('每種主題的文字對比（AC-PLT-09、AC-UXD-03）', () => {
  for (const theme of THEMES) {
    for (const mode of MODES) {
      it(`${theme}／${mode}：掃過 4,096 種主色，每一組「字與底」的對比都在 4.5 以上`, () => {
        let worst = { ratio: 21, pair: '', color: '' };
        for (const color of [...sweep(), ...EXTREME]) {
          const v = themeVars(theme, color, mode);
          for (const [text, bg] of themeTextPairs(theme)) {
            const ratio = contrast(v[text]!, v[bg]!);
            if (ratio < worst.ratio) worst = { ratio, pair: `${text} on ${bg}`, color };
          }
        }
        expect(worst.ratio, `${worst.pair}（主色 ${worst.color}）`).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
      });
    }

    it(`${theme}：沒選主色（預設）也過；每個顏色都是 #rrggbb 或透明（邊線）`, () => {
      for (const mode of MODES) {
        const v = themeVars(theme, null, mode);
        for (const [text, bg] of themeTextPairs(theme)) expect(contrast(v[text]!, v[bg]!), `${mode} ${text} on ${bg}`).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
        for (const [name, value] of Object.entries(v)) expect(value, name).toMatch(/^(#[0-9a-f]{6}([0-9a-f]{2})?|transparent)$/);
      }
    });

    it(`${theme}：主色色塊跟底色太接近時加邊線，分得開時不加`, () => {
      // 色塊放在哪個底上：圓桌是粉紅地板、號外是紙、轉播是黑底、摸彩券是米色票
      const near = { roundtable: '#f9b9c6', newspaper: '#f2ede1', broadcast: '#0d0f13', ticket: '#f6efdd', blank: '#0a0c12' }[theme];
      const far = { roundtable: '#d9232e', newspaper: '#123e9c', broadcast: '#ffd60a', ticket: '#0c5a47', blank: '#ffd60a' }[theme];
      expect(themeVars(theme, near)['--brand-edge']).not.toBe('transparent');
      expect(themeVars(theme, far)['--brand-edge']).toBe('transparent');
    });

    it(`${theme}：問答四個選項的字色對比在 4.5 以上，而且不跟主辦主色走`, () => {
      for (let i = 0; i < 4; i++) {
        const o = optionLook(i, theme);
        expect(o.bg).toBe(OPTION_PALETTES[theme][i]);
        expect(contrast(o.bg, o.fg), `${theme} ${o.letter}`).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
      }
      expect(optionLook(5, theme).letter).toBe('B');
    });
  }

  it('摸彩券：主色就是整片的底；主色很淺時票券加邊線，底上的字自動換深色', () => {
    const light = themeVars('ticket', '#f2c94c');
    expect(light['--ground']).toBe('#f2c94c');
    expect(contrast(light['--on-ground']!, '#f2c94c')).toBeGreaterThanOrEqual(4.5);
    expect(themeVars('ticket', '#f6efdd')['--card-edge']).not.toBe('transparent');
    expect(themeVars('ticket', '#0c5a47')['--card-edge']).toBe('transparent');
  });

  it('圓桌：主色很淺時白盤子加邊線；主色當字色只在盤子上用；揭曉與問答整片換成主色時，字也看得清楚', () => {
    expect(themeVars('roundtable', '#ffffff')['--card-edge']).not.toBe('transparent');
    expect(themeVars('roundtable', '#d9232e')['--card-edge']).toBe('transparent');
    expect(themeVars('roundtable', '#d9232e')['--accent']).toBe('#d9232e');
    expect(themeVars('roundtable', '#f9b9c6')['--accent']).toBe('#4a0a16');
    // 盤子與地板上的主要文字要 7:1（AC-UXD-03）
    const v = themeVars('roundtable', null);
    expect(contrast(v['--on-card']!, v['--card']!)).toBeGreaterThanOrEqual(7);
    expect(contrast(v['--on-ground']!, v['--ground']!)).toBeGreaterThanOrEqual(7);
  });

  it('主色當字色：對比夠才用主色，不夠就改用墨色', () => {
    expect(themeVars('ticket', '#0c5a47')['--accent']).toBe('#0c5a47');
    expect(themeVars('ticket', '#f2c94c')['--accent']).toBe('#1b1a17');
    expect(themeVars('broadcast', '#ffd60a')['--accent']).toBe('#ffd60a');
    expect(themeVars('broadcast', '#101010')['--accent']).toBe('#f4f5f7');
    expect(themeVars('newspaper', '#c4301b')['--accent']).toBe('#c4301b');
    expect(themeVars('newspaper', '#b8e04a')['--accent']).toBe('#17140f');
  });

  it('後台的外觀不跟活動主色走（用主題自己的預設主色）；轉播的後台是亮的、控台是暗的', () => {
    for (const theme of THEMES) expect(themeVars(theme, '#ff00ff', 'admin')['--brand']).toBe(THEME_PRIMARY[theme]);
    expect(themeVars('broadcast', null, 'admin')['--bg']).toBe('#f4f5f7');
    expect(themeVars('broadcast', null, 'tool')['--bg']).toBe('#0d0f13');
  });

  it('不是顏色的主色（亂填、想夾帶樣式）不會進到 CSS 變數', () => {
    for (const theme of THEMES) {
      const v = themeVars(theme, 'red;background:url(x)');
      expect(v['--brand']).toBe(THEME_PRIMARY[theme]);
      expect(JSON.stringify(v)).not.toContain('url(');
    }
    expect(themeVars('nope', null)).toEqual(themeVars('roundtable', null));
  });

  it('展示用的顏色是全部顏色的一部分（值一樣），不含按鈕、表單那些工具用的', () => {
    for (const theme of THEMES) {
      const all = themeVars(theme, '#123e9c');
      const show = showVars(theme, '#123e9c');
      for (const [k, v] of Object.entries(show)) expect(v, k).toBe(all[k]);
      expect(Object.keys(show)).toContain('--brand');
      for (const k of ['--bg', '--surface', '--text', '--primary', '--primary-text']) expect(show).not.toHaveProperty(k);
    }
  });

  it('套用到頁面：寫上主題名稱、用途與每一個顏色變數', () => {
    const set: Record<string, string> = {};
    const root = { dataset: {} as Record<string, string | undefined>, style: { setProperty: (n: string, v: string) => { set[n] = v; } } };
    resetWebFontClaim();
    applyTheme(root, 'broadcast', '#e5182a', 'tool');
    expect(root.dataset).toEqual({ theme: 'broadcast', mode: 'tool', fonts: 'web' });
    expect(set).toEqual(themeVars('broadcast', '#e5182a', 'tool'));
    applyTheme(root, 'whatever', null, 'admin');
    expect(root.dataset).toEqual({ theme: 'roundtable', mode: 'admin', fonts: 'web' });
    // 整頁的主題一定用自己的字型；頁面裡另外畫的別種主題區塊（後台的預覽）讓給它，改用系統字型
    expect(claimWebFont('broadcast')).toBe(true);
    expect(claimWebFont('newspaper')).toBe(false);
    applyTheme(root, 'newspaper', null, 'tool');
    expect(root.dataset).toEqual({ theme: 'newspaper', mode: 'tool', fonts: 'web' });
    expect(claimWebFont('newspaper')).toBe(true);
    expect(claimWebFont('broadcast')).toBe(false);
    // 整頁是摸彩券（頁面本身沒用到中文字型檔）時不搶：預覽先用到哪個就是哪個
    applyTheme(root, 'ticket', null, 'admin');
    expect(claimWebFont('broadcast')).toBe(false);
    resetWebFontClaim();
    applyTheme(root, 'ticket', null, 'admin');
    expect(claimWebFont('newspaper')).toBe(true);
    resetWebFontClaim();
  });
});

describe('字型檔（U129 選 a）', () => {
  it('一個頁面只會用到一個中文大字型：先用到的佔住，要用另一個檔的回 false；圓桌、轉播、摸彩券是同一個檔', () => {
    resetWebFontClaim();
    expect(claimWebFont('newspaper')).toBe(true);
    expect(claimWebFont('newspaper')).toBe(true);
    expect(claimWebFont('broadcast')).toBe(false);
    expect(claimWebFont('ticket')).toBe(false);
    resetWebFontClaim();
    expect(claimWebFont('ticket')).toBe(true);
    expect(claimWebFont('nope')).toBe(true);
    expect(claimWebFont('broadcast')).toBe(true);
    expect(claimWebFont('newspaper')).toBe(false);
    resetWebFontClaim();
  });
  it('摸彩箱的大字是宋體：和號外同一個檔；離線資料兩種都存（演不動退回平面版時用黑體）', () => {
    resetWebFontClaim();
    expect(claimWebFont('ticket', 'box')).toBe(true);
    expect(claimWebFont('newspaper')).toBe(true);
    expect(claimWebFont('ticket')).toBe(false);
    resetWebFontClaim();
    expect(themeFontUrls('ticket', 'box')).toEqual(['/fonts/fafa-serif-900.woff2', ...themeFontUrls('ticket')]);
    expect(themeFontUrls('roundtable', 'hall')).toEqual(themeFontUrls('roundtable'));
    expect(themeFontUrls('broadcast', 'wall')).toEqual(themeFontUrls('broadcast'));
  });
  it('場景底色上的大標：任何主色都看得清楚（大字的對比 3 以上）', () => {
    for (const theme of THEMES) for (let n = 0; n < 4096; n += 7) {
      const c = `#${n.toString(16).padStart(3, '0').replace(/./g, '$&$&')}`;
      expect(contrast(popColor(theme, c), themeVars(theme, c, 'tool')['--ground']!), `${theme} ${c}`).toBeGreaterThanOrEqual(3);
    }
  });

  it('每個主題剛好一個中文字型檔（控台會存起來，離線時舞台也有）；圓桌與摸彩券的只給舞台用', () => {
    for (const theme of THEMES) expect(themeFontUrls(theme).filter((u) => /serif-900|sans-900/.test(u)), theme).toEqual([THEME_FONTS[theme].cjk]);
    expect(THEMES.filter((t) => THEME_FONTS[t].stageOnly)).toEqual(['roundtable', 'ticket', 'blank']);
    expect(themeFontUrls('nope')).toEqual(themeFontUrls('roundtable'));
  });
});

describe('背景圖上的遮罩（AC-CON-10）', () => {
  const parse = (v: string) => { const m = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/.exec(v)!; return { hex: `#${m.slice(1, 4).map((n) => Number(n).toString(16).padStart(2, '0')).join('')}`, a: Number(m[4]) }; };
  it('任何主色、任何圖（全黑全白都算）：字的對比 4.5 以上，大標 3 以上；最淡時仍透出三成以上', () => {
    for (const theme of THEMES.filter((t) => t !== 'blank')) for (let n = 0; n < 4096; n += 13) for (const shade of [0, 50, 100]) {
      const c = `#${n.toString(16).padStart(3, '0').replace(/./g, '$&$&')}`, at = `${theme} ${c} ${shade}`;
      const v = { ...themeVars(theme, c, 'tool'), ...photoVars(theme, c, shade, true) };
      const veil = parse(v['--veil']!), brand = parse(v['--veil-brand']!), dark = parse(v['--veil-dark']!);
      for (const ink of ['--on-ground', '--mute-ground', '--line']) expect(worstOver(veil.hex, veil.a, v[ink]!), `${at} ${ink}`).toBeGreaterThanOrEqual(4.5);
      expect(worstOver(veil.hex, veil.a, v['--pop']!), `${at} pop`).toBeGreaterThanOrEqual(3);
      expect(worstOver(brand.hex, brand.a, v['--on-brand']!), `${at} brand`).toBeGreaterThanOrEqual(4.5);
      expect(worstOver(dark.hex, dark.a, '#fff4ea'), `${at} dark`).toBeGreaterThanOrEqual(4.5);
      if (shade === 0) for (const x of [veil, brand, dark]) expect(x.a, at).toBeLessThanOrEqual(0.7);
      if (shade === 100) expect(veil.a).toBeGreaterThanOrEqual(0.9);
      // 主色字：號外與轉播直接放在底上，放在卡片上時也要夠
      // 宴會廳場內大螢幕上的字（審查回歸：白字配到淺色遮罩）
      const photo = scenePhoto({ theme, primary: c, bg: '/x', shade })!, led = parse(photo.veil);
      expect(worstOver(led.hex, led.a, photo.ink), `${at} led`).toBeGreaterThanOrEqual(4.5);
      const wall = parse(v['--veil-wall']!);
      expect(wall.a, at).toBeGreaterThanOrEqual(0.8);
      expect(contrast(v['--accent']!, v['--card']!), `${at} accent`).toBeGreaterThanOrEqual(4.5);
      if (theme === 'newspaper' || theme === 'broadcast') expect(worstOver(veil.hex, veil.a, v['--accent']!), `${at} accent`).toBeGreaterThanOrEqual(4.5);
    }
  // 逐一算過近兩千種顏色：雲端機器慢，預設的 5 秒不夠
  }, 30_000);
  it('沒有背景圖時什麼都不加', () => {
    expect(photoStyle({ theme: 'ticket', primary: '#c8200f', bg: null, shade: 50 })).toEqual({});
    expect(photoStyle({ theme: 'ticket', primary: '#c8200f', bg: '/x' })).toMatchObject({ '--photo': 'url("/x")' });
  });
});

describe('空白主題的背景（AC-CUS-11）', () => {
  it('遮罩拉到 0 就完全不蓋；太亮的圖算得出要加深到多少，照著調就看得清楚', () => {
    expect(photoStyle({ theme: 'blank', primary: '#2a5fe8', bg: '/x', shade: 0 })['--veil']).toMatch(/, 0\)$/);
    expect(photoStyle({ theme: 'blank', primary: '#2a5fe8', bg: null })).toEqual({ '--photo': 'none', '--veil': 'transparent' });
    expect(blankContrast('#ffffff', 0)).toBeLessThan(4.5);
    expect(blankShadeFor('#101010')).toBe(0);
    for (const px of ['#ffffff', '#ffe066', '#9ad0ff', '#808080']) {
      const n = blankShadeFor(px);
      expect(blankContrast(px, n), px).toBeGreaterThanOrEqual(4.5);
      expect(blankContrast(px, n - 5), px).toBeLessThan(4.5);
    }
  });
});
