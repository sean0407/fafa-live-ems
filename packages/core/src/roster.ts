/**
 * 名單匯入的欄位、對應與逐列檢查（AC-CHK-01、AC-PLT-11）。
 * 瀏覽器用它做預覽與標出有問題的列；伺服器收到每一批時用同一套規則再檢查一次。
 */
import { containsTwId, isTwId } from './idnumber.js';
import type { Table } from './tablefile.js';
import { hasVisibleText, normalizeForMatch } from './text.js';

export const ROSTER_MAX_ROWS = 5000;
export const ROSTER_BATCH = 500;

export const ROSTER_FIELDS = ['employeeNo', 'name', 'department', 'table', 'category', 'lotteryEligible', 'hireDate', 'diet', 'tags', 'note', 'verifyCode', 'seatNo', 'nickname', 'onStage'] as const;
export type RosterField = (typeof ROSTER_FIELDS)[number];

export const ROSTER_FIELD_LABELS: Record<RosterField, string> = {
  employeeNo: '員工編號', name: '姓名', department: '部門', table: '桌次', category: '身分類別',
  lotteryEligible: '抽獎資格', hireDate: '到職日', diet: '葷素', tags: '標籤', note: '備註', verifyCode: '驗證碼',
  seatNo: '座位號', nickname: '暱稱', onStage: '上大螢幕',
};

/** 標題列常見的寫法（比對前會去掉空白、轉小寫、全形轉半形）。 */
const HEADER_SYNONYMS: Record<RosterField, string[]> = {
  employeeNo: ['員工編號', '員編', '工號', '員工代號', '員工號碼', '職編', '編號', 'employeeid', 'employeeno', 'employeenumber', 'empid', 'empno', 'staffid', 'id'],
  name: ['姓名', '名字', '中文姓名', '員工姓名', '參加者', 'name', 'fullname'],
  department: ['部門', '單位', '處別', '事業部', '課別', 'department', 'dept', 'division'],
  table: ['桌次', '桌號', '桌別', '座位', '桌', 'table', 'tableno', 'seat'],
  category: ['身分類別', '身份類別', '身分', '身份', '類別', '身分別', 'category', 'type'],
  lotteryEligible: ['抽獎資格', '可抽獎', '參加抽獎', '抽獎', 'lottery', 'eligible'],
  hireDate: ['到職日', '到職日期', '入職日', '入職日期', '報到日', 'hiredate', 'startdate', 'onboarddate'],
  diet: ['葷素', '飲食', '餐點', '餐別', '飲食習慣', 'diet', 'meal'],
  tags: ['標籤', '分組', '群組', 'tags', 'tag', 'group'],
  note: ['備註', '附註', '說明', 'note', 'notes', 'remark', 'remarks', 'memo'],
  verifyCode: ['驗證碼', '報到驗證碼', '報到碼', 'verifycode', 'verificationcode', 'checkincode'],
  seatNo: ['座位號', '座位號碼', '座號', '席次', 'seatno', 'seatnumber'],
  nickname: ['暱稱', '綽號', '稱呼', 'nickname'],
  onStage: ['上大螢幕', '大螢幕', '大螢幕歡迎', 'onstage', 'onscreen'],
};

export const CATEGORY_LABELS = { employee: '員工', family: '眷屬', vendor: '廠商', guest: '來賓' } as const;
export type Category = keyof typeof CATEGORY_LABELS;
const CATEGORY_WORDS: Record<string, Category> = {
  員工: 'employee', 同仁: 'employee', 正職: 'employee', employee: 'employee', staff: 'employee',
  眷屬: 'family', 家屬: 'family', 親友: 'family', family: 'family',
  廠商: 'vendor', 供應商: 'vendor', 協力廠商: 'vendor', vendor: 'vendor', supplier: 'vendor',
  來賓: 'guest', 貴賓: 'guest', 嘉賓: 'guest', 賓客: 'guest', guest: 'guest', vip: 'guest',
};
const YES = new Set(['是', '可', '有', 'y', 'yes', 'true', '1', 'v', 'o', '○', '✓', '✔']);
const NO = new Set(['否', '不', '不可', '無', '沒有', 'n', 'no', 'false', '0', 'x', '✗', '✘']);

