import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { AUTH, backup, describeTables, fixedFormat, readBackup, rowSelect, sequences } from '../../../scripts/ops/backup.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { localConnection, localMigrations, pushMigrations, sourceId, withDatabase } from '../../../scripts/ops/database.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { APPEND_ONLY, databaseChecks } from '../../../scripts/ops/db-checks.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { exportDeletions, parseDeletions } from '../../../scripts/ops/deletions.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { realIo } from '../../../scripts/ops/io.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { insertRows, restore, SEEDED, tablesWithData } from '../../../scripts/ops/restore.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { claimDeploy, confirmRestore, finishDeploy, finishRestore, holdsClaim, restoreState } from '../../../scripts/ops/restore-state.mjs';
import { asAdmin, createUser, local } from './local-db';

// 還原演練：灌假資料 → 備份（真的用 age 加密）→ 還原到另一個空資料庫 → 比對 → 用還原的資料庫讀一次。
// 需要本機 Supabase 與 age（Mac：brew install age）。
//
// 不影響其他測試：來源與目標都是這個檔案自己在同一台資料庫主機上新建的資料庫，名稱隨機，跑完刪掉。
// 其他測試用的那個資料庫只讀結構與權限設定；唯一的寫入是「還原的帳號能不能登入」那一條，只動它自己建的帳號。
// 每一條測試都從準備好的範本複製自己的資料庫，不依賴別條測試的結果。

type Row = Record<string, unknown>;
type Query = <T = Row>(text: string, values?: unknown[]) => Promise<T[]>;
interface Conn { host: string; port: number; database: string; user: string; password: string; tls: boolean }
interface Made { file: string; header: { createdAt: string; migrations: string[]; structure: object }; digests: Record<string, { rows: number }> }
interface List { deletions: Row[]; events: Row[]; cancelled: Row[] }

const tag = crypto.randomUUID().slice(0, 8);
const [BLANK, SEED] = [`fafa_drill_blank_${tag}`, `fafa_drill_seed_${tag}`];
const mine: string[] = [];
const conn = (name: string): Conn => localConnection(realIo, name);
const on = <T>(name: string, fn: (q: Query) => Promise<T>, as: Partial<Conn> = {}): Promise<T> => withDatabase({ ...conn(name), ...as }, fn);
const APP = { user: 'fafa_app', password: 'fafa_app_local_only' };
const files = localMigrations() as { version: string; file: string }[];
let dir: string;
let keyFile: string;
let recipients: string[];

const [owner, banned] = [crypto.randomUUID(), crypto.randomUUID()];
const TRICKY = '王"小明\\ \t換行\n第二行 \\N null 🎉 ,{}';
// 與 packages/core 的 DEFAULT_RULES 相同
const RULES = JSON.stringify({ requireEligible: true, categories: [], departments: [], tags: [], hiredOnOrBefore: null, requireCheckedIn: true, excludeWinners: true });
const ids: Record<string, string> = {};
let orgId: string;

/** 從範本複製一個新的資料庫 */
async function copy(template: string): Promise<string> {
  const name = `fafa_drill_${tag}_${mine.length}`;
  mine.push(name);
  await asAdmin(async (c) => {
    await c.query(`create database ${name} template ${template}`);
    await c.query(`alter database ${name} set search_path = "$user", public, extensions`);
  });
  return name;
}

/** 全新的 Supabase 專案長什麼樣：有 extensions 與 auth，沒有任何 public 的表。auth 的欄位照本機 Supabase 真的那一份抄。 */
async function blankDatabase(name: string): Promise<void> {
  mine.push(name);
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
    await q('alter table auth.identities add foreign key (user_id) references auth.users(id) on delete cascade');
  });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'fafa-drill-'));
  keyFile = join(dir, 'key.txt');
  try { execFileSync('age-keygen', ['-o', keyFile], { stdio: 'ignore' }); } catch { throw new Error('這個測試需要 age：Mac 執行 brew install age，Ubuntu 執行 sudo apt-get install age。'); }
  chmodSync(keyFile, 0o600);
  recipients = [execFileSync('age-keygen', ['-y', keyFile], { encoding: 'utf8' }).trim()];
  await blankDatabase(BLANK);
  await blankDatabase(SEED);
  // 和正式環境同一條路：用 supabase CLI 套用 migration，密碼從環境變數帶
  expect(pushMigrations(realIo, conn(SEED), files, { dryRun: true })).toEqual(files.map((f) => f.file));
  pushMigrations(realIo, conn(SEED), files, { dryRun: false });
  await on(SEED, seed);
}, 120_000);

