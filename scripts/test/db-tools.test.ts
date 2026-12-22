import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { dbBackup } from '../db-backup.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { dbDeletions } from '../db-deletions.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { dbRestore } from '../db-restore.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { backupName, outputDir, readBackup, surplus } from '../ops/backup.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { localMigrations, planMigrations, rollbackRisks } from '../ops/database.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { plainError, redact } from '../ops/io.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { parseDeletions } from '../ops/restore.mjs';
import { fakeIo, SECRETS, type World, world } from './ops-fakes';

// 備份、刪除清單與還原指令的關卡，還有備份檔的格式。資料庫與 age 是假的；真的跑一遍在 apps/api/test/backup-drill.test.ts。

let dir: string;
let w: World;
const PATH = process.env.PATH;
beforeEach(() => {
  w = world();
  dir = mkdtempSync(join(tmpdir(), 'fafa-db-tools-'));
  mkdirSync(join(dir, 'bin'));
  // 假的 age：不加密，原樣通過。這裡測的是檔案格式與關卡
  writeFileSync(join(dir, 'bin/age'), '#!/bin/sh\nexec cat\n');
  chmodSync(join(dir, 'bin/age'), 0o755);
  process.env.PATH = `${join(dir, 'bin')}${delimiter}${PATH}`;
  writeFileSync(join(dir, 'key'), 'k\n', { mode: 0o600 });
});
afterEach(() => { process.env.PATH = PATH; rmSync(dir, { recursive: true, force: true }); });

const column = (name: string) => ({ name, type: 'text' });
const TABLES = [
  { name: 'auth.identities', columns: [column('id')], key: ['id'] }, { name: 'auth.users', columns: [column('id'), column('email')], key: ['id'] },
  { name: 'public.events', columns: [column('id'), column('name')], key: ['id'] },
];
const ROWS: Record<string, string[]> = { users: ['["u1","someone@example.test"]'], events: ['["e1","尾牙"]', '["e2",null]'] };

interface Db { rows?: Record<string, string[]>; filled?: boolean; applied?: string[]; writes: string[]; other?: boolean }
/** 假的資料庫：回答備份與還原前檢查會問的事，並記下所有寫入 */
function database(db: Db) {
  return async (_conn: unknown, fn: (q: (text: string, values?: unknown[]) => Promise<unknown[]>) => Promise<unknown>) => {
    let queue: string[] = [];
    return fn(async (text) => {
      if (/^\s*(insert|update|delete|truncate|create|drop|alter)\b/i.test(text) || /app\.(purge|trial_delete|retention)/.test(text)) db.writes.push(text);
      if (text.includes('from pg_class c join pg_namespace n on n.oid = c.relnamespace\n    where c.relkind')) return TABLES;
      const table = /declare[\s\S]+from "(\w+)"\."(\w+)"/.exec(text);
      if (table) { queue = [...(db.rows ?? ROWS)[table[2]!] ?? []]; return []; }
      if (text.startsWith('fetch')) { const out = queue.map((v) => ({ v })); queue = []; return out; }
      if (text.startsWith("select to_char(now()")) return [{ at: '2027-01-20T04:00:00.000000Z' }];
      if (text.includes("to_regclass('supabase_migrations")) return [{ ok: true }];
      if (text.startsWith('select version from')) return (db.applied ?? ['00000000000001', '00000000000002']).map((version) => ({ version }));
      if (text.includes('json_object_agg(kind, h)')) return [{ v: { 欄位: 'x' } }];
      if (text.startsWith('select exists (select 1 from "')) return [{ any: db.filled === true }];
      if (text.startsWith('select exists')) return [{ any: true }];
      if (text.includes('deletion_log') || text.includes('audit_log') || text.includes('public.orders')) return [];
      return [];
    });
  };
}

async function run(command: (argv: string[], deps: unknown) => Promise<number>, argv: string[], deps: Record<string, unknown> = {}) {
  let code: number;
  let error = '';
  try { code = await command(argv, { io: fakeIo(w), load: w.load, files: w.files, ...deps }); } catch (e) { code = 1; error = plainError(e); }
  const out = `${w.out.join('\n')}\n${error}`;
  for (const s of [...SECRETS, 'someone@', '尾牙']) expect(out, '輸出裡有金鑰、編號或個資').not.toContain(s);
  return { code, out };
}
const backupArgs = (...more: string[]) => ['--target', 'production', '--out', join(dir, 'out'), '--key', join(dir, 'key'), ...more];

