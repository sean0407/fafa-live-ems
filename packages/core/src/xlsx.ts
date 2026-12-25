/**
 * 讀寫 Excel 的 .xlsx 檔（名單匯入、範本檔；之後題庫匯入與各種匯出也用這個）。
 * 只做我們需要的部分：讀第一張工作表的文字與數字、寫出簡單的表格。不執行公式、不讀巨集、不解外部連結。
 *
 * .xlsx 是一包壓縮的 XML。這裡只解開需要的那幾個檔，而且每個檔解開後的大小有上限
 *（防止故意做得很小、解開卻很大的檔案把瀏覽器塞爆）。
 */
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { MAX_COLUMNS, MAX_FILE_BYTES, TableFileError, type Sheet, type Table } from './tablefile.js';

const MAX_PART_BYTES = 40 * 1024 * 1024;
/** 一次解開的檔案合計上限、壓縮檔裡最多幾個檔 */
const MAX_TOTAL_BYTES = 60 * 1024 * 1024;
const MAX_ENTRIES = 2000;

function unescapeXml(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_, e: string) => {
    if (e === 'amp') return '&';
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'quot') return '"';
    if (e === 'apos') return "'";
    const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

function escapeXml(s: string): string {
  // XML 1.0 不允許的控制字元直接拿掉
  return s
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(tag);
  return m ? unescapeXml(m[1]!) : undefined;
}

/**
 * 依序找出每一個 <tag …>…</tag> 或 <tag …/>，回傳 [屬性, 內容]。
 * 從頭到尾只掃一遍：用正規表示式找結尾的話，檔案少了結尾標籤時每個開頭都會掃到檔案最後，
 * 幾 MB 的壞檔就能讓瀏覽器卡住好幾分鐘。找不到結尾就停，後面不可能再有完整的。
 */
function* elements(xml: string, tag: string): Generator<[attrs: string, body: string | undefined]> {
  const open = new RegExp(`<${tag}\\b`, 'g');
  const close = `</${tag}>`;
  while (open.exec(xml)) {
    const start = open.lastIndex;
    const end = xml.indexOf('>', start);
    if (end < 0) return;
    if (xml[end - 1] === '/') {
      yield [xml.slice(start, end - 1), undefined];
      open.lastIndex = end + 1;
      continue;
    }
    const stop = xml.indexOf(close, end + 1);
    if (stop < 0) return;
    yield [xml.slice(start, end), xml.slice(end + 1, stop)];
    open.lastIndex = stop + close.length;
  }
}
/** 第一個 <tag> 的屬性；沒有這個標籤是 undefined。 */
function firstAttrs(xml: string, tag: string): string | undefined {
  for (const [attrs] of elements(xml, tag)) return attrs;
  return undefined;
}
/** 第一個 <tag> 的內容。 */
function firstBody(xml: string, tag: string): string | undefined {
  for (const [, body] of elements(xml, tag)) return body;
  return undefined;
}

/** 一個 <si> 或 <is> 裡的文字：把各段 <t> 接起來，注音標示（<rPh>）不算。 */
function richText(xml: string): string {
  let body = xml;
  if (body.includes('<rPh')) {
    // 注音標示裡面也有 <t>，整段拿掉再讀
    const parts = body.split('</rPh>');
    body = parts.map((p, i) => (i < parts.length - 1 && p.includes('<rPh') ? p.slice(0, p.indexOf('<rPh')) : p)).join('');
  }
  let out = '';
  for (const [, t] of elements(body, 't')) out += unescapeXml(t ?? '');
  return out;
}

function columnIndex(ref: string): number {
  let n = 0;
  for (let i = 0; i < ref.length; i++) {
    const c = ref.charCodeAt(i);
    if (c < 65 || c > 90) break;
    n = n * 26 + (c - 64);
  }
  return n - 1;
}

type CellStyle = { kind: 'general' } | { kind: 'date' } | { kind: 'zeros'; width: number };

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58]);

function styleOfFormat(id: number, code: string | undefined): CellStyle {
  if (code === undefined) return BUILTIN_DATE_FORMATS.has(id) ? { kind: 'date' } : { kind: 'general' };
  // 拿掉引號裡的字與方括號（顏色、地區），剩下的才是格式本身
  const bare = code.replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '').replace(/\\./g, '');
  if (/^0+$/.test(bare)) return { kind: 'zeros', width: bare.length };
  if (/[yd]/i.test(bare) || (/m/i.test(bare) && !/[hs]/i.test(bare))) return { kind: 'date' };
  return { kind: 'general' };
}