/** 送到伺服器的一列（欄位名稱與資料庫相同）。 */
export interface RosterRow {
  row_no: number;
  employee_no: string | null;
  name: string;
  department: string | null;
  table_label: string | null;
  category: Category;
  lottery_eligible: boolean;
  hire_date: string | null;
  diet: string | null;
  tags: string[];
  note: string | null;
  /** 自助報到的驗證碼。null：檔案沒填，名單上原本的留著；VERIFY_CODE_CLEAR：清掉原本的。資料庫只存用活動金鑰算的雜湊。 */
  verify_code: string | null;
  /** 同一桌的第幾個位子；大螢幕歡迎用的稱呼；要不要上大螢幕歡迎 */
  seat_no: string | null; nickname: string | null; stage_ok: boolean;
}

/** 重新匯入時，驗證碼欄填這兩個字就把原本的清掉（留空是保留）。驗證碼只能是英數字，不會和它撞在一起。 */
export const VERIFY_CODE_CLEAR = '清除';
const VERIFY_CODE = /^[A-Z0-9]{6,20}$/;

const clean = (s: string | undefined): string => (s ?? '').normalize('NFKC').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
/** 標籤：頭尾空白去掉，中間連續的空白變成一個 */
const tidyTag = (s: string): string => clean(s).replace(/\s+/g, ' ');
const key = (s: string): string => s.normalize('NFKC').toLowerCase().replace(/[\s_\-./()（）:：*＊]+/g, '');

/** 員工編號的存法：全形轉半形、去掉空白、英文轉大寫；空的當成沒有。開頭的 0 原樣保留。 */
export function normalizeEmployeeNo(input: string | null | undefined): string | null {
  const s = (input ?? '').normalize('NFKC').replace(/\s+/g, '').toUpperCase();
  return s === '' ? null : s;
}

/** 驗證碼的比對方式和員工編號相同：全形轉半形、去掉空白、英文轉大寫。 */
export const normalizeVerifyCode = normalizeEmployeeNo;

