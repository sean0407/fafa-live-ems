import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { backup, readBackup } from '../../../scripts/ops/backup.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { localConnection, localMigrations, pushMigrations, withDatabase } from '../../../scripts/ops/database.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { databaseChecks } from '../../../scripts/ops/db-checks.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { realIo } from '../../../scripts/ops/io.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { exportDeletions, parseDeletions, restore, SEEDED, tablesWithData } from '../../../scripts/ops/restore.mjs';
import { asAdmin } from './local-db';

// 還原演練：灌假資料 → 備份（真的用 age 加密）→ 還原到另一個空資料庫 → 比對 → 用還原的資料庫讀一次。
// 需要本機 Supabase 與 age（Mac：brew install age）。
//
// 不影響其他測試：來源與目標都是這個檔案自己在同一台資料庫主機上新建的兩個資料庫，名稱隨機，跑完刪掉；
// 其他測試用的那個資料庫只讀它的 auth 表結構與權限設定，不寫任何東西。

type Row = Record<string, unknown>;
type Query = <T = Row>(text: string, values?: unknown[]) => Promise<T[]>;
interface Conn { host: string; port: number; database: string; user: string; password: string }

const tag = crypto.randomUUID().slice(0, 8);
const [SOURCE, TARGET] = [`fafa_drill_a_${tag}`, `fafa_drill_b_${tag}`];
const conn = (name: string): Conn => localConnection(realIo, name);
const on = <T>(name: string, fn: (q: Query) => Promise<T>, as: Partial<Conn> = {}): Promise<T> => withDatabase({ ...conn(name), ...as }, fn);
const APP = { user: 'fafa_app', password: 'fafa_app_local_only' };
const files = localMigrations();
let dir: string;
let keyFile: string;

const [owner, stranger] = [crypto.randomUUID(), crypto.randomUUID()];
const TRICKY = '王"小明\\ \t換行\n第二行 \\N null 🎉 ,{}';
const ids: Record<string, string> = {};
let orgId: string;

/** 全新的 Supabase 專案長什麼樣：有 extensions 與 auth，沒有任何 public 的表。auth 的欄位照本機 Supabase 真的那一份抄。 */
async function blankDatabase(name: string): Promise<void> {
  const ddl = await asAdmin(async (c) => {
    await c.query(`create database ${name} template template0`);
    await c.query(`alter database ${name} set search_path = "$user", public, extensions`);
    return (await c.query(`
      select 'create table auth.' || c.relname || ' (' || string_agg(quote_ident(a.attname) || ' ' || format_type(a.atttypid, a.atttypmod)
          || case when a.attgenerated = 's' then ' generated always as (' || pg_get_expr(d.adbin, d.adrelid) || ') stored'
                  when d.adbin is not null then ' default ' || pg_get_expr(d.adbin, d.adrelid) else '' end
          || case when a.attnotnull then ' not null' else '' end, ', ' order by a.attnum) || ', primary key (id))' as ddl
      from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
        left join pg_attrdef d on d.adrelid = c.oid and d.adnum = a.attnum
      where c.oid in ('auth.users'::regclass, 'auth.identities'::regclass) group by c.relname`)).rows.map((r) => r.ddl as string);
  });
  await on(name, async (q) => {
    await q('create schema extensions');
    await q('create extension pgcrypto schema extensions');
    await q('grant usage on schema extensions to public');
    await q('create schema auth');
    for (const sql of ddl) await q(sql);
  });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'fafa-drill-'));
  keyFile = join(dir, 'key.txt');
  try { execFileSync('age-keygen', ['-o', keyFile], { stdio: 'ignore' }); } catch { throw new Error('這個測試需要 age：Mac 執行 brew install age，Ubuntu 執行 sudo apt-get install age。'); }
  chmodSync(keyFile, 0o600);
  await blankDatabase(SOURCE);
  await blankDatabase(TARGET);
  // 和正式環境同一條路：用 supabase CLI 套用 migration，密碼從環境變數帶
  expect(pushMigrations(realIo, conn(SOURCE), files, { dryRun: true })).toEqual(files.map((f: { file: string }) => f.file));
  pushMigrations(realIo, conn(SOURCE), files, { dryRun: false });
  await on(SOURCE, seed);
}, 120_000);

afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await asAdmin(async (c) => { for (const n of [SOURCE, TARGET]) await c.query(`drop database if exists ${n} with (force)`); });
});