afterAll(async () => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  await asAdmin(async (c) => { for (const n of mine.reverse()) await c.query(`drop database if exists ${n} with (force)`); });
}, 60_000);

/** 假資料：各種不好還原的內容、清過個資的活動、抽獎與訂單，以及「備份之後才發生」的各種情況要用到的活動。 */
async function seed(q: Query): Promise<void> {
  for (const [id, email, until] of [[owner, 'owner@example.test', null], [banned, 'banned@example.test', '2099-01-01']] as const) {
    await q(`insert into auth.users (id, email, email_confirmed_at, created_at, raw_user_meta_data, banned_until, encrypted_password, confirmation_token, recovery_token, email_change, email_change_token_new, recovery_sent_at)
      values ($1, $2, now(), now(), '{"n": null}', $3, 'old-hash', 'old-confirm', 'old-recovery', 'other@example.test', 'old-change', now())`, [id, email, until]);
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
    // 抽一輪、揭曉、一位得獎者；一筆訂單
    await q(`with p as (insert into public.prizes (org_id, event_id, name, quantity, per_draw, position, rules) values ($1, $2, '頭獎', 1, 1, 0, $3::jsonb) returning id),
      d as (insert into public.draws (org_id, event_id, prize_id, round, request_id, count, pool_size, pool_hash, rules, rng, control_epoch)
        select $1, $2, id, 1, gen_random_uuid(), 1, 10, repeat('a', 64), '{}', 'test', 0 from p returning id, prize_id),
      a as (insert into public.draw_actions (draw_id, org_id, event_id, action, control_epoch) select id, $1, $2, 'reveal', 0 from d)
      insert into public.winners (draw_id, org_id, event_id, prize_id, attendee_id, position, name, employee_no, department)
        select d.id, $1, $2, d.prize_id, (select id from public.attendees where event_id = $2 and short_id = 1), 1, '假名得獎者', 'E1', '業務部' from d`, [orgId, e!.id, RULES]);
  };
  await event('a', '正常的活動', 30);
  await event('b', '早就到期的活動', -200);
  await event('c', '備份後提早刪除', 40);
  await event('d', '備份後整場刪除', 40, { trial: true });
  await event('e', '到期了還沒刪、備份後才付款', 40, { trial: true, created: '30 days 1 hour' });
  await event('f', '試用到期了、沒有付款', 40, { trial: true, created: '30 days 1 hour' });
  await event('i', '試用到期、活動日也過了很久', -100, { trial: true, created: '30 days 1 hour' });
  await event('j', '回報匯款後被取消、再整場刪掉', 40, { trial: true });
  await event('g', '備份前就清過個資', -10);
  await event('h', '備份後才改日期', -100);
  await q(`insert into public.orders (org_id, event_id, tier, people, base_price, rate, session_fee, addon_total, total, status, transfer_last5, created_by)
    values ($1, $2, 't100', 100, 100, 1, 100, 0, 100, 'paid', '12345', $3)`, [orgId, ids.a, owner]);
  await q(`insert into public.orders (org_id, event_id, tier, people, base_price, rate, session_fee, addon_total, total, status, transfer_last5, created_by)
    values ($1, $2, 't100', 100, 100, 1, 100, 0, 100, 'reported', '12345', $3)`, [orgId, ids.j, owner]);
  await q(`insert into public.event_assets (event_id, org_id, kind, content_type, bytes, hash)
    select $1, $2, 'bg', 'image/png', decode('89504e470d0a1a0a' || string_agg(lpad(to_hex(n % 256), 2, '0'), ''), 'hex'), repeat('a', 64) from generate_series(1, 299992) n`, [ids.a, orgId]);
  // 出場頁與全螢幕圖片：備份之後各刪一個，另一個要留著
  const png = "decode('89504e470d0a1a0a', 'hex')";
  for (const [key, name] of [['introGone', '假名主持人'], ['introKept', '假名表演者']] as const) {
    ids[key] = (await q<{ id: string }>(`insert into public.intros (org_id, event_id, kind, name, content_type, bytes, hash) values ($1, $2, 'host', $3, 'image/png', ${png}, repeat('a', 64)) returning id`, [orgId, ids.a, name]))[0]!.id;
  }
  for (const [key, name] of [['imageGone', '假名合照'], ['imageKept', '假名看板']] as const) {
    ids[key] = (await q<{ id: string }>(`insert into public.stage_images (org_id, event_id, name, content_type, bytes, hash) values ($1, $2, $3, 'image/png', ${png}, repeat('a', 64)) returning id`, [orgId, ids.a, name]))[0]!.id;
  }
  // 洽詢：備份之後一筆結案、一筆刪除，另一筆要留著
  for (const key of ['askClosed', 'askGone', 'askKept']) {
    ids[key] = crypto.randomUUID();
    await q('select app.inquiry_add($1, $2, null, $3, null, 350, null, null, null)', [ids[key], '假名洽詢人', 'ask@example.test']);
  }
  // 已經清過個資的活動還留著的列：還原時不能被「清過就不收」的觸發擋下
  await q(`insert into public.control_records (event_id, org_id, device, seq, id, kind, epoch, at, since, prev, hash, hash_ok, linked, data, result)
    values ($1, $2, 'c-' || repeat('a', 40), 1, gen_random_uuid(), 'draw', 0, now(), 0, repeat('0', 64), repeat('b', 64), true, true, '{"winners":[]}', 'applied')`, [ids.g, orgId]);
  await q("select app.purge_event($1, 'event_data', null)", [ids.g]);
  await q("select app.purge_winners($1, 'winners', null)", [ids.g]);
}

