// 資料庫備份檔：匯出、加密、驗證（還原在 scripts/ops/restore.mjs）。
//
// 內容：public 的每張表，加上登入帳號（auth.users、auth.identities）。
// 不含：登入中的工作階段（還原後大家要重新登入）；資料表結構與 app 函式——它們只有一份正本，就是 repo 的 migration，
// 備份記下套用到哪些版本與結構的雜湊，還原時先用 migration 建好結構，再比對雜湊。
// 檔案：每行一筆 JSON → gzip → age 加密。每個欄位都存成資料庫自己輸出的文字，還原時轉回原本的型別，不會走樣。
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, createReadStream } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { appliedMigrations } from './database.mjs';
import { ROOT } from './io.mjs';

export const FORMAT = 'fafa-backup-1';
/** 登入帳號：只留能用同一個 Email 登入回同一個使用者所需要的兩張表 */
const AUTH_TABLES = ['auth.users', 'auth.identities'];
const NAME = /^fafa-(staging|production|local)-(\d{8}T\d{6}Z)\.jsonl\.gz\.age$/;
const ident = (s) => `"${s.replaceAll('"', '""')}"`;
const qualified = (table) => table.split('.').map(ident).join('.');

/** 讀寫兩邊用同一組輸出格式：文字表示才會完全一樣。只在目前這筆交易有效。 */
export async function fixedFormat(query) {
  await query(`select set_config('timezone', 'UTC', true), set_config('datestyle', 'ISO, MDY', true), set_config('intervalstyle', 'postgres', true),
    set_config('extra_float_digits', '1', true), set_config('bytea_output', 'hex', true), set_config('search_path', 'pg_catalog', true),
    set_config('statement_timeout', '0', true), set_config('idle_in_transaction_session_timeout', '0', true)`);
}

/** 每張要備份的表：欄位（不含由資料庫自動算出來的欄位）、型別、主鍵。 */
export async function describeTables(query, tables = null) {
  const rows = await query(`
    select n.nspname || '.' || c.relname as name,
      (select json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod)) order by a.attnum)
         from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = '') as columns,
      (select json_agg(a.attname order by k.n) from pg_index i, unnest(i.indkey) with ordinality as k(att, n)
         join pg_attribute a on a.attnum = k.att where i.indrelid = c.oid and i.indisprimary and a.attrelid = c.oid) as key
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind = 'r' and (n.nspname = 'public' or n.nspname || '.' || c.relname = any($1::text[]))
    order by (n.nspname = 'public'), c.relname`, [AUTH_TABLES]);
  return tables === null ? rows : rows.filter((r) => tables.includes(r.name));
}

const sortKey = (t) => (t.key ?? t.columns.map((c) => c.name)).map((k) => `${ident(k)}::text collate "C"`).join(', ');

/** 逐批讀一張表，每列是一行 JSON 文字；批次大小跟著資料量調整（圖片大、作答小）。 */
export async function* tableRows(query, t) {
  await query(`declare fafa_rows no scroll cursor for
    select to_json(array[${t.columns.map((c) => `${ident(c.name)}::text`).join(', ')}]::text[])::text as v from ${qualified(t.name)} order by ${sortKey(t)}`);
  let size = 50;
  try {
    for (;;) {
      const rows = await query(`fetch ${size} from fafa_rows`);
      if (!rows.length) return;
      yield rows.map((r) => r.v);
      const bytes = rows.reduce((n, r) => n + r.v.length, 0);
      if (bytes < 1_000_000) size = Math.min(size * 2, 5000);
      else if (bytes > 8_000_000) size = Math.max(Math.ceil(size / 4), 1);
    }
  } finally {
    await query('close fafa_rows').catch(() => undefined);
  }
}

const tally = () => { const h = createHash('sha256'); let rows = 0; return { add(line) { h.update(line); h.update('\n'); rows += 1; }, done: () => ({ rows, sha256: h.digest('hex') }) }; };

/** 一張表現在的筆數與雜湊（用備份裡記的欄位與排序，才比得起來） */
export async function tableDigest(query, t) {
  const sum = tally();
  for await (const batch of tableRows(query, t)) for (const line of batch) sum.add(line);
  return sum.done();
}

/** public 的自動編號現在到哪裡：還原後要接著編，不能從頭來撞到舊的編號 */
export async function sequences(query) {
  const names = await query("select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'S' order by 1");
  const out = [];
  for (const { name } of names) {
    const [s] = await query(`select last_value::text as last, is_called as called from public.${ident(name)}`);
    out.push({ name, last: s.last, called: s.called });
  }
  return out;
}