/** 假資料：各種不好還原的內容、已經清過個資的活動，以及「備份之後才發生」的各種情況要用到的活動。 */
async function seed(q: Query): Promise<void> {
  for (const [id, email] of [[owner, 'owner@example.test'], [stranger, 'stranger@example.test']] as const) {
    await q("insert into auth.users (id, email, email_confirmed_at, created_at, raw_user_meta_data) values ($1, $2, now(), now(), '{\"n\": null}')", [id, email]);
    await q("insert into auth.identities (id, user_id, provider, provider_id, identity_data) values (gen_random_uuid(), $1, 'email', $2, jsonb_build_object('email', $3::text))", [id, id, email]);
  }
  await q("select set_config('app.user_id', $1, false)", [owner]);
  orgId = (await q<{ id: string }>("select app.create_org('演練公司') as id"))[0]!.id;
  await q("select set_config('app.org_id', $1, false)", [orgId]);
  const event = async (key: string, name: string, days: number, opts: { trial?: boolean; created?: string } = {}) => {
    const [e] = await q<{ id: string }>(`insert into public.events (org_id, code, name, event_date, created_at, activated_at, attendee_limit)
      values ($1, $2, $3, (now() at time zone 'Asia/Taipei')::date + $4::int, now() - $5::interval, case when $6 then null else now() end, 1000) returning id`,
    [orgId, `d${tag}${key}`, name, days, opts.created ?? '0', opts.trial ?? false]);
    ids[key] = e!.id;
    await q(`insert into public.attendees (org_id, event_id, short_id, employee_no, name, table_label)
      select $1, $2, n, 'E' || n, case when n = 1 then $3 else '假名' || n end, case when n % 2 = 0 then 'null' end from generate_series(1, $4::int) n`, [orgId, e!.id, TRICKY, opts.trial ? 10 : 120]);
  };
  await event('a', '正常的活動', 30);
  await event('b', '早就到期的活動', -200);
  await event('c', '備份後提早刪除', 40);
  await event('d', '備份後整場刪除', 40, { trial: true });
  await event('e', '備份後才開通', 40, { trial: true, created: '30 days 1 hour' });
  await event('f', '試用真的到期', 40, { trial: true, created: '30 days 1 hour' });
  await event('g', '備份前就清過個資', -10);
  await q(`insert into public.event_assets (event_id, org_id, kind, content_type, bytes, hash)
    select $1, $2, 'bg', 'image/png', decode('89504e470d0a1a0a' || string_agg(lpad(to_hex(n % 256), 2, '0'), ''), 'hex'), repeat('a', 64) from generate_series(1, 299992) n`, [ids.a, orgId]);
  // 已經清過個資的活動還留著的列：還原時不能被「清過就不收」的觸發擋下
  await q(`insert into public.control_records (event_id, org_id, device, seq, id, kind, epoch, at, since, prev, hash, hash_ok, linked, data, result)
    values ($1, $2, 'c-' || repeat('a', 40), 1, gen_random_uuid(), 'draw', 0, now(), 0, repeat('0', 64), repeat('b', 64), true, true, '{"winners":[]}', 'applied')`, [ids.g, orgId]);
  await q("select app.purge_event($1, 'event_data', null)", [ids.g]);
}

const count = async (q: Query, table: string, event: string) => (await q<{ n: number }>(`select count(*)::int as n from public.${table} where event_id = $1`, [event]))[0]!.n;

