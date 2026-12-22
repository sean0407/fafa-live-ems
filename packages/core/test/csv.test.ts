import { describe, expect, it } from 'vitest';
import { csvCell, toCsv } from '../src/csv.js';
import { auditActionLabel, taipeiDateTime } from '../src/audit.js';

describe('CSV 匯出', () => {
  it('會被 Excel 當成公式的內容前面加單引號', () => {
    for (const bad of ['=1+1', '+cmd', '-2', '@SUM(A1)', '\tx', '\rx', '\n=1+1']) expect(csvCell(bad).replace(/^"/, '')[0]).toBe("'");
    expect(csvCell('王小明')).toBe('王小明');
    // 程式算的數字（負的加減分）照原樣，Excel 才當成數字；同樣的字是使用者打的就要擋
    expect(csvCell(-5)).toBe('-5');
    expect(csvCell('-5')).toBe("'-5");
    expect(csvCell(Number.NaN)).toBe('NaN');
  });
  it('逗號、引號、換行會加引號並跳脫', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('他說"好"')).toBe('"他說""好"""');
    expect(csvCell('兩\n行')).toBe('"兩\n行"');
  });
  it('開頭有 BOM，Excel 打開不亂碼', () => {
    expect(toCsv(['a'], [[1]])).toBe('\uFEFFa\r\n1\r\n');
  });
});

describe('操作紀錄顯示', () => {
  it('動作有中文名稱，沒列到的顯示原始代碼', () => {
    expect(auditActionLabel('member.remove')).toBe('移除成員');
    expect(auditActionLabel('x.y')).toBe('x.y');
  });
  it('時間用台北時間', () => {
    expect(taipeiDateTime(new Date('2027-01-22T10:30:05Z'))).toBe('2027-01-22 18:30:05');
  });
});