/**
 * public 與 app 的結構雜湊：欄位、限制、索引、函式、觸發、資料列權限、授權。
 * 兩邊相同，代表結構就是 migration 建出來的那一份，沒有人在線上手動改過。分類各自算，不同時說得出是哪一類。
 */
export async function structure(query) {
  const [{ v }] = await query(`
    with ns as (select oid, nspname from pg_namespace where nspname in ('public', 'app')),
    ext as (select objid from pg_depend where deptype = 'e'),
    rel as (select c.oid, ns.nspname || '.' || c.relname as name, c.relkind, c.relrowsecurity, c.relforcerowsecurity, c.relacl from pg_class c join ns on ns.oid = c.relnamespace where c.oid not in (select objid from ext)),
    fn as (select p.oid, ns.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as name, p.proacl, p.proowner
             from pg_proc p join ns on ns.oid = p.pronamespace where p.prokind in ('f', 'p') and p.oid not in (select objid from ext)),
    who as (select oid, rolname from pg_roles where rolname in ('anon', 'authenticated', 'fafa_app') union all select 0, 'public'),
    item as (
      select '欄位' as kind, concat_ws('|', r.name, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attgenerated, a.attidentity, pg_get_expr(d.adbin, d.adrelid)) as def
        from rel r join pg_attribute a on a.attrelid = r.oid and a.attnum > 0 and not a.attisdropped left join pg_attrdef d on d.adrelid = r.oid and d.adnum = a.attnum
        where r.relkind in ('r', 'p', 'v', 'm')
      union all select '限制', concat_ws('|', r.name, k.conname, pg_get_constraintdef(k.oid)) from pg_constraint k join rel r on r.oid = k.conrelid
      union all select '索引', pg_get_indexdef(i.indexrelid) from pg_index i join rel r on r.oid = i.indrelid
      union all select '函式', pg_get_functiondef(fn.oid) from fn
      union all select '觸發', concat_ws('|', pg_get_triggerdef(t.oid), t.tgenabled) from pg_trigger t join rel r on r.oid = t.tgrelid where not t.tgisinternal
      union all select '資料列權限', concat_ws('|', r.name, r.relrowsecurity, r.relforcerowsecurity) from rel r where r.relkind in ('r', 'p')
      union all select '資料列權限', concat_ws('|', r.name, p.polname, p.polcmd, p.polpermissive, coalesce(pg_get_expr(p.polqual, p.polrelid), '-'), coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '-'),
               (select string_agg(w.rolname, ',' order by w.rolname) from who w where w.oid = any(p.polroles))) from pg_policy p join rel r on r.oid = p.polrelid
      union all select '授權', concat_ws('|', r.name, w.rolname, g.privilege_type) from rel r, aclexplode(r.relacl) g join who w on w.oid = g.grantee where r.relkind <> 'S'
      union all select '授權', concat_ws('|', r.name, a.attname, w.rolname, g.privilege_type)
        from rel r join pg_attribute a on a.attrelid = r.oid, aclexplode(a.attacl) g join who w on w.oid = g.grantee
      union all select '授權', concat_ws('|', fn.name, w.rolname, g.privilege_type) from fn, aclexplode(coalesce(fn.proacl, acldefault('f', fn.proowner))) g join who w on w.oid = g.grantee
    )
    select json_object_agg(kind, h) as v from (select kind, encode(sha256(convert_to(string_agg(def, E'\\n' order by def collate "C"), 'UTF8')), 'hex') as h from item group by kind) x`);
  return v;
}

// ---------------------------------------------------------------- 加密

const AGE_HELP = '找不到 age（加密工具）。Mac 執行 `brew install age`，Ubuntu 執行 `sudo apt-get install age`，裝好再跑一次。';

/** 金鑰檔要存在、只有自己讀得到、是 age 的私鑰檔。金鑰內容不進程式的輸出與指令列。 */
export function assertKeyFile(path) {
  let st;
  try { st = statSync(path); } catch { throw new Error('找不到備份的金鑰檔。第一次使用請照 docs/runbook/production.md 產生。'); }
  if (!st.isFile()) throw new Error('備份的金鑰位置不是檔案。');
  if (st.mode & 0o077) throw new Error('備份的金鑰檔別人也讀得到，停止。請先改成只有自己能讀（chmod 600）。');
}