describe('備份', () => {
  it('寫成只有自己能讀的檔案，讀回核對，旁邊有不含個資的說明', async () => {
    const r = await run(dbBackup, backupArgs(), { database: database({ writes: [] }) });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('3 張表、共 3 筆');
    const [file, note] = readdirSync(join(dir, 'out')).sort();
    expect(file).toBe('fafa-production-20270120T040000Z.jsonl.gz.age');
    for (const f of [file!, note!]) expect(statSync(join(dir, 'out', f)).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'out')).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(dir, 'out', note!), 'utf8')).not.toMatch(/someone|尾牙|prodref/);
    const { header, digests } = await readBackup(join(dir, 'out', file!), join(dir, 'key'));
    expect(header).toMatchObject({ environment: 'production', migrations: ['00000000000001', '00000000000002'] });
    expect(digests['public.events'].rows).toBe(2);
  });

  it('內容被改過、少一列、被截斷：讀回時抓得到', async () => {
    await run(dbBackup, backupArgs(), { database: database({ writes: [] }) });
    const file = join(dir, 'out/fafa-production-20270120T040000Z.jsonl.gz.age');
    const plain = gunzipSync(readFileSync(file)).toString();
    const read = (text: string) => { writeFileSync(join(dir, 'x'), gzipSync(text)); return readBackup(join(dir, 'x'), join(dir, 'key')); };
    await expect(read(plain)).resolves.toBeTruthy();
    await expect(read(plain.replace('尾牙', '春酒'))).rejects.toThrow('備份檔的筆數或雜湊不符：public.events。');
    await expect(read(plain.replace('["e2",null]\n', ''))).rejects.toThrow(/筆數或雜湊不符/);
    await expect(read(plain.split('\n').slice(0, -2).join('\n') + '\n')).rejects.toThrow(/沒有結尾/);
    await expect(read(plain.slice(0, -5))).rejects.toThrow(/不完整/);
    await expect(read('{"format":"別的"}\n')).rejects.toThrow(/不是本系統的備份檔/);
    writeFileSync(join(dir, 'x'), readFileSync(file).subarray(0, 100));
    await expect(readBackup(join(dir, 'x'), join(dir, 'key'))).rejects.toThrow(/解不開或不完整/);
  });

  it('擋下：放在專案裡（含捷徑繞進來）、金鑰別人也讀得到、沒有金鑰、不是本系統的資料庫；不留下半成品', async () => {
    const root = new URL('../..', import.meta.url).pathname;
    expect(() => outputDir(join(root, 'backups'))).toThrow(/不能放在專案資料夾裡/);
    symlinkSync(root, join(dir, 'link'));
    expect(() => outputDir(join(dir, 'link/new/backups'))).toThrow(/不能放在專案資料夾裡/);
    const deps = { database: database({ writes: [] }) };
    chmodSync(join(dir, 'key'), 0o644);
    expect((await run(dbBackup, backupArgs(), deps)).out).toMatch(/chmod 600/);
    expect((await run(dbBackup, ['--target', 'local', '--out', dir], { ...deps, io: { ...fakeIo(w), run: () => ({ out: '{"DB_URL":"postgresql://postgres:postgres@127.0.0.1:1/postgres"}' }) } })).out).toMatch(/請用 --key/);
    chmodSync(join(dir, 'key'), 0o600);
    // 中途失敗：半成品清掉
    const broken = async (_c: unknown, fn: (q: (t: string) => Promise<unknown[]>) => Promise<unknown>) => fn(async (t) => (t.includes('pg_class') ? [] : []));
    expect((await run(dbBackup, backupArgs(), { database: broken })).out).toMatch(/不是本系統的資料庫/);
    expect(readdirSync(join(dir, 'out'))).toEqual([]);
  });

  it('沒有安裝 age：說明怎麼裝', async () => {
    rmSync(join(dir, 'bin/age'));
    process.env.PATH = join(dir, 'bin');
    expect((await run(dbBackup, backupArgs(), { database: database({ writes: [] }) })).out).toMatch(/找不到 age.*brew install age/);
    expect(readdirSync(join(dir, 'out'))).toEqual([]);
  });

  it('超過保留份數只提醒、不刪；只算同一個環境的', async () => {
    mkdirSync(join(dir, 'out'));
    const at = (d: number) => new Date(Date.UTC(2027, 0, d));
    for (const name of [backupName('production', at(1)), backupName('production', at(2)), backupName('staging', at(1)), '別的檔案.age']) writeFileSync(join(dir, 'out', name), '');
    const r = await run(dbBackup, backupArgs('--keep', '2'), { database: database({ writes: [] }) });
    expect(r.out).toMatch(/超過要保留的 2 份.*\n {2}fafa-production-20270101T000000Z\.jsonl\.gz\.age$/m);
    expect(readdirSync(join(dir, 'out'))).toContain(backupName('production', at(1)));
    expect(surplus(join(dir, 'out'), 'staging', 1)).toEqual([]);
    expect((await run(dbBackup, backupArgs('--keep', '0'))).out).toMatch(/--keep 要是/);
  });
});

