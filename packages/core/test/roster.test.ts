import { describe, expect, it } from 'vitest';
import { buildRoster, checkRosterRow, findHeaderRow, findIdNumberColumns, guessMapping, normalizeEmployeeNo, parseDate, ROSTER_FIELD_LABELS, ROSTER_FIELDS, ROSTER_TEMPLATE, secretColumns, secretColumnsInFile, setColumn, tableWidth, VERIFY_CODE_CLEAR, verifyCodeConflict } from '../src/roster';
import { hasVisibleText } from '../src/text';

const HEADER = ['員工編號', '姓名', '部門', '桌次', '身分類別', '抽獎資格', '到職日', '葷素', '標籤', '備註'];

describe('名單欄位對應', () => {
  it('範本檔的標題全部對得上', () => {
    const m = guessMapping(ROSTER_TEMPLATE.header);
    expect(Object.values(m)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(ROSTER_TEMPLATE.header[10]).toBe('驗證碼');
    // 驗證碼開頭的 0 不能被 Excel 吃掉；每一欄都有寬度與說明
    expect(ROSTER_TEMPLATE.textColumns).toContain(10);
    expect(ROSTER_TEMPLATE.widths).toHaveLength(ROSTER_TEMPLATE.header.length);
    expect(ROSTER_TEMPLATE.help.map((r) => r[0])).toEqual(expect.arrayContaining(ROSTER_TEMPLATE.header));
  });
  it('常見的別名、多餘的空白與括號、欄位順序不同都對得上；對不上的留空', () => {
    const m = guessMapping(['Name', ' 工號 (必填)', 'Dept.', '座位', '生日']);
    expect(m.name).toBe(0);
    expect(m.employeeNo).toBe(1);
    expect(m.department).toBe(2);
    expect(m.table).toBe(3);
    expect(m.hireDate).toBeNull();
  });
});

describe('名單逐列檢查（AC-CHK-01）', () => {
  const build = (rows: string[][]) => buildRoster([HEADER, ...rows], guessMapping(HEADER));

  it('正常的列：員工編號保留開頭的 0、全形轉半形；沒有編號的眷屬可以留空', () => {
    const r = build([
      ['００１２３', ' 王小明 ', '業務部', '第 1 桌', '', '', '2020/1/5', '素', '主管，資深', '坐輪椅'],
      ['', '王太太', '', '第 1 桌', '眷屬', '否', '', '', '', ''],
    ]);
    expect(r.problems).toEqual([]);
    expect(r.rows[0]).toEqual({
      row_no: 1, employee_no: '00123', name: '王小明', department: '業務部', table_label: '第 1 桌', category: 'employee',
      lottery_eligible: true, hire_date: '2020-01-05', diet: '素', tags: ['主管', '資深'], note: '坐輪椅', verify_code: null, seat_no: null, nickname: null, stage_ok: true,
    });
    expect(r.rows[1]).toMatchObject({ employee_no: null, category: 'family', lottery_eligible: false });
    expect(r.lines).toEqual([2, 3]);
  });
  it('缺姓名、重複編號（含大小寫與全形不同的寫法）逐列標出，列號是檔案裡的列號', () => {
    const r = build([
      ['a001', '甲', '', '', '', '', '', '', '', ''],
      ['', '', '', '', '', '', '', '', '', ''],
      ['B002', '', '', '', '', '', '', '', '', ''],
      ['Ａ００１', '乙', '', '', '', '', '', '', '', ''],
    ]);
    expect(r.problems).toEqual([
      { line: 4, message: '沒有姓名。', field: 'name' },
      { line: 5, message: '員工編號 A001 和第 2 列重複。', field: 'employeeNo', other: 2 },
    ]);
    expect(r.rows).toHaveLength(3); // 完全空白的列跳過
  });
  it('看不懂的身分類別、抽獎資格、到職日各自說明該怎麼填', () => {
    const r = build([['1', '甲', '', '', '外星人', '也許', '去年', '', '', '']]);
    expect(r.problems.map((p) => p.message)).toEqual([
      '身分類別「外星人」看不懂，請填 員工、眷屬、廠商、來賓 其中一個（留空當成員工）。',
      '抽獎資格「也許」看不懂，請填 是 或 否（留空當成 是）。',
      '到職日「去年」看不懂，請用 2020/1/5 這種寫法。',
    ]);
  });
  it('備註裡夾著身分證字號的列會被標出', () => {
    const r = build([['1', '甲', '', '', '', '', '', '', '', '身分證A123456789']]);
    expect(r.problems[0]!.message).toContain('身分證字號');
  });
  it('超過 5,000 人整份擋下', () => {
    const rows = Array.from({ length: 5001 }, (_, i) => [String(i + 1), `員工${i + 1}`, '', '', '', '', '', '', '', '']);
    expect(build(rows).problems[0]!.message).toContain('超過一次匯入的上限');
  });
  it('3,000 列在 1 秒內檢查完', () => {
    const rows = Array.from({ length: 3000 }, (_, i) => [String(i + 1).padStart(5, '0'), `員工${i + 1}`, '業務部', `第 ${i % 300} 桌`, '員工', '是', '2020/1/5', '葷', '資深', '']);
    const started = performance.now();
    const r = build(rows);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(r.rows).toHaveLength(3000);
    expect(r.problems).toEqual([]);
  });
});

describe('名單的驗證碼（AC-CHK-04）', () => {
  const head = ['姓名', '員編', '驗證碼'];
  const build = (rows: string[][]) => buildRoster([head, ...rows], guessMapping(head));

  it('標題的幾種寫法都對得上，不會和員工編號搶同一欄', () => {
    for (const h of ['驗證碼', '報到碼', '驗證碼（選填）', 'Verify Code', 'verification_code']) {
      const m = guessMapping(['姓名', '編號', h]);
      expect([m.employeeNo, m.verifyCode], h).toEqual([1, 2]);
    }
    expect(guessMapping(['姓名', '編號']).verifyCode).toBeNull();
  });
  it('全形、大小寫、空白用同一套正規化；留空與「清除」原樣交給伺服器', () => {
    const r = build([['甲', '1', ' ａb　１２cd '], ['乙', '2', ''], ['丙', '3', ' 清 除 '], ['丁', '4', '001234']]);
    expect(r.problems).toEqual([]);
    expect(r.rows.map((x) => x.verify_code)).toEqual(['AB12CD', null, VERIFY_CODE_CLEAR, '001234']);
  });
  it('太短、太長、有符號、像身分證字號的逐列標出；說明裡不會出現驗證碼', () => {
    const codes = ['91234', 'Z'.repeat(21), 'AB-7788', '1.2E+11', 'A123456789'];
    const r = build(codes.map((c, i) => [`員工${i}`, `E${i}`, c]));
    expect(r.problems.map((p) => p.line)).toEqual([2, 3, 4, 5, 6]);
    expect(r.problems[0]!.message).toContain('6～20 個英文字母或數字');
    expect(r.problems[4]!.message).toContain('身分證字號');
    for (const c of codes) expect(JSON.stringify(r.problems)).not.toContain(c);
  });
  it('姓名和驗證碼都一樣（忽略全形、大小寫、空白）會標出；同名不同碼、不同名同碼可以', () => {
    const r = build([['陳 怡君', '1', 'ab1212'], ['陳怡君', '2', 'AB3434'], ['林怡君', '3', 'AB1212'], ['陳怡君', '4', 'ＡＢ１２12'], ['陳怡君', '5', '']]);
    expect(r.problems).toEqual([{ line: 5, message: '姓名和驗證碼都和第 2 列一樣，報到時分不出是誰。請把其中一個人的驗證碼改成不一樣的。', field: 'verifyCode', other: 2 }]);
  });
  it('驗證碼不能和其他欄位對應到檔案的同一欄（不然原文會存進備註、跟著匯出）：整份擋下，說明裡沒有內容', () => {
    const table = [['姓名', '員編', '驗證碼'], ['甲', '1', 'TREE88'], ['乙', '2', '12']];
    const ok = guessMapping(table[0]!);
    expect(verifyCodeConflict(ok)).toBeNull();
    for (const f of ROSTER_FIELDS.filter((x) => x !== 'verifyCode')) {
      const mapping = { ...ok, [f]: ok.verifyCode };
      const r = buildRoster(table, mapping);
      expect(r.rows, f).toEqual([]);
      expect(r.problems, f).toEqual([{ line: 0, message: verifyCodeConflict(mapping) }]);
      expect(r.problems[0]!.message, f).toContain(`「${ROSTER_FIELD_LABELS[f]}」`);
      expect(r.problems[0]!.message, f).toContain('C 欄');
      expect(JSON.stringify(r), f).not.toMatch(/TREE88/i);
    }
    // 沒有對應驗證碼、或其他欄位彼此共用一欄：照原本的規則
    expect(verifyCodeConflict({ ...ok, verifyCode: null, note: 1 })).toBeNull();
    expect(buildRoster(table, { ...ok, verifyCode: null, note: 1 }).rows).toHaveLength(2);
  });
  it('標題寫「身分證後四碼」的欄照樣擋下', () => {
    expect(findIdNumberColumns([['姓名', '身分證後四碼'], ['甲', '6789']])).toHaveLength(1);
  });
});

describe('身分證欄位偵測（AC-PLT-11）', () => {
  it('標題寫身分證、居留證的欄會被擋，不管有沒有內容', () => {
    expect(findIdNumberColumns([['姓名', '身分證字號'], ['甲', '']])).toEqual([{ column: 1, label: '「身分證字號」（B 欄）' }]);
    expect(findIdNumberColumns([['姓名', '居留證號碼'], ['甲', 'x']])).toHaveLength(1);
    expect(findIdNumberColumns([['Name', 'National ID'], ['a', '']])).toHaveLength(1);
  });
  it('標題沒寫但內容是證號的欄也會被擋', () => {
    const t = [['姓名', '代號'], ['甲', 'A123456789'], ['乙', 'A800000014'], ['丙', 'x1']];
    expect(findIdNumberColumns(t)).toEqual([{ column: 1, label: '「代號」（B 欄）' }]);
  });
  it('一般的名單不會被誤擋', () => {
    const t = [HEADER, ['00123', '王小明', '業務部', '1', '員工', '是', '2020/1/5', '葷', '', ''], ['E0002', '李大同', '', '', '', '', '', '', '', '']];
    expect(findIdNumberColumns(t)).toEqual([]);
  });
});

describe('伺服器端的單列檢查', () => {
  const ok = { row_no: 1, employee_no: 'a 01', name: ' 甲 ', department: null, table_label: null, category: 'employee', lottery_eligible: true, hire_date: '2020-01-05', diet: null, tags: ['x'], note: null, verify_code: ' ab１2cd ', seat_no: '5', nickname: '阿甲', stage_ok: false };
  it('整理過的資料：編號正規化、姓名去空白', () => {
    expect(checkRosterRow(ok)).toEqual({ row: { ...ok, employee_no: 'A01', name: '甲', verify_code: 'AB12CD' } });
    // 舊版頁面送來的列沒有這一欄：當成沒填
    const { verify_code: _, ...old } = ok;
    expect(checkRosterRow(old)).toMatchObject({ row: { verify_code: null } });
  });
  it('不信任送來的內容：型別不對、太長、類別不在清單、借用物件內建名稱、日期不存在都擋', () => {
    const bad = (patch: Record<string, unknown>) => 'error' in checkRosterRow({ ...ok, ...patch });
    expect(bad({ row_no: 0 })).toBe(true);
    expect(bad({ row_no: 5001 })).toBe(true);
    expect(bad({ name: '' })).toBe(true);
    expect(bad({ name: 'x'.repeat(101) })).toBe(true);
    expect(bad({ name: 123 })).toBe(true);
    expect(bad({ category: 'constructor' })).toBe(true);
    expect(bad({ category: 'admin' })).toBe(true);
    expect(bad({ lottery_eligible: 'true' })).toBe(true);
    expect(bad({ hire_date: '2020-02-30' })).toBe(true);
    expect(bad({ hire_date: '2020/1/5' })).toBe(true);
    expect(bad({ tags: 'a,b' })).toBe(true);
    expect(bad({ tags: Array(11).fill('t') })).toBe(true);
    expect(bad({ note: 'x'.repeat(201) })).toBe(true);
    expect(bad({ employee_no: 'A123456789' })).toBe(true);
    expect(bad({ note: '證號 A123456789' })).toBe(true);
    for (const v of ['1234', '12345', 'x'.repeat(21), 'ab-1234', '驗證碼一二三', 123456, ['123456'], 'A123456789', 'a 123 456 789']) expect(bad({ verify_code: v }), String(v)).toBe(true);
    for (const v of ['', null, '123456', 'x'.repeat(20), VERIFY_CODE_CLEAR]) expect(bad({ verify_code: v }), String(v)).toBe(false);
    expect('error' in checkRosterRow(null)).toBe(true);
    expect('error' in checkRosterRow([ok])).toBe(true);
  });
});

describe('小工具', () => {
  it('員工編號正規化', () => {
    expect(normalizeEmployeeNo(' ａｂ 00１ ')).toBe('AB001');
    expect(normalizeEmployeeNo('   ')).toBeNull();
    expect(normalizeEmployeeNo(null)).toBeNull();
  });
  it('日期的各種寫法', () => {
    expect(parseDate('2020-01-05')).toBe('2020-01-05');
    expect(parseDate('2020/1/5')).toBe('2020-01-05');
    expect(parseDate('2020.1.5')).toBe('2020-01-05');
    expect(parseDate('20200105')).toBe('2020-01-05');
    expect(parseDate('2020年1月5日')).toBe('2020-01-05');
    expect(parseDate('109/1/5')).toBe('2020-01-05');
    expect(parseDate('2020-01-05 00:00:00')).toBe('2020-01-05');
    expect(parseDate('')).toBeNull();
    expect(parseDate('2020/13/1')).toBeUndefined();
    expect(parseDate('2020/2/30')).toBeUndefined();
    expect(parseDate('abc')).toBeUndefined();
  });
});

describe('審查後補的檢查', () => {
  const build = (rows: string[][]) => buildRoster([HEADER, ...rows], guessMapping(HEADER));
  it('員工編號被 Excel 改成科學記號：請主辦把那一欄設成文字再存', () => {
    const r = build([['1.23457E+11', '王小明', '', '', '', '', '', '', '', ''], ['1E+15', '李小華', '', '', '', '', '', '', '', ''], ['E12', '正常的編號', '', '', '', '', '', '', '', '']]);
    expect(r.problems.map((p) => p.line)).toEqual([2, 3]);
    expect(r.problems[0]!.message).toContain('科學記號');
  });
  it('瀏覽器檢查過的列，伺服器的檢查一定也會過（兩邊規則一致）', () => {
    const rows = [
      ['E1', '甲', '', '', '', '', '2099/12/31', '', '', ''],
      ['E2', '乙', '', '', '', '', '2100/1/1', '', '', ''],
      ['E3', '丙', '', '', '', '', '1940/1/1', '', '', ''],
      ['E4', '丁', '', '', '', '', '2020-01-05 08:30:00.000', '', '', ''],
      ['E5', '戊', '', '', '', '', '2020-01-05 08:30 亂寫', '', '', ''],
      ['E6', '己', '', '', '', '', '', '', '資深,"主管"', ''],
      ['E7', '庚', '', '', '', '', '', '', '資深;主管|外派', ''],
      ['E8', '辛', '', '', '', '', '', '', '{a}', ''],
    ];
    const r = build(rows);
    expect(r.problems.map((p) => p.line)).toEqual([3, 6, 7, 9]);
    const bad = new Set(r.problems.map((p) => p.line));
    r.rows.forEach((row, i) => {
      const line = r.lines[i]!;
      const server = checkRosterRow(row);
      if (!bad.has(line)) expect('row' in server, `第 ${line} 列：${JSON.stringify(server)}`).toBe(true);
    });
  });
  it('日期的上下限和資料庫一致', () => {
    expect(parseDate('2099-12-31')).toBe('2099-12-31');
    expect(parseDate('2100-01-01')).toBeUndefined();
    expect(parseDate('1939-12-31')).toBeUndefined();
    expect(parseDate('2020-01-05T08:30:00')).toBe('2020-01-05');
    expect(parseDate('2020-01-05 08:30 abc')).toBeUndefined();
  });
  it('證號藏在第 200 列以後的欄位也找得到', () => {
    const table = [['編號', '其他'], ...Array.from({ length: 400 }, (_, i) => [`E${i}`, ''])];
    table[300] = ['E300', '', '', 'A123456789'];
    table[301] = ['E301', '', '', 'B123456780'];
    expect(findIdNumberColumns(table).map((c) => c.column)).toEqual([3]);
  });
});

describe('檔案的一欄只有一個意思', () => {
  it('改成別的意思時，原本用這個意思的那一欄讓出來；不匯入就清掉', () => {
    const m = guessMapping(['姓名', '備註', '驗證碼']);
    const next = setColumn(m, 1, 'verifyCode');
    expect([next.name, next.note, next.verifyCode]).toEqual([0, null, 1]);
    expect(verifyCodeConflict(next)).toBeNull();
    expect(setColumn(next, 1, null).verifyCode).toBeNull();
  });
  it('審查回歸：標題寫著驗證碼或密碼的欄，不管有幾欄，都不能當成看得到的欄位匯入；說明裡沒有內容', () => {
    const table = [['姓名', '驗證碼', '報到驗證碼(舊)', '備註', '密碼'], ['甲', 'TREE88', 'OLD777', '素', 'PASS99']];
    const m = guessMapping(table[0]!);
    expect(secretColumns(table[0]!)).toEqual([1, 2, 4]);
    expect(buildRoster(table, m).problems).toEqual([]);
    for (const c of [1, 2, 4]) {
      const r = buildRoster(table, setColumn(m, c, 'note'));
      expect(r.rows).toEqual([]);
      expect(r.problems).toMatchObject([{ line: 0 }]);
      expect(r.problems[0]!.message).toContain('不能當成「備註」');
      expect(JSON.stringify(r)).not.toMatch(/TREE88|OLD777|PASS99/);
    }
    // 不匯入、或就是當成驗證碼，都可以
    expect(buildRoster(table, setColumn(m, 1, null)).problems).toEqual([]);
    expect(buildRoster(table, setColumn(m, 2, 'verifyCode')).problems).toEqual([]);
    expect(secretColumns(['姓名', 'PIN', 'Opinion', '桌次'])).toEqual([1]);
  });
  it('審查回歸：換了欄名列，檔案裡標成驗證碼或密碼的那一欄還是不能當成別的欄位', () => {
    const table = [['活動名單', ''], ['姓名', '驗證碼'], ['甲', 'TREE88']];
    const secret = secretColumnsInFile(table);
    expect(secret).toEqual([1]);
    const m = setColumn(setColumn(guessMapping(table[0]!), 0, 'name'), 1, 'note');
    const r = buildRoster(table, m, [], { header: 0, secret });
    expect(r.rows).toEqual([]);
    expect(r.problems).toEqual([{ line: 0, message: expect.stringContaining('不能當成「備註」') }]);
    expect(JSON.stringify(r)).not.toContain('TREE88');
    // 不匯入、或當成驗證碼可以
    expect(buildRoster(table, setColumn(m, 1, null), [], { header: 0, secret }).problems).toEqual([]);
    expect(buildRoster(table, setColumn(m, 1, 'verifyCode'), [], { header: 0, secret }).rows.at(-1)).toMatchObject({ name: '甲', verify_code: 'TREE88' });
  });
  it('大標題、參加者的資料裡剛好有「驗證碼」這幾個字，不會把那一欄當成驗證碼', () => {
    expect(secretColumnsInFile([['尾牙名單（姓名與驗證碼）', ''], ['姓名', '備註'], ['甲', '忘記密碼請洽櫃台']])).toEqual([]);
    // 重複的欄名、只寫在第二層的欄名都算
    expect(secretColumnsInFile([['姓名', '資料', ''], ['', '桌次', '驗證碼'], ['甲', '1', 'TREE88']])).toEqual([2]);
  });
  it('審查回歸：尾端的空白欄不算；改過的列清成空白會說出來，不會悄悄少一個人', () => {
    const wide = [['姓名', '桌次'], ['甲', '1', ...Array<string>(100_000).fill(' ')], ['乙']];
    expect(tableWidth(wide)).toBe(2);
    const table = [['姓名'], ['甲'], [''], ['乙']];
    const m = guessMapping(table[0]!);
    expect(buildRoster(table, m).problems).toEqual([]);
    expect(buildRoster(table, m, [3]).problems).toMatchObject([{ line: 3, field: 'name' }]);
  });
  it('問題說得出是哪一格', () => {
    const r = buildRoster([['姓名', '身分類別', '到職日'], ['', '董事', '昨天']], guessMapping(['姓名', '身分類別', '到職日']));
    expect(r.problems.map((p) => p.field)).toEqual(['name', 'category', 'hireDate']);
  });
});

/** 照畫面的做法讀一份表格：自己找欄名列、猜欄位、檢查 */
const open = (table: string[][], opts: Parameters<typeof buildRoster>[3] = {}, mapping?: ReturnType<typeof guessMapping>) => {
  const header = findHeaderRow(table);
  return { header, ...buildRoster(table, mapping ?? guessMapping(table[header]!), [], { header, ...opts }) };
};
const names = (b: { rows: { name: string }[] }) => b.rows.map((r) => r.name);

describe('欄名不在第一列', () => {
  it('前面有大標題、空白列、說明：自己找到欄名列，上面的都不算人，列號還是檔案裡的', () => {
    const got = open([['2027 尾牙參加者名單', '', ''], [], ['請填姓名與部門'], ['員工編號', '姓名', '部門'], ['A001', '甲', '業務部'], ['A002', '', '業務部']]);
    expect(got.header).toBe(3);
    expect(names(got)).toEqual(['甲', '']);
    expect(got.lines).toEqual([5, 6]);
    expect(got.problems).toEqual([{ line: 6, message: '沒有姓名。', field: 'name' }]);
  });
  it('只有一欄姓名、欄名帶括號、兩層欄名都認得', () => {
    expect(findHeaderRow([['尾牙參加者名單'], ['姓名(必填)'], ['甲']])).toBe(1);
    expect(findHeaderRow([['員工編號', '姓名', '聯絡', ''], ['員工編號', '姓名', '電話', '分機'], ['A1', '甲', '1', '2']])).toBe(1);
  });
  it('第一列就是欄名的檔案不變：後面的人、重複出現的欄名都不會被當成欄名列', () => {
    expect(findHeaderRow([['姓名', '部門'], ['甲', '單位'], ['姓名', '部門'], ['乙', '業務部']])).toBe(0);
    expect(findHeaderRow([['稱呼', '組'], ['Vietnamese Tag', '設計部門'], ['乙', '業務部']])).toBe(0);
    expect(findHeaderRow([])).toBe(0);
  });
  it('整列正好是欄名的列，不管欄位怎麼對應都不算人，並回報是哪幾列', () => {
    const table = [['2027 尾牙', '', ''], ['員工編號', '姓名', '部門'], ['A001', '甲', '業務部'], [' 員工編號 ', '姓 名', '部門'], ['A002', '乙', '單位']];
    const byHand = { ...guessMapping([]), employeeNo: 0, name: 1, department: 2 };
    const got = buildRoster(table, byHand);
    expect(names(got)).toEqual(['甲', '乙']);
    expect(got.repeated).toEqual([2, 4]);
    // 欄位對錯了（部門當成姓名）也一樣
    expect(names(buildRoster(table, { ...guessMapping([]), name: 2 }))).toEqual(['業務部', '單位']);
    // 系統不認得的欄（電話）和欄名列一樣，也算同一列欄名
    expect(open([['姓名', '電話'], ['甲', '1'], ['姓名', '電話']]).repeated).toEqual([3]);
  });
  it('證號、驗證碼的標題看的是真正的欄名列', () => {
    const table = [['2027 尾牙', '', ''], ['姓名', '身分證後四碼', '密碼'], ['甲', '1234', 'x']];
    expect(findIdNumberColumns(table, 1)).toEqual([{ column: 1, label: '「身分證後四碼」（B 欄）' }]);
    const got = buildRoster(table, { ...guessMapping([]), name: 0, note: 2 }, [], { header: 1 });
    expect(got.rows).toEqual([]);
    expect(got.problems[0]!.message).toContain('C 欄的標題是驗證碼或密碼');
  });
});

describe('Excel 裡隱藏的列、合併儲存格', () => {
  const table = [['姓名', '標籤'], ['甲', ''], ['乙', ''], ['姓名', '標籤'], ['丙', '']];
  it('隱藏的列預設不匯入，回報有哪幾列；選了才匯入。空白列與欄名不算', () => {
    const off = open(table, { hidden: [1, 3, 4, 9] });
    expect(names(off)).toEqual(['甲', '丙']);
    expect(off.hidden).toEqual([3]);
    const on = open(table, { hidden: [1, 3, 4, 9], withHidden: true });
    expect(names(on)).toEqual(['甲', '乙', '丙']);
    expect(on.hidden).toEqual([3]);
  });
  it('部門、桌次由合併儲存格帶下來沒有問題；姓名是帶下來的要主辦確認，不會悄悄多一個同名的人', () => {
    const t = [['姓名', '部門', '眷屬'], ['甲', '業務部', '乙'], ['甲', '業務部', '丙']];
    expect(open(t, { carried: ['3:1'] }).problems).toEqual([]);
    const got = open(t, { carried: ['3:0', '3:1'] });
    expect(got.problems).toHaveLength(1);
    expect(got.problems[0]).toMatchObject({ line: 3, field: 'name' });
  });
});

describe('看不見的字、顯示不出來的字', () => {
  const BLANK = ['', ' ', '\u3000', '\u200b', '\u3164', '\uffa0', '\u2800', '\u00ad', '\ufeff\u200d', '\ufe0f', '\u202e \u2060', '\u{e0020}'];
  it('姓名只有看不見的字元：當成沒填，匯入與伺服器用同一個判斷', () => {
    for (const v of BLANK) {
      expect(hasVisibleText(v), JSON.stringify(v)).toBe(false);
      expect(checkRosterRow({ row_no: 1, name: v, category: 'guest', lottery_eligible: true, tags: [] }), JSON.stringify(v)).toEqual({ error: '沒有姓名，或姓名超過 100 個字。' });
      expect(open([['員工編號', '姓名'], ['A1', v]]).problems.map((p) => p.message), JSON.stringify(v)).toEqual(['沒有姓名。']);
    }
    for (const v of ['王', 'a\u200b', '\u{20000}', '\ue000', '○', 'नमस्ते', '😀']) expect(hasVisibleText(v), JSON.stringify(v)).toBe(true);
    // 整列都是看不見的字：和空白列一樣跳過
    expect(open([['姓名', '部門'], ['\u200b', '\u3164'], ['甲', '']]).lines).toEqual([3]);
  });
  it('姓名、部門有造字或亂碼：列為要確認的提醒，說得出第幾列；不擋匯入', () => {
    const got = open([['姓名', '部門', '備註'], ['王\ue000明', '業務部', ''], ['李小華', '\ufffd務部', '\ufffd'], ['陳大文', '業務部', '\ue000']]);
    expect(got.problems).toEqual([]);
    expect(got.rows).toHaveLength(3);
    expect(got.notices.map((n) => [n.line, n.field])).toEqual([[2, 'name'], [3, 'department']]);
    expect(got.notices[0]!.message).toContain('顯示不出來');
  });
});

describe('標籤的寫法', () => {
  it('頭尾與連續空白整理好；大小寫照檔案原樣，不看誰排在前面；同一個人不會有兩個一樣的', () => {
    const got = open([['姓名', '標籤'], ['甲', ' vip ,資深  主管'], ['乙', 'VIP'], ['丙', 'VIP、VIP、資深\u3000主管'], ['丁', 'v i p']]);
    expect(got.problems).toEqual([]);
    expect(got.rows.map((r) => r.tags)).toEqual([['vip', '資深 主管'], ['VIP'], ['VIP', '資深 主管'], ['v i p']]);
  });
  it('只差大小寫的標籤列出來給主辦看（各在哪幾列），不擋匯入', () => {
    const got = open([['姓名', '標籤'], ['甲', 'vip'], ['乙', 'VIP'], ['丙', 'VIP,主管'], ['丁', 'Vip'], ['戊', '主管']]);
    expect(got.problems).toEqual([]);
    expect(got.tagCases).toEqual([[{ form: 'VIP', lines: [3, 4] }, { form: 'vip', lines: [2] }, { form: 'Vip', lines: [5] }]]);
    expect(open([['姓名', '標籤'], ['甲', 'VIP'], ['乙', 'VIP']]).tagCases).toEqual([]);
  });
  it('沒有匯入的隱藏列不算', () => {
    const t = [['姓名', '標籤'], ['甲', 'vip'], ['乙', 'VIP'], ['丙', 'VIP']];
    expect(open(t, { hidden: [2] }).tagCases).toEqual([]);
    expect(open(t, { hidden: [2], withHidden: true }).tagCases).toHaveLength(1);
  });
  it('伺服器收資料時也把標籤的空白整理好', () => {
    expect(checkRosterRow({ row_no: 1, name: '甲', category: 'guest', lottery_eligible: true, tags: [' 資深  主管 ', '資深 主管'] })).toMatchObject({ row: { tags: ['資深 主管'] } });
  });
});

describe('座位號、暱稱、上大螢幕（AC-SEA-05、08）', () => {
  const head = ['姓名', '桌次', '座位號', '暱稱', '上大螢幕'];
  it('讀得到；留空是沒有座位號、可以上大螢幕；「座位」還是桌次', () => {
    const m = guessMapping(head);
    expect(buildRoster([head, ['甲', '3', '05', ' 阿甲 ', '否'], ['乙', '3', '', '', '']], m).rows).toMatchObject([{ table_label: '3', seat_no: '05', nickname: '阿甲', stage_ok: false }, { seat_no: null, nickname: null, stage_ok: true }]);
    expect(guessMapping(['姓名', '座位'])).toMatchObject({ table: 1, seatNo: null });
  });
  it('太長、看不懂、夾著證號都說出是哪一欄；舊頁面送來的列沒有這三欄也收', () => {
    const said = (row: string[]) => buildRoster([head, row], guessMapping(head)).problems.map((p) => [p.field, p.message]);
    expect(said(['甲', '3', 'x'.repeat(11), '', ''])[0]).toEqual(['seatNo', '座位號超過 10 個字。']);
    expect(said(['甲', '3', '', '暱'.repeat(21), ''])[0]).toEqual(['nickname', '暱稱超過 20 個字。']);
    expect(said(['甲', '3', '', '', '也許'])[0]![0]).toBe('onStage');
    expect(said(['甲', '3', '', 'A123456789', '']).length).toBeGreaterThan(0);
    const old = { row_no: 1, employee_no: null, name: '甲', department: null, table_label: null, category: 'employee', lottery_eligible: true, hire_date: null, diet: null, tags: [], note: null, verify_code: null };
    expect(checkRosterRow(old)).toMatchObject({ row: { seat_no: null, nickname: null, stage_ok: true } });
    expect(checkRosterRow({ ...old, stage_ok: 'no' })).toHaveProperty('error');
  });
});
