import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, relative } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { dbBackup } from '../db-backup.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { dbDeletions } from '../db-deletions.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { dbRestore } from '../db-restore.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { dbRestoreConfirm } from '../db-restore-confirm.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { dbVerify } from '../db-verify.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { backupName, FORMAT, outputDir, readBackup } from '../ops/backup.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { localMigrations, planMigrations, rollbackRisks, sourceId } from '../ops/database.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { parseDeletions, replayDeletions } from '../ops/deletions.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { expandPath, plainError, redact, writeNew } from '../ops/io.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { checkOutcome, clearSeeded, matchTables, restore, SEEDED } from '../ops/restore.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { assertUsable, claimDeploy, finishRestore } from '../ops/restore-state.mjs';
import { fakeIo, restored, type RestoreState, restoreWrites, SECRETS, type World, world } from './ops-fakes';

// 備份、刪除清單與還原指令的關卡，還有備份檔的格式。資料庫與 age 是假的；真的跑一遍在 apps/api/test/backup-drill.test.ts。

let dir: string;
let w: World;
const PATH = process.env.PATH;
const AGE_HEAD = 'age-encryption.org/v1\n';
beforeEach(() => {
  w = world();
  dir = mkdtempSync(join(tmpdir(), 'fafa-db-tools-'));
  mkdirSync(join(dir, 'bin'));
  // 假的 age：只加上檔頭，不加密，並記下參數。這裡測的是檔案格式與關卡
  fakeAge('cat');
  process.env.PATH = `${join(dir, 'bin')}${delimiter}${PATH}`;
  writeFileSync(join(dir, 'key'), 'k\n', { mode: 0o600 });
});
afterEach(() => { process.env.PATH = PATH; rmSync(dir, { recursive: true, force: true }); });
function fakeAge(encrypt: string) {
  writeFileSync(join(dir, 'bin/age'), `#!/bin/sh\necho "$*" >> "${join(dir, 'age.log')}"\nif [ "$1" = -e ]; then printf '${AGE_HEAD.trim()}\\n'; ${encrypt}; else exec tail -c +${AGE_HEAD.length + 1}; fi\n`);
  chmodSync(join(dir, 'bin/age'), 0o755);
}

const column = (name: string, type = 'text') => ({ name, type });
/** 資料庫回報的樣子：登入帳號的表什麼欄位都有 */
const CATALOG = [
  { name: 'auth.identities', columns: [column('id')], key: ['id'] },
  { name: 'auth.users', columns: [column('id'), column('email'), column('encrypted_password'), column('recovery_token'), column('recovery_sent_at'), column('banned_until')], key: ['id'] },
  { name: 'public.events', columns: [column('id'), column('name'), column('purge_hold_until')], key: ['id'] },
];
const ROWS: Record<string, string[]> = { users: ['["u1","someone@example.test",null]'], events: ['["e1","尾牙",null]', '["e2",null,null]'] };
const SOURCE = sourceId({ tls: true, user: 'postgres.prodref', database: 'postgres' }) as string;
const AT = '2027-01-20T04:00:00.000000Z';