describe('還原的關卡', () => {
  const header = { environment: 'production', createdAt: '2027-01-19T04:00:00.000000Z', migrations: ['00000000000001', '00000000000002'], tables: TABLES };
  const from = (environment: string) => async () => ({ header: { ...header, environment }, digests: { 'public.events': { rows: 2, sha256: 'x' } } });
  const args = (target: string, ...more: string[]) => ['--file', 'x', '--target', target, '--deletions', 'none', '--key', join(dir, 'key'), ...more];
  const attempt = async (argv: string[], opts: { db?: Partial<Db>; environment?: string } = {}) => {
    const db: Db = { writes: [], ...opts.db };
    const r = await run(dbRestore, argv, { database: database(db), read: from(opts.environment ?? 'production') });
    return { ...r, writes: db.writes, pushed: w.calls.filter((c) => c.startsWith('supabase db push')) };
  };

  it.each<[string, string[], { db?: Partial<Db>; environment?: string }, RegExp]>([
    ['目標已經有資料', ['production'], { db: { filled: true } }, /目標資料庫不是空的/],
    ['測試環境的備份要還原到正式環境', ['production'], { environment: 'staging' }, /這是測試環境的備份，不能還原到正式環境/],
    ['本機的備份要還原到正式環境', ['production'], { environment: 'local' }, /不能還原到正式環境/],
    ['正式環境的備份要還原到測試環境', ['staging'], {}, /含真實個資，不能還原到測試環境/],
    ['目標的結構比備份新', ['production'], { db: { applied: ['00000000000001', '00000000000002', '00000000000003'] } }, /結構比備份新/],
    ['確認文字不對', ['production'], {}, /確認文字不對，什麼都沒做/],
  ])('擋下：%s', async (_name, [target], opts, message) => {
    w.answers = ['好'];
    const r = await attempt(args(target!), opts);
    expect([r.code, r.out]).toEqual([1, expect.stringMatching(message)]);
    expect([...r.writes, ...r.pushed]).toEqual([]);
  });

  it('擋下：不是互動環境、沒說刪除清單、沒指定目標、正式環境不能另外指定資料庫名稱', async () => {
    w.interactive = false;
    expect((await attempt(args('production'))).out).toMatch(/有人在終端機前/);
    w.interactive = true;
    expect((await attempt(['--file', 'x', '--target', 'production'])).out).toMatch(/--deletions none/);
    w.production.supabaseRef = w.staging.supabaseRef;
    expect((await attempt(args('production'))).out).toMatch(/設定相同：資料庫/);
    w.production.supabaseRef = 'prodref';
    expect((await attempt(['--file', 'x', '--deletions', 'none'])).out).toMatch(/請用 --target/);
    expect((await attempt(args('production', '--database', 'x'))).out).toMatch(/只能用在本機/);
    expect((await run(dbRestore, args('production'), { database: database({ writes: [] }), read: from('production'), files: w.files.slice(0, 1) })).out).toMatch(/沒有備份當時的全部 migration/);
  });

  it('--dry-run 只核對，不問、不寫', async () => {
    w.interactive = false;
    const r = await attempt(args('production', '--dry-run'));
    expect([r.code, r.writes, r.pushed, w.asked]).toEqual([0, [], [], []]);
    expect(r.out).toContain('沒有寫入任何東西');
  });

  it('刪除清單：要同一個環境、比備份新、格式對', async () => {
    const list = { format: 'fafa-deletions-1', environment: 'production', exportedAt: '2027-01-20T00:00:00.000Z', deletions: [], active: [], review: [] };
    expect(parseDeletions(JSON.stringify(list), header)).toEqual(list);
    expect(() => parseDeletions(JSON.stringify({ ...list, environment: 'staging' }), header)).toThrow(/不是同一個環境/);
    expect(() => parseDeletions(JSON.stringify({ ...list, exportedAt: '2027-01-01T00:00:00.000Z' }), header)).toThrow(/比備份還舊/);
    expect(() => parseDeletions(JSON.stringify({ ...list, active: undefined }), header)).toThrow(/格式不對/);
    expect(() => parseDeletions('x', header)).toThrow(/不是正確的檔案/);
    const r = await run(dbDeletions, ['--target', 'production', '--out', join(dir, 'out')], { database: database({ writes: [] }) });
    expect(r.code, r.out).toBe(0);
    expect(statSync(join(dir, 'out/fafa-production-deletions-20270120T040000Z.json')).mode & 0o777).toBe(0o600);
  });
});

