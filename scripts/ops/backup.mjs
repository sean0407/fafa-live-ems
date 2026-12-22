// 資料庫備份檔：匯出、加密、驗證（還原在 scripts/ops/restore.mjs）。
//
// 內容：public 的每張表，加上登入帳號（auth.users、auth.identities 裡下面列出的欄位）。
// 不含：登入中的工作階段、驗證碼與密碼（還原後大家要重新登入）；資料表結構與 app 函式——它們只有一份正本，就是 repo 的
// migration，備份記下套用到哪些版本與結構的雜湊，還原時先用 migration 建好結構，再比對雜湊。
// 檔案：每行一筆 JSON → gzip → age 加密。每個欄位都存成資料庫自己輸出的文字，還原時轉回原本的型別，不會走樣。
// 加密只需要公鑰（可以有好幾把）：做備份的電腦不放私鑰，電腦丟了，舊的備份也解不開。
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, createWriteStream, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { appliedMigrations } from './database.mjs';
import { expandPath, ROOT, writeNew } from './io.mjs';
import { assertSettled, restoreState } from './restore-state.mjs';

export const FORMAT = 'fafa-backup-2';
/** 備份最久留幾天：名單承諾在期限後刪除，留著舊備份等於沒有刪 */
export const MAX_AGE_DAYS = 30;
/**
 * 登入帳號的欄位，一個一個列出來決定：
 *   keep  留著：認得出是同一個人、同一個 Email，以及有沒有被停用
 *   blank 還原時清成空字串：密碼與各種驗證、重設、變更信箱的憑證。登入服務不接受 null，要給空字串
 *   drop  不備份：跟著上面那些憑證走的時間
 * Supabase 之後多出來、這裡沒有的欄位：備份時會提醒，本機測試會失敗，要先決定放哪一邊。
 */
export const AUTH = {
  'auth.users': {
    keep: ['instance_id', 'id', 'aud', 'role', 'email', 'email_confirmed_at', 'invited_at', 'last_sign_in_at', 'raw_app_meta_data', 'raw_user_meta_data',
      'is_super_admin', 'created_at', 'updated_at', 'phone', 'phone_confirmed_at', 'banned_until', 'is_sso_user', 'deleted_at', 'is_anonymous'],
    blank: ['encrypted_password', 'confirmation_token', 'recovery_token', 'email_change', 'email_change_token_new', 'email_change_token_current',
      'phone_change', 'phone_change_token', 'reauthentication_token'],
    drop: ['confirmation_sent_at', 'recovery_sent_at', 'email_change_sent_at', 'email_change_confirm_status', 'phone_change_sent_at', 'reauthentication_sent_at'],
  },
  'auth.identities': { keep: ['provider_id', 'user_id', 'identity_data', 'provider', 'last_sign_in_at', 'created_at', 'updated_at', 'id'], blank: [], drop: [] },
};
const NAME = /^fafa-(staging|production|local)-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z\.jsonl\.gz\.age$/;
export const ident = (s) => `"${s.replaceAll('"', '""')}"`;
export const qualified = (table) => table.split('.').map(ident).join('.');

/** 讀寫兩邊用同一組輸出格式：文字表示才會完全一樣。只在目前這筆交易有效。 */
export async function fixedFormat(query) {
  await query(`select set_config('timezone', 'UTC', true), set_config('datestyle', 'ISO, MDY', true), set_config('intervalstyle', 'postgres', true),
    set_config('extra_float_digits', '1', true), set_config('bytea_output', 'hex', true), set_config('search_path', 'pg_catalog', true),
    set_config('statement_timeout', '0', true), set_config('idle_in_transaction_session_timeout', '0', true)`);
}

/**
 * 每張要備份的表：欄位（不含由資料庫自動算出來的欄位）、型別、主鍵。
 * 登入帳號的表只留 AUTH 列的欄位；blank 是還原時要給空字串的，unknown 是沒決定過的。
 */
