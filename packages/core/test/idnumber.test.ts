import { describe, expect, it } from 'vitest';
import { containsTwId, isTwId } from '../src/idnumber';

describe('身分證字號與居留證號的偵測（AC-PLT-11）', () => {
  it('檢查碼正確的身分證字號、新舊式居留證號都認得', () => {
    expect(isTwId('A123456789')).toBe(true); // 身分證
    expect(isTwId('a123456789')).toBe(true);
    expect(isTwId('A800000014')).toBe(true); // 新式居留證（第二碼 8、9）
    expect(isTwId('AB12345677')).toBe(true); // 舊式居留證（第二碼 A–D）
  });
  it('檢查碼不對、長度不對、第二碼不對的不算', () => {
    expect(isTwId('A123456788')).toBe(false);
    expect(isTwId('A12345678')).toBe(false);
    expect(isTwId('A1234567890')).toBe(false);
    expect(isTwId('A323456789')).toBe(false);
    expect(isTwId('1234567890')).toBe(false);
    expect(isTwId('')).toBe(false);
  });
  it('夾在一段文字裡也找得到；全形字也一樣', () => {
    expect(containsTwId('身分證 A123456789 請核對')).toBe(true);
    expect(containsTwId('Ａ１２３４５６７８９')).toBe(true);
    expect(containsTwId('王小明 | A123456789')).toBe(true);
  });
  it('較長編號的一部分、一般員工編號不會被誤判', () => {
    expect(containsTwId('XA1234567890')).toBe(false);
    expect(containsTwId('EMP00123')).toBe(false);
    expect(containsTwId('A123456788')).toBe(false);
    expect(containsTwId(null)).toBe(false);
  });
  it('隨機的「英文字加九碼」大約只有一成會剛好符合檢查碼', () => {
    let hits = 0;
    for (let i = 0; i < 2000; i++) {
      const n = String(100000000 + ((i * 7919) % 100000000)).padStart(9, '1').slice(0, 9);
      if (isTwId('A' + n)) hits += 1;
    }
    expect(hits).toBeLessThan(400);
  });
});

describe('用分隔符號或看不見的字元隔開的證號', () => {
  it('空白、連字號、底線、句點、斜線、零寬字元隔開的都認得', () => {
    for (const s of ['A 123456789', 'A-123-456-789', 'A1 2 3 4 5 6 7 8 9', 'A123.456.789', 'A123/456/789', 'A123_456_789', 'A12345​6789', 'A﻿123456789', 'Ａ１２３－４５６７８９', 'a 123 456 789', '身分證:A123-456-789。']) {
      expect(containsTwId(s), s).toBe(true);
    }
  });
  it('隔太開的、接在更長編號裡的、檢查碼不對的不算', () => {
    for (const s of ['A123    456789', 'A123--456789'.replace('--', '----'), 'A1234567890', 'XA123456789', 'A123456789X', 'A123-456-7890', 'A 123456788', 'A123\n\n\n\n456789', '訂單 2027-01-22 第 3 桌']) {
      expect(containsTwId(s), s).toBe(false);
    }
  });
});