describe('migration 的判斷', () => {
  it('還沒套用的、不認得的、插隊的分得出來', () => {
    const files = ['1', '2', '3'].map((version) => ({ version, file: `${version}_x.sql` }));
    expect(planMigrations(files, ['1']).pending.map((f: { version: string }) => f.version)).toEqual(['2', '3']);
    expect(planMigrations(files, ['1', '2', '3'])).toEqual({ pending: [], problem: null });
    expect(planMigrations(files, ['1', '9']).problem).toMatch(/不在這份程式裡/);
    expect(planMigrations(files, ['1', '3']).problem).toMatch(/不會照順序/);
  });

  it('退程式前要先看說明的寫法認得出來；註解與函式內容不算', () => {
    expect(rollbackRisks('create table public.x (id int); alter table public.y add column z int; -- drop table')).toEqual([]);
    expect(rollbackRisks('create function app.f() returns void language sql as $$ delete from public.x; drop table y $$;')).toEqual([]);
    expect(rollbackRisks('alter table public.x add column y int not null default 0;')).toEqual([]);
    for (const [sql, name] of [
      ['drop function app.f();', '刪除函式'], ['alter table x drop column y;', '刪除資料表或欄位'], ['alter table x rename to y;', '改名'],
      ['alter table x alter column y set not null;', '收緊或改變既有欄位'], ['alter table x add column y int not null;', '新增必填欄位'],
      ['revoke update on public.x from fafa_app;', '收回應用程式的權限'],
      ["update public.x set y = 1;", '改動既有資料'], ['do $$ begin perform 1; end $$;', '執行一段程式'],
    ] as const) expect(rollbackRisks(sql), sql).toEqual([name]);
    // 改寫前面就有的函式要列；新函式、新表的固定寫法不列
    const f = 'create or replace function app.f() returns int language sql as $$ select 1 $$;';
    expect(rollbackRisks(f, 'create function app.f() returns int language sql as $$ select 2 $$;')).toEqual(['改寫既有函式']);
    expect(rollbackRisks(`${f} revoke all on function app.f() from public, anon; create table public.n (id int); revoke all on public.n from fafa_app;`)).toEqual([]);
  });

  it('repo 的 migration 都讀得到，版本不重複', () => {
    const versions = localMigrations().map((f: { version: string }) => f.version);
    expect(versions.length).toBeGreaterThan(30);
    expect(new Set(versions).size).toBe(versions.length);
  });
});

describe('輸出不帶敏感內容', () => {
  it('遮掉已知的值、編號、信箱與連線字串；commit 編號留著', () => {
    const text = `acc-1 ${'ab'.repeat(16)} 0f8fad5b-d9cb-469f-a165-70867728950e a.b@example.test postgresql://u${':'}p@h/db ${'c'.repeat(40)}`;
    expect(redact(text, ['acc-1'])).toBe(`〔略〕 〔略〕 〔略〕 〔略〕 〔略〕 ${'c'.repeat(40)}`);
  });
  it('資料庫與連線錯誤只留代碼', () => {
    expect(plainError(Object.assign(new Error('duplicate key (email)=(a@example.test)'), { code: '23505' }))).toBe('資料庫回報錯誤（代碼 23505）。');
    expect(plainError(Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:5432'), { code: 'ECONNREFUSED' }))).toBe('連線或讀寫檔案失敗（ECONNREFUSED）。');
    expect(plainError(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).toBe('連線或讀寫檔案失敗（EPIPE）。');
  });
});