interface Db { rows?: Record<string, string[]>; filled?: boolean; applied?: string[]; writes: string[]; catalog?: typeof CATALOG; structure?: Record<string, string>; state?: RestoreState | null; fail?: RegExp }
type Query = (text: string, values?: unknown[]) => Promise<unknown[]>;
/** 假的資料庫：回答備份與還原前檢查會問的事，並記下所有寫入 */
function database(db: Db) {
  return async (_conn: unknown, fn: (q: Query) => Promise<unknown>) => {
    let queue: string[] = [];
    return fn(async (text, values) => {
      const wrote = restoreWrites(db, text, values);
      if (wrote) return wrote;
      if (db.fail?.test(text)) throw new Error('測試安排的失敗');
      if (/^\s*(insert|update|delete|truncate|create|drop|alter|revoke)\b/i.test(text) || /app\.(purge|trial_delete|retention)/.test(text)) db.writes.push(text);
      if (text.startsWith("update fafa_restore.state set status = 'confirmed'")) { db.state!.status = 'confirmed'; return [{ status: 'confirmed' }]; }
      if (text.startsWith("update fafa_restore.state set status = 'failed'")) { db.state!.status = 'failed'; return []; }
      if (text.startsWith('insert into fafa_restore.state')) { db.state = restored('loading'); return []; }
      if (text.includes("to_regclass('fafa_restore.state')")) return [{ ok: !!db.state }];
      if (text.includes('from fafa_restore.state')) return [db.state];
      if (text.includes("where c.relkind in ('r', 'p') and (n.nspname = 'public'")) return db.catalog ?? CATALOG;
      const table = /declare[\s\S]+from "(\w+)"\."(\w+)"/.exec(text);
      if (table) { queue = [...(db.rows ?? ROWS)[table[2]!] ?? []]; return []; }
      if (text.startsWith('fetch')) { const out = queue.map((v) => ({ v })); queue = []; return out; }
      if (text.startsWith('select to_char(now()') || text.startsWith('select to_char(clock_timestamp()')) return [{ at: AT }];
      if (text.includes("to_regclass('supabase_migrations")) return [{ ok: true }];
      if (text.startsWith('select version from')) return (db.applied ?? ['00000000000001', '00000000000002']).map((version) => ({ version }));
      if (text.includes("kind || ' ' || obj")) return [{ v: db.structure ?? { '觸發 public.draws': 'x' } }];
      if (text.startsWith('select exists (select 1 from "')) return [{ any: db.filled === true }];
      if (text.startsWith('select exists')) return [{ any: true }];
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
const backupArgs = (...more: string[]) => ['--target', 'production', '--out', join(dir, 'out'), ...more];
const FILE = 'fafa-production-20270120T040000Z.jsonl.gz.age';

describe('備份', () => {
  it('寫成只有自己能讀的檔案；只用公鑰加密，完全不碰私鑰；旁邊有不含個資的說明', async () => {
    const r = await run(dbBackup, backupArgs(), { database: database({ writes: [] }) });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('3 張表、共 3 筆，用 1 把公鑰加密');
    expect(readdirSync(join(dir, 'out')).sort()).toEqual([FILE, `${FILE}.json`]);
    for (const f of [FILE, `${FILE}.json`]) expect(statSync(join(dir, 'out', f)).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'out')).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(dir, 'age.log'), 'utf8')).toBe(`-e -r ${w.production.backupRecipient[0]}\n`);
    const note = JSON.parse(readFileSync(join(dir, 'out', `${FILE}.json`), 'utf8')) as { sha256: string };
    expect(JSON.stringify(note)).not.toMatch(/someone|尾牙|prodref|age1/);
    expect(note.sha256).toBe(createHash('sha256').update(readFileSync(join(dir, 'out', FILE))).digest('hex'));
    const { header, digests } = await readBackup(join(dir, 'out', FILE), join(dir, 'key'));
    expect(header).toMatchObject({ environment: 'production', source: SOURCE, createdAt: AT, migrations: ['00000000000001', '00000000000002'] });
    expect(digests['public.events'].rows).toBe(2);
    expect((await run(dbVerify, ['--file', join(dir, 'out', FILE), '--key', join(dir, 'key')])).out).toContain('解得開，內容完整：正式環境');
  });

  it('登入帳號只留列出來的欄位：密碼、驗證與重設的憑證都不在備份裡；沒決定過的新欄位會提醒', async () => {
    const catalog = CATALOG.map((t) => (t.name === 'auth.users' ? { ...t, columns: [...t.columns, column('new_secret')] } : t));
    const r = await run(dbBackup, backupArgs(), { database: database({ writes: [], catalog }) });
    expect(r.out).toContain('auth.users.new_secret');
    const { header } = await readBackup(join(dir, 'out', FILE), join(dir, 'key'));
    expect(header.tables.find((t: { name: string }) => t.name === 'auth.users').columns.map((c: { name: string }) => c.name)).toEqual(['id', 'email', 'banned_until']);
  });

  it('寫進磁碟的內容和加密出來的不同：不留下這份備份', async () => {
    // 加密程式寫到一半被停掉：密文不完整，結束碼不是 0
    fakeAge('head -c 20; exit 1');
    const r = await run(dbBackup, backupArgs(), { database: database({ writes: [] }) });
    expect([r.code, r.out]).toEqual([1, expect.stringContaining('age 失敗')]);
    expect(readdirSync(join(dir, 'out'))).toEqual([]);
    // 沒有 age 的檔頭：可能根本沒加密
    writeFileSync(join(dir, 'bin/age'), '#!/bin/sh\nexec cat\n');
    expect((await run(dbBackup, backupArgs(), { database: database({ writes: [] }) })).out).toContain('讀回來不一樣');
    expect(readdirSync(join(dir, 'out'))).toEqual([]);
  });

  it('內容被改過、少一列、被截斷：解開核對時抓得到，錯誤不帶內容', async () => {
    await run(dbBackup, backupArgs(), { database: database({ writes: [] }) });
    const plain = gunzipSync(readFileSync(join(dir, 'out', FILE)).subarray(AGE_HEAD.length)).toString();
    const read = (text: string) => { writeFileSync(join(dir, 'x'), Buffer.concat([Buffer.from(AGE_HEAD), gzipSync(text)])); return readBackup(join(dir, 'x'), join(dir, 'key')); };
    await expect(read(plain)).resolves.toBeTruthy();
    await expect(read(plain.replace('尾牙', '春酒'))).rejects.toThrow('備份檔的筆數或雜湊不符：public.events。');
    await expect(read(plain.replace('["e2",null,null]\n', ''))).rejects.toThrow(/筆數或雜湊不符/);
    await expect(read(plain.split('\n').slice(0, -2).join('\n') + '\n')).rejects.toThrow(/沒有結尾/);
    await expect(read(plain.slice(0, -5))).rejects.toThrow(/不完整/);
    await expect(read('{"format":"別的"}\n')).rejects.toThrow(/不是本系統的備份檔/);
    await expect(read(plain.replace('{"table":"public.events"}', '尾牙的內容'))).rejects.toThrow('備份檔的內容讀不懂。');
    writeFileSync(join(dir, 'x'), readFileSync(join(dir, 'out', FILE)).subarray(0, 100));
    await expect(readBackup(join(dir, 'x'), join(dir, 'key'))).rejects.toThrow(/解不開或不完整/);
    expect(plainError(new SyntaxError('Unexpected token, "尾牙" is not valid JSON'))).toBe('內容的格式不對，讀不懂。');
  });

  it('擋下：放在專案裡（含捷徑、.. 開頭的資料夾名稱）、私鑰別人也讀得到、收件者不對、不是本系統的資料庫；不留下半成品', async () => {
    const root = new URL('../..', import.meta.url).pathname;
    expect(() => outputDir(join(root, 'backups'))).toThrow(/不能放在專案資料夾裡/);
    expect(() => outputDir(join(root, '..backup'))).toThrow(/不能放在專案資料夾裡/);
    expect(existsSync(join(root, '..backup'))).toBe(false);
    symlinkSync(root, join(dir, 'link'));
    expect(() => outputDir(join(dir, 'link/new/backups'))).toThrow(/不能放在專案資料夾裡/);
    const deps = { database: database({ writes: [] }) };
    expect((await run(dbBackup, backupArgs('--recipient', w.production.backupRecipient[0]!), deps)).out).toMatch(/--recipient 只能用在本機/);
    w.production.backupRecipient = ['AGE-SECRET'];
    expect((await run(dbBackup, backupArgs(), deps)).out).toMatch(/收件者要是 age 的公鑰/);
    w = world();
    const broken = async (_c: unknown, fn: (q: () => Promise<unknown[]>) => Promise<unknown>) => fn(async () => []);
    expect((await run(dbBackup, backupArgs(), { database: broken })).out).toMatch(/不是本系統的資料庫/);
    expect(readdirSync(join(dir, 'out'))).toEqual([]);
    await run(dbBackup, backupArgs(), deps);
    chmodSync(join(dir, 'key'), 0o644);
    expect((await run(dbVerify, ['--file', join(dir, 'out', FILE), '--key', join(dir, 'key')])).out).toMatch(/chmod 600/);
  });

  it('同一秒已經有一份、或檔名被放了捷徑：停下來，不覆寫、不跟著捷徑走，也不動別人的檔案', async () => {
    mkdirSync(join(dir, 'out'));
    writeFileSync(join(dir, 'victim'), '原本的內容');
    symlinkSync(join(dir, 'victim'), join(dir, 'out', `${FILE}.json`));
    expect((await run(dbBackup, backupArgs(), { database: database({ writes: [] }) })).code).toBe(1);
    expect(readFileSync(join(dir, 'victim'), 'utf8')).toBe('原本的內容');
    expect(readdirSync(join(dir, 'out'))).toEqual([`${FILE}.json`]);
    writeFileSync(join(dir, 'out', FILE), '別的備份');
    expect((await run(dbBackup, backupArgs(), { database: database({ writes: [] }) })).out).toContain('EEXIST');
    expect(readFileSync(join(dir, 'out', FILE), 'utf8')).toBe('別的備份');
    expect(() => writeNew(join(dir, 'victim'), 'x')).toThrow(/EEXIST/);
  });

  it('沒有安裝 age：說明怎麼裝', async () => {
    rmSync(join(dir, 'bin/age'));
    process.env.PATH = join(dir, 'bin');
    expect((await run(dbBackup, backupArgs(), { database: database({ writes: [] }) })).out).toMatch(/找不到 age.*brew install age/);
    expect(readdirSync(join(dir, 'out'))).toEqual([]);
  });

  it('超過份數、或放超過 30 天的都列出來，不刪；只算同一個環境的', async () => {
    mkdirSync(join(dir, 'out'));
    const at = (month: number, d: number) => new Date(Date.UTC(2027, month - 1, d));
    const [old, extra, kept] = [backupName('production', new Date('2026-12-21T04:00:00Z')), backupName('production', at(1, 1)), backupName('production', at(1, 2))];
    for (const name of [old, extra, kept, backupName('staging', new Date('2026-01-01T00:00:00Z')), '別的檔案.age']) writeFileSync(join(dir, 'out', name), '');
    let r = await run(dbBackup, backupArgs('--keep', '2'), { database: database({ writes: [] }) });
    expect(r.out).toContain(`${old}（放了 30 天、超過份數）`);
    expect(r.out).toContain(`${extra}（超過份數）`);
    expect(r.out).not.toContain(kept);
    expect(readdirSync(join(dir, 'out'))).toHaveLength(7);
    // 份數沒超過，放太久的照樣列
    w = world(); w.now = new Date('2027-01-20T04:00:01Z');
    r = await run(dbBackup, backupArgs('--keep', '20'), { database: database({ writes: [] }) });
    expect(r.out).toContain(`${old}（放了 30 天）`);
    expect(r.out).not.toContain(extra);
    expect((await run(dbBackup, backupArgs('--keep', '0'))).out).toMatch(/--keep 要是/);
  });

  it('測試環境的設定檔其實是正式環境的資料庫：停；沒有正式設定檔時說清楚沒比對', async () => {
    w.staging.supabaseRef = w.production.supabaseRef;
    const args = ['--target', 'staging', '--out', join(dir, 'out')];
    expect((await run(dbBackup, args, { database: database({ writes: [] }) })).out).toMatch(/設定相同：資料庫/);
    w = world(); w.hasProduction = false;
    const r = await run(dbBackup, args, { database: database({ writes: [] }) });
    expect([r.code, r.out]).toEqual([0, expect.stringContaining('沒辦法比對')]);
  });

  it('還原後還沒確認的資料庫不能拿來備份', async () => {
    const state = restored('review');
    expect((await run(dbBackup, backupArgs(), { database: database({ writes: [], state }) })).out).toMatch(/還沒確認完/);
    expect((await run(dbDeletions, ['--target', 'production', '--out', join(dir, 'out')], { database: database({ writes: [], state }) })).out).toMatch(/還沒確認完/);
  });

  it('~ 開頭的位置換成家目錄', () => {
    expect(expandPath('~/a')).toBe(join(homedir(), 'a'));
    expect(expandPath('~')).toBe(homedir());
    expect(expandPath('a~/b', '/x')).toBe('/x/a~/b');
    expect(() => outputDir(`~/${relative(homedir(), new URL('../..', import.meta.url).pathname)}`)).toThrow(/不能放在專案資料夾裡/);
  });
});

const TABLES = [
  { name: 'auth.users', columns: [column('id'), column('email')], key: ['id'] },
  { name: 'public.events', columns: [column('id'), column('purge_hold_until')], key: ['id'] },
];
const header = { format: FORMAT, environment: 'production', source: SOURCE, createdAt: '2027-01-19T04:00:00.000000Z', migrations: ['00000000000001', '00000000000002'], tables: TABLES, sequences: [], structure: {} };
const E = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('migration 自己寫內容的表', () => {
  it('還原前清掉備份裡有的；比較舊的備份還沒有後來才加的表，不會去清不存在的表', async () => {
    const seen: string[] = [];
    await clearSeeded(async (sql: string) => { seen.push(sql); return []; }, [{ name: 'public.data_registry' }, { name: 'public.price_tiers' }, { name: 'public.events' }]);
    expect(seen).toEqual(['delete from "public"."data_registry"', 'delete from "public"."price_tiers"']);
  });

  it('會自己寫內容的表都登記過：migration 在函式外面直接寫資料的只有這幾張', () => {
    const dir = new URL('../../supabase/migrations/', import.meta.url);
    const tables = new Set<string>();
    for (const f of readdirSync(dir)) {
      const sql = readFileSync(new URL(f, dir), 'utf8').replace(/--.*$/gm, '').replace(/(\$\w*\$)[\s\S]*?\1/g, '');
      for (const m of sql.matchAll(/insert into\s+(public\.\w+)/gi)) tables.add(m[1]!);
    }
    expect([...tables].sort()).toEqual([...SEEDED].sort());
  });
});

describe('還原的關卡', () => {
  const from = (environment: string) => async () => ({ header: { ...header, environment }, digests: { 'public.events': { rows: 2, sha256: 'x' } } });
  const args = (target: string, ...more: string[]) => ['--file', join(dir, 'b.age'), '--target', target, '--deletions', 'none', '--key', join(dir, 'key'), ...more];
  const attempt = async (argv: string[], opts: { db?: Partial<Db>; environment?: string; deps?: Record<string, unknown> } = {}) => {
    const db: Db = { writes: [], ...opts.db };
    const r = await run(dbRestore, argv, { database: database(db), read: from(opts.environment ?? 'production'), ...opts.deps });
    return { ...r, db, writes: db.writes, pushed: w.calls.filter((c) => c.startsWith('supabase db push')), reports: readdirSync(dir).filter((f) => f.endsWith('.restore.json')) };
  };
  const done = { digests: { 'public.events': {} }, links: 3, checks: [1], replayed: { whole: 0, personal: 0, winners: 0, items: 0, inquiries: 0 }, retention: { trials: 0, events: 0, winners: 0 }, todo: ['要做的事'], detail: { reactivate: [E(1)] } };

  it.each<[string, string, { db?: Partial<Db>; environment?: string }, RegExp]>([
    ['目標已經有資料', 'production', { db: { filled: true } }, /目標資料庫不是空的/],
    ['測試環境的備份要還原到正式環境', 'production', { environment: 'staging' }, /這是測試環境的備份，不能還原到正式環境/],
    ['本機的備份要還原到正式環境', 'production', { environment: 'local' }, /不能還原到正式環境/],
    ['正式環境的備份要還原到測試環境', 'staging', {}, /這是正式環境的備份，不能還原到測試環境/],
    ['正式環境的備份要還原到本機', 'local', {}, /這是正式環境的備份，不能還原到本機/],
    ['本機的備份要還原到測試環境', 'staging', { environment: 'local' }, /這是本機的備份，不能還原到測試環境/],
    ['備份寫的環境是物件內建的名稱', 'production', { environment: 'constructor' }, /不認得的環境/],
    ['目標的結構比備份新', 'production', { db: { applied: ['00000000000001', '00000000000002', '00000000000003'] } }, /結構比備份新/],
    ['上次還原失敗的資料庫', 'production', { db: { state: restored('failed') } }, /還原沒有成功，不能使用/],
    ['已經還原過的資料庫', 'production', { db: { state: restored('deployed') } }, /已經還原過了/],
    ['確認文字不對', 'production', {}, /確認文字不對，什麼都沒做/],
  ])('擋下：%s', async (_name, to, opts, message) => {
    w.answers = ['好'];
    const r = await attempt(args(to), opts);
    expect([r.code, r.out]).toEqual([1, expect.stringMatching(message)]);
    expect([...r.writes, ...r.pushed, ...r.reports]).toEqual([]);
  });

  it('擋下：不是互動環境、沒說刪除清單、沒有私鑰、沒指定目標、正式環境不能另外指定資料庫名稱、設定檔拿錯', async () => {
    w.interactive = false;
    expect((await attempt(args('production'))).out).toMatch(/有人在終端機前/);
    w.interactive = true;
    const base = ['--file', 'x', '--key', join(dir, 'key')];
    expect((await attempt([...base, '--target', 'production'])).out).toMatch(/--deletions none/);
    expect((await attempt(['--file', 'x', '--target', 'production', '--deletions', 'none'])).out).toMatch(/--key/);
    w.production.supabaseRef = w.staging.supabaseRef;
    expect((await attempt(args('production'))).out).toMatch(/設定相同：資料庫/);
    expect((await attempt(args('staging'), { environment: 'staging' })).out).toMatch(/設定相同：資料庫/);
    w.production.supabaseRef = 'prodref';
    expect((await attempt([...base, '--deletions', 'none'])).out).toMatch(/請用 --target/);
    expect((await attempt(args('production', '--database', 'x'))).out).toMatch(/只能用在本機/);
    expect((await attempt(args('production'), { deps: { files: w.files.slice(0, 1) } })).out).toMatch(/沒有備份當時的全部 migration/);
  });

  it('--dry-run 只核對，不問、不寫、不留報告', async () => {
    w.interactive = false;
    const r = await attempt(args('production', '--dry-run'));
    expect([r.code, r.writes, r.pushed, w.asked, r.reports]).toEqual([0, [], [], [], []]);
    expect(r.out).toContain('沒有寫入任何東西');
  });

  it('報告：動手前先開好（600），完成後有待辦與編號；畫面只有待辦，沒有編號', async () => {
    w.answers = ['把正式環境的備份還原到正式環境'];
    let during = '';
    const r = await attempt(args('production'), { deps: { perform: async () => { during = readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith('.restore.json'))!), 'utf8'); return done; } } });
    expect(r.code, r.out).toBe(0);
    expect(during).toContain('還原中');
    const file = join(dir, r.reports[0]!);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ status: '還原完成，等人確認', target: 'production', todo: ['要做的事'], detail: { reactivate: [E(1)] } });
    expect(r.out).toContain('等人確認');
    expect(r.out).not.toContain(E(1));
  });

  it('報告寫不進去：開不了檔案就不動手；完成後才寫不進去，要說清楚資料已經存進資料庫', async () => {
    w.answers = ['把正式環境的備份還原到正式環境'];
    let performed = false;
    let r = await attempt(['--file', join(dir, '不存在的資料夾/b.age'), ...args('production').slice(2)], { deps: { perform: async () => { performed = true; return done; } } });
    expect([r.code, performed, r.writes]).toEqual([1, false, []]);
    w = world(); w.answers = ['把正式環境的備份還原到正式環境'];
    const unwritable = { ...done, detail: { toJSON() { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); } } };
    r = await attempt(args('production'), { deps: { perform: async () => unwritable } });
    expect([r.code, r.out]).toEqual([1, expect.stringMatching(/還原已經完成並存進資料庫，但報告檔寫不進去（.*ENOSPC/)]);
  });

  it('還原失敗：報告寫失敗，資料庫標成不可用，之後不能再用同一個', async () => {
    w.answers = ['把正式環境的備份還原到正式環境', '把正式環境的備份還原到正式環境'];
    const db: Partial<Db> = { applied: ['00000000000001'], state: null };
    w.pushFails = 'real';
    let r = await attempt(args('production'), { db });
    expect([r.code, r.out]).toEqual([1, expect.stringMatching(/migration 套用失敗.*已標成不可用，請刪掉它、重建/s)]);
    expect(JSON.parse(readFileSync(join(dir, r.reports[0]!), 'utf8'))).toMatchObject({ status: '失敗' });
    expect(r.db.state!.status).toBe('failed');
    w.pushFails = null; w.out = [];
    r = await attempt(args('production'), { db: { state: r.db.state! } });
    expect(r.out).toMatch(/還原沒有成功，不能使用/);
  });

  it('載入時：檔案和核對時不同、讀回不符、結構不同，都在存檔之前停', async () => {
    const plain = (h: object) => [JSON.stringify(h), '{"table":"auth.users"}', '{"table":"public.events"}', JSON.stringify({ end: Object.fromEntries(TABLES.map((t) => [t.name, { rows: 0, sha256: createHash('sha256').digest('hex') }])) }), ''].join('\n');
    const file = join(dir, 'b.age');
    const put = (h: object) => writeFileSync(file, Buffer.concat([Buffer.from(AGE_HEAD), gzipSync(plain(h))]));
    put(header);
    const { digests } = await readBackup(file, join(dir, 'key'));
    const go = async (db: Db, h: object = header, d: object = digests) => {
      const queries: string[] = [];
      const error = await database(db)(null, (q) => restore({ io: fakeIo(w), conn: {}, query: (t: string, v?: unknown[]) => { queries.push(t); return q(t, v); }, file, keyFile: join(dir, 'key'), header: h, digests: d, files: w.files, list: null })).then(() => '', (e: Error) => e.message);
      expect(queries.filter((t) => t === 'commit'), '資料那一筆交易不能存檔').toHaveLength(1); // 只有「標成做到一半」那一次
      expect(db.state!.status).toBe('failed');
      return error;
    };
    const catalog = TABLES;
    expect(await go({ writes: [], catalog }, { ...header, createdAt: '2027-01-18T04:00:00.000000Z' })).toMatch(/和剛才核對的那一份不同/);
    expect(await go({ writes: [], catalog }, header, { ...digests, 'public.events': { rows: 9, sha256: 'x' } })).toMatch(/和剛才核對的那一份不同/);
    // 寫進去的和備份不同（這個假資料庫裡有別的資料列）
    expect(await go({ writes: [], catalog })).toMatch(/筆數或雜湊和備份不符：auth\.users、public\.events/);
    expect(await go({ writes: [], catalog, rows: {}, structure: { '觸發 public.draws': '被關掉了' } })).toMatch(/結構和備份當時不同：觸發 public\.draws/);
  });

  it('目標多了備份沒有的表、少了欄位、型別不同：都停', () => {
    expect(() => matchTables(header, [...TABLES, { name: 'public.extra', columns: [], key: [] }])).toThrow(/有備份裡沒有的表：public\.extra/);
    expect(() => matchTables(header, TABLES.slice(0, 1))).toThrow(/public\.events 和備份的欄位不同/);
    expect(() => matchTables(header, [TABLES[0]!, { ...TABLES[1]!, columns: [column('id', 'uuid'), column('purge_hold_until')] }])).toThrow(/public\.events 和備份的欄位不同/);
    expect(matchTables(header, TABLES)).toHaveLength(2);
  });
});

