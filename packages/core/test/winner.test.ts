import { describe, expect, it } from 'vitest';
import { cutDept, cutName, cutQuizName, winnerLine, type WinnerDisplay } from '../src/winner.js';

// 揭曉的資料在伺服器切到姓名 40 字、部門 30 字（資料庫 app.draw_revealed_rows、離線的 offline-control 同一種切法）。
// 切法不改，畫面上剛好到上限的補「…」，看得出後面還有。

const all: WinnerDisplay = { show: 'name_dept', mask: false };

describe('得獎者的姓名、部門被切掉時看得出來', () => {
  it('剛好到上限的補「…」；沒到上限、或本來就沒切過的不補', () => {
    expect(cutName('字'.repeat(40))).toBe(`${'字'.repeat(40)}…`);
    expect(cutName('字'.repeat(39))).toBe('字'.repeat(39));
    expect(cutName('字'.repeat(41))).toBe('字'.repeat(41));
    expect(cutDept('Global Strategic Partnership &')).toBe('Global Strategic Partnership &…');
    expect(cutDept('研發部')).toBe('研發部');
  });
  it('切在空白的地方不留空白；罕用字算一個字（資料庫），離線算兩格的也認得', () => {
    expect(cutName(`${'a'.repeat(39)} `)).toBe(`${'a'.repeat(39)}…`);
    expect(cutName('𠮷'.repeat(40))).toBe(`${'𠮷'.repeat(40)}…`);
    expect(cutName('𠮷'.repeat(20))).toBe(`${'𠮷'.repeat(20)}…`);
  });
  it('問答排行的姓名切在 20 個字（資料庫 left(name, 20)）；遮過的名字不受影響', () => {
    expect(cutQuizName('Alexandria Wellingto')).toBe('Alexandria Wellingto…');
    expect(cutQuizName('A○○○y')).toBe('A○○○y');
  });
  it('舞台的一行字照這個規則；遮名的不補（本來就看不到全名）', () => {
    const w = { n: '字'.repeat(40), d: '部'.repeat(30) };
    expect(winnerLine(w, all)).toMatchObject({ name: `${w.n}…`, dept: `${w.d}…` });
    expect(winnerLine(w, { show: 'name', mask: true }).name).not.toContain('…');
  });
});
