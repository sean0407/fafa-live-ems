import { describe, expect, it } from 'vitest';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { fakeRoster, parseArgs } from '../seed-demo.mjs';

// AC-OPS-02：一鍵建立假活動的腳本只接受本機與測試環境，名單是假名

describe('seed-demo', () => {
  it('只接受本機與測試環境；要指定帳號；人數 1～4500', () => {
    expect(parseArgs(['--owner', 'a@b.test'])).toMatchObject({ target: 'local', size: 20 });
    expect(parseArgs(['--owner', 'a@b.test', '--target', 'staging', '--size', '300'])).toMatchObject({ target: 'staging', size: 300 });
    expect(() => parseArgs(['--owner', 'a@b.test', '--target', 'production'])).toThrow(/local 或 staging/);
    expect(() => parseArgs([])).toThrow(/--owner/);
    expect(() => parseArgs(['--owner', 'a@b.test', '--size', '4501'])).toThrow(/1～4500/);
    expect(() => parseArgs(['--owner', 'a@b.test', '--date', '2027/1/2'])).toThrow(/YYYY-MM-DD/);
  });

  it('名單：編號連續、員工編號不重複、姓名不重複', () => {
    const r = fakeRoster(1000) as { short: number; name: string; employeeNo: string }[];
    expect(r.map((x) => x.short)).toEqual(Array.from({ length: 1000 }, (_, i) => i + 1));
    expect(new Set(r.map((x) => x.employeeNo)).size).toBe(1000);
    expect(new Set(r.map((x) => x.name)).size).toBe(1000);
  });
});

// @ts-expect-error 腳本是 .mjs，沒有型別
import { checkTarget } from '../seed-demo.mjs';

describe('seed-demo 連線目的地（審查回歸）', () => {
  it('本機只接受這台電腦；測試環境要對上帳號與 Supabase 連線池主機；缺欄位就停', () => {
    expect(() => checkTarget('local', 'postgresql://postgres:postgres@127.0.0.1:55622/postgres')).not.toThrow();
    expect(() => checkTarget('local', 'postgresql://postgres:postgres@db.example.test:5432/postgres')).toThrow(/不是這台電腦/);
    expect(() => checkTarget('local', undefined)).toThrow(/不完整/);
    expect(() => checkTarget('local', 'postgresql://postgres:postgres@127.0.0.1:55622/postgres?host=db.example.test')).toThrow(/不能帶參數/);
    expect(() => checkTarget('staging', 'postgresql://postgres.demoref@aws-1-ap-northeast-1.pooler.supabase.com:5432/postgres', 'demoref')).not.toThrow();
    expect(() => checkTarget('staging', 'postgresql://postgres.demoref@evil.example.test:5432/postgres', 'demoref')).toThrow(/不是測試環境/);
    expect(() => checkTarget('staging', 'postgresql://postgres.otherproject@aws-1-ap-northeast-1.pooler.supabase.com:5432/postgres', 'demoref')).toThrow(/不是測試環境/);
    // 沒給專案代號（設定檔沒讀到）也停
    expect(() => checkTarget('staging', 'postgresql://postgres.undefined@aws-1-ap-northeast-1.pooler.supabase.com:5432/postgres')).toThrow(/不是測試環境/);
  });
});
