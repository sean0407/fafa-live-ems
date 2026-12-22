import { describe, expect, it } from 'vitest';
import { buildRoster, guessMapping, parseCsv } from '@fafa/core';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { codesCsv, outDir, parseArgs, QUESTIONS, splitPrizes, verifyCodes } from '../seed-rehearsal.mjs';

// 實機彩排的假資料（AC-SCL-04）：參數、驗證碼、名額、題目。真的寫進資料庫的部分在 apps/api/test/seed-rehearsal.test.ts

const day = (n: number) => new Date(Date.now() + 8 * 3600_000 + n * 86400_000).toISOString().slice(0, 10);

describe('seed-rehearsal', () => {
  it('只接受本機與測試環境；一定要指定帳號與還沒過的日期；人數 6～100', () => {
    const ok = ['--owner', 'a@b.test', '--date', day(7)];
    expect(parseArgs(ok)).toMatchObject({ target: 'local', size: 30, date: day(7) });
    expect(parseArgs([...ok, '--target', 'staging', '--size', '24'])).toMatchObject({ target: 'staging', size: 24 });
    expect(() => parseArgs([...ok, '--target', 'production'])).toThrow(/local 或 staging/);
    expect(() => parseArgs(['--date', day(7)])).toThrow(/--owner/);
    expect(() => parseArgs(['--owner', 'a@b.test'])).toThrow(/--date/);
    expect(() => parseArgs(['--owner', 'a@b.test', '--date', '2099-02-30'])).toThrow(/YYYY-MM-DD/);
    expect(() => parseArgs(['--owner', 'a@b.test', '--date', day(-1)])).toThrow(/不能是過去/);
    for (const size of ['5', '101', 'x']) expect(() => parseArgs([...ok, '--size', size])).toThrow(/6～100/);
    expect(() => parseArgs([...ok, '--what', '1'])).toThrow(/不認得/);
    expect(() => parseArgs([...ok, '--size'])).toThrow(/--size 後面要接內容/);
  });

  it('驗證碼的 CSV 不會存進版控的資料夾', () => {
    expect(outDir('rehearsal-out')).toMatch(/\/rehearsal-out$/);
    expect(outDir('/tmp/somewhere')).toBe('/tmp/somewhere');
    for (const bad of ['docs', '.', 'rehearsal-out-2', 'scripts/rehearsal']) expect(() => outDir(bad), bad).toThrow(/rehearsal-out/);
  });

  it('驗證碼 6 碼、不重複、沒有容易看錯的字；CSV 可以直接匯入', () => {
    const codes = verifyCodes(100) as string[];
    expect(new Set(codes).size).toBe(100);
    for (const c of codes) expect(c).toMatch(/^[A-HJKMNP-Z2-9]{6}$/);
    const table = parseCsv((codesCsv([{ employeeNo: 'D00001', name: '王小明', department: '業務部', table: '第 1 桌', code: codes[0] }]) as string).replace(/^\ufeff/, ''));
    const built = buildRoster(table, guessMapping(table[0]!));
    expect(built.problems).toEqual([]);
    expect(built.rows).toEqual([expect.objectContaining({ employee_no: 'D00001', name: '王小明', verify_code: codes[0] })]);
  });

  it('三輪的名額加起來剛好每人一次；10 題，2 題有圖，答案都在選項裡', () => {
    for (let n = 6; n <= 100; n++) {
      const parts = splitPrizes(n) as number[];
      expect(parts.reduce((a, b) => a + b, 0)).toBe(n);
      expect(Math.min(...parts)).toBeGreaterThan(0);
    }
    expect(QUESTIONS).toHaveLength(10);
    expect(QUESTIONS.filter((x: { image?: string }) => x.image)).toHaveLength(2);
    for (const x of QUESTIONS as { options: string[]; answer: number; text: string }[]) expect(x.options[x.answer], x.text).toBeTruthy();
  });
});
