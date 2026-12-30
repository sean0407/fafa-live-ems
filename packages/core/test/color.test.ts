import { DEFAULT_WINNER_DISPLAY } from '../src/winner';
import { describe, expect, it } from 'vitest';
import { bgOf, buildLook, contrast, flatLook, lookColors, luminance, normalizeHex, readableOn, sniffImage, imageSize, titleSize, publicLook } from '../src/color';

describe('主色上的文字顏色（AC-PLT-09）', () => {
  // 很淺、很深、很鮮豔，還有黑白都勉強的中間色
  const EXTREME = ['#ffffff', '#000000', '#ffff00', '#00ff00', '#ff0000', '#0000ff', '#ff00ff', '#00ffff', '#777777', '#fefefe', '#010101', '#808000', '#e4572e', '#757575', '#767676'];

  it('10 種以上的極端主色，自動選的文字顏色對比都在 4.5 以上', () => {
    for (const color of EXTREME) {
      const { primary, onPrimary } = lookColors(color);
      expect(contrast(primary, onPrimary), color).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('掃過 4,096 種顏色，沒有任何一種低於 4.5', () => {
    let worst = 21;
    for (let n = 0; n < 4096; n++) {
      const hex = `#${n.toString(16).padStart(3, '0')}`;
      const color = normalizeHex(hex)!;
      worst = Math.min(worst, contrast(color, readableOn(color)));
    }
    expect(worst).toBeGreaterThanOrEqual(4.5);
  });

  it('淺色配黑字、深色配白字', () => {
    expect(readableOn('#ffff00')).toBe('#000000');
    expect(readableOn('#ffffff')).toBe('#000000');
    expect(readableOn('#000080')).toBe('#ffffff');
    expect(readableOn('#000000')).toBe('#ffffff');
  });

  it('亮度與對比的算法符合標準：黑白是 21，同色是 1', () => {
    expect(luminance('#000000')).toBe(0);
    expect(luminance('#ffffff')).toBeCloseTo(1, 10);
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 10);
    expect(contrast('#123456', '#123456')).toBe(1);
    expect(contrast('#777777', '#ffffff')).toBeCloseTo(4.48, 2);
  });

  it('顏色的寫法：接受 #RGB、大寫、空白；其他一律不收', () => {
    expect(normalizeHex(' #ABCDEF ')).toBe('#abcdef');
    expect(normalizeHex('#0f8')).toBe('#00ff88');
    for (const bad of ['red', '#12345', '#1234567', 'abcdef', '#gggggg', 'rgb(0,0,0)', '', null, 123, '#fff;background:url(x)']) {
      expect(normalizeHex(bad), String(bad)).toBeNull();
    }
    expect(lookColors('url(javascript:alert(1))')).toEqual({ primary: '#d9232e', onPrimary: '#ffffff' });
  });
});

describe('給畫面的主視覺', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  it('立體場景由主題決定，號外沒有；沒選主色時用場景的預設色；關掉就回到平面版的顏色', () => {
    const at = (theme: string, flat?: unknown) => { const l = buildLook(id, { theme, flat }); return [l.scene, l.primary]; };
    expect(['roundtable', 'ticket', 'broadcast', 'newspaper'].map((t) => at(t))).toEqual([['hall', '#d9232e'], ['box', '#c8200f'], ['wall', '#ff3b30'], [null, '#c4301b']]);
    expect(['roundtable', 'ticket', 'broadcast', 'newspaper'].map((t) => at(t, true))).toEqual([[null, '#d9232e'], [null, '#0c5a47'], [null, '#ffd60a'], [null, '#c4301b']]);
    // 只認 true：怪值當作沒設定
    for (const odd of ['true', 1, null, {}]) expect(at('ticket', odd), JSON.stringify(odd)).toEqual(['box', '#c8200f']);
    // 自己選的主色不受影響；不必登入就讀得到的那一份不含開關
    expect(buildLook(id, { theme: 'ticket', flat: true, primary: '#123456' }).primary).toBe('#123456');
    expect(publicLook(buildLook(id, { theme: 'ticket', flat: true }))).not.toHaveProperty('flat');
  });
  it('圖片網址帶雜湊；沒有的是 null；沒選主色用預設', () => {
    expect(buildLook(id, { primary: '#000080', trial: false, assets: { logo: '0123456789abcdef', bg_small: 'fedcba9876543210' } })).toEqual({
      theme: 'roundtable', scene: 'hall', flat: false, primary: '#000080', onPrimary: '#ffffff', custom: true, trial: false, rehearsal: false,
      logo: `/api/look/${id}/logo-0123456789abcdef`, bg: null, bgSmall: `/api/look/${id}/bg_small-fedcba9876543210`, bgs: {}, shade: 60, seatmap: null,
      winner: DEFAULT_WINNER_DISPLAY, rules: null, claim: null, texts: {}, layout: {}, font: null, fontHash: null, fontName: null,
    });
    expect(buildLook(id, null)).toEqual({ theme: 'roundtable', scene: 'hall', flat: false, primary: '#d9232e', onPrimary: '#ffffff', custom: false, trial: true, rehearsal: false, logo: null, bg: null, bgSmall: null, bgs: {}, shade: 60, seatmap: null, winner: DEFAULT_WINNER_DISPLAY, rules: null, claim: null, texts: {}, layout: {}, font: null, fontHash: null, fontName: null });
  });
  it('空白主題：每個畫面可以有自己的背景，沒有的用共用那一張；手機不放背景圖；其他主題不看單獨的', () => {
    const h = (c: string) => c.repeat(16), assets = { bg: h('a'), bg_small: h('b'), bg_draw: h('c'), bg_quiz: 'x' };
    const blank = buildLook(id, { theme: 'blank', assets });
    expect(blank).toMatchObject({ scene: null, bgSmall: null, bgs: { draw: `/api/look/${id}/bg_draw-${h('c')}` } });
    expect(bgOf(blank, 'draw')).toBe(blank.bgs.draw);
    expect(bgOf(blank, 'quiz')).toBe(blank.bg);
    // 共用的拿掉了，單獨換的還在
    expect(bgOf(buildLook(id, { theme: 'blank', assets: { bg_draw: h('c') } }), 'draw')).toBe(blank.bgs.draw);
    const ticket = buildLook(id, { theme: 'ticket', assets });
    expect(bgOf(ticket, 'draw')).toBe(ticket.bg);
    expect(ticket.bgSmall).toContain('bg_small');
  });
  it('遮罩濃度：0 到 100 的整數，0 是最淡；沒設定或亂填當成預設 60', () => {
    for (const [v, n] of [[0, 0], [45, 45], [100, 100], [101, 60], [-1, 60], [2.5, 60], ['30', 60], [null, 60], [undefined, 60]] as const) expect(buildLook(id, { shade: v }).shade, String(v)).toBe(n);
  });
  it('資料庫裡的值不對勁（不是雜湊）就當成沒有，不會拼進網址', () => {
    expect(buildLook(id, { assets: { logo: '../../etc/passwd', bg: 123 } })).toMatchObject({ logo: null, bg: null });
  });
});

describe('看檔案開頭認圖片', () => {
  const bytes = (...v: number[]) => new Uint8Array([...v, 0, 0, 0, 0, 0, 0, 0, 0]);
  it('PNG、JPEG、WebP 認得出來；SVG、HTML、GIF、空檔不收', () => {
    expect(sniffImage(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toBe('image/png');
    expect(sniffImage(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe('image/jpeg');
    expect(sniffImage(new Uint8Array([...new TextEncoder().encode('RIFF'), 1, 2, 3, 4, ...new TextEncoder().encode('WEBP')]))).toBe('image/webp');
    for (const text of ['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', '<!doctype html>', 'GIF89a', '', 'RIFF1234WAVE']) {
      expect(sniffImage(new TextEncoder().encode(text)), text).toBeNull();
    }
  });
});

describe('圖片尺寸與標題字級', () => {
  const png = (w: number, h: number) => {
    const b = new Uint8Array(33);
    b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    new DataView(b.buffer).setUint32(16, w);
    new DataView(b.buffer).setUint32(20, h);
    return b;
  };
  const jpeg = (w: number, h: number) => new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, // APP0（長度 4）
    0xff, 0xc2, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 0, 0, 0,
  ]);
  const webp = (kind: 'VP8X' | 'VP8L', w: number, h: number) => {
    const b = new Uint8Array(40);
    b.set(new TextEncoder().encode('RIFF'), 0);
    b.set(new TextEncoder().encode('WEBP'), 8);
    b.set(new TextEncoder().encode(kind), 12);
    if (kind === 'VP8X') {
      b[24] = (w - 1) & 255; b[25] = ((w - 1) >> 8) & 255; b[26] = ((w - 1) >> 16) & 255;
      b[27] = (h - 1) & 255; b[28] = ((h - 1) >> 8) & 255; b[29] = ((h - 1) >> 16) & 255;
    } else {
      b[20] = 0x2f;
      const bits = (w - 1) | ((h - 1) << 14);
      b[21] = bits & 255; b[22] = (bits >> 8) & 255; b[23] = (bits >> 16) & 255; b[24] = (bits >> 24) & 255;
    }
    return b;
  };
  it('從檔頭讀出寬高：PNG、JPEG、WebP', () => {
    expect(imageSize(png(1920, 1080))).toEqual({ width: 1920, height: 1080 });
    expect(imageSize(png(40000, 30000))).toEqual({ width: 40000, height: 30000 });
    expect(imageSize(jpeg(2560, 1440))).toEqual({ width: 2560, height: 1440 });
    expect(imageSize(webp('VP8X', 1024, 768))).toEqual({ width: 1024, height: 768 });
    expect(imageSize(webp('VP8L', 600, 400))).toEqual({ width: 600, height: 400 });
  });
  it('讀不出尺寸的（不是圖、檔頭不完整、寬高是 0）回 null', () => {
    for (const b of [new Uint8Array(0), new TextEncoder().encode('<svg></svg>'), png(0, 100), png(100, 0), new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1]), png(10, 10).subarray(0, 20)]) {
      expect(imageSize(b)).toBeNull();
    }
  });
  it('活動名稱越長，舞台標題用越小的字級', () => {
    expect(titleSize('2027 尾牙')).toBe('s');
    expect(titleSize('一'.repeat(12))).toBe('s');
    expect(titleSize('一'.repeat(13))).toBe('m');
    expect(titleSize('一'.repeat(24))).toBe('m');
    expect(titleSize('一'.repeat(25))).toBe('l');
    expect(titleSize('一'.repeat(50))).toBe('l');
    expect(titleSize('一'.repeat(51))).toBe('xl');
    expect(titleSize('一'.repeat(100))).toBe('xl');
  });
  it('演不動立體場景的電腦：預設主色換回平面版的；主辦自己選的不動', () => {
    const at = (raw: object) => flatLook(publicLook(buildLook('11111111-1111-4111-8111-111111111111', raw)));
    expect(at({ theme: 'broadcast' })).toMatchObject({ primary: '#ffd60a', onPrimary: '#000000', scene: 'wall' });
    expect(at({ theme: 'ticket' }).primary).toBe('#0c5a47');
    expect(at({ theme: 'broadcast', primary: '#123e9c' }).primary).toBe('#123e9c');
    expect(at({ theme: 'broadcast', primary: '#ff3b30' }).primary, '自己選的剛好和預設一樣').toBe('#ff3b30');
    expect(at({ theme: 'newspaper' }).primary).toBe('#c4301b');
    expect(at({ theme: 'ticket', flat: true }).primary).toBe('#0c5a47');
  });
  it('公開給舞台與手機的主視覺不含後台才需要的欄位', () => {
    const full = buildLook('11111111-1111-4111-8111-111111111111', { primary: '#000080', assets: {}, trial: true });
    expect(Object.keys(publicLook(full)).sort()).toEqual(['bg', 'bgSmall', 'bgs', 'claim', 'custom', 'font', 'fontHash', 'layout', 'logo', 'onPrimary', 'primary', 'rehearsal', 'rules', 'scene', 'seatmap', 'shade', 'texts', 'theme', 'trial', 'winner']);
    // 彩排的分身活動：只有明確是 true 才標示
    expect(publicLook(buildLook('11111111-1111-4111-8111-111111111111', { rehearsal: true })).rehearsal).toBe(true);
    expect(publicLook(buildLook('11111111-1111-4111-8111-111111111111', { rehearsal: 'yes' })).rehearsal).toBe(false);
  });
});