/** 跑 age：從 input 串流讀、寫進 output（檔案代號），或回傳輸出串流。 */
function age(args, stdio) {
  const child = spawn('age', args, { stdio: [...stdio, 'pipe'] });
  // 錯誤訊息只留在記憶體，不印：裡面可能有檔案位置
  child.stderr.resume();
  const done = new Promise((ok, no) => {
    child.on('error', (e) => no(new Error(e.code === 'ENOENT' ? AGE_HELP : `age 跑不起來（${e.code}）。`)));
    child.on('close', (code) => (code === 0 ? ok() : no(new Error('age 失敗：金鑰不對，或檔案壞掉。'))));
  });
  done.catch(() => undefined); // 呼叫的人之後才會等它；先接住，免得變成沒人處理的錯誤
  return { child, done };
}

/** 逐行讀備份檔（解密、解壓縮）。金鑰不對、檔案被改過或不完整，都會丟錯。 */
export async function* backupLines(file, keyFile) {
  assertKeyFile(keyFile);
  const { child, done } = age(['-d', '-i', keyFile], ['pipe', 'pipe']);
  const feed = pipeline(createReadStream(file), child.stdin).catch(() => undefined); // age 提早結束時由 done 說明原因
  const plain = createGunzip();
  const flow = pipeline(child.stdout, plain).catch((e) => e);
  try {
    let rest = [];
    for await (const chunk of plain) {
      let from = 0;
      for (let at = chunk.indexOf(10); at !== -1; at = chunk.indexOf(10, from)) {
        rest.push(chunk.subarray(from, at));
        yield Buffer.concat(rest).toString('utf8');
        rest = [];
        from = at + 1;
      }
      if (from < chunk.length) rest.push(chunk.subarray(from));
    }
    if (rest.length) throw new Error('備份檔不完整。');
  } catch (e) {
    child.kill();
    await done; // 解密失敗的原因比解壓縮失敗清楚
    throw e.message === '備份檔不完整。' ? e : new Error('備份檔解不開或不完整。');
  } finally {
    child.kill();
    await Promise.all([feed, flow]);
  }
  await done;
}

/**
 * 讀一份備份：header 是開頭的說明；onRows(table, lines) 依序收到每張表的資料。
 * 讀到最後會核對每張表的筆數與雜湊；不符或沒有結尾就丟錯。
 */
export async function readBackup(file, keyFile, onRows = async () => {}, onHeader = async () => {}) {
  let header = null; let table = null; let sum = null; let end = null; let batch = []; let bytes = 0;
  const seen = {};
  const flush = async () => { if (batch.length) await onRows(table, batch); batch = []; bytes = 0; };
  const close = async () => { await flush(); if (table) seen[table.name] = sum.done(); table = null; };
  for await (const line of backupLines(file, keyFile)) {
    if (header === null) {
      try { header = JSON.parse(line); } catch { throw new Error('這不是本系統的備份檔。'); }
      if (header.format !== FORMAT) throw new Error('這不是本系統的備份檔，或版本不同。');
      await onHeader(header);
    } else if (end !== null) throw new Error('備份檔的結尾後面還有內容。');
    else if (line.startsWith('[')) {
      if (!table) throw new Error('備份檔的內容順序不對。');
      sum.add(line); batch.push(line); bytes += line.length;
      if (batch.length >= 1000 || bytes > 2_000_000) await flush();
    } else {
      await close();
      const mark = JSON.parse(line);
      if (mark.end) { end = mark.end; continue; }
      table = header.tables.find((t) => t.name === mark.table);
      if (!table || seen[table.name]) throw new Error('備份檔的內容順序不對。');
      sum = tally();
    }
  }
  if (!header || !end) throw new Error('備份檔不完整：沒有結尾。');
  const wrong = header.tables.filter((t) => seen[t.name]?.rows !== end[t.name]?.rows || seen[t.name]?.sha256 !== end[t.name]?.sha256 || !end[t.name]);
  if (wrong.length) throw new Error(`備份檔的筆數或雜湊不符：${wrong.map((t) => t.name).join('、')}。`);
  return { header, digests: end };
}

// ---------------------------------------------------------------- 備份

