import { describe, expect, it } from 'vitest';
import { walkInLabels, type SearchRow } from '../src/station-types';

const row = (id: string, name: string, addedAt?: string): SearchRow =>
  ({ id, name, employeeNo: null, department: null, table: null, checkedInAt: null, ...(addedAt ? { addedAt } : {}) });

describe('同名的現場新增多寫時間', () => {
  it('同名才寫（空白、全形、大小寫不同也算同名）；名單上原本的人不寫', () => {
    const rows = [row('a', '王小明'), row('b', '王 小明', '2027-01-22T10:32:05Z'), row('c', '林來賓', '2027-01-22T10:33:00Z'), row('d', 'Ａmy', '2027-01-22T10:40:00Z'), row('e', 'amy', '2027-01-22T11:05:00Z')];
    expect([...walkInLabels(rows)]).toEqual([['b', '現場新增 18:32'], ['d', '現場新增 18:40'], ['e', '現場新增 19:05']]);
  });
  it('同一分鐘新增的寫到秒；同名清單裡每一位都寫', () => {
    const twins = [row('a', '王小明', '2027-01-22T10:32:05Z'), row('b', '王小明', '2027-01-22T10:32:41Z')];
    expect([...walkInLabels(twins).values()]).toEqual(['現場新增 18:32:05', '現場新增 18:32:41']);
    expect([...walkInLabels(twins.slice(0, 1))]).toEqual([]);
    expect([...walkInLabels(twins.slice(0, 1), true).values()]).toEqual(['現場新增 18:32']);
  });
});
