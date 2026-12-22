import { describe, expect, it } from 'vitest';
import { buildRoster, checkRosterRow, findIdNumberColumns, guessMapping, normalizeEmployeeNo, parseDate, ROSTER_TEMPLATE } from '../src/roster';

const HEADER = ['員工編號', '姓名', '部門', '桌次', '身分類別', '抽獎資格', '到職日', '葷素', '標籤', '備註'];

describe('名單欄位對應', () => {
  it('範本檔的標題全部對得上', () => {
    const m = guessMapping(ROSTER_TEMPLATE.header);
    expect(Object.values(m)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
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
      lottery_eligible: true, hire_date: '2020-01-05', diet: '素', tags: ['主管', '資深'], note: '坐輪椅',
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
      { line: 4, message: '沒有姓名。' },
      { line: 5, message: '員工編號 A001 和第 2 列重複。' },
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
  const ok = { row_no: 1, employee_no: 'a 01', name: ' 甲 ', department: null, table_label: null, category: 'employee', lottery_eligible: true, hire_date: '2020-01-05', diet: null, tags: ['x'], note: null };
  it('整理過的資料：編號正規化、姓名去空白', () => {
    expect(checkRosterRow(ok)).toEqual({ row: { ...ok, employee_no: 'A01', name: '甲' } });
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
