import { describe, expect, it } from 'vitest';
import { keepDates } from '../src/keep.js';
import { OFFLINE_SCOPE } from '../src/offline-scope.js';

describe('資料保存日期（官網的時間軸）', () => {
  it('活動日後 7 天、90 天、隔年 3 月 31 日；跨年、閏年都對', () => {
    expect(keepDates('2027-01-22')).toEqual({ event: '2027-01-22', usable: '2027-01-29', roster: '2027-04-22', winners: '2028-03-31' });
    expect(keepDates('2027-12-28')).toEqual({ event: '2027-12-28', usable: '2028-01-04', roster: '2028-03-27', winners: '2028-03-31' });
    expect(keepDates('2028-02-28')!.usable).toBe('2028-03-06');
  });

  it('不是日期、沒有這一天、還沒填完：回 null，不顯示算錯的日期', () => {
    for (const bad of ['', '2027', '2027-2-3', '2027-02-30', '2027-13-01', 'abcd-ef-gh', '0002-01-22', '0020-01-22', '0202-01-22', '9999-12-31', '2027-01-22T00:00']) expect(keepDates(bad), bad).toBeNull();
  });
});

it('斷網時能用、不能用的都列出來，沒有重複', () => {
  expect(OFFLINE_SCOPE.filter(([, ok]) => ok)).toHaveLength(5);
  expect(OFFLINE_SCOPE.filter(([, ok]) => !ok)).toHaveLength(5);
  expect(new Set(OFFLINE_SCOPE.map(([w]) => w)).size).toBe(OFFLINE_SCOPE.length);
});