describe('備份與還原演練', () => {
  it('備份、還原、比對、補刪、權限檢查、讀取', async () => {
    const made = await on(SOURCE, (query) => backup({ query, environment: 'local', dir: join(dir, 'out'), keyFile }));
    expect(statSync(made.file).mode & 0o777).toBe(0o600);
    const raw = readFileSync(made.file);
    expect(raw.subarray(0, 21).toString()).toBe('age-encryption.org/v1');
    expect(raw.includes('演練公司')).toBe(false);
    expect(made.summary.tables['public.attendees'].rows).toBe(3 * 120 + 3 * 10);
    expect(made.summary.tables['auth.users'].rows).toBe(2);

    // 備份之後又發生的事：提早刪除、整場刪除、開通
    const list = await on(SOURCE, async (query) => {
      await query("select app.purge_event($1, 'host_purge', null)", [ids.c]);
      await query("select app.purge_winners($1, 'host_purge', null)", [ids.c]);
      await query("select app.trial_delete($1, 'host_delete', null)", [ids.d]);
      await query('update public.events set activated_at = now() where id = $1', [ids.e]);
      return exportDeletions(query, { environment: 'local' });
    });
    expect(JSON.stringify(list)).not.toMatch(/假名|王|example\.test|演練|活動/);

    const { header, digests } = await readBackup(made.file, keyFile);
    expect(header.migrations).toEqual(files.map((f: { version: string }) => f.version));
    const input = { io: realIo, conn: conn(TARGET), file: made.file, keyFile, files };
    parseDeletions(JSON.stringify(list), header);

    // 中途出錯：整筆取消，目標還是空的（只有 migration 自己寫的內容）
    await expect(on(TARGET, (query) => restore({ ...input, query, header, list: { ...list, deletions: [{ event_id: '不是編號', kind: 'trial' }] } }))).rejects.toThrow();
    expect(await on(TARGET, tablesWithData)).toEqual([]);

    // 把備份時間當成兩小時前：試用活動 e、f 就是「備份之後才到期」
    const earlier = { ...header, createdAt: new Date(Date.now() - 2 * 3600_000).toISOString() };
    const r = await on(TARGET, (query) => restore({ ...input, query, header: earlier, list }));
    expect(r.digests).toEqual(digests);
    expect(r.differs).toEqual([]);
    expect(r.checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
    expect(r.replayed).toEqual({ whole: 1, personal: 1, winners: 1 });
    expect(r).toMatchObject({ held: 1, reactivate: [ids.e], retention: { trials: 1, events: 1 } });

    await on(TARGET, async (q) => {
      // 沒刪的完整回來，連奇怪的字元、null 與「null」這個字都一樣
      expect(await count(q, 'attendees', ids.a!)).toBe(120);
      expect(await q('select name, table_label from public.attendees where event_id = $1 and short_id <= 2 order by short_id', [ids.a])).toEqual([{ name: TRICKY, table_label: null }, { name: '假名2', table_label: 'null' }]);
      expect((await q<{ n: number }>('select length(bytes) as n from public.event_assets where event_id = $1', [ids.a]))[0]!.n).toBe(300_000);
      // 到期的、備份後刪的，都沒有活過來
      for (const key of ['b', 'c', 'g']) expect(await count(q, 'attendees', ids[key]!), key).toBe(0);
      expect((await q<{ id: string }>('select id from public.events')).map((e) => e.id).sort()).toEqual([ids.a, ids.b, ids.c, ids.e, ids.g].sort());
      // 自動編號接著編，不會撞到舊的
      const [log] = await q<{ ok: boolean }>("insert into public.audit_log (org_id, action) values ($1, 'drill') returning id = (select max(id) + 1 from public.audit_log) as ok", [orgId]);
      expect(log!.ok).toBe(true);
    });

    // 用應用程式角色讀：主辦看得到自己的名單，別人看不到；活動代碼查得到
    const read = (user: string) => on(TARGET, async (q) => {
      await q("select set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [user, orgId]);
      return [await count(q, 'attendees', ids.a!), (await q('select name from app.event_by_code($1)', [`d${tag}a`])).length];
    }, APP);
    expect(await read(owner)).toEqual([120, 1]);
    expect(await read(stranger)).toEqual([0, 1]);

    // 已經有資料的目標：拒絕，內容不變
    await expect(on(TARGET, (query) => restore({ ...input, query, header, list }))).rejects.toThrow(/不是空的/);
    expect(await on(TARGET, (q) => count(q, 'attendees', ids.a!))).toBe(120);
  }, 120_000);

  it('沒有刪除清單：備份之後才到期的試用活動一律先保留，等人確認', async () => {
    // 換一份全新的空資料庫，順便確認表都換成備份的內容
    await asAdmin(async (c) => { await c.query(`drop database ${TARGET} with (force)`); });
    await blankDatabase(TARGET);
    const made = await on(SOURCE, (query) => backup({ query, environment: 'local', dir: join(dir, 'out2'), keyFile }));
    const { header } = await readBackup(made.file, keyFile);
    const earlier = { ...header, createdAt: new Date(Date.now() - 2 * 3600_000).toISOString() };
    const r = await on(TARGET, (query) => restore({ io: realIo, conn: conn(TARGET), file: made.file, keyFile, files, query, header: earlier, list: null }));
    // e 在來源已經開通了，只剩 f 是到期的試用
    expect(r).toMatchObject({ held: 1, retention: { trials: 0 } });
    expect(await on(TARGET, (q) => q('select 1 from public.events where id = $1', [ids.f]))).toHaveLength(1);
  }, 120_000);

  it('金鑰不對、檔案被改過、檔案被截斷：都讀不出來', async () => {
    const { file } = await on(SOURCE, (query) => backup({ query, environment: 'local', dir: join(dir, 'out3'), keyFile }));
    const other = join(dir, 'other.txt');
    execFileSync('age-keygen', ['-o', other], { stdio: 'ignore' });
    chmodSync(other, 0o600);
    await expect(readBackup(file, other)).rejects.toThrow(/age 失敗/);
    const raw = readFileSync(file);
    const broken = Buffer.from(raw);
    broken[raw.length - 40]! ^= 1;
    writeFileSync(join(dir, 'broken'), broken);
    await expect(readBackup(join(dir, 'broken'), keyFile)).rejects.toThrow(/age 失敗|解不開/);
    writeFileSync(join(dir, 'cut'), raw.subarray(0, raw.length - 200));
    await expect(readBackup(join(dir, 'cut'), keyFile)).rejects.toThrow(/age 失敗|解不開/);
  }, 60_000);

  it('migration 建出來的資料庫：權限檢查全過；migration 自己寫內容的表只有登記過的那幾張', async () => {
    const main = await asAdmin((c) => databaseChecks(async (text: string, values?: unknown[]) => (await c.query(text, values)).rows)) as { name: string; ok: boolean; detail: string }[];
    expect(main.filter((c) => !c.ok)).toEqual([]);
    const empty = `fafa_drill_c_${tag}`;
    await blankDatabase(empty);
    try {
      pushMigrations(realIo, conn(empty), files, { dryRun: false });
      expect(await on(empty, tablesWithData)).toEqual([]);
      for (const t of SEEDED) expect((await on(empty, (q) => q(`select 1 from ${t} limit 1`))), t).toHaveLength(1);
    } finally {
      await asAdmin((c) => c.query(`drop database if exists ${empty} with (force)`));
    }
  }, 60_000);
});
