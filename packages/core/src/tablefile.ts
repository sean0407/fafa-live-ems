/**
 * 把使用者選的文字檔（CSV）變成表格。Excel 檔在 xlsx.ts。
 * 都在瀏覽器裡做：檔案內容不會整份送到伺服器。
 */

export type Table = string[][];

/** 一張工作表。列號從 1 算起，和 Excel 左邊看到的一樣。 */
export interface Sheet {
  table: Table;
  /** 在 Excel 裡隱藏（或被篩選掉）而且有內容的列 */
  hidden: number[];
  /** 由合併儲存格帶下來的格子：「列號:第幾欄」，欄從 0 算起 */
  carried: string[];
  /** 舊系統的造字被解成的別的字（見 decodeText）。只有 Big5 的 CSV 會有 */
  replaced?: string[];
}

/**
 * Big5 的造字區：前一個位元組 81–A0、FA–FE，以及 C6A3–C8FE。各公司自己造的字放在這裡，
 * 瀏覽器會照後來的香港字集等解成另一個看起來正常的字。F9D6–F9FE（恒、裏、墻…）是固定的字，不算。
 */
const isPrivateBig5 = (lead: number, trail: number) => lead <= 0xa0 || lead >= 0xfa || lead === 0xc7 || lead === 0xc8 || (lead === 0xc6 && trail >= 0xa3);
/** 檔案裡放在造字區的字，瀏覽器把它們解成了哪些字（不重複）。解成私用區或亂碼的，名單檢查本來就會列出來，這裡不算。 */
function replacedBig5(bytes: Uint8Array): string[] {
  const pairs = new Set<number>();
  for (let i = 0; i < bytes.length; i++) {
    const lead = bytes[i]!;
    const trail = bytes[i + 1] ?? 0;
    // 兩個位元組一個字；第二個不合規定的話，這個位元組自己算一個（解出來是亂碼）
    if (lead <= 0x80 || lead === 0xff || trail < 0x40 || (trail > 0x7e && trail < 0xa1) || trail === 0xff) continue;
    if (isPrivateBig5(lead, trail)) pairs.add(lead * 256 + trail);
    i += 1;
  }
  const chars = [...pairs].map((p) => new TextDecoder('big5').decode(new Uint8Array([p >> 8, p & 255])));
  return [...new Set(chars.filter((c) => !/[\p{Co}\uFFFD]/u.test(c)))];
}

/**
 * 判斷編碼並轉成文字：UTF-8（有沒有 BOM 都可以）、UTF-16（Excel 的「Unicode 文字」）、Big5（舊版 Excel 存的 CSV）。
 * replaced：Big5 檔案裡的造字被解成的字，可能已經不是原本那個字，要請主辦確認。
 */
export function decodeText(bytes: Uint8Array): { text: string; encoding: 'utf-8' | 'utf-16le' | 'utf-16be' | 'big5'; replaced: string[] } {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { text: new TextDecoder('utf-8').decode(bytes.subarray(3)), encoding: 'utf-8', replaced: [] };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return { text: new TextDecoder('utf-16le').decode(bytes.subarray(2)), encoding: 'utf-16le', replaced: [] };
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return { text: new TextDecoder('utf-16be').decode(bytes.subarray(2)), encoding: 'utf-16be', replaced: [] };
  try {
    return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes), encoding: 'utf-8', replaced: [] };
  } catch {
    return { text: new TextDecoder('big5').decode(bytes), encoding: 'big5', replaced: replacedBig5(bytes) };
  }
}

/** 看第一行；第一行沒有任何分隔符號（大標題）就往下看，最多看 10 行。 */
function guessDelimiter(text: string): string {
  const firstLine = text.slice(0, 20_000).split(/\r\n?|\n/, 10).find((l) => /[\t,;]/.test(l)) ?? '';
  const count = (ch: string) => firstLine.split(ch).length - 1;
  const tab = count('\t');
  const comma = count(',');
  const semi = count(';');
  if (tab > comma && tab >= semi) return '\t';
  if (semi > comma) return ';';
  return ',';
}

/** CSV 解析：支援雙引號包住的欄位（裡面可以有逗號、換行、兩個雙引號代表一個）、三種換行。 */
export function parseCsv(text: string, maxRows = 6000): Table {
  if (text.length > MAX_FILE_BYTES) throw new TableFileError('too_large');
  const delimiter = guessDelimiter(text);
  const rows: Table = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let i = 0;
  const pushCell = () => {
    if (cell.length > MAX_CELL_CHARS) throw new TableFileError('too_large');
    row.push(cell);
    cell = '';
    if (row.length > MAX_COLUMNS && row[row.length - 1] !== '') throw new TableFileError('too_wide');
  };
  const pushRow = () => {
    pushCell();
    rows.push(row);
    row = [];
    if (rows.length > maxRows) throw new TableFileError('too_many_rows');
  };
  while (i < text.length) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 2; continue; }
        quoted = false;
        i += 1;
        continue;
      }
      cell += ch;
      i += 1;
      continue;
    }
    if (ch === '"' && cell === '') { quoted = true; i += 1; continue; }
    if (ch === delimiter) { pushCell(); i += 1; continue; }
    if (ch === '\r' || ch === '\n') {
      pushRow();
      i += ch === '\r' && text[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    cell += ch;
    i += 1;
  }
  // 引號沒有成對：後面整份都會被當成同一格，不能照收
  if (quoted) throw new TableFileError('bad_csv');
  if (cell !== '' || row.length > 0) pushRow();
  return rows;
}

export type TableFileProblem = 'too_many_rows' | 'not_xlsx' | 'too_large' | 'no_sheet' | 'old_or_locked' | 'too_wide' | 'bad_csv' | 'formula';

/** 名單檔的上限：檔案 5 MB、60 欄、一格 2,000 個字。 */
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_COLUMNS = 60;
export const MAX_CELL_CHARS = 2000;

export class TableFileError extends Error {
  /** detail：出問題的位置（例如儲存格 C12），有的話接在訊息後面 */
  constructor(public readonly problem: TableFileProblem, public readonly detail?: string) {
    super(problem);
  }
}

export const TABLE_FILE_MESSAGES: Record<TableFileProblem, string> = {
  too_many_rows: '這個檔案超過 5,000 列，請分開匯入或洽詢我們。',
  not_xlsx: '這個檔案打不開。請確認是 Excel 的 .xlsx 檔或 .csv 檔。',
  too_large: '這個檔案太大了（上限 5 MB）。請只留名單需要的欄位再試一次。',
  no_sheet: '這個 Excel 檔裡找不到工作表。請用 Excel 重新另存成 .xlsx 再試一次。',
  old_or_locked: '這個檔案是舊版的 .xls 或有設密碼。請用 Excel 另存成 .xlsx（不設密碼）再匯入。',
  too_wide: '這個檔案的欄位太多了（最多 60 欄）。請只留名單需要的欄位再試一次。',
  bad_csv: '這個 CSV 檔的雙引號沒有成對，讀不出正確的欄位。請用 Excel 重新另存成 CSV 或 .xlsx 再試一次。',
  formula: '有儲存格是公式，但結果是錯誤（例如 #N/A）或還沒算出來。請在 Excel 把那一欄複製後用「貼上值」蓋掉公式，存檔再匯入。',
};

export function tableFileMessage(e: TableFileError): string {
  return TABLE_FILE_MESSAGES[e.problem] + (e.detail ? `（位置：${e.detail}）` : '');
}