/** 日期：2020-01-05、2020/1/5、2020.1.5、20200105；也接受民國年（109/1/5）。看不懂回傳 undefined。 */
export function parseDate(input: string): string | null | undefined {
  const s = clean(input);
  if (s === '') return null;
  let m = /^(\d{2,4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/.exec(s) ?? /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (!m) {
    // Excel 匯出的「2020-01-05 00:00:00」
    m = /^(\d{4})-(\d{2})-(\d{2})[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.exec(s);
    if (!m) return undefined;
  }
  let y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (m[1]!.length <= 3) y += 1911;
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return undefined;
  if (y < 1940 || y > 2099) return undefined; // 和資料表的檢查相同（1940-01-01 到 2100-01-01）
  return date.toISOString().slice(0, 10);
}

export type Mapping = Record<RosterField, number | null>;

/** 依標題列猜每個欄位在第幾欄；猜不到的留空，由主辦自己選。 */
export function guessMapping(header: string[]): Mapping {
  const keys = header.map((h) => key(h ?? ''));
  const used = new Set<number>();
  const mapping = Object.fromEntries(ROSTER_FIELDS.map((f) => [f, null])) as Mapping;
  // 先找完全相同的，再找「包含」的（例如「員工編號(必填)」）
  for (const exact of [true, false]) {
    for (const field of ROSTER_FIELDS) {
      if (mapping[field] !== null) continue;
      const words = HEADER_SYNONYMS[field].map(key);
      const i = keys.findIndex((k, idx) => !used.has(idx) && k !== '' && (exact ? words.includes(k) : words.some((w) => w.length >= 2 && k.includes(w))));
      if (i >= 0) { mapping[field] = i; used.add(i); }
    }
  }
  return mapping;
}

/** 正好是欄名的寫法（不含「包含」的那種） */
const HEADER_WORDS = new Set(Object.values(HEADER_SYNONYMS).flat().map(key));
const NAME_WORDS = new Set(HEADER_SYNONYMS.name.map(key));
/** 欄名列最多往下找幾列 */
const HEADER_SCAN = 10;
const blank = (row: readonly (string | undefined)[]): boolean => !row.some((v) => hasVisibleText(v ?? ''));

/**
 * 欄名在哪一列（從 0 算起）：前幾列中認得出最多欄名的那一列。前面常有大標題或說明。
 * 要換掉第一列，那一列一定要有「姓名」這一欄：參加者的資料裡剛好有「單位」這種字，不會被當成欄名。
 */
export function findHeaderRow(table: Table): number {
  // 正好是欄名的優先，「員工編號(必填)」這種包含的次之
  const score = (row: string[]): number => {
    const keys = row.map((v) => key(v ?? ''));
    const exact = ROSTER_FIELDS.filter((f) => HEADER_SYNONYMS[f].some((w) => keys.includes(key(w)))).length;
    return exact * 100 + Object.values(guessMapping(row)).filter((c) => c !== null).length;
  };
  let best = 0;
  let top = score(table[0] ?? []);
  /** 目前選的那一列到這一列之間都是空白：兩列一樣好（兩層欄名、大標題裡剛好有「參加者」）就用下面那一列 */
  let next = true;
  for (let r = 1; r < Math.min(table.length, HEADER_SCAN); r++) {
    const row = table[r] ?? [];
    if (blank(row)) continue;
    const named = row.some((v) => { const k = key(v ?? ''); return NAME_WORDS.has(k) || k.includes('姓名'); });
    const s = named ? score(row) : 0;
    if (named && (s > top || (s === top && next))) { best = r; top = s; next = true; } else next = false;
  }
  return best;
}

/**
 * 整列都是欄名（印成好幾頁的名單常重複出現）：每一格都正好是欄名，或和欄名列的同一欄一樣。
 * 和欄名列一樣的那種，至少要有一格是認得出來的欄名。
 */
function isHeaderRow(row: string[], header: string[], known: Set<number>): boolean {
  let sure = false;
  for (let c = 0; c < row.length; c++) {
    const k = key(row[c] ?? '');
    if (k === '') continue;
    const word = HEADER_WORDS.has(k);
    const same = k === key(header[c] ?? '');
    if (!word && !same) return false;
    if (word || known.has(c)) sure = true;
  }
  return sure;
}

const SECRET_WORDS = [...HEADER_SYNONYMS.verifyCode.map(key), '密碼', '通關碼', '通行碼', 'password', 'passcode', 'pincode'];
/** 標題看起來是驗證碼或密碼的欄（可能不只一欄）。內容不顯示在畫面上，也不能當成別的欄位匯入。 */
export function secretColumns(header: readonly (string | undefined)[]): number[] {
  return header.flatMap((h, i) => { const k = key(h ?? ''); return k === 'pin' || SECRET_WORDS.some((w) => k.includes(w)) ? [i] : []; });
}

/**
 * 整份檔案裡，任何一個可能是欄名列的列標成驗證碼或密碼的欄。欄名列換成別列之後，這幾欄還是不顯示、不能當成別的欄位。
 * 正好寫著「驗證碼」「密碼」的一律算；「報到驗證碼(舊)」這種包含的，同一列要另外有「姓名」欄才算（大標題、備註裡剛好有這幾個字不算）。
 * 開檔案時算一次就記著：之後在畫面上改掉或刪掉那一列，也不會解除。
 */
export function secretColumnsInFile(table: Table): number[] {
  const out = new Set<number>();
  for (const row of table.slice(0, HEADER_SCAN)) {
    const keys = row.map((v) => key(v ?? ''));
    for (const c of secretColumns(row)) {
      if (keys[c] === 'pin' || SECRET_WORDS.includes(keys[c]!) || keys.some((k, i) => i !== c && (NAME_WORDS.has(k) || k.includes('姓名')))) out.add(c);
    }
  }
  return [...out].sort((a, b) => a - b);
}

/** 有內容的欄數：檔案尾端常帶著一大串空白欄，不算。 */
export function tableWidth(table: Table): number {
  let width = 0;
  for (const row of table) for (let c = row.length - 1; c >= width; c--) if (clean(row[c]) !== '') { width = c + 1; break; }
  return width;
}

/**
 * 驗證碼不能存進其他欄位：原文會顯示在畫面上、跟著匯出。兩種情況都擋：和別的欄位對應到檔案的同一欄；
 * 標題寫著驗證碼的那一欄被當成別的欄位（給 header 才查得到；known 是檔案裡其他列標過的欄，見 secretColumnsInFile）。
 * 有的話回傳說明（只寫欄位名稱與第幾欄，不寫內容），沒有回傳 null。
 */
export function verifyCodeConflict(mapping: Mapping, header: readonly (string | undefined)[] = [], known: readonly number[] = []): string | null {
  const secret = [...secretColumns(header), ...known];
  for (const column of new Set([...(mapping.verifyCode === null ? [] : [mapping.verifyCode]), ...secret])) {
    const others = ROSTER_FIELDS.filter((f) => f !== 'verifyCode' && mapping[f] === column);
    if (others.length === 0) continue;
    const names = others.map((f) => `「${ROSTER_FIELD_LABELS[f]}」`).join('');
    return mapping.verifyCode === column
      ? `「驗證碼」和${names}對應到檔案的同一欄（${columnName(column)} 欄），驗證碼會被存成看得到的資料。請把其中一個改成別的欄，或選「不匯入」。`
      : `${columnName(column)} 欄的標題是驗證碼或密碼，不能當成${names}：會被存成看得到的資料。請選「不匯入」；如果其實不是，請先在檔案裡改掉標題再匯入。`;
  }
  return null;
}

/** 檔案的某一欄改成別的意思（null 是不匯入）。一欄只有一個意思、一個意思也只有一欄：原本的會讓出來。 */
export function setColumn(mapping: Mapping, column: number, field: RosterField | null): Mapping {
  const next = Object.fromEntries(ROSTER_FIELDS.map((f) => [f, mapping[f] === column ? null : mapping[f]])) as Mapping;
  if (field) next[field] = column;
  return next;
}

export function columnName(index: number): string {
  let n = index + 1;
  let s = '';
  while (n > 0) { s = String.fromCharCode(65 + ((n - 1) % 26)) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

/**
 * 哪些欄看起來是身分證字號或居留證號：標題這樣寫，或這一欄有兩格以上（或兩成以上）是檢查碼正確的證號。
 * 不管這一欄有沒有被對應到，只要檔案裡有就擋下，請主辦移除後再匯入。
 */
export function findIdNumberColumns(table: Table, headerRow = 0): { column: number; label: string }[] {
  const header = table[headerRow] ?? [];
  const width = table.reduce((w, r) => Math.max(w, r.length), 0);
  const found: { column: number; label: string }[] = [];
  for (let c = 0; c < width; c++) {
    const title = clean(header[c]);
    const byTitle = /身[分份]證|居留證|統一證號|國民身分|national\s*id|id\s*card|identity\s*(no|number|card)/i.test(title);
    let filled = 0;
    let hits = 0;
    for (let r = 0; r < table.length; r++) {
      if (r === headerRow) continue;
      const v = clean(table[r]?.[c]).replace(/\s+/g, '');
      if (v === '') continue;
      filled += 1;
      if (isTwId(v)) hits += 1;
    }
    if (byTitle || (hits >= 2 && hits >= filled * 0.2) || (filled > 0 && hits === filled)) {
      found.push({ column: c, label: title ? `「${title}」（${columnName(c)} 欄）` : `${columnName(c)} 欄` });
    }
  }
  return found;
}

export interface RowProblem {
  /** 檔案裡的第幾列（含標題列，從 1 算起），給主辦對照 Excel 用 */
  line: number;
  message: string;
  /** 是哪一格；沒有就是整列 */
  field?: RosterField;
  /** 和哪一列重複：兩列都要看得到，打錯的可能是前面那一列 */
  other?: number;
}

/** 要主辦看一眼的字。unshowable：造字或亂碼，顯示不出來；replaced：舊系統的造字被解成別的字，看起來正常但可能不對 */
export interface RowNotice extends RowProblem { field: RosterField; kind: 'unshowable' | 'replaced' }

export interface RosterBuild {
  rows: RosterRow[];
  /** rows[i] 在檔案裡的列號 */
  lines: number[];
  problems: RowProblem[];
  /** 要主辦看一眼的提醒，不擋匯入 */
  notices: RowNotice[];
  /** 整列正好是欄名、所以略過的列 */
  repeated: number[];
  /** 在 Excel 是隱藏的、有內容的列（要不要匯入看 withHidden） */
  hidden: number[];
  /** 只差大小寫的標籤：一組一個標籤，每種寫法在哪幾列（多的在前）。抽獎條件比對標籤時大小寫要一樣，所以提醒主辦，不自動改 */
  tagCases: { form: string; lines: number[] }[][];
}

export interface RosterOptions {
  /** 欄名在哪一列（從 0 算起，見 findHeaderRow）。這一列與它上面的都不是參加者 */
  header?: number;
  /** 在 Excel 是隱藏的列（列號）：不選 withHidden 就不匯入 */
  hidden?: readonly number[];
  withHidden?: boolean;
  /** 由合併儲存格帶下來的格子（Sheet.carried） */
  carried?: readonly string[];
  /** 檔案裡標過驗證碼或密碼的欄（secretColumnsInFile） */
  secret?: readonly number[];
  /** 舊系統的造字被解成的字（decodeText 的 replaced） */
  replaced?: readonly string[];
}

/** 造字（私用區）或亂碼（U+FFFD）：別台電腦與大螢幕顯示不出來 */
const UNSHOWABLE = /[\p{Co}\uFFFD]/u;

const LIMITS = { employee_no: 40, name: 100, department: 60, table_label: 20, diet: 20, note: 200, seat_no: 10, nickname: 20 } as const;

/**
 * 把表格照欄位對應轉成名單，並逐列檢查。欄名列與它上面的不算人。
 * 整列空白的跳過；touched 是在畫面上改過的列，改成空白時要說出來，不能讓那個人悄悄消失。
 */
export function buildRoster(table: Table, mapping: Mapping, touched: readonly number[] = [], options: RosterOptions = {}): RosterBuild {
  const rows: RosterRow[] = [];
  const lines: number[] = [];
  const problems: RowProblem[] = [];
  const notices: RowNotice[] = [];
  const repeated: number[] = [];
  const hidden: number[] = [];
  const headerRow = options.header ?? 0;
  const header = table[headerRow] ?? [];
  const conflict = verifyCodeConflict(mapping, header, options.secret);
  if (conflict) return { rows, lines, problems: [{ line: 0, message: conflict }], notices, repeated, hidden, tagCases: [] };
  const known = new Set(Object.values(guessMapping(header)).filter((c) => c !== null));
  const hiddenLines = new Set(options.hidden);
  const carried = new Set(options.carried);
  /** 標籤（不分大小寫）→ 每種寫法在哪幾列 */
  const tagForms = new Map<string, Map<string, number[]>>();
  const kept = new Set(touched);
  const seen = new Map<string, number>();
  const seenCodes = new Map<string, number>();
  const cell = (r: string[], f: RosterField) => (mapping[f] === null ? '' : clean(r[mapping[f]!]));

  for (let i = headerRow + 1; i < table.length; i++) {
    const raw = table[i] ?? [];
    const line = i + 1;
    const bad = (message: string, field?: RosterField, other?: number) => problems.push({ line, message, ...(field ? { field } : {}), ...(other ? { other } : {}) });
    if (blank(raw)) {
      if (kept.has(line)) bad('沒有姓名。不要匯入這一列的話，按「不要」。', 'name');
      continue;
    }
    if (isHeaderRow(raw, header, known)) { repeated.push(line); continue; }
    if (hiddenLines.has(line)) {
      hidden.push(line);
      if (!options.withHidden) continue;
    }

    const typed = cell(raw, 'name');
    const name = hasVisibleText(typed) ? typed : '';
    if (name === '') bad('沒有姓名。', 'name');
    else if (name.length > LIMITS.name) bad('姓名超過 100 個字。', 'name');
    // 一個人佔好幾列（例如一列一位眷屬）時，照樣匯入會變成好幾個同名的人
    else if (carried.has(`${line}:${mapping.name}`)) bad('姓名和上面的列合併成一格，會多出一個同名的人。改成這一列的人的姓名，或按「不要」。', 'name');

    const employeeNo = normalizeEmployeeNo(cell(raw, 'employeeNo'));
    if (employeeNo && employeeNo.length > LIMITS.employee_no) bad('員工編號超過 40 個字。', 'employeeNo');
    // Excel 存成 CSV 時，很長的數字編號會變成 1.23457E+11，好幾個人會變成同一個編號
    if (employeeNo && /^\d(?:\.\d+)?E\+?\d+$/.test(employeeNo)) bad(`員工編號「${employeeNo}」看起來被 Excel 改成科學記號了。請在 Excel 把員工編號那一欄設成「文字」格式，重新存檔再匯入。`, 'employeeNo');
    if (employeeNo) {
      const first = seen.get(employeeNo);
      if (first !== undefined) bad(`員工編號 ${employeeNo} 和第 ${first} 列重複。`, 'employeeNo', first);
      else seen.set(employeeNo, line);
    }

    const categoryText = key(cell(raw, 'category'));
    const category = categoryText === '' ? 'employee' : Object.hasOwn(CATEGORY_WORDS, categoryText) ? CATEGORY_WORDS[categoryText] : undefined;
    if (!category) bad(`身分類別「${cell(raw, 'category')}」看不懂，請填 員工、眷屬、廠商、來賓 其中一個（留空當成員工）。`, 'category');

    const eligibleText = key(cell(raw, 'lotteryEligible'));
    const eligible = eligibleText === '' ? true : YES.has(eligibleText) ? true : NO.has(eligibleText) ? false : undefined;
    if (eligible === undefined) bad(`抽獎資格「${cell(raw, 'lotteryEligible')}」看不懂，請填 是 或 否（留空當成 是）。`, 'lotteryEligible');

    const hireDate = parseDate(cell(raw, 'hireDate'));
    if (hireDate === undefined) bad(`到職日「${cell(raw, 'hireDate')}」看不懂，請用 2020/1/5 這種寫法。`, 'hireDate');

    const department = cell(raw, 'department');
    const tableLabel = cell(raw, 'table');
    const diet = cell(raw, 'diet');
    const note = cell(raw, 'note');
    if (department.length > LIMITS.department) bad('部門超過 60 個字。', 'department');
    if (tableLabel.length > LIMITS.table_label) bad('桌次超過 20 個字。', 'table');
    if (diet.length > LIMITS.diet) bad('葷素超過 20 個字。', 'diet');
    if (note.length > LIMITS.note) bad('備註超過 200 個字。', 'note');
    const seatNo = cell(raw, 'seatNo');
    const nickname = cell(raw, 'nickname');
    if (seatNo.length > LIMITS.seat_no) bad('座位號超過 10 個字。', 'seatNo');
    if (nickname.length > LIMITS.nickname) bad('暱稱超過 20 個字。', 'nickname');
    const stageText = key(cell(raw, 'onStage'));
    const stageOk = stageText === '' ? true : YES.has(stageText) ? true : NO.has(stageText) ? false : undefined;
    if (stageOk === undefined) bad(`上大螢幕「${cell(raw, 'onStage')}」看不懂，請填 是 或 否（留空當成 是）。`, 'onStage');

    for (const [field, text] of [['name', name], ['department', department], ['nickname', nickname]] as const) {
      if (UNSHOWABLE.test(text)) notices.push({ line, field, kind: 'unshowable', message: `${ROSTER_FIELD_LABELS[field]}有顯示不出來的字。` });
      // 看整理之前的原文：整理時 ① 會變成 1，拿整理後的比會把每個 1 都算進去
      const original = raw[mapping[field] ?? -1] ?? '';
      if (options.replaced?.some((c) => original.includes(c))) notices.push({ line, field, kind: 'replaced', message: `${ROSTER_FIELD_LABELS[field]}有舊系統的造字，可能變成別的字。` });
    }

    const tags = [...new Set(cell(raw, 'tags').split(/[,，、;；|]/).map(tidyTag).filter(Boolean))];
    for (const t of tags) {
      const forms = tagForms.get(t.toLowerCase()) ?? new Map<string, number[]>();
      const at = forms.get(t);
      if (at) at.push(line); else forms.set(t, [line]);
      tagForms.set(t.toLowerCase(), forms);
    }
    if (tags.length > 10 || tags.join(',').length > 200) bad('標籤太多（最多 10 個，合計 200 個字以內）。', 'tags');

    if (containsTwId([employeeNo, name, department, tableLabel, diet, note, seatNo, nickname, ...tags].filter(Boolean).join(' | '))) {
      bad('這一列有像身分證字號或居留證號的內容。系統不收這些號碼，請移除後再匯入。');
    }
    if (tags.some((t) => /[{}"\\]/.test(t))) bad('標籤裡不能有 { } " \\ 這幾個符號。', 'tags');

    // 說明裡不寫出驗證碼：畫面上不能出現
    const verifyCode = normalizeVerifyCode(cell(raw, 'verifyCode'));
    if (verifyCode && verifyCode !== VERIFY_CODE_CLEAR) {
      if (containsTwId(verifyCode)) bad('驗證碼看起來是身分證字號或居留證號。系統不收這些號碼，請換成別的再匯入。', 'verifyCode');
      else if (!VERIFY_CODE.test(verifyCode)) bad('驗證碼要是 6～20 個英文字母或數字。開頭的 0 不見了的話，請在 Excel 把那一欄設成「文字」格式再存檔。', 'verifyCode');
      else if (name !== '') {
        const who = `${normalizeForMatch(name)}\n${verifyCode}`;
        const first = seenCodes.get(who);
        if (first !== undefined) bad(`姓名和驗證碼都和第 ${first} 列一樣，報到時分不出是誰。請把其中一個人的驗證碼改成不一樣的。`, 'verifyCode', first);
        else seenCodes.set(who, line);
      }
    }

    const before = problems.length;
    rows.push({
      row_no: rows.length + 1,
      employee_no: employeeNo,
      name,
      department: department || null,
      table_label: tableLabel || null,
      category: category ?? 'employee',
      lottery_eligible: eligible ?? true,
      hire_date: hireDate ?? null,
      diet: diet || null,
      tags,
      note: note || null,
      verify_code: verifyCode,
      seat_no: seatNo || null,
      nickname: nickname || null,
      stage_ok: stageOk ?? true,
    });
    lines.push(line);
    // 最後用伺服器收資料時的同一套檢查再看一次：這裡過了，上傳就不會因為格式被退回
    if (problems.length === before && !problems.some((p) => p.line === line)) {
      const again = checkRosterRow({ ...rows[rows.length - 1]!, row_no: 1 });
      if ('error' in again) bad(again.error);
    }
  }
  if (rows.length > ROSTER_MAX_ROWS) problems.unshift({ line: 0, message: `名單有 ${rows.length} 人，超過一次匯入的上限 ${ROSTER_MAX_ROWS} 人。` });
  const tagCases = [...tagForms.values()].filter((f) => f.size > 1)
    .map((f) => [...f].map(([form, at]) => ({ form, lines: at })).sort((x, y) => y.lines.length - x.lines.length));
  return { rows, lines, problems, notices, repeated, hidden, tagCases };
}

/**
 * 伺服器收到一列時的檢查：格式不對回傳原因（中文），沒問題回傳整理過的資料。
 * 不信任瀏覽器送來的內容，所以每一項都重新檢查。
 */
export function checkRosterRow(input: unknown): { row: RosterRow } | { error: string } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return { error: '格式不正確。' };
  const o = input as Record<string, unknown>;
  const text = (v: unknown, max: number): string | null | undefined => {
    if (v === null || v === undefined) return null;
    if (typeof v !== 'string') return undefined;
    const s = clean(v);
    if (s.length > max) return undefined;
    return s === '' ? null : s;
  };
  if (!Number.isInteger(o.row_no) || (o.row_no as number) < 1 || (o.row_no as number) > ROSTER_MAX_ROWS) return { error: '列號不正確。' };
  const name = text(o.name, LIMITS.name);
  if (!name || !hasVisibleText(name)) return { error: '沒有姓名，或姓名超過 100 個字。' };
  const employeeRaw = text(o.employee_no, 80);
  if (employeeRaw === undefined) return { error: '員工編號格式不正確。' };
  const employeeNo = normalizeEmployeeNo(employeeRaw);
  if (employeeNo && employeeNo.length > LIMITS.employee_no) return { error: '員工編號超過 40 個字。' };
  const department = text(o.department, LIMITS.department);
  const tableLabel = text(o.table_label, LIMITS.table_label);
  const diet = text(o.diet, LIMITS.diet);
  const note = text(o.note, LIMITS.note);
  const seatNo = text(o.seat_no, LIMITS.seat_no);
  const nickname = text(o.nickname, LIMITS.nickname);
  if (department === undefined || tableLabel === undefined || diet === undefined || note === undefined || seatNo === undefined || nickname === undefined) return { error: '有欄位太長或格式不正確。' };
  if (typeof o.category !== 'string' || !Object.hasOwn(CATEGORY_LABELS, o.category)) return { error: '身分類別不正確。' };
  if (typeof o.lottery_eligible !== 'boolean') return { error: '抽獎資格不正確。' };
  // 舊的頁面還開著時不會帶這一欄
  const stageOk = o.stage_ok ?? true;
  if (typeof stageOk !== 'boolean') return { error: '上大螢幕要填 是 或 否。' };
  let hireDate: string | null = null;
  if (o.hire_date !== null && o.hire_date !== undefined) {
    if (typeof o.hire_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.hire_date)) return { error: '到職日不正確。' };
    const parsed = parseDate(o.hire_date);
    if (!parsed) return { error: '到職日不正確。' };
    hireDate = parsed;
  }
  if (!Array.isArray(o.tags) || o.tags.length > 10 || o.tags.some((t) => typeof t !== 'string')) return { error: '標籤不正確。' };
  const tags = [...new Set((o.tags as string[]).map(tidyTag).filter(Boolean))];
  if (tags.join(',').length > 200 || tags.some((t) => /[,{}"\\]/.test(t))) return { error: '標籤不正確。' };
  const verifyRaw = text(o.verify_code, 80);
  const verifyCode = normalizeVerifyCode(verifyRaw);
  if (verifyRaw === undefined || (verifyCode && verifyCode !== VERIFY_CODE_CLEAR && !VERIFY_CODE.test(verifyCode))) return { error: '驗證碼要是 6～20 個英文字母或數字。' };
  if (containsTwId([employeeNo, name, department, tableLabel, diet, note, verifyCode, seatNo, nickname, ...tags].filter(Boolean).join(' | '))) {
    return { error: '有像身分證字號或居留證號的內容。系統不收這些號碼，請移除後再匯入。' };
  }
  return {
    row: {
      row_no: o.row_no as number, employee_no: employeeNo, name, department, table_label: tableLabel,
      category: o.category as Category, lottery_eligible: o.lottery_eligible, hire_date: hireDate, diet, tags, note, verify_code: verifyCode, seat_no: seatNo, nickname, stage_ok: stageOk,
    },
  };
}

/** 範本檔的內容：第一張是要填的名單，第二張是填寫說明。 */
export const ROSTER_TEMPLATE = {
  header: ROSTER_FIELDS.map((f) => ROSTER_FIELD_LABELS[f]),
  widths: [14, 14, 16, 10, 12, 10, 14, 10, 18, 24, 14, 10, 12, 10],
  /** 設成文字格式的欄：員工編號、桌次、驗證碼、座位號（「01」不會變成 1）。 */
  textColumns: [0, 3, 10, 11],
  help: [
    ['欄位', '要不要填', '說明'],
    ['員工編號', '選填', '眷屬、來賓沒有編號可以留空。開頭的 0 會保留。同一份名單不能重複。'],
    ['姓名', '必填', '最多 100 個字。'],
    ['部門', '選填', ''],
    ['桌次', '選填', '例如「第 3 桌」「A12」。'],
    ['身分類別', '選填', '員工、眷屬、廠商、來賓。留空當成員工。'],
    ['抽獎資格', '選填', '是 或 否。留空當成 是。'],
    ['到職日', '選填', '例如 2020/1/5。抽獎可以用年資當資格。'],
    ['葷素', '選填', '例如 葷、素、不吃牛。報到時會顯示給工作人員看。'],
    ['標籤', '選填', '多個用逗號隔開，例如「主管,資深」。'],
    ['備註', '選填', '報到時會顯示給工作人員看。最多 200 個字。'],
    ['驗證碼', '選填', '自助報到時可以代替員工編號或姓名。6～20 個英文字母或數字，同名的人不能一樣。重新匯入時留空會保留原本的，填「清除」就拿掉。'],
    ['座位號', '選填', '同一桌的第幾個位子，例如 5。手機和報到站會顯示。最多 10 個字。'],
    ['暱稱', '選填', '大螢幕歡迎時用的稱呼。最多 20 個字。'],
    ['上大螢幕', '選填', '是 或 否。填 否 的人，大螢幕不會單獨歡迎他。留空當成 是。'],
    ['', '', ''],
    ['請不要放身分證字號、居留證號', '', '系統不收這些號碼，偵測到會擋下整份檔案。'],
    ['第一列（標題）請保留', '', '欄位順序可以調整，也可以刪掉用不到的欄。'],
  ],
};
