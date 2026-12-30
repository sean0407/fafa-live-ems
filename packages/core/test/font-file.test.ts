import { describe, expect, it } from 'vitest';
import { buildLook, FONT_FILE_MAX_BYTES, FONT_NAME_MAX, fontName, publicLook, readFontFile } from '../src';

/** 檔頭合格的 WOFF2：長度那一格和實際一樣 */
const woff2 = (() => { const b = new Uint8Array(1200), v = new DataView(b.buffer); v.setUint32(0, 0x774f4632); v.setUint32(4, 0x00010000); v.setUint32(8, b.length); v.setUint16(12, 9); return b; })();
/** 只有目錄的 TTF／OTF：每張表 4 個位元組 */
function sfnt(head: number, tables = ['cmap', 'glyf', 'head', 'hhea', 'hmtx', 'maxp']): Uint8Array {
  const b = new Uint8Array(12 + tables.length * 20), v = new DataView(b.buffer);
  v.setUint32(0, head); v.setUint16(4, tables.length);
  tables.forEach((t, i) => {
    for (let k = 0; k < 4; k++) b[12 + i * 16 + k] = t.charCodeAt(k);
    v.setUint32(12 + i * 16 + 8, 12 + tables.length * 16 + i * 4); v.setUint32(12 + i * 16 + 12, 4);
  });
  return b;
}
const pad = (b: Uint8Array, n: number) => { const out = new Uint8Array(n); out.set(b); return out; };

describe('公司字型檔（AC-CUS-04）', () => {
  it('WOFF2、TTF、OTF 收得下', () => {
    expect(readFontFile(woff2)).toEqual({ type: 'font/woff2' });
    expect(readFontFile(sfnt(0x00010000))).toEqual({ type: 'font/ttf' });
    expect(readFontFile(sfnt(0x74727565))).toEqual({ type: 'font/ttf' });
    expect(readFontFile(sfnt(0x4f54544f, ['CFF ', 'cmap', 'head', 'hhea', 'hmtx', 'maxp']))).toEqual({ type: 'font/otf' });
    expect(readFontFile(pad(sfnt(0x00010000), FONT_FILE_MAX_BYTES))).toEqual({ type: 'font/ttf' });
  });
  it('不收的都說得出是哪一種問題', () => {
    const cut = woff2.slice(0, woff2.length - 10);
    const half = sfnt(0x00010000); new DataView(half.buffer).setUint32(12 + 12, 9_999_999);
    const cases: [string, Uint8Array, string][] = [
      ['空的', new Uint8Array(0), 'empty'], ['太大', pad(woff2, FONT_FILE_MAX_BYTES + 1), 'large'], ['圖片', pad(Uint8Array.of(0x89, 0x50, 0x4e, 0x47), 64), 'kind'], ['WOFF1', pad(Uint8Array.of(0x77, 0x4f, 0x46, 0x46), 64), 'kind'],
      ['只有幾個位元組', Uint8Array.of(0, 1, 0, 0), 'kind'], ['字型集', pad(Uint8Array.of(0x74, 0x74, 0x63, 0x66), 64), 'collection'], ['WOFF2 少一截', cut, 'broken'], ['表超出檔案', half, 'broken'],
      ['沒有字的外形', sfnt(0x00010000, ['cmap', 'head', 'hhea', 'hmtx', 'maxp']), 'broken'], ['目錄超出檔案', sfnt(0x00010000).slice(0, 40), 'broken'],
    ];
    for (const [why, bytes, problem] of cases) expect(readFontFile(bytes), why).toEqual({ problem });
  });
  it('名稱：去掉副檔名與看不見的字；太長就截；空的有預設', () => {
    expect(fontName('公司 標準字.WOFF2')).toBe('公司 標準字');
    expect(fontName('a\u202eb\u0000c.ttf')).toBe('a b c');
    expect([...fontName('𠮷'.repeat(99))]).toHaveLength(FONT_NAME_MAX);
    for (const v of ['', '.otf', ' \n ']) expect(fontName(v)).toBe('公司字型');
  });
  it('外觀資料：選了公司字型但檔案不在了，當作沒選；公開的外觀不帶字型名稱', () => {
    const id = '11111111-1111-4111-8111-111111111111', hash = 'a'.repeat(16);
    expect(buildLook(id, { font: 'own', fontFile: { hash, name: '甲' } })).toMatchObject({ font: 'own', fontHash: hash, fontName: '甲' });
    for (const fontFile of [undefined, null, { hash: 'x' }, 'x']) expect(buildLook(id, { font: 'own', fontFile })).toMatchObject({ font: null, fontHash: null, fontName: null });
    expect(buildLook(id, { font: 'kai', fontFile: { hash, name: '甲' } })).toMatchObject({ font: 'kai', fontHash: hash });
    expect(JSON.stringify(publicLook(buildLook(id, { font: 'own', fontFile: { hash, name: '甲公司字' } })))).not.toContain('甲公司字');
  });
});