function readStyles(xml: string | undefined): CellStyle[] {
  if (!xml) return [];
  const custom = new Map<number, string>();
  for (const [numFmt] of elements(xml, 'numFmt')) {
    const id = Number(attr(numFmt, 'numFmtId'));
    const code = attr(numFmt, 'formatCode');
    if (Number.isFinite(id) && code !== undefined) custom.set(id, code);
  }
  const block = firstBody(xml, 'cellXfs') ?? '';
  const styles: CellStyle[] = [];
  for (const [xf] of elements(block, 'xf')) {
    const id = Number(attr(xf, 'numFmtId') ?? 0);
    styles.push(styleOfFormat(id, custom.get(id)));
  }
  return styles;
}

/** Excel 的日期序號轉成 YYYY-MM-DD。 */
export function excelSerialToDate(serial: number, date1904 = false): string | null {
  if (!Number.isFinite(serial)) return null;
  const days = Math.floor(serial) + (date1904 ? 1462 : 0);
  if (days < 1 || days > 80000) return null; // 1900 ～ 2119 年以外的當成不是日期
  const ms = Date.UTC(1899, 11, 30) + days * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

/** 數字儲存格的文字：整數不帶小數點、不用科學記號（很長的員工編號才不會變成 1.23E+11）。 */
function numberText(raw: string): string {
  if (/^-?\d+$/.test(raw)) return raw;
  const n = Number(raw);
  if (!Number.isFinite(n)) return raw;
  if (Number.isInteger(n) && Math.abs(n) < 1e15) return n.toFixed(0);
  return String(n);
}

function part(files: Record<string, Uint8Array>, name: string): string | undefined {
  const key = Object.keys(files).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? strFromU8(files[key]!) : undefined;
}

/**
 * 合併儲存格：檔案裡只有左上那一格有值。直的合併把值帶到範圍內的每一列；橫的合併只留在第一欄（不把姓名帶到別的欄）。
 * 沒有別的內容的列不帶（合併常常往下拉過頭）；本來就有值的格子不蓋掉。回傳帶下來的是哪幾格。
 */
function fillMerged(table: Table, merges: string[]): string[] {
  const used = table.map((row) => row.some((c) => c.trim() !== ''));
  const carried: string[] = [];
  // 正常的檔案裡合併範圍不會重疊，合計不會超過表格的格數；超過的是壞檔，不再往下算
  let budget = table.length * MAX_COLUMNS;
  for (const ref of merges) {
    const m = /^([A-Z]{1,3})([1-9]\d{0,6}):([A-Z]{1,3})([1-9]\d{0,6})$/.exec(ref);
    if (!m) continue;
    const col = columnIndex(m[1]!);
    const top = Number(m[2]) - 1;
    const value = table[top]?.[col] ?? '';
    if (col >= MAX_COLUMNS || value === '') continue;
    for (let r = top + 1; r < Math.min(Number(m[4]), table.length); r++) {
      if (budget-- <= 0) return carried;
      const row = table[r]!;
      if (!used[r] || (row[col] ?? '') !== '') continue;
      while (row.length < col) row.push('');
      row[col] = value;
      carried.push(`${r + 1}:${col}`);
    }
  }
  return carried;
}

/** 讀第一張工作表給名單匯入用：合併儲存格帶到每一列，並說出哪幾列在 Excel 是隱藏的。 */
export function readSheet(bytes: Uint8Array, maxRows?: number): Sheet {
  const { table, hidden, merges } = readFirstSheet(bytes, maxRows);
  return { table, hidden, carried: fillMerged(table, merges) };
}

/** 讀第一張工作表，只要儲存格本身的內容。 */
export function readXlsx(bytes: Uint8Array, maxRows?: number): Table {
  return readFirstSheet(bytes, maxRows).table;
}

/**
 * 讀第一張工作表，回傳文字表格。
 * - 文字格式的儲存格原樣保留（員工編號開頭的 0 不會消失）。
 * - 數字儲存格如果格式是「00000」這種補零格式，照格式補零。
 * - 日期儲存格轉成 YYYY-MM-DD。
 */
function readFirstSheet(bytes: Uint8Array, maxRows = 6000): { table: Table; hidden: number[]; merges: string[] } {
  // 舊版 .xls 與加密的 .xlsx 開頭是 D0 CF 11 E0，不是壓縮檔
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf) throw new TableFileError('old_or_locked');
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new TableFileError('not_xlsx');
  if (bytes.byteLength > MAX_FILE_BYTES) throw new TableFileError('too_large');
  // 只解開指定的那幾個檔，而且合計大小有上限：一個活頁簿塞幾十張很大的工作表，也只會解開要讀的那一張。
  const unzip = (names: string[]): Record<string, Uint8Array> => {
    let entries = 0;
    let total = 0;
    const taken = new Set<string>();
    try {
      return unzipSync(bytes, {
        filter: (f) => {
          entries += 1;
          if (entries > MAX_ENTRIES) throw new TableFileError('too_large');
          const name = f.name.toLowerCase();
          if (!names.includes(name) || taken.has(name)) return false;
          taken.add(name);
          total += f.originalSize;
          if (f.originalSize > MAX_PART_BYTES || total > MAX_TOTAL_BYTES) throw new TableFileError('too_large');
          return true;
        },
      });
    } catch (e) {
      if (e instanceof TableFileError) throw e;
      throw new TableFileError('not_xlsx');
    }
  };
  let files = unzip(['xl/workbook.xml', 'xl/_rels/workbook.xml.rels']);

  const workbook = part(files, 'xl/workbook.xml');
  if (!workbook) throw new TableFileError('not_xlsx');
  const date1904 = /^(?:1|true)$/.test(attr(firstAttrs(workbook, 'workbookPr') ?? '', 'date1904') ?? '');

  // 第一張工作表的檔名：workbook.xml 的第一個 <sheet> → 關聯檔裡對應的路徑
  let sheetPath = 'xl/worksheets/sheet1.xml';
  const firstSheet = firstAttrs(workbook, 'sheet');
  const relId = firstSheet ? attr(firstSheet, 'r:id') : undefined;
  const rels = part(files, 'xl/_rels/workbook.xml.rels');
  if (relId && rels) {
    for (const [rel] of elements(rels, 'Relationship')) {
      if (attr(rel, 'Id') === relId) {
        const target = attr(rel, 'Target') ?? '';
        sheetPath = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
      }
    }
  }
  if (!/^xl\/worksheets\/[^/]+\.xml$/i.test(sheetPath)) throw new TableFileError('no_sheet');
  files = unzip([sheetPath.toLowerCase(), 'xl/sharedstrings.xml', 'xl/styles.xml']);
  const sheet = part(files, sheetPath);
  if (!sheet) throw new TableFileError('no_sheet');

  const shared: string[] = [];
  const sst = part(files, 'xl/sharedStrings.xml');
  if (sst) for (const [, si] of elements(sst, 'si')) shared.push(richText(si ?? ''));
  const styles = readStyles(part(files, 'xl/styles.xml'));

  const rows: Table = [];
  const hidden: number[] = [];
  for (const [rowAttrs, cells] of elements(sheet, 'row')) {
    const rowNo = Number(attr(rowAttrs, 'r'));
    const index = Number.isFinite(rowNo) && rowNo >= 1 ? rowNo - 1 : rows.length;
    const row: string[] = [];
    let next = 0;
    for (const [cellAttrs, inner = ''] of elements(cells ?? '', 'c')) {
      const ref = attr(cellAttrs, 'r');
      const col = ref ? columnIndex(ref) : next;
      next = col + 1;
      if (col < 0) continue;
      const type = attr(cellAttrs, 't') ?? 'n';
      const v = firstBody(inner, 'v');
      // 公式的結果是錯誤，或檔案裡沒存算出來的結果：不能當成空白（員工編號會不見、抽獎資格會變成預設的「是」）
      if (type === 'e' || (/<f\b/.test(inner) && (v === undefined || v === ''))) {
        throw new TableFileError('formula', ref ?? `第 ${index + 1} 列`);
      }
      // 超過欄數上限的格子：有內容就擋下（不能默默略過），空的不管
      if (col >= MAX_COLUMNS) {
        if (v !== undefined && v !== '' || type === 'inlineStr') throw new TableFileError('too_wide');
        continue;
      }
      let text = '';
      if (type === 's') text = v !== undefined ? shared[Number(v)] ?? '' : '';
      else if (type === 'inlineStr') text = richText(inner);
      else if (type === 'str') text = unescapeXml(v ?? '');
      else if (type === 'b') text = v === '1' ? 'TRUE' : 'FALSE';
      else if (v !== undefined && v !== '') {
        const style = styles[Number(attr(cellAttrs, 's') ?? 0)] ?? { kind: 'general' };
        if (style.kind === 'date') text = excelSerialToDate(Number(v), date1904) ?? numberText(v);
        else if (style.kind === 'zeros' && /^\d+$/.test(numberText(v))) text = numberText(v).padStart(style.width, '0');
        else text = numberText(v);
      }
      while (row.length < col) row.push('');
      row[col] = text;
    }
    // Excel 常留下「有格式、沒資料」的空列（例如第 7000 列）：空列不算數
    if (row.every((c) => c === '')) continue;
    if (index >= maxRows) throw new TableFileError('too_many_rows');
    while (rows.length < index) rows.push([]);
    rows[index] = row;
    if (/^(?:1|true)$/.test(attr(rowAttrs, 'hidden') ?? '')) hidden.push(index + 1);
  }
  const merges: string[] = [];
  for (const [merge] of elements(sheet, 'mergeCell')) merges.push(attr(merge, 'ref') ?? '');
  return { table: rows, hidden, merges };
}

