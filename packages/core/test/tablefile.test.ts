import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { buildRoster, guessMapping } from '../src/roster';
import { decodeText, MAX_FILE_BYTES, parseCsv, TableFileError, tableFileMessage } from '../src/tablefile';
import { excelSerialToDate, readSheet, readXlsx, writeXlsx } from '../src/xlsx';

const utf8 = (s: string) => new TextEncoder().encode(s);

describe('CSV', () => {
  it('UTF-8 有沒有 BOM 都讀得到中文', () => {
    const body = utf8('員工編號,姓名\n00123,王小明\n');
    expect(parseCsv(decodeText(body).text)).toEqual([['員工編號', '姓名'], ['00123', '王小明']]);
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...body]);
    expect(decodeText(withBom).encoding).toBe('utf-8');
    expect(parseCsv(decodeText(withBom).text)[0]![0]).toBe('員工編號');
  });
  describe('舊系統的造字（Big5 造字區）', () => {
    // Node 把造字區解成私用區的碼位；瀏覽器照香港字集等解成別的正常字。這裡換成瀏覽器的解法（只列用到的幾個）
    const BROWSER: Record<number, string> = { 0xfa40: '\u{20547}', 0xfe40: '\u5159', 0x8e40: '\u{2010c}', 0xa040: '\u62ab', 0xc6e7: '\u3041', 0xc840: '\u0401', 0xc6a3: '\u2462' };
    beforeEach(() => {
      const Real = TextDecoder;
      vi.stubGlobal('TextDecoder', class {
        private readonly real: TextDecoder;
        constructor(private readonly label: string, options?: TextDecoderOptions) { this.real = new Real(label, options); }
        decode(b: Uint8Array): string {
          if (this.label !== 'big5') return this.real.decode(b);
          let out = '';
          for (let i = 0; i < b.length; i++) {
            const two = b[i]! * 256 + (b[i + 1] ?? 0);
            if (b[i]! < 0x80) out += String.fromCharCode(b[i]!); else { out += BROWSER[two] ?? this.real.decode(b.subarray(i, i + 2)); i += 1; }
          }
          return out;
        }
      });
    });
    afterEach(() => { vi.unstubAllGlobals(); });

    it('審查回歸：解出來是別的正常字，要記下來；字照解出來的，不改', () => {
      for (const [code, char] of Object.entries(BROWSER)) {
        const d = decodeText(new Uint8Array([0xa4, 0xfd, Number(code) >> 8, Number(code) & 255, 0xa9, 0xfa]));
        expect([d.encoding, d.text, d.replaced]).toEqual(['big5', `王${char}明`, [char]]);
      }
      expect(decodeText(new Uint8Array([0xfa, 0x40, 0xfa, 0x40, 0xa4, 0xfd])).replaced).toEqual(['\u{20547}']);
    });
    it('審查回歸：名單檢查把那一格列出來請主辦確認，不擋；改掉就不再提醒；整理後長得像的字（③ 和 3）不誤報', () => {
      // 姓名,部門 / 王〔造字〕明,A / 王小明,3 / 王小明,〔C6A3〕
      const bytes = new Uint8Array([0xa9, 0x6d, 0xa6, 0x57, 0x2c, 0xb3, 0xa1, 0xaa, 0xf9, 0x0a, 0xa4, 0xfd, 0xfa, 0x40, 0xa9, 0xfa, 0x2c, 0x41, 0x0a,
        0xa4, 0xfd, 0xa4, 0x70, 0xa9, 0xfa, 0x2c, 0x33, 0x0a, 0xa4, 0xfd, 0xa4, 0x40, 0x2c, 0xc6, 0xa3, 0x0a]);
      const { text, replaced } = decodeText(bytes);
      const table = parseCsv(text);
      const mapping = guessMapping(table[0]!);
      const got = buildRoster(table, mapping, [], { replaced });
      expect(got.problems).toEqual([]);
      expect(got.rows.map((r) => r.name)).toEqual(['王\u{20547}明', '王小明', '王一']);
      expect(got.notices).toEqual([
        { line: 2, field: 'name', kind: 'replaced', message: '姓名有舊系統的造字，可能變成別的字。' },
        { line: 4, field: 'department', kind: 'replaced', message: '部門有舊系統的造字，可能變成別的字。' },
      ]);
      const fixed = table.map((r, i) => (i === 1 ? ['王大明', 'A'] : r));
      expect(buildRoster(fixed, mapping, [2], { replaced }).notices.map((n) => n.line)).toEqual([4]);
    });
  });
  it('一般的 Big5 字不算：常用字、次常用字、標點、倚天擴充的七個字，第二個位元組剛好像造字區的也不會看錯', () => {
    // 王小明、堃（次常用）、恒裏墻粧嫺（F9D6–F9FE）、全形逗號；「一」是 A4 40，後面接 ASCII
    const usual = [0xa4, 0xfd, 0xa4, 0x70, 0xa9, 0xfa, 0xd2, 0xc3, 0xf9, 0xd6, 0xf9, 0xda, 0xf9, 0xdc, 0xa1, 0x41, 0xa4, 0x40, 0x41, 0x2c, 0xc6, 0x40, 0xc6, 0x7e, 0xc9, 0x40, 0xa4, 0xfa, 0xa4, 0xfe, 0x40];
    const d = decodeText(new Uint8Array(usual));
    expect([d.encoding, d.replaced]).toEqual(['big5', []]);
    expect(d.text).not.toContain('\uFFFD');
    expect(decodeText(new TextEncoder().encode('姓名\n王𠕇明\n')).replaced).toEqual([]);
  });
  it('Big5（舊版 Excel 存的 CSV）自動辨識', () => {
    // 「姓名,王小明」的 Big5 編碼
    const big5 = new Uint8Array([0xa9, 0x6d, 0xa6, 0x57, 0x2c, 0xa4, 0xfd, 0xa4, 0x70, 0xa9, 0xfa]);
    const d = decodeText(big5);
    expect(d.encoding).toBe('big5');
    expect(parseCsv(d.text)).toEqual([['姓名', '王小明']]);
  });
  it('UTF-16（Excel 的 Unicode 文字，用 Tab 分隔）', () => {
    const s = '姓名\t桌次\r\n王小明\t第 1 桌\r\n';
    const bytes = new Uint8Array(2 + s.length * 2);
    bytes[0] = 0xff; bytes[1] = 0xfe;
    for (let i = 0; i < s.length; i++) { bytes[2 + i * 2] = s.charCodeAt(i) & 0xff; bytes[3 + i * 2] = s.charCodeAt(i) >> 8; }
    expect(parseCsv(decodeText(bytes).text)).toEqual([['姓名', '桌次'], ['王小明', '第 1 桌']]);
  });
  it('引號裡的逗號、換行、兩個引號；三種換行；最後一列沒有換行', () => {
    expect(parseCsv('a,"b,1","c\nd","e""f"\r\n1,2,3,4\r5,6,7,8')).toEqual([['a', 'b,1', 'c\nd', 'e"f'], ['1', '2', '3', '4'], ['5', '6', '7', '8']]);
  });
  it('開頭的 0 不會消失', () => {
    expect(parseCsv('員工編號\n007\n')[1]).toEqual(['007']);
  });
  it('超過列數上限就停', () => {
    expect(() => parseCsv('x\n'.repeat(50), 10)).toThrow(TableFileError);
  });
});