export async function describeTables(query) {
  const rows = await query(`
    select n.nspname || '.' || c.relname as name,
      (select json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod)) order by a.attnum)
         from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = '') as columns,
      (select json_agg(a.attname order by k.n) from pg_index i, unnest(i.indkey) with ordinality as k(att, n)
         join pg_attribute a on a.attnum = k.att where i.indrelid = c.oid and i.indisprimary and a.attrelid = c.oid) as key
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'p') and (n.nspname = 'public' or n.nspname || '.' || c.relname = any($1::text[]))
    order by (n.nspname = 'public'), c.relname`, [Object.keys(AUTH)]);
  return rows.map(({ name, columns, key }) => {
    const rule = Object.hasOwn(AUTH, name) ? AUTH[name] : null;
    if (!rule) return { name, columns, key };
    const pick = (names) => columns.filter((c) => names.includes(c.name));
    return { name, key, columns: pick(rule.keep), blank: pick(rule.blank), unknown: columns.map((c) => c.name).filter((c) => ![...rule.keep, ...rule.blank, ...rule.drop].includes(c)) };
  });
}

const sortKey = (t) => (t.key ?? t.columns.map((c) => c.name)).map((k) => `${ident(k)}::text collate "C"`).join(', ');

/** 一列資料的寫法：每個欄位都用資料庫自己輸出的文字，整列是一個 JSON 陣列。寫回去見 restore.mjs 的 insertRows */
export const rowSelect = (t) => `select to_json(array[${t.columns.map((c) => `${ident(c.name)}::text`).join(', ')}]::text[])::text as v from ${qualified(t.name)}`;