describe('刪除之後的總檢查', () => {
  const event = (id: number, more: object = {}) => ({ id: E(id), purged: false, winners_purged: false, purge_due: false, winners_due: false, trial_due: false, people: 10, names: 2, ...more });
  const cleared = { purged: true, winners_purged: true, people: 0, names: 0 };
  const list = { deletions: [{ event_id: E(1), kind: 'trial' }, { event_id: E(2), kind: 'host_purge' }, { event_id: E(3), kind: 'winners' }] };
  // 1 清單說整場刪了、2 清單說主辦清了、3 清單說清冊清了、4 到期、5 不該動
  const before = [event(1), event(2), event(3), event(4, { purge_due: true }), event(5)];
  const good = () => [event(2, cleared), event(3, { winners_purged: true, names: 0 }), event(4, { purged: true, people: 0, purge_due: true }), event(5)];
  const check = (after: object[], leftovers: Record<string, number> = {}, orphan = 0) => checkOutcome(async (text: string) => {
    if (text.includes('as purge_due')) return after;
    if (text.includes('from public.data_registry')) return [{ t: 'attendees' }, { t: 'control_records' }];
    if (text.includes('from pg_constraint k')) return [{ name: 'fk', match: 's', child: 'public.attendees', parent: 'public.events', cols: ['event_id'], refs: ['id'] }];
    if (text.includes('not exists (select 1 from "public"."events" p')) return [{ n: orphan }];
    const t = /from public\."(\w+)" where event_id/.exec(text)?.[1];
    return [{ n: leftovers[t!] ?? 0 }];
  }, { before, list, tables: [{ name: 'public.attendees' }] });

  it('結果都對才過', async () => { await expect(check(good())).resolves.toBeUndefined(); });

  it.each<[string, () => Promise<unknown>, RegExp]>([
    ['該整場刪的還在', () => check([event(1), ...good()]), /該整場刪除的還在 1 場/],
    ['不該刪的活動不見了', () => check(good().slice(0, 3)), /不該刪的活動不見了 1 場/],
    ['主辦清過的名單還在', () => check([event(2, { ...cleared, people: 3 }), ...good().slice(1)]), /該清的名單還在 1 場/],
    ['標成清過、其實是還原前的樣子', () => check([event(2), ...good().slice(1)]), /該清的名單還在 1 場、該清的得獎者姓名還在 1 場/],
    ['清冊沒清', () => check([good()[0]!, event(3), ...good().slice(2)]), /該清的得獎者姓名還在 1 場/],
    ['到期的沒清', () => check([...good().slice(0, 2), event(4, { purge_due: true }), good()[3]!]), /該清的名單還在 1 場.*到期又沒有保留的還留著 1 場/],
    ['不該動的名單少了人', () => check([...good().slice(0, 3), event(5, { people: 9 })]), /不該清的名單少了 1 場/],
    ['不該動的得獎者姓名少了', () => check([...good().slice(0, 3), event(5, { names: 1 })]), /不該清的得獎者姓名少了 1 場/],
    ['不該動的被清掉了', () => check([...good().slice(0, 3), event(5, cleared)]), /不該清的名單少了 1 場、不該清的得獎者姓名少了 1 場/],
    ['別的有個資的表沒清乾淨', () => check(good(), { control_records: 4 }), /control_records 還有 4 筆該清的個資/],
    ['刪除之後出現孤兒', () => check(good(), {}, 2), /刪除之後，有資料找不到它所屬的那一筆：public\.attendees（fk）2 筆/],
  ])('擋下：%s', async (_name, go, message) => { await expect(go()).rejects.toThrow(message); });
});