export interface SheetSpec {
  name: string;
  /** 第一列當成標題（粗體）。 */
  rows: (string | number | null)[][];
  /** 每一欄的寬度（字數）。 */
  widths?: number[];
  /** 設成「文字」格式的欄（從 0 算起）：使用者在這一欄打 00123 不會被 Excel 變成 123。 */
  textColumns?: number[];
}

function columnLetter(index: number): string {
  let n = index + 1;
  let s = '';
  while (n > 0) {
    s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/** 文字開頭是 = + - @ 時 Excel 可能當成公式執行；這裡一律寫成文字儲存格，不會被執行。 */
function sheetXml(spec: SheetSpec): string {
  const text = new Set(spec.textColumns ?? []);
  const widths = spec.widths ?? [];
  const columnCount = Math.max(widths.length, ...spec.rows.map((r) => r.length), 1);
  let cols = '';
  for (let c = 0; c < columnCount; c++) {
    cols += `<col min="${c + 1}" max="${c + 1}" width="${widths[c] ?? 14}" customWidth="1"${text.has(c) ? ' style="1"' : ''}/>`;
  }
  let data = '';
  spec.rows.forEach((row, r) => {
    data += `<row r="${r + 1}">`;
    row.forEach((value, c) => {
      if (value === null || value === '') return;
      const ref = `${columnLetter(c)}${r + 1}`;
      const style = r === 0 ? 2 : text.has(c) ? 1 : 0;
      if (typeof value === 'number' && Number.isFinite(value) && !text.has(c)) {
        data += `<c r="${ref}" s="${style}"><v>${value}</v></c>`;
      } else {
        data += `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(String(value))}</t></is></c>`;
      }
    });
    data += '</row>';
  });
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
    + `<cols>${cols}</cols><sheetData>${data}</sheetData></worksheet>`;
}

/** 寫出一個 .xlsx 檔。 */
export function writeXlsx(sheets: SheetSpec[]): Uint8Array {
  const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `${head}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
      + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
      + sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')
      + '</Types>'),
    '_rels/.rels': strToU8(
      `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
      + `<Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    'xl/workbook.xml': strToU8(
      `${head}<workbook xmlns="${ns}" xmlns:r="${rel}"><sheets>`
      + sheets.map((s, i) => `<sheet name="${escapeXml(s.name.slice(0, 31))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')
      + '</sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8(
      `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
      + sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${rel}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')
      + `<Relationship Id="rId${sheets.length + 1}" Type="${rel}/styles" Target="styles.xml"/></Relationships>`),
    // 樣式 0：一般；1：文字格式；2：標題（粗體、文字格式）
    'xl/styles.xml': strToU8(
      `${head}<styleSheet xmlns="${ns}">`
      + '<fonts count="2"><font><sz val="12"/><name val="Calibri"/></font><font><b/><sz val="12"/><name val="Calibri"/></font></fonts>'
      + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
      + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
      + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
      + '<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
      + '<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
      + '<xf numFmtId="49" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/></cellXfs>'
      + '</styleSheet>'),
  };
  sheets.forEach((s, i) => { files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(sheetXml(s)); });
  return zipSync(files, { level: 6 });
}