const count = async (q: Query, table: string, event: string) => (await q<{ n: number }>(`select count(*)::int as n from public.${table} where event_id = $1`, [event]))[0]!.n;

async function backupOf(source: string): Promise<Made> {
  const { file } = await on(source, (query) => backup({ query, environment: 'local', source: sourceId(conn(source)), dir: join(dir, source), recipients }));
  return { file, ...await readBackup(file, keyFile) };
}
const restoreTo = (target: string, made: Made, list: unknown = null) =>
  on(target, (query) => restore({ io: realIo, conn: conn(target), query, file: made.file, keyFile, header: made.header, digests: made.digests, files, list }));
const listOf = async (source: string, header: unknown): Promise<List> =>
  parseDeletions(JSON.stringify(await on(source, (query) => exportDeletions(query, { environment: 'local', source: sourceId(conn(source)) }))), header);

describe('備份與還原演練', () => {
  it('備份、還原、比對、補刪、權限檢查、讀取', async () => {
    const source = await copy(SEED);
    const target = await copy(BLANK);
    const made = await backupOf(source);
    expect(statSync(made.file).mode & 0o777).toBe(0o600);
    const raw = readFileSync(made.file);
    expect(raw.subarray(0, 21).toString()).toBe('age-encryption.org/v1');
    expect(raw.includes('演練公司')).toBe(false);
    expect(made.header.migrations).toEqual(files.map((f) => f.version));
    expect(made.digests['auth.users']!.rows).toBe(2);

    // 備份之後又發生的事：提早刪除、整場刪除、付款開通、改日期
    const link = crypto.randomUUID();
    await on(source, async (query) => {
      // 平台取消了 j 的訂單，主辦才整場刪掉
      const [order] = await query<{ id: string }>("update public.orders set status = 'cancelled', cancelled_at = now() where event_id = $1 returning id", [ids.j]);
      await query("insert into public.platform_audit (actor_user_id, action, org_id, target) values ($1, 'order.cancel', $2, $3)", [owner, orgId, order!.id]);
      await query("select app.trial_delete($1, 'host_delete', null)", [ids.j]);
      await query("insert into public.audit_log (org_id, event_id, action, detail) values ($1, $2, 'station.link_revoke', jsonb_build_object('link', $3::text))", [orgId, ids.a, link]);
      await query("select app.purge_event($1, 'host_purge', null)", [ids.c]);
      await query("select app.purge_winners($1, 'host_purge', null)", [ids.c]);
      await query("select app.trial_delete($1, 'host_delete', null)", [ids.d]);
      await query('update public.events set activated_at = now() where id = $1', [ids.e]);
      await query('update public.events set event_date = current_date + 60 where id = $1', [ids.h]);
      // 照畫面的做法刪：操作紀錄由資料庫函式自己寫
      await query("select set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [owner, orgId]);
      await query('select app.intro_delete($1, $2)', [ids.a, ids.introGone]);
      await query('select app.stage_image_delete($1, $2)', [ids.a, ids.imageGone]);
      await query("select app.inquiry_wipe($1, 'closed'), app.inquiry_wipe($2, 'deleted')", [ids.askClosed, ids.askGone]);
      await query("insert into public.audit_log (org_id, action, detail) values ($1, 'member.remove', jsonb_build_object('user_id', $2::text))", [orgId, banned]);
    });
    const list = await listOf(source, made.header);
    expect(JSON.stringify(list)).not.toMatch(/假名|王|example\.test|演練|活動/);

    const r = await restoreTo(target, made, list);
    expect(r.digests).toEqual(made.digests);
    expect(r.links).toBeGreaterThan(50);
    expect(r.checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
    expect(r.replayed).toEqual({ whole: 2, personal: 1, winners: 1, items: 2, inquiries: 2 });
    // e 清單匯出前就付款；f、i 匯出時沒付款，但之後可能付了：都保留，名單也留著。h 改過日期：到期刪除跳過。
    // b 已開通、日期沒變、真的過了 91 天：照樣刪
    expect(r.retention).toMatchObject({ trials: 0, events: 1 });
    expect(r.detail).toMatchObject({ trials: [ids.e, ids.f, ids.i].sort(), expired: [ids.f, ids.i].sort(), reactivate: [ids.e], moved: [ids.h], undated: [] });
    // 已經到期、沒有付款的：原本的資料庫可能早就刪掉了，要提醒人在開放之前刪，不是放著等 30 天
    expect(r.todo.join('\n')).toMatch(/2 場試用已經到期.*開放使用之前就要整場刪掉/);
    expect(r.detail.review.map((x: { action: string; detail: object }) => [x.action, x.detail])).toEqual([['station.link_revoke', { link }], ['member.remove', { user_id: banned }]]);
    expect(r.todo.join('\n')).not.toMatch(/[0-9a-f]{8}-/);

    await on(target, async (q) => {
      // 沒刪的完整回來，連奇怪的字元、null 與「null」這個字都一樣
      expect(await count(q, 'attendees', ids.a!)).toBe(120);
      expect(await q('select name, table_label from public.attendees where event_id = $1 and short_id <= 2 order by short_id', [ids.a])).toEqual([{ name: TRICKY, table_label: null }, { name: '假名2', table_label: 'null' }]);
      expect((await q<{ n: number }>('select length(bytes) as n from public.event_assets where event_id = $1', [ids.a]))[0]!.n).toBe(300_000);
      // 備份之後刪掉的出場頁（姓名、照片）與全螢幕圖片沒有活過來，沒刪的還在
      expect((await q<{ id: string }>('select id from public.intros union all select id from public.stage_images')).map((x) => x.id).sort()).toEqual([ids.introKept, ids.imageKept].sort());
      expect(await q("select total, status from public.orders where event_id = $1", [ids.a])).toEqual([{ total: 100, status: 'paid' }]);
      // 到期的、備份後刪的，都沒有活過來；付過款的、改過日期的還在，建立時間沒有被改掉
      for (const key of ['b', 'c', 'g']) expect(await count(q, 'attendees', ids[key]!), key).toBe(0);
      for (const key of ['e', 'f', 'i']) expect(await count(q, 'attendees', ids[key]!), key).toBe(10);
      expect(await count(q, 'attendees', ids.h!)).toBe(120);
      expect(await q("select created_at < now() - interval '30 days' as old, trial_hold_until > now() + interval '29 days' and purge_hold_until > now() + interval '29 days' as held from public.events where id = $1", [ids.e])).toEqual([{ old: true, held: true }]);
      expect((await q<{ id: string }>('select id from public.events')).map((e) => e.id).sort()).toEqual([ids.a, ids.b, ids.c, ids.e, ids.f, ids.g, ids.h, ids.i].sort());
      // 清過的得獎者姓名仍是清掉的；沒清的還在
      const names = async (key: string) => (await q<{ name: string | null; employee_no: string | null; department: string | null }>('select name, employee_no, department from public.winners where event_id = $1', [ids[key]]))[0];
      for (const key of ['c', 'g']) expect(await names(key), key).toEqual({ name: null, employee_no: null, department: null });
      expect((await names('a'))!.name).toBe('假名得獎者');
      // 自動編號接著編，不會撞到舊的
      const [log] = await q<{ ok: boolean }>("insert into public.audit_log (org_id, action) values ($1, 'drill') returning id = (select max(id) + 1 from public.audit_log) as ok", [orgId]);
      expect(log!.ok).toBe(true);
      // 登入帳號：同一個人；密碼與各種憑證都清掉；停用的還是停用
      expect(await q("select id, encrypted_password as p, confirmation_token as c, recovery_token as r, email_change as e, email_change_token_new as n, recovery_sent_at as s, banned_until > now() as off from auth.users order by email desc"))
        .toEqual([owner, banned].map((id) => ({ id, p: '', c: '', r: '', e: '', n: '', s: null, off: id === banned ? true : null })));
      expect(await q('select 1 from auth.identities')).toHaveLength(2);
      // 抽獎與操作紀錄不能改、不能刪：連管理者直接下指令都被觸發擋下
      for (const sql of ["update public.draws set rng = 'x'", 'delete from public.draws', 'update public.winners set position = 9', "update public.winners set name = '別人'", 'delete from public.winners', "update public.draw_actions set action = 'cancel'", 'delete from public.draw_actions']) {
        await expect(q(sql), sql).rejects.toThrow(/fafa:append_only/);
      }
    });

    // 用應用程式角色讀：主辦看得到自己的名單，別人看不到；活動代碼查得到
    const read = (user: string) => on(target, async (q) => {
      await q("select set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [user, orgId]);
      return [await count(q, 'attendees', ids.a!), (await q('select name from app.event_by_code($1)', [`d${tag}a`])).length];
    }, APP);
    expect(await read(owner)).toEqual([120, 1]);
    expect(await read(banned)).toEqual([0, 1]);
    await on(target, async (q) => {
      await q("select set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [owner, orgId]);
      for (const t of ['draws', 'draw_actions', 'winners', 'audit_log']) {
        await expect(q(`update public.${t} set org_id = org_id`), t).rejects.toThrow(/permission denied|fafa:append_only/);
        await expect(q(`delete from public.${t}`), t).rejects.toThrow(/permission denied|fafa:append_only/);
      }
      // 還原狀態應用程式看不到，也改不了
      await expect(q('select * from fafa_restore.state')).rejects.toThrow(/permission denied/);
    }, APP);

    // 還原好的資料庫是「等人確認」；不能再還原一次，內容不變
    expect(await on(target, restoreState)).toMatchObject({ status: 'review', todo: r.todo });
    await expect(restoreTo(target, made, list)).rejects.toThrow(/等人確認/);
    expect(await on(target, (q) => count(q, 'attendees', ids.a!))).toBe(120);
    // 手冊寫的補刪指令：保留中的也刪得掉
    await on(target, async (q) => {
      await q("select app.trial_delete($1, 'trial', null)", [ids.f]);
      expect(await q('select 1 from public.events where id = $1', [ids.f])).toEqual([]);
      expect(await count(q, 'attendees', ids.f!)).toBe(0);
    });
    // 狀態一步一步來，每一步都只能從正確的上一步走：不能再「還原完成」一次，確認只能一次
    await expect(on(target, (q) => finishRestore(q, [], {}))).rejects.toThrow(/途中被改過/);
    await on(target, confirmRestore);
    await expect(on(target, confirmRestore)).rejects.toThrow(/沒有確認成功/);
    // 兩個人同時搶第一次部署：只有一個拿得到
    const claims = await Promise.allSettled([1, 2, 3].map(() => on(target, (q) => claimDeploy(q, 'c'.repeat(40)) as Promise<string>)));
    const won = claims.flatMap((c) => (c.status === 'fulfilled' ? [c.value] : []));
    expect(won).toHaveLength(1);
    // 接手之後，原本那一個就不能再往下做；兩個人同時接手也只有一個成功
    const taken = await Promise.allSettled([1, 2].map(() => on(target, (q) => claimDeploy(q, 'd'.repeat(40), won[0]) as Promise<string>)));
    const next = taken.flatMap((c) => (c.status === 'fulfilled' ? [c.value] : []));
    expect(next).toHaveLength(1);
    await expect(on(target, (q) => holdsClaim(q, won[0]))).rejects.toThrow(/被別人接手/);
    await expect(on(target, (q) => finishDeploy(q, won[0]))).rejects.toThrow(/被別人接手/);
    await on(target, (q) => holdsClaim(q, next[0]));
    await on(target, (q) => finishDeploy(q, next[0]));
    expect(await on(target, restoreState)).toMatchObject({ status: 'deployed', claim_commit: 'd'.repeat(40) });
  }, 120_000);

  it('沒有刪除清單：沒開通的、已經到期的都先保留 30 天並列出來，名單一筆都沒少', async () => {
    const source = await copy(SEED);
    const target = await copy(BLANK);
    const r = await restoreTo(target, await backupOf(source));
    expect(r.retention).toMatchObject({ trials: 0, events: 0, winners: 0 });
    expect(r.detail).toMatchObject({ trials: [ids.d, ids.e, ids.f, ids.i, ids.j].sort(), expired: [ids.e, ids.f, ids.i].sort(), undated: [ids.b, ids.h].sort(), moved: [] });
    expect(r.todo[0]).toContain('沒有刪除清單');
    expect(r.todo.join('\n')).toMatch(/刪掉的出場頁與全螢幕圖片.*回來/);
    expect(r.todo.join('\n')).toMatch(/2 場活動已經到期、或 30 天內會到期/);
    await on(target, async (q) => {
      for (const [key, n] of [['b', 120], ['h', 120], ['e', 10], ['i', 10], ['g', 0]] as const) expect(await count(q, 'attendees', ids[key]!), key).toBe(n);
      expect(await restoreState(q)).toMatchObject({ status: 'review' });
      // 保留有期限：過了就照一般規則刪
      const [{ v }] = await q<{ v: { trials: number; events: number } }>("select app.retention_run(now() + interval '31 days') as v") as [{ v: { trials: number; events: number } }];
      expect(v).toMatchObject({ trials: 4, events: 2 });
    });
  }, 60_000);

  it('清單要整場刪掉已經開通、付款、或回報匯款沒被取消的活動：整筆取消', async () => {
    const source = await copy(SEED);
    const made = await backupOf(source);
    const list = await listOf(source, made.header);
    const drop = (key: string) => ({ ...list, events: list.events.filter((e) => e.id !== ids[key]), deletions: [...list.deletions, { id: '999', event_id: ids[key], kind: 'trial', at: '' }] });
    for (const key of ['a', 'b', 'j']) {
      const target = await copy(BLANK);
      await expect(restoreTo(target, made, drop(key)), key).rejects.toThrow(/已經開通或付款的活動，系統不會這樣刪/);
      expect(await on(target, tablesWithData)).toEqual([]);
    }
  }, 90_000);

  it.each<[string, (q: Query) => Promise<unknown>, RegExp]>([
    ['名單找不到所屬的活動', (q) => q('delete from public.events where id = $1', [ids.a]), /找不到它所屬的那一筆：.*public\.attendees/],
    ['登入身分找不到帳號', (q) => q('delete from auth.users where id = $1', [owner]), /找不到它所屬的那一筆：.*auth\.identities/],
    ['抽獎紀錄的保護被關掉', (q) => q('alter table public.draws disable trigger draws_append_only'), /結構和備份當時不同：觸發 public\.draws/],
    ['線上手動多授權了一個欄位', (q) => q('grant select (name) on public.attendees to authenticated'), /結構和備份當時不同：授權 public\.attendees/],
  ])('來源有問題（%s）：整筆取消，自動編號沒變，資料庫標成不可用', async (_name, damage, message) => {
    const source = await copy(SEED);
    const target = await copy(BLANK);
    await on(source, async (q) => { await q("set session_replication_role = 'replica'"); await damage(q); });
    const made = await backupOf(source);
    await expect(restoreTo(target, made)).rejects.toThrow(message);
    await on(target, async (q) => {
      expect(await tablesWithData(q)).toEqual([]);
      const next = (await sequences(q)) as { name: string; next: string }[];
      expect(next.length).toBeGreaterThan(5);
      expect(next.filter((s) => s.next !== '1')).toEqual([]);
      expect(await restoreState(q)).toMatchObject({ status: 'failed' });
    });
    await expect(restoreTo(target, made)).rejects.toThrow(/不能使用/);
  }, 60_000);

  it('刪除清單少了備份裡就有的刪除紀錄或活動：整筆取消', async () => {
    const source = await copy(SEED);
    const made = await backupOf(source);
    const list = await listOf(source, made.header);
    expect(list.deletions.length).toBeGreaterThan(0);
    await expect(restoreTo(await copy(BLANK), made, { ...list, deletions: list.deletions.slice(1) })).rejects.toThrow(/對不起來（1 筆刪除紀錄、0 場活動/);
    await expect(restoreTo(await copy(BLANK), made, { ...list, events: list.events.slice(1) })).rejects.toThrow(/對不起來（0 筆刪除紀錄、1 場活動/);
  }, 60_000);

  it('多把公鑰：任何一把私鑰都解得開；別的私鑰、被改過、被截斷都讀不出來', async () => {
    const source = await copy(SEED);
    const key = (name: string) => { const f = join(dir, name); execFileSync('age-keygen', ['-o', f], { stdio: 'ignore' }); chmodSync(f, 0o600); return f; };
    const [second, other] = [key('second.txt'), key('other.txt')];
    const both = [...recipients, execFileSync('age-keygen', ['-y', second], { encoding: 'utf8' }).trim()];
    const { file } = await on(source, (query) => backup({ query, environment: 'local', source: 'x', dir: join(dir, 'both'), recipients: both }));
    for (const k of [keyFile, second]) expect((await readBackup(file, k)).header.environment).toBe('local');
    await expect(readBackup(file, other)).rejects.toThrow(/age 失敗/);
    const raw = readFileSync(file);
    const broken = Buffer.from(raw);
    broken[raw.length - 40]! ^= 1;
    writeFileSync(join(dir, 'broken'), broken);
    await expect(readBackup(join(dir, 'broken'), keyFile)).rejects.toThrow(/age 失敗|解不開/);
    writeFileSync(join(dir, 'cut'), raw.subarray(0, raw.length - 200));
    await expect(readBackup(join(dir, 'cut'), keyFile)).rejects.toThrow(/age 失敗|解不開/);
  }, 60_000);
});

describe('和真的本機 Supabase 對照', () => {
  const main = <T>(fn: (q: Query) => Promise<T>) => asAdmin((c) => fn(async <R>(text: string, values?: unknown[]) => (await c.query(text, values)).rows as R[]));

  it('權限檢查全過；只增不改的表都在檢查清單裡；登入帳號的欄位都決定過怎麼處理', async () => {
    expect(((await main(databaseChecks)) as { ok: boolean }[]).filter((c) => !c.ok)).toEqual([]);
    const guarded = await main((q) => q<{ t: string }>("select c.relname as t from pg_trigger t join pg_class c on c.oid = t.tgrelid where t.tgname like '%append_only' order by 1"));
    expect(guarded.map((r) => r.t)).toEqual([...APPEND_ONLY].sort());
    const tables = (await main(describeTables)) as { name: string; unknown?: string[] }[];
    expect(tables.filter((t) => t.name.startsWith('auth.')).map((t) => t.unknown)).toEqual(Object.keys(AUTH).map(() => []));
  });

  it('全新的資料庫：migration 自己寫內容的表只有登記過的那幾張', async () => {
    await on(await copy(BLANK), async (q) => expect(await tablesWithData(q)).toEqual([]));
    const empty = await copy(BLANK);
    pushMigrations(realIo, conn(empty), files, { dryRun: false });
    await on(empty, async (q) => {
      expect(await tablesWithData(q)).toEqual([]);
      for (const t of SEEDED) expect(await q(`select 1 from ${t} limit 1`), t).toHaveLength(1);
    });
  }, 60_000);

  it('照還原的寫法寫回去的帳號，真的能用 Email 驗證碼登入成同一個人；舊密碼不能用；停用的登入不了', async () => {
    const mailpit = (JSON.parse(execFileSync('supabase', ['status', '-o', 'json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })) as { MAILPIT_URL: string }).MAILPIT_URL;
    const auth = (path: string, body: object) => fetch(`${local.apiUrl}/auth/v1/${path}`, { method: 'POST', headers: { apikey: local.publishableKey, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    /** 把帳號換成「備份再還原」之後的樣子：讀出來、刪掉、用還原的寫法放回去 */
    const throughBackup = (id: string) => main(async (q) => {
      await q('begin');
      await fixedFormat(q);
      const tables = (await describeTables(q) as { name: string }[]).filter((t) => t.name.startsWith('auth.'));
      const rows = new Map<string, string[]>();
      for (const t of tables) rows.set(t.name, (await q<{ v: string }>(`${rowSelect(t)} where ${t.name === 'auth.users' ? 'id' : 'user_id'} = $1`, [id])).map((r) => r.v));
      await q('delete from auth.users where id = $1', [id]);
      await q("set local session_replication_role = 'replica'");
      for (const t of tables) await insertRows(q, t, rows.get(t.name));
      await q('commit');
    });
    const code = async (email: string) => {
      for (let i = 0; i < 60; i += 1) {
        const list = (await (await fetch(`${mailpit}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}&limit=1`)).json()) as { messages: { ID: string }[] };
        if (list.messages[0]) {
          const mail = (await (await fetch(`${mailpit}/api/v1/message/${list.messages[0].ID}`)).json()) as { Text: string; HTML: string };
          return /\b(\d{6})\b/.exec(mail.Text || mail.HTML)![1]!;
        }
        await new Promise((r) => { setTimeout(r, 250); });
      }
      throw new Error('收不到驗證信');
    };

    // 停用的帳號：備份之前就停用，還原之後要不到登入
    const off = await createUser('restored');
    await main((q) => q("update auth.users set banned_until = '2099-01-01' where id = $1", [off.id]));
    await throughBackup(off.id);
    const asked = await auth('otp', { email: off.email, create_user: false });
    const refused = asked.ok ? await auth('verify', { type: 'email', email: off.email, token: await code(off.email) }) : asked;
    expect(refused.ok, '停用的帳號登入了').toBe(false);
    expect(await refused.text()).toContain('user_banned');

    // 有舊密碼的帳號：備份之前密碼能用，還原之後不能用，要用驗證碼
    const password = crypto.randomUUID();
    const admin = { apikey: local.secretKey, authorization: `Bearer ${local.secretKey}`, 'content-type': 'application/json' };
    const email = `restored-${crypto.randomUUID().slice(0, 12)}@example.test`;
    const { id } = (await (await fetch(`${local.apiUrl}/auth/v1/admin/users`, { method: 'POST', headers: admin, body: JSON.stringify({ email, password, email_confirm: true }) })).json()) as { id: string };
    expect((await auth('token?grant_type=password', { email, password })).status).toBe(200);
    await throughBackup(id);
    for (const old of [password, '']) expect((await auth('token?grant_type=password', { email, password: old })).ok, '舊密碼還能用').toBe(false);
    const sent = await auth('otp', { email, create_user: false });
    expect(sent.status, await sent.text()).toBe(200);
    const res = await auth('verify', { type: 'email', email, token: await code(email) });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { user: { id: string } }).user.id).toBe(id);
  }, 60_000);
});