describe('還原後的確認', () => {
  const review = () => restored('review', { todo: ['第一件', '第二件'], detail: { reactivate: [E(1)] } });
  it('列出要做的事，輸入確認文字才解除；--out 只匯出明細', async () => {
    const db: Db = { writes: [], state: review() };
    const go = (...argv: string[]) => run(dbRestoreConfirm, ['--target', 'production', ...argv], { database: database(db) });
    w.answers = ['好', '正式環境這 2 件事都做完了'];
    let r = await go('--out', join(dir, 'out'));
    expect(r.out).toContain('2. 第二件');
    expect(readFileSync(join(dir, 'out', readdirSync(join(dir, 'out'))[0]!), 'utf8')).toContain(E(1));
    expect(r.out).not.toContain(E(1));
    expect((await go()).out).toMatch(/確認文字不對/);
    expect(db.state!.status).toBe('review');
    r = await go();
    expect([r.code, db.state!.status]).toEqual([0, 'confirmed']);
    db.state = { ...review(), status: 'failed' };
    expect((await go()).out).toMatch(/不能確認/);
    db.state = null;
    expect((await go()).out).toMatch(/不是還原出來的/);
  });
  it('部署前的判斷：沒確認、失敗的擋；確認後第一次要標明，用過就不能再標', () => {
    const s = (status: string) => restored(status, { claim_commit: 'c'.repeat(40), claim_minutes: 2 });
    expect(() => assertUsable(null)).not.toThrow();
    expect(() => assertUsable(null, { afterRestore: true })).toThrow(/不是還原出來的/);
    for (const x of ['loading', 'failed']) expect(() => assertUsable(s(x), { afterRestore: true })).toThrow(/不能使用/);
    expect(() => assertUsable(s('review'), { afterRestore: true })).toThrow(/還有 1 件事等人確認/);
    expect(() => assertUsable(s('confirmed'))).toThrow(/要加 --after-restore/);
    expect(() => assertUsable(s('confirmed'), { afterRestore: true })).not.toThrow();
    expect(() => assertUsable(s('confirmed'), { afterRestore: true, takeover: true })).toThrow(/沒有做到一半的部署可以接手/);
    expect(() => assertUsable(s('deploying'), { afterRestore: true })).toThrow(/2 分鐘前開始（commit ccccccc）/);
    expect(() => assertUsable(s('deploying'), { afterRestore: true, takeover: true })).not.toThrow();
    expect(() => assertUsable(s('deployed'), { afterRestore: true })).toThrow(/已經部署過/);
    expect(() => assertUsable(s('deployed'))).not.toThrow();
  });
  it('改狀態時要剛好改到一筆：零筆一律當失敗', async () => {
    const none = async () => [];
    await expect(finishRestore(none, [], {})).rejects.toThrow(/途中被改過/);
    await expect(claimDeploy(none, 'c')).rejects.toThrow(/沒有拿到這一次的部署資格/);
    let sql = '';
    await finishRestore(async (text: string) => { sql = text; return [{}]; }, [], {});
    expect(sql).toMatch(/where status = 'loading' returning/);
  });
});