/** 逐批讀一張表，每列是一行 JSON 文字；批次大小跟著資料量調整（圖片大、作答小）。 */
export async function* tableRows(query, t) {
  await query(`declare fafa_rows no scroll cursor for ${rowSelect(t)} order by ${sortKey(t)}`);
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

/** public 的自動編號，下一個會是幾號：還原後要接著編，不能從頭來撞到舊的編號 */
export async function sequences(query) {
  const names = await query("select c.relname as name, s.seqincrement::text as step from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_sequence s on s.seqrelid = c.oid where n.nspname = 'public' order by 1");
  const out = [];
  for (const { name, step } of names) {
    const [s] = await query(`select (case when is_called then last_value + $1::bigint else last_value end)::text as next from public.${ident(name)}`, [step]);
    out.push({ name, next: s.next });
  }
  return out;
}

/**
 * public 與 app 的結構：欄位、限制、索引、函式、觸發（含有沒有啟用）、資料列權限、授權，每一個物件一個雜湊。
 * 兩邊相同，代表結構就是 migration 建出來的那一份，沒有人在線上手動改過；不同時說得出是哪一個。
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
      select '欄位' as kind, r.name as obj, concat_ws('|', a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attgenerated, a.attidentity, pg_get_expr(d.adbin, d.adrelid)) as def
        from rel r join pg_attribute a on a.attrelid = r.oid and a.attnum > 0 and not a.attisdropped left join pg_attrdef d on d.adrelid = r.oid and d.adnum = a.attnum
        where r.relkind in ('r', 'p', 'v', 'm')
      union all select '限制', r.name, concat_ws('|', k.conname, pg_get_constraintdef(k.oid), k.convalidated) from pg_constraint k join rel r on r.oid = k.conrelid
      union all select '索引', r.name, pg_get_indexdef(i.indexrelid) from pg_index i join rel r on r.oid = i.indrelid
      union all select '函式', fn.name, pg_get_functiondef(fn.oid) from fn
      union all select '觸發', r.name, concat_ws('|', pg_get_triggerdef(t.oid), t.tgenabled) from pg_trigger t join rel r on r.oid = t.tgrelid where not t.tgisinternal
      union all select '資料列權限', r.name, concat_ws('|', r.relrowsecurity, r.relforcerowsecurity) from rel r where r.relkind in ('r', 'p')
      union all select '資料列權限', r.name, concat_ws('|', p.polname, p.polcmd, p.polpermissive, coalesce(pg_get_expr(p.polqual, p.polrelid), '-'), coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '-'),
               (select string_agg(w.rolname, ',' order by w.rolname) from who w where w.oid = any(p.polroles))) from pg_policy p join rel r on r.oid = p.polrelid
      union all select '授權', r.name, concat_ws('|', w.rolname, g.privilege_type) from rel r, aclexplode(r.relacl) g join who w on w.oid = g.grantee where r.relkind <> 'S'
      union all select '授權', r.name, concat_ws('|', a.attname, w.rolname, g.privilege_type)
        from rel r join pg_attribute a on a.attrelid = r.oid, aclexplode(a.attacl) g join who w on w.oid = g.grantee
      union all select '授權', fn.name, concat_ws('|', w.rolname, g.privilege_type) from fn, aclexplode(coalesce(fn.proacl, acldefault('f', fn.proowner))) g join who w on w.oid = g.grantee
    )
    select json_object_agg(kind || ' ' || obj, h order by kind collate "C", obj collate "C") as v
      from (select kind, obj, encode(sha256(convert_to(string_agg(def, E'\\n' order by def collate "C"), 'UTF8')), 'hex') as h from item group by kind, obj) x`);
  return v;
}

// ---------------------------------------------------------------- 加密

const AGE_HELP = '找不到 age（加密工具）。Mac 執行 `brew install age`，Ubuntu 執行 `sudo apt-get install age`，裝好再跑一次。';

/** 金鑰檔要存在、只有自己讀得到、是 age 的私鑰檔。金鑰內容不進程式的輸出與指令列。 */
export function assertKeyFile(path) {
  let st;
  try { st = statSync(path); } catch { throw new Error('找不到備份的私鑰檔（--key）。'); }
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
      let mark;
      try { mark = JSON.parse(line); } catch { throw new Error('備份檔的內容讀不懂。'); }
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

const inside = (root, path) => { const r = relative(root, path); return r !== '..' && !r.startsWith(`..${sep}`) && !r.startsWith(sep); };

/** 備份只能放在 repo 以外：裡面有個資，不能有機會進版控。沒有這個資料夾就建一個只有自己能進的。 */
export function outputDir(path) {
  const dir = expandPath(path);
  const root = realpathSync(ROOT);
  const refuse = () => { throw new Error('備份不能放在專案資料夾裡：裡面有個資。請指定專案以外的資料夾。'); };
  // 資料夾還不存在時，往上找到存在的那一層，再換成真正的位置（避免用捷徑繞進 repo）
  let base = dir;
  while (!existsSync(base)) base = dirname(base);
  if (inside(root, join(realpathSync(base), relative(base, dir)))) refuse();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // 建好之後用真正的位置再看一次，後面也只用這個位置
  const real = realpathSync(dir);
  if (inside(root, real)) refuse();
  return real;
}

const stampOf = (at) => at.toISOString().replace(/[-:]|\.\d+/g, '');
export const backupName = (environment, at) => `fafa-${environment}-${stampOf(at)}.jsonl.gz.age`;

/** 該刪的舊備份（同一個環境、由舊到新）：超過要保留的份數，或放超過 30 天。只列出，不刪。 */
export function surplus(dir, environment, keep, now) {
  const mine = readdirSync(dir).map((name) => ({ name, m: NAME.exec(name) })).filter(({ m }) => m?.[1] === environment)
    .map(({ name, m }) => ({ name, days: Math.floor((now - Date.UTC(m[2], m[3] - 1, m[4], m[5], m[6], m[7])) / 86400_000) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return mine.map((f, i) => ({ ...f, why: [f.days >= MAX_AGE_DAYS && `放了 ${f.days} 天`, i < mine.length - keep && '超過份數'].filter(Boolean).join('、') })).filter((f) => f.why);
}

/** 內容來源：整份備份讀同一個時間點的資料，備份期間的新寫入不會混進來。 */
async function* content(query, { environment, source }, result) {
  const tables = await describeTables(query);
  const names = tables.map((t) => t.name);
  if (Object.keys(AUTH).some((n) => !names.includes(n)) || tables.length === Object.keys(AUTH).length) throw new Error('這個資料庫不是本系統的資料庫，停止。');
  assertSettled(await restoreState(query));
  const [{ at }] = await query("select to_char(now() at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') as at");
  result.unknown = tables.flatMap((t) => (t.unknown ?? []).map((c) => `${t.name}.${c}`));
  result.header = {
    format: FORMAT, environment, source, createdAt: at,
    migrations: await appliedMigrations(query), structure: await structure(query), sequences: await sequences(query),
    tables: tables.map(({ name, columns, key }) => ({ name, columns, key })),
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

/** 加密並寫進 fd，一邊算密文的雜湊。回傳 {sha256, bytes}。 */
async function encryptTo(fd, recipients, source) {
  const { child, done } = age(['-e', ...recipients.flatMap((r) => ['-r', r])], ['pipe', 'pipe']);
  const hash = createHash('sha256');
  let bytes = 0;
  const count = async function* (chunks) { for await (const c of chunks) { hash.update(c); bytes += c.length; yield c; } };
  const input = pipeline(source, createGzip(), child.stdin).then(() => null, (e) => { child.kill(); return e; });
  const output = pipeline(child.stdout, count, createWriteStream('', { fd, autoClose: false })).then(() => null, (e) => { child.kill(); return e; });
  const [failed, broke] = await Promise.all([input, output]);
  // age 自己先失敗時（沒安裝、收件者不對），管線的錯誤只是「寫不進去」：先說真正的原因
  const pipeOnly = (e) => ['EPIPE', 'ERR_STREAM_PREMATURE_CLOSE', 'ERR_STREAM_DESTROYED'].includes(e.code);
  for (const e of [failed, broke]) if (e && !pipeOnly(e)) throw e;
  await done;
  if (failed ?? broke) throw failed ?? broke;
  return { sha256: hash.digest('hex'), bytes };
}

/**
 * 備份一次：匯出、加密、寫檔（600），再從磁碟讀回來核對。query 是一條還沒開交易的連線。
 *
 * 這台電腦沒有私鑰，不能解開來比。改成核對兩段：匯出時算好各表的筆數與雜湊，封在檔案結尾一起加密；
 * age 每吐出一段密文就算雜湊，寫完、確定進了磁碟，再從磁碟讀回來比對。解開之後的核對由 db:verify 或還原時做（那裡有私鑰）。
 */
export async function backup({ query, environment, source, dir, recipients, now = new Date() }) {
  const out = outputDir(dir);
  const file = join(out, backupName(environment, now));
  const partial = `${file}.partial`;
  const result = {};
  const mine = []; // 這一次自己建立的檔案：失敗時只清這些
  const create = (path) => { const fd = openSync(path, 'wx', 0o600); mine.push(path); return fd; };
  // 先占住正式的檔名：同一秒的另一份備份會停在這裡，不會互相蓋掉
  closeSync(create(file));
  let fd = null;
  try {
    fd = create(partial);
    await query('begin isolation level repeatable read, read only');
    await fixedFormat(query);
    const sent = await encryptTo(fd, recipients, Readable.from(content(query, { environment, source }, result)));
    await query('commit');
    fsyncSync(fd);
    const saved = await fileHash(partial);
    if (saved.sha256 !== sent.sha256 || saved.bytes !== sent.bytes || !saved.head.startsWith('age-encryption.org/v1\n')) throw new Error('備份檔寫進磁碟後讀回來不一樣，這份不能用。');
    const summary = {
      file: basename(file), environment, createdAt: result.header.createdAt, ...sent, recipients: recipients.length,
      migrations: result.header.migrations.length, tables: result.digests,
    };
    writeNew(`${file}.json`, `${JSON.stringify(summary, null, 2)}\n`);
    mine.push(`${file}.json`);
    renameSync(partial, file);
    return { file, summary, unknown: result.unknown };
  } catch (e) {
    await query('rollback').catch(() => undefined);
    // 自己剛建立、沒通過核對的半成品，留著反而會被當成備份
    for (const path of mine) rmSync(path, { force: true });
    throw e;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

export async function fileHash(path) {
  const h = createHash('sha256');
  let bytes = 0; let head = '';
  for await (const d of createReadStream(path)) { if (!bytes) head = d.subarray(0, 32).toString('latin1'); h.update(d); bytes += d.length; }
  return { sha256: h.digest('hex'), bytes, head };
}
