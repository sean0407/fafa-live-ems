// 維運工具連資料庫與套用 migration 的部分。
// 密碼只從環境變數（supabase CLI）或連線設定（pg）帶，不放進指令列參數：同一台電腦的其他程式看得到指令列。
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { ROOT } from './io.mjs';

export const MIGRATIONS = join(ROOT, 'supabase/migrations');

/** 測試或正式環境的資料庫（管理者身分，經連線池的 session 模式）。 */
export function connectionOf(config) {
  if (!config.dbHost) throw new Error('設定檔少了 dbHost（Supabase 連線池的主機名稱），這個工具需要它。');
  return { host: config.dbHost, port: 5432, database: 'postgres', user: `postgres.${config.supabaseRef}`, password: config.secret('dbPassword'), caPath: config.caPath, tls: true };
}

/** 本機 Supabase 的資料庫；database 可以換成同一台的另一個資料庫（還原演練用）。 */
export function localConnection(io, database) {
  const r = io.run('supabase', ['status', '-o', 'json']);
  let url;
  try { url = new URL(JSON.parse(r.out).DB_URL); } catch { throw new Error('本機 Supabase 沒有在跑：先執行 `npm run db:start`。'); }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('本機資料庫的位址不是這台電腦，停止。');
  return { host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port), database: database ?? url.pathname.slice(1), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), caPath: null, tls: false };
}

/**
 * 這是哪一個資料庫的識別：同一個 Supabase 專案（或同一台本機資料庫）永遠一樣，換了就不同。
 * 備份與刪除清單都記著它，才知道兩個檔案是不是同一個資料庫來的。只存雜湊，看不出專案代號。
 */
export const sourceId = (conn) => createHash('sha256').update(JSON.stringify(['fafa-source', conn.tls ? conn.user : `${conn.host}:${conn.port}`, conn.database])).digest('hex');

/** 開一條連線做事，做完關掉。fn 收到的 query 直接回傳資料列。 */
export async function withDatabase(conn, fn) {
  // 有根憑證就驗證伺服器憑證（正式環境一定要有）；測試環境沒有時只加密不驗證，和 seed 腳本相同
  const ssl = !conn.tls ? false : conn.caPath
    ? { ca: readFileSync(conn.caPath, 'utf8'), servername: conn.host }
    : { rejectUnauthorized: false, servername: conn.host };
  const client = new pg.Client({ host: conn.host, port: conn.port, database: conn.database, user: conn.user, password: conn.password, ssl, connectionTimeoutMillis: 20_000 });
  // 連線中途斷掉時由正在跑的查詢回報錯誤，不要讓整個程式直接當掉
  client.on('error', () => undefined);
  await client.connect();
  try {
    return await fn(async (text, values) => (await client.query(text, values)).rows);
  } finally {
    await client.end().catch(() => undefined);
  }
}

// ---------------------------------------------------------------- migration

/** repo 裡的 migration，依版本排序。 */
export function localMigrations(dir = MIGRATIONS) {
  return readdirSync(dir).filter((f) => /^\d+_.+\.sql$/.test(f)).sort().map((file) => ({ version: file.split('_')[0], file, path: join(dir, file) }));
}

/** 資料庫記著已經套用的版本；全新的資料庫還沒有這張表，回空的。 */
export async function appliedMigrations(query) {
  const [t] = await query("select to_regclass('supabase_migrations.schema_migrations') is not null as ok");
  return t.ok ? (await query('select version from supabase_migrations.schema_migrations order by version')).map((r) => r.version) : [];
}

/** 還沒套用的有哪些；資料庫比 repo 新、或要插隊到已套用的前面，都算有問題。 */
export function planMigrations(files, applied) {
  const known = new Set(files.map((f) => f.version));
  const done = new Set(applied);
  const last = applied.at(-1) ?? '';
  const pending = files.filter((f) => !done.has(f.version));
  const unknown = applied.filter((v) => !known.has(v));
  const late = pending.filter((f) => f.version < last);
  let problem = null;
  if (unknown.length) problem = `資料庫有 ${unknown.length} 個 migration 不在這份程式裡（${unknown.join('、')}）：這份程式比線上舊，或拿錯資料庫。`;
  else if (late.length) problem = `這幾個 migration 的版本比資料庫已套用的還早，不會照順序執行：${late.map((f) => f.file).join('、')}。`;
  return { pending, problem };
}

const RISKS = [
  [/\bdrop\s+(table|column|view|type|schema)\b/i, '刪除資料表或欄位'],
  [/\bdrop\s+function\b/i, '刪除函式'],
  [/\bdrop\s+(policy|constraint|index|trigger)\b/i, '刪除限制或權限規則'],
  [/\brename\s+(to|column|constraint)\b/i, '改名'],
  [/\balter\s+column\s+\S+\s+(set\s+data\s+)?type\b|\bset\s+not\s+null\b|\badd\s+constraint\b/i, '收緊或改變既有欄位'],
  [/\badd\s+column\b[^,;]*\bnot\s+null\b(?![^,;]*\bdefault\b)/i, '新增必填欄位'],
  [/\b(update|delete\s+from|truncate)\s+(only\s+|table\s+)?(public|app)\./i, '改動既有資料'],
  [/\bdo\s*\$/i, '執行一段程式'],
];
/** 拿掉註解與函式內容：函式裡的 delete、update 是函式的行為，不是這個 migration 做的事。開頭的 $ 留著給「執行一段程式」判斷 */
const outline = (sql) => sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(\$[a-z_]*\$)[\s\S]*?\1/gi, '$$');
const functionsIn = (bare) => new Set([...bare.matchAll(/\bcreate\s+(?:or\s+replace\s+)?function\s+([a-z_.]+)/gi)].map((m) => m[1].toLowerCase()));