describe('刪除清單', () => {
  it('備份比洽詢功能還早：沒有那張表就跳過，不會讓整個還原失敗；有那張表時照清', async () => {
    const run = async (has: boolean) => {
      const wiped: unknown[] = [];
      const r = await replayDeletions(async (t: string, v?: unknown[]) => {
        if (t.includes("to_regclass('public.inquiries')")) return [{ has }];
        if (t.includes('app.inquiry_wipe')) { wiped.push(v); return [{ v: true }]; }
        return [];
      }, { inquiries: [{ id: E(9), status: 'closed' }] });
      return [r.inquiries, wiped];
    };
    expect(await run(false)).toEqual([0, []]);
    expect(await run(true)).toEqual([1, [[E(9), 'closed']]]);
  });

  const body = () => ({
    format: 'fafa-deletions-5', environment: 'production', source: SOURCE, exportedAt: AT,
    deletions: [{ id: '3', event_id: E(1), kind: 'event_data', at: '2027-01-19T05:00:00.000000Z' }, { id: '5', event_id: E(2), kind: 'trial', at: '2027-01-19T06:00:00.000000Z' }] as Record<string, unknown>[],
    events: [{ id: E(1), date: '2027-01-22', active: true, purged_at: '2027-01-19T05:00:00.000000Z', winners_purged_at: null }] as Record<string, unknown>[],
    cancelled: [{ id: E(8) }] as Record<string, unknown>[],
    items: [{ id: '4', kind: 'intro', item: E(6), at: '2027-01-19T05:00:00.000000Z' }, { id: '7', kind: 'stage_image', item: E(7), at: '2027-01-19T06:00:00.000000Z' }] as Record<string, unknown>[],
    inquiries: [{ id: E(9), status: 'closed' }] as Record<string, unknown>[],
    review: [
      { id: '9', action: 'member.role', org_id: E(3), event_id: null, detail: { user_id: E(4), to: 'member' }, at: '2027-01-19T06:00:00.000000Z' },
      { id: '10', action: 'station.link_revoke', org_id: E(3), event_id: E(1), detail: { link: E(5) }, at: '2027-01-19T06:00:00.000000Z' },
    ] as Record<string, unknown>[],
  });
  const seal = (b: object) => JSON.stringify({ ...b, sha256: createHash('sha256').update(JSON.stringify(b)).digest('hex') }, null, 1);
  type Body = ReturnType<typeof body>;

  it('匯出：時間用資料庫的，不用這台電腦的；有來源與雜湊；讀得回來', async () => {
    w.now = new Date('2030-01-01T00:00:00Z');
    const r = await run(dbDeletions, ['--target', 'production', '--out', join(dir, 'out')], { database: database({ writes: [] }) });
    expect(r.code, r.out).toBe(0);
    const file = join(dir, 'out/fafa-production-deletions-20270120T040000Z.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(parseDeletions(readFileSync(file, 'utf8'), header)).toMatchObject({ exportedAt: AT, source: SOURCE });
  });

  it('匯出：先決定看到哪個時間點的資料，再取時間；補做需要的識別碼照種類帶出來，其他內容不帶', async () => {
    const order: string[] = [];
    const review = [
      { id: '1', action: 'member.invite_revoke', org_id: E(3), event_id: null, detail: { invite_id: E(6), email: 'someone@example.test' }, at: AT },
      { id: '2', action: 'stage.unpair', org_id: E(3), event_id: E(1), detail: { pairing: E(7) }, at: AT },
      { id: '3', action: 'roster.import', org_id: E(3), event_id: E(1), detail: { removed: 2 }, at: AT },
    ];
    const deps = { database: async (_c: unknown, fn: (q: Query) => Promise<unknown>) => database({ writes: [] })(null, (q) => fn(async (text, values) => { order.push(text); return text.includes('from public.audit_log') ? review : q(text, values); })) };
    const r = await run(dbDeletions, ['--target', 'production', '--out', join(dir, 'out')], deps);
    expect(r.code, r.out).toBe(0);
    const at = order.findIndex((t) => t.includes('clock_timestamp()'));
    expect(at).toBeGreaterThan(0);
    expect(order.slice(0, at).some((t) => t.startsWith('select'))).toBe(true);
    const text = readFileSync(join(dir, 'out', readdirSync(join(dir, 'out'))[0]!), 'utf8');
    expect((JSON.parse(text) as { review: { detail: object }[] }).review.map((x) => x.detail)).toEqual([{ invite_id: E(6) }, { pairing: E(7) }, {}]);
    expect(text).not.toContain('someone');
  });

  it('匯出後馬上用還原的規則自我檢查：對不起來就不留下檔案', async () => {
    const deps = { database: async (_c: unknown, fn: (q: Query) => Promise<unknown>) => database({ writes: [] })(null, (q) => fn(async (text, values) => (text.includes('from public.events e') ? [{ id: E(1), date: '2027-01-22', active: true, purged_at: AT, winners_purged_at: null }] : q(text, values)))) };
    const r = await run(dbDeletions, ['--target', 'production', '--out', join(dir, 'out')], deps);
    expect([r.code, r.out]).toEqual([1, expect.stringMatching(/匯出的清單沒有通過檢查.*對不起來/)]);
    expect(readdirSync(join(dir, 'out'))).toEqual([]);
  });

  it.each<[string, (b: Body) => void, RegExp]>([
    ['別的環境', (b) => { b.environment = 'staging'; }, /不是同一個環境/],
    ['別的資料庫', (b) => { b.source = 'x'; }, /不是同一個資料庫來的/],
    ['比備份還舊', (b) => { b.exportedAt = '2027-01-01T00:00:00.000000Z'; }, /比備份還舊/],
    ['時間格式不對', (b) => { b.exportedAt = '昨天'; }, /匯出時間不對/],
    ['不認得的種類', (b) => { b.deletions[0]!.kind = 'short'; }, /deletions 第 1 筆看不懂/],
    ['種類是物件內建的名稱', (b) => { b.review[0]!.action = 'constructor'; }, /review 第 1 筆看不懂/],
    ['活動編號不對', (b) => { b.deletions[1]!.event_id = 'x'; }, /deletions 第 2 筆看不懂/],
    ['多了欄位', (b) => { b.events[0]!.name = '尾牙'; }, /events 第 1 筆看不懂/],
    ['少了欄位', (b) => { delete b.events[0]!.active; }, /events 第 1 筆看不懂/],
    ['開通狀態不是是非', (b) => { b.events[0]!.active = 'false'; }, /events 第 1 筆看不懂/],
    ['少了一整段', (b) => { (b as Partial<Body>).events = undefined; }, /少了內容/],
    ['順序亂掉', (b) => { b.deletions.reverse(); }, /順序或時間不對/],
    ['紀錄比匯出時間還晚', (b) => { b.review[0]!.at = '2027-02-01T00:00:00.000000Z'; }, /順序或時間不對/],
    ['整場刪掉的活動還在', (b) => { b.events.push({ id: E(2), date: '2027-01-22', active: false, purged_at: null, winners_purged_at: null }); }, /第 2 筆矛盾：寫著整場刪掉，活動卻還在/],
    ['刪掉之後又有紀錄', (b) => { b.deletions.push({ id: '6', event_id: E(2), kind: 'winners', at: '2027-01-19T07:00:00.000000Z' }); }, /第 3 筆矛盾/],
    ['少了一筆清除名單的紀錄', (b) => { b.deletions.shift(); }, /events 第 1 筆矛盾：活動記著的清除狀態和刪除紀錄對不起來/],
    ['清了中獎清冊，沒有紀錄', (b) => { b.events[0]!.winners_purged_at = '2027-01-19T05:00:00.000000Z'; }, /events 第 1 筆矛盾/],
    ['有清除紀錄，活動卻說沒清過', (b) => { b.events[0]!.purged_at = null; }, /events 第 1 筆矛盾/],
    ['有清除紀錄的活動不見了', (b) => { b.events = []; }, /既沒有列在還在的，也沒有整場刪除的紀錄/],
    ['補做的操作少了識別碼', (b) => { b.review[1]!.detail = {}; }, /review 第 2 筆看不懂/],
    ['補做的操作多帶了別的內容', (b) => { b.review[1]!.detail = { link: E(5), label: '入口' }; }, /review 第 2 筆看不懂/],
    ['識別碼格式不對', (b) => { b.review[1]!.detail = { link: 'https://example.test/x' }; }, /review 第 2 筆看不懂/],
    ['角色不認得', (b) => { b.review[0]!.detail = { user_id: E(4), to: 'admin' }; }, /review 第 1 筆看不懂/],
    ['出場頁或全螢幕圖片少了編號', (b) => { b.items[0]!.item = null; }, /items 第 1 筆看不懂/],
    ['出場頁或全螢幕圖片多帶了名稱', (b) => { b.items[0]!.name = '高層致詞'; }, /items 第 1 筆看不懂/],
    ['不認得的項目', (b) => { b.items[1]!.kind = 'prize'; }, /items 第 2 筆看不懂/],
    ['項目的順序亂掉', (b) => { b.items.reverse(); }, /items 順序或時間不對/],
    ['沒有項目那一段（舊版清單）', (b) => { (b as Partial<Body>).items = undefined; }, /少了內容/],
    ['洽詢多帶了姓名', (b) => { b.inquiries[0]!.name = '假名'; }, /inquiries 第 1 筆看不懂/],
    ['還沒結案的洽詢', (b) => { b.inquiries[0]!.status = 'new'; }, /inquiries 第 1 筆看不懂/],
    ['活動重複', (b) => { b.events.push({ ...b.events[0]! }); }, /重複的活動/],
  ])('擋下：%s', (_name, change, message) => {
    const b = body();
    expect(parseDeletions(seal(b), header)).toMatchObject({ exportedAt: AT });
    change(b);
    expect(() => parseDeletions(seal(b), header)).toThrow(message);
  });

  it('內容被改過、不是清單：停，錯誤不帶內容', () => {
    expect(() => parseDeletions(seal(body()).replace('"trial"', '"host_delete"'), header)).toThrow(/雜湊不符/);
    expect(() => parseDeletions('尾牙', header)).toThrow('刪除清單不是正確的檔案。');
    expect(() => parseDeletions('null', header)).toThrow(/格式不對/);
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