/** 自己組一個 .xlsx：共用字串、數字格式、日期都由測試指定。 */
function fakeXlsx(sheet: string, opts: { shared?: string; styles?: string; workbook?: string; rels?: string; merges?: string[] } = {}): Uint8Array {
  const files: Record<string, Uint8Array> = {
    'xl/workbook.xml': strToU8(opts.workbook ?? '<workbook xmlns:r="x"><sheets><sheet name="名單" sheetId="1" r:id="rId7"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8(opts.rels ?? '<Relationships><Relationship Id="rId7" Type="t" Target="worksheets/data.xml"/></Relationships>'),
    'xl/worksheets/data.xml': strToU8(`<worksheet><sheetData>${sheet}</sheetData>${opts.merges ? `<mergeCells count="${opts.merges.length}">${opts.merges.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>` : ''}</worksheet>`),
  };
  if (opts.shared) files['xl/sharedStrings.xml'] = strToU8(`<sst>${opts.shared}</sst>`);
  if (opts.styles) files['xl/styles.xml'] = strToU8(opts.styles);
  return zipSync(files);
}

describe('Excel（.xlsx）', () => {
  it('寫出去再讀回來內容一樣；文字欄的 00123 不會變成 123', () => {
    const bytes = writeXlsx([{ name: '名單', rows: [['員工編號', '姓名', '桌次'], ['00123', '王小明 & <測試>', '01'], [null, '=1+1', 5]], textColumns: [0, 2] }]);
    expect(readXlsx(bytes)).toEqual([['員工編號', '姓名', '桌次'], ['00123', '王小明 & <測試>', '01'], ['', '=1+1', '5']]);
  });
  it('共用字串、分段文字接起來、注音標示不算進去', () => {
    const shared = '<si><t>姓名</t></si><si><r><t>王</t></r><r><t xml:space="preserve">小明</t></r><rPh sb="0" eb="1"><t>ㄨㄤˊ</t></rPh></si>';
    const sheet = '<row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c></row>';
    expect(readXlsx(fakeXlsx(sheet, { shared }))).toEqual([['姓名'], ['王小明']]);
  });
  it('數字儲存格用「00000」格式時照格式補零；很長的數字不會變成科學記號', () => {
    const styles = '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="00000"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>';
    const sheet = '<row r="1"><c r="A1" s="1"><v>123</v></c><c r="B1"><v>1.23456789012E11</v></c><c r="C1"><v>42</v></c></row>';
    expect(readXlsx(fakeXlsx(sheet, { styles }))).toEqual([['00123', '123456789012', '42']]);
  });
  it('日期儲存格轉成 YYYY-MM-DD（內建格式與自訂格式）', () => {
    const styles = '<styleSheet><numFmts><numFmt numFmtId="165" formatCode="yyyy&quot;年&quot;m&quot;月&quot;d&quot;日&quot;"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="165"/></cellXfs></styleSheet>';
    const sheet = '<row r="1"><c r="A1" s="1"><v>43835</v></c><c r="B1" s="2"><v>43835.5</v></c><c r="C1"><v>43835</v></c></row>';
    expect(readXlsx(fakeXlsx(sheet, { styles }))).toEqual([['2020-01-05', '2020-01-05', '43835']]);
    expect(excelSerialToDate(1, false)).toBe('1899-12-31');
    expect(excelSerialToDate(-5)).toBeNull();
  });
  it('中間空的儲存格與空的列位置不會跑掉；公式取算好的值', () => {
    const sheet = '<row r="1"><c r="A1" t="inlineStr"><is><t>a</t></is></c><c r="C1" t="str"><f>A1&amp;"x"</f><v>ax</v></c></row><row r="3"><c r="B3" t="b"><v>1</v></c></row>';
    expect(readXlsx(fakeXlsx(sheet))).toEqual([['a', '', 'ax'], [], ['', 'TRUE']]);
  });
  it('不是 .xlsx、舊版 .xls 或加密檔、列數太多都給明確的原因', () => {
    const problem = (fn: () => unknown) => { try { fn(); } catch (e) { return (e as TableFileError).problem; } return 'none'; };
    expect(problem(() => readXlsx(utf8('姓名,桌次')))).toBe('not_xlsx');
    expect(problem(() => readXlsx(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0, 0])))).toBe('old_or_locked');
    expect(problem(() => readXlsx(zipSync({ 'hello.txt': strToU8('x') })))).toBe('not_xlsx');
    const many = Array.from({ length: 30 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}"><v>1</v></c></row>`).join('');
    expect(problem(() => readXlsx(fakeXlsx(many), 10))).toBe('too_many_rows');
  });
  it('解開後太大的檔案不會被解開（防止小檔案解出超大內容）', () => {
    const huge = zipSync({
      'xl/workbook.xml': strToU8('<workbook/>'),
      'xl/worksheets/sheet1.xml': new Uint8Array(41 * 1024 * 1024),
    }, { level: 9 });
    expect(huge.length).toBeLessThan(1024 * 1024);
    let problem = '';
    try { readXlsx(huge); } catch (e) { problem = (e as TableFileError).problem; }
    expect(problem).toBe('too_large');
  });
});

const problemOf = (fn: () => unknown): string => { try { fn(); } catch (e) { return e instanceof TableFileError ? e.problem : `其他錯誤：${String(e)}`; } return 'none'; };

describe('CSV 的上限與壞檔', () => {
  it('雙引號沒有成對：整份拒絕，不會把後面全部吞成一格', () => {
    expect(problemOf(() => parseCsv('姓名,備註\n王小明,"沒關的引號\n李小華,正常\n'))).toBe('bad_csv');
    expect(parseCsv('姓名,備註\n王小明,"有關的引號"\n')).toEqual([['姓名', '備註'], ['王小明', '有關的引號']]);
  });
  it('最後一列沒有換行時也算進列數上限', () => {
    expect(problemOf(() => parseCsv('a\nb\nc', 2))).toBe('too_many_rows');
    expect(parseCsv('a\nb', 2)).toEqual([['a'], ['b']]);
  });
  it('欄數超過 60 欄而且有內容就拒絕；只是尾巴多了空的逗號不算', () => {
    expect(problemOf(() => parseCsv(`${Array.from({ length: 61 }, (_, i) => `c${i}`).join(',')}\n`))).toBe('too_wide');
    expect(parseCsv(`a,b${','.repeat(80)}\n`)[0]!.slice(0, 2)).toEqual(['a', 'b']);
  });
  it('單一儲存格太長、整份太大都拒絕', () => {
    expect(problemOf(() => parseCsv(`姓名\n${'x'.repeat(2001)}\n`))).toBe('too_large');
    expect(problemOf(() => parseCsv(`姓名\n"${'x'.repeat(2001)}"\n`))).toBe('too_large');
    expect(problemOf(() => parseCsv('x'.repeat(MAX_FILE_BYTES + 1)))).toBe('too_large');
  });
});

describe('Excel 的上限與壞檔', () => {
  const row = (n: number, cells: string) => `<row r="${n}">${cells}</row>`;
  it('公式的結果是錯誤、或沒有存算好的值：指出是哪一格，不當成空白', () => {
    const err = (sheet: string) => { try { readXlsx(fakeXlsx(sheet)); } catch (e) { return e as TableFileError; } return null; };
    const a = err(row(1, '<c r="A1" t="inlineStr"><is><t>員工編號</t></is></c>') + row(2, '<c r="A2" t="e"><f>VLOOKUP(1,2,3)</f><v>#N/A</v></c>'));
    expect(a?.problem).toBe('formula');
    expect(a?.detail).toBe('A2');
    expect(tableFileMessage(a!)).toContain('A2');
    expect(err(row(1, '<c r="C1"><f>A1+B1</f></c>'))?.detail).toBe('C1');
    expect(err(row(1, '<c r="C1" t="str"><f>A1</f><v></v></c>'))?.problem).toBe('formula');
    // 有算好的值的公式照常讀
    expect(readXlsx(fakeXlsx(row(1, '<c r="A1"><f>1+1</f><v>2</v></c>')))).toEqual([['2']]);
  });
  it('第 61 欄以後有內容就拒絕（不會默默略過）；只有格式沒有內容的不管', () => {
    expect(problemOf(() => readXlsx(fakeXlsx(row(1, '<c r="A1"><v>1</v></c><c r="BI1"><v>9</v></c>'))))).toBe('too_wide');
    expect(problemOf(() => readXlsx(fakeXlsx(row(1, '<c r="A1"><v>1</v></c><c r="BI1" t="inlineStr"><is><t>x</t></is></c>'))))).toBe('too_wide');
    expect(readXlsx(fakeXlsx(row(1, '<c r="A1"><v>1</v></c><c r="BH1"><v>7</v></c><c r="BI1" s="3"/>')))[0]![59]).toBe('7');
  });
  it('只有格式、沒有資料的空列不算列數（Excel 常在很後面留下這種列）', () => {
    const sheet = row(1, '<c r="A1"><v>1</v></c>') + row(2, '<c r="A2"><v>2</v></c>') + row(7000, '<c r="A7000" s="1"/>') + '<row r="9000" ht="20"/>';
    expect(readXlsx(fakeXlsx(sheet), 10)).toEqual([['1'], ['2']]);
    expect(problemOf(() => readXlsx(fakeXlsx(row(1, '<c r="A1"><v>1</v></c>') + row(11, '<c r="A11"><v>2</v></c>')), 10))).toBe('too_many_rows');
  });
  it('只解開第一張工作表：其他工作表再大也不影響', () => {
    const big = zipSync({
      'xl/workbook.xml': strToU8('<workbook xmlns:r="x"><sheets><sheet name="名單" sheetId="1" r:id="rId1"/><sheet name="舊資料" sheetId="2" r:id="rId2"/></sheets></workbook>'),
      'xl/_rels/workbook.xml.rels': strToU8('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>'),
      'xl/worksheets/sheet1.xml': strToU8('<worksheet><sheetData><row r="1"><c r="A1"><v>5</v></c></row></sheetData></worksheet>'),
      'xl/worksheets/sheet2.xml': new Uint8Array(41 * 1024 * 1024),
      'xl/worksheets/sheet3.xml': new Uint8Array(41 * 1024 * 1024),
    }, { level: 9 });
    expect(readXlsx(big)).toEqual([['5']]);
  });
  it('檔案本身超過 5 MB、裡面的檔案數量多得不合理、工作表路徑指到別的地方：都拒絕', () => {
    const tooBig = new Uint8Array(MAX_FILE_BYTES + 1);
    tooBig.set([0x50, 0x4b, 3, 4]);
    expect(problemOf(() => readXlsx(tooBig))).toBe('too_large');
    const many: Record<string, Uint8Array> = { 'xl/workbook.xml': strToU8('<workbook/>') };
    for (let i = 0; i < 2100; i++) many[`junk/${i}.txt`] = new Uint8Array(0);
    expect(problemOf(() => readXlsx(zipSync(many, { level: 0 })))).toBe('too_large');
    const elsewhere = zipSync({
      'xl/workbook.xml': strToU8('<workbook xmlns:r="x"><sheets><sheet name="x" sheetId="1" r:id="rId1"/></sheets></workbook>'),
      'xl/_rels/workbook.xml.rels': strToU8('<Relationships><Relationship Id="rId1" Target="../docProps/core.xml"/></Relationships>'),
      'docProps/core.xml': strToU8('<x/>'),
    });
    expect(problemOf(() => readXlsx(elsewhere))).toBe('no_sheet');
  });
  it('沒有結尾的標籤重複二十萬次（列、格、內容、文字、連標籤本身都沒關）：很快就處理完，不會卡住', () => {
    const n = 200_000;
    const bad: Record<string, string> = {
      列: '<row r="1"><c r="A1"><v>1</v></c>'.repeat(n),
      格: `<row r="1">${'<c r="A1"><v>1</v>'.repeat(n)}</row>`,
      內容: `<row r="1"><c r="A1">${'<v>1'.repeat(n)}</c></row>`,
      文字: `<row r="1"><c r="A1" t="inlineStr"><is>${'<t>a'.repeat(n)}</is></c></row>`,
      注音: `<row r="1"><c r="A1" t="inlineStr"><is>${'<rPh>a'.repeat(n)}</is></c></row>`,
      標籤沒關: '<row r="1" '.repeat(n),
    };
    const good = '<row r="1"><c r="A1"><v>1</v></c></row>';
    const parts: Record<string, Parameters<typeof fakeXlsx>[1]> = {
      活頁簿設定: { workbook: '<workbookPr '.repeat(n) },
      工作表清單: { workbook: '<sheet '.repeat(n) },
      關聯: { rels: '<Relationship '.repeat(n) },
      樣式: { styles: `<cellXfs>${'<xf '.repeat(n)}</cellXfs>` },
      格式: { styles: '<numFmt '.repeat(n) },
      樣式區塊: { styles: '<cellXfs>'.repeat(n) },
      共用文字: { shared: '<si>'.repeat(n) },
    };
    for (const [name, opts] of Object.entries(parts)) {
      const started = performance.now();
      try { readXlsx(fakeXlsx(good, opts)); } catch { /* 同上 */ }
      expect(performance.now() - started, name).toBeLessThan(3000);
    }
    for (const [name, sheet] of Object.entries(bad)) {
      const started = performance.now();
      try { readXlsx(fakeXlsx(sheet)); } catch { /* 拒絕或讀出部分內容都可以，重點是不卡住 */ }
      expect(performance.now() - started, name).toBeLessThan(3000);
    }
  });
  it('注音標示不算在文字裡；自己關閉的列與格不影響後面的', () => {
    const phonetic = '<si><r><t>東</t></r><rPh sb="0" eb="1"><t>ㄉㄨㄥ</t></rPh><r><t>京</t></r><rPh sb="1" eb="2"><t>ㄐㄧㄥ</t></rPh></si>'.replaceAll('si>', 'is>');
    expect(readXlsx(fakeXlsx(`<row r="1"/><row r="2"><c r="A2"/><c r="B2" t="inlineStr">${phonetic}</c><c r="C2"><v>7</v></c></row>`))).toEqual([[], ['', '東京', '7']]);
  });
});

/** 一列文字儲存格；空字串只留格式（Excel 合併之後，左上以外的格子就是這樣） */
const textRow = (n: number, cells: string[], attrs = '') =>
  `<row r="${n}"${attrs}>${cells.map((v, i) => (v === '' ? `<c r="${String.fromCharCode(65 + i)}${n}" s="1"/>` : `<c r="${String.fromCharCode(65 + i)}${n}" t="inlineStr"><is><t>${v}</t></is></c>`)).join('')}</row>`;

describe('合併儲存格與隱藏的列', () => {
  it('直的合併：範圍內每一列都帶到同一個值，並記下是哪幾格帶下來的', () => {
    const sheet = textRow(1, ['編號', '姓名', '部門', '桌次']) + textRow(2, ['A1', '甲', '業務部', '1']) + textRow(3, ['A2', '乙', '', '']) + textRow(4, ['A3', '丙', '', '']) + textRow(5, ['A4', '丁', '研發部', '2']);
    const got = readSheet(fakeXlsx(sheet, { merges: ['C2:C4', 'D2:D4'] }));
    expect(got.table).toEqual([['編號', '姓名', '部門', '桌次'], ['A1', '甲', '業務部', '1'], ['A2', '乙', '業務部', '1'], ['A3', '丙', '業務部', '1'], ['A4', '丁', '研發部', '2']]);
    expect(got.carried.sort()).toEqual(['3:2', '3:3', '4:2', '4:3']);
    expect(got.hidden).toEqual([]);
  });
  it('橫的合併只給第一欄；橫直一起合併時，每一列也只給第一欄', () => {
    const sheet = textRow(1, ['名單', '', '']) + textRow(2, ['甲', 'x', '']) + textRow(3, ['乙', '', 'y']);
    expect(readSheet(fakeXlsx(sheet, { merges: ['A1:C1', 'B2:C3'] })).table).toEqual([['名單', '', ''], ['甲', 'x', ''], ['乙', 'x', 'y']]);
  });
  it('合併範圍往下拉過頭：沒有別的內容的列還是空白，不會多出人；很大的範圍、看不懂的範圍都不出錯', () => {
    const sheet = textRow(1, ['姓名', '部門']) + textRow(2, ['甲', '業務部']) + textRow(3, ['', '']) + textRow(4, ['乙', '']);
    expect(readSheet(fakeXlsx(sheet, { merges: ['B2:B1048576', 'B2', '', 'ZZZ1:ZZZ9'] })).table).toEqual([['姓名', '部門'], ['甲', '業務部'], [], ['乙', '業務部']]);
    const many = fakeXlsx(sheet, { merges: Array.from({ length: 50_000 }, () => 'A1:XFD1048576') });
    const t = performance.now();
    readSheet(many);
    expect(performance.now() - t).toBeLessThan(2000);
  });
  it('隱藏（或被篩選掉）的列記下列號，內容照樣讀出來', () => {
    const sheet = textRow(1, ['姓名']) + textRow(2, ['甲']) + textRow(3, ['乙'], ' hidden="1"') + textRow(4, ['丙'], ' ht="0" hidden="true"') + textRow(5, ['丁'], ' hidden="0"') + textRow(6, [''], ' hidden="1"');
    const got = readSheet(fakeXlsx(sheet));
    expect(got.table).toEqual([['姓名'], ['甲'], ['乙'], ['丙'], ['丁']]);
    expect(got.hidden).toEqual([3, 4]);
  });
});

describe('CSV 前面有大標題', () => {
  it('第一行沒有分隔符號時，看後面的行決定用哪一種', () => {
    expect(parseCsv('尾牙名單\n姓名\t桌次\n甲\t1\n')).toEqual([['尾牙名單'], ['姓名', '桌次'], ['甲', '1']]);
    expect(parseCsv('姓名\n甲\n')).toEqual([['姓名'], ['甲']]);
  });
});