/**
 * 退回上一版程式時，這個 migration 要不要動資料庫。回傳要先看過的原因；空的代表只有新增東西，退程式就好。
 * before 是排在它前面的 migration：用來分辨函式是新的，還是改寫原本就有的。
 * 只是用字面判斷，寧可多列；真正的說明寫在每個 migration 開頭的「回滾」。
 */
export function rollbackRisks(sql, before = '') {
  const bare = outline(sql);
  const old = functionsIn(outline(before));
  const names = RISKS.filter(([re]) => re.test(bare)).map(([, name]) => name);
  if ([...functionsIn(bare)].some((f) => old.has(f))) names.push('改寫既有函式');
  // 新表、新函式建好後先收回再開放是固定寫法，不影響舊程式；從應用程式角色收回「不是這次新建」的東西才會
  const created = new Set([...functionsIn(bare), ...[...bare.matchAll(/\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?([a-z_.]+)/gi)].map((m) => m[1].toLowerCase())]);
  const taken = [...bare.matchAll(/\brevoke\b([^;]*?)\bfrom\b([^;]*)/gi)].filter((m) => /\bfafa_app\b/i.test(m[2]))
    .some((m) => { const on = [...m[1].matchAll(/\b(?:public|app)\.[a-z_]+/gi)].map((x) => x[0].toLowerCase()); return !on.length || on.some((x) => !created.has(x)); });
  if (taken) names.push('收回應用程式的權限');
  return names;
}

/** files 是全部的 migration；sql 沒給就讀 file.path */
export function describeMigration(file, files, sql = readFileSync(file.path, 'utf8')) {
  const before = files.filter((f) => f.version < file.version).map((f) => readFileSync(f.path, 'utf8')).join('\n');
  const risks = rollbackRisks(sql, before);
  return `${file.file}：${risks.length ? `退程式前要先看說明（${risks.join('、')}）` : '只有新增，要退回時退程式就好'}`;
}

/**
 * 用 supabase CLI 套用 migration（dryRun 只列出，不改）。
 * 在自己的暫存資料夾跑、直接給連線位址：不看這台電腦連結（supabase link）到哪個專案，也不會帶進 seed 或本機設定。
 * 回傳 CLI 說會套用的檔名（dryRun）；失敗丟錯，只留錯誤代碼。
 */
export function pushMigrations(io, conn, files, { dryRun }) {
  const dir = mkdtempSync(join(tmpdir(), 'fafa-migrate-'));
  try {
    const to = join(dir, 'supabase/migrations');
    mkdirSync(to, { recursive: true });
    for (const f of files) copyFileSync(f.path, join(to, f.file));
    const host = conn.host.includes(':') ? `[${conn.host}]` : conn.host;
    const url = `postgresql://${encodeURIComponent(conn.user)}@${host}:${conn.port}/${encodeURIComponent(conn.database)}`;
    const r = io.run('supabase', ['db', 'push', '--workdir', dir, `--remote=${url}`, '--output-format', 'json', '--agent', 'no', '--yes', ...(dryRun ? ['--dry-run'] : [])], {
      cwd: dir,
      bare: true, // 不把這個終端機的其他設定（例如指到別的專案的變數）帶進去
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, PGPASSWORD: conn.password,
        PGSSLMODE: conn.tls ? (conn.caPath ? 'verify-full' : 'require') : 'disable',
        ...(conn.caPath ? { PGSSLROOTCERT: conn.caPath } : {}),
      },
    });
    if (r.missing) throw new Error('找不到 supabase 指令：先安裝 Supabase CLI。');
    if (r.status !== 0) {
      const state = /SQLSTATE ([0-9A-Z]{5})/.exec(r.out + r.err)?.[1];
      throw new Error(`migration ${dryRun ? '預演' : '套用'}失敗${state ? `（資料庫代碼 ${state}）` : ''}。`);
    }
    if (!dryRun) return null;
    const line = r.out.trim().split('\n').reverse().find((l) => l.startsWith('{'));
    let names;
    try { names = JSON.parse(line).migrations; } catch { names = null; }
    if (!Array.isArray(names)) throw new Error('看不懂 supabase CLI 的預演結果，停止（CLI 版本可能不同）。');
    return names.map((n) => String(n).split('/').at(-1));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 套用後再讀一次資料庫的紀錄，確認真的都在。失敗時說明停在哪裡。 */
export async function applyMigrations(io, conn, files, query) {
  const missing = async () => planMigrations(files, await appliedMigrations(query)).pending;
  try {
    pushMigrations(io, conn, files, { dryRun: false });
  } catch (e) {
    const left = await missing().catch(() => null);
    throw new Error(`${e.message}${left ? `還沒套用：${left.map((f) => f.file).join('、') || '沒有'}（每個檔案各自一筆交易，失敗的那個不會留下一半）。` : ''}`);
  }
  const left = await missing();
  if (left.length) throw new Error(`migration 指令說成功，但資料庫沒有紀錄：${left.map((f) => f.file).join('、')}。`);
}