/** 備份只能放在 repo 以外：裡面有個資，不能有機會進版控。沒有這個資料夾就建一個只有自己能進的。 */
export function outputDir(path) {
  const dir = resolve(path.replace(/^~(?=\/)/, homedir()));
  // 資料夾還不存在時，往上找到存在的那一層，再換成真正的位置（避免用捷徑繞進 repo）
  let base = dir;
  while (!existsSync(base)) base = dirname(base);
  const real = join(realpathSync(base), relative(base, dir));
  const inside = relative(realpathSync(ROOT), real);
  if (inside === '' || (!inside.startsWith('..') && !inside.startsWith('/'))) throw new Error('備份不能放在專案資料夾裡：裡面有個資。請指定專案以外的資料夾。');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export const backupName = (environment, at) => `fafa-${environment}-${at.toISOString().replace(/[-:]|\.\d+/g, '')}.jsonl.gz.age`;

/** 超過要保留份數的舊備份（同一個環境、由舊到新）。只列出，不刪。 */
export function surplus(dir, environment, keep) {
  const mine = readdirSync(dir).filter((f) => NAME.exec(f)?.[1] === environment).sort();
  return mine.slice(0, Math.max(0, mine.length - keep));
}

/** 內容來源：整份備份讀同一個時間點的資料，備份期間的新寫入不會混進來。 */
async function* content(query, { environment, now }, result) {
  const tables = await describeTables(query);
  const missing = AUTH_TABLES.filter((n) => !tables.some((t) => t.name === n));
  if (missing.length || tables.length === AUTH_TABLES.length) throw new Error('這個資料庫不是本系統的資料庫，停止。');
  const [{ at }] = await query("select to_char(now() at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') as at");
  result.header = {
    format: FORMAT, environment, createdAt: at, savedAt: now.toISOString(),
    migrations: await appliedMigrations(query), structure: await structure(query), sequences: await sequences(query), tables,
  };
  yield `${JSON.stringify(result.header)}\n`;
  const end = {};
  for (const t of tables) {
    yield `${JSON.stringify({ table: t.name })}\n`;
    const sum = tally();
    for await (const batch of tableRows(query, t)) {
      for (const line of batch) sum.add(line);
      yield `${batch.join('\n')}\n`;
    }
    end[t.name] = sum.done();
  }
  result.digests = end;
  yield `${JSON.stringify({ end })}\n`;
}

/**
 * 備份一次：匯出、加密、寫檔（600），再整份解開核對一次。
 * query 是一條還沒開交易的連線。回傳 {file, summary}；沒驗過的檔案不會留下正式的檔名。
 */
export async function backup({ query, environment, dir, keyFile, now = new Date() }) {
  assertKeyFile(keyFile);
  const out = outputDir(dir);
  const file = join(out, backupName(environment, now));
  const partial = `${file}.partial`;
  const result = {};
  const fd = openSync(partial, 'wx', 0o600);
  try {
    await query('begin isolation level repeatable read, read only');
    await fixedFormat(query);
    const { child, done } = age(['-e', '-i', keyFile], ['pipe', fd]);
    const failed = await pipeline(Readable.from(content(query, { environment, now }, result)), createGzip(), child.stdin).then(() => null, (e) => e);
    if (failed) child.kill();
    // age 自己先失敗時（沒安裝、金鑰壞掉），管線的錯誤只是「寫不進去」：先說真正的原因
    if (failed && failed.code !== 'EPIPE' && failed.code !== 'ERR_STREAM_PREMATURE_CLOSE' && failed.code !== 'ERR_STREAM_DESTROYED') throw failed;
    await done;
    if (failed) throw failed;
    await query('commit');
    const back = await readBackup(partial, keyFile);
    if (JSON.stringify(back.digests) !== JSON.stringify(result.digests)) throw new Error('備份檔讀回來和資料庫不同。');
    const summary = {
      file: basename(file), environment, createdAt: result.header.createdAt, sha256: await fileHash(partial),
      migrations: result.header.migrations.length, tables: result.digests,
    };
    renameSync(partial, file);
    writeFileSync(`${file}.json`, `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 });
    return { file, summary };
  } catch (e) {
    await query('rollback').catch(() => undefined);
    // 這是自己剛建立、沒通過驗證的半成品，留著反而會被當成備份
    rmSync(partial, { force: true });
    throw e;
  } finally {
    closeSync(fd);
  }
}

export async function fileHash(path) {
  const h = createHash('sha256');
  const s = createReadStream(path);
  s.on('data', (d) => h.update(d));
  await once(s, 'end');
  return h.digest('hex');
}
