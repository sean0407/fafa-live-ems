// 把備份檔還原到「空的」資料庫，還原後把該刪的刪掉。
//
// 載入、比對、補刪、保存期限刪除、權限檢查全部在同一筆交易：任何一步不對就整筆取消，
// 不會留下「資料回來了，但該刪的還沒刪」的狀態。
//
// 備份之後才發生的事，備份檔裡沒有。做得到與做不到的：
// * 到期的資料：還原當下跑一次保存期限刪除，現在已經到期的一定刪掉。
// * 備份之後才刪的活動（主辦提早刪除、試用到期）：靠「刪除清單」補刪（db:deletions 從原本的資料庫匯出，不含個資）。
//   原本的資料庫讀不到、又沒有清單時，程式不可能知道刪過什麼，只能列出要人處理的事。
// * 備份之後才開通的試用活動：備份裡看起來還是「試用到期」，直接刪會刪掉付過錢的活動；這種改成重新起算 30 天，由人確認。
// * 移除的成員、停用的報到站連結、重發的個人 QR：清單會列出來，由人處理。
import { readFileSync } from 'node:fs';
import { databaseChecks } from './db-checks.mjs';
import { applyMigrations, appliedMigrations, planMigrations } from './database.mjs';
import { describeTables, fixedFormat, readBackup, structure, tableDigest } from './backup.mjs';

const ident = (s) => `"${s.replaceAll('"', '""')}"`;
const qualified = (table) => table.split('.').map(ident).join('.');

/** migration 自己會寫進內容的表：空的資料庫也有，還原時換成備份裡的 */
export const SEEDED = ['public.data_registry', 'public.price_tiers'];

/** 有資料的表（不含 migration 自己寫的）；空的才能還原 */
export async function tablesWithData(query) {
  const out = [];
  for (const t of await describeTables(query)) {
    if (SEEDED.includes(t.name)) continue;
    const [{ any }] = await query(`select exists (select 1 from ${qualified(t.name)}) as any`);
    if (any) out.push(t.name);
  }
  return out;
}

/** 目標能不能還原這份備份。不能就丟錯；能的話回傳還要先套用哪些 migration。 */
export async function checkTarget(query, header, files) {
  const filled = await tablesWithData(query);
  if (filled.length) throw new Error(`目標資料庫不是空的（${filled.length} 張表有資料）。還原只能用在空的資料庫，不會覆蓋既有資料。`);
  const wanted = files.filter((f) => header.migrations.includes(f.version));
  if (wanted.length !== header.migrations.length) throw new Error('這份程式沒有備份當時的全部 migration：請先切到備份那天之後的版本再還原。');
  const applied = await appliedMigrations(query);
  const [{ any }] = await query("select exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r') as any");
  if (!applied.length && any) throw new Error('目標資料庫已經有別的資料表，而且沒有 migration 紀錄。請用全新的資料庫。');
  const { pending, problem } = planMigrations(wanted, applied);
  if (problem) throw new Error('目標資料庫的結構比備份新，或順序不同。請用全新的資料庫，讓還原工具建到備份當時的版本。');
  return { wanted, pending };
}

// ---------------------------------------------------------------- 刪除清單

export const DELETIONS_FORMAT = 'fafa-deletions-1';
/** 還原後要由人再做一次的操作（備份裡還是舊的狀態） */
export const REVIEW = {
  'member.remove': '移除成員', 'member.leave': '成員離開組織', 'member.role': '變更成員角色', 'member.invite_revoke': '收回邀請',
  'station.link_revoke': '停用報到站連結', 'stage.unpair': '解除舞台配對', 'event.regenerate_codes': '重新產生個人 QR',
  'support.close': '關閉支援模式', 'roster.import': '匯入名單（可能刪過人）', 'roster.import_undo': '復原匯入', 'event.reschedule': '改活動日期',
};

/** 從原本的資料庫匯出：刪過哪些活動、哪些試用活動其實已開通、哪些操作要由人補。只有編號與時間，沒有個資。 */
export async function exportDeletions(query, { environment, now = new Date() }) {
  await query('begin isolation level repeatable read, read only');
  const deletions = await query(`select event_id, kind, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at
    from public.deletion_log where event_id is not null order by id`);
  const active = await query(`select e.id from public.events e where e.activated_at is not null
    or exists (select 1 from public.orders o where o.event_id = e.id and o.status in ('reported', 'paid')) order by 1`);
  const review = await query(`select action, org_id, event_id, detail->>'user_id' as user_id, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at
    from public.audit_log where action = any($1::text[]) order by id`, [Object.keys(REVIEW)]);
  await query('commit');
  return { format: DELETIONS_FORMAT, environment, exportedAt: now.toISOString(), deletions, active: active.map((r) => r.id), review };
}

export function parseDeletions(raw, header) {
  let v;
  try { v = JSON.parse(raw); } catch { throw new Error('刪除清單不是正確的檔案。'); }
  if (v?.format !== DELETIONS_FORMAT || ![v.deletions, v.active, v.review].every(Array.isArray)) throw new Error('刪除清單的格式不對。');
  if (v.environment !== header.environment) throw new Error('刪除清單和備份不是同一個環境的，停止。');
  if (!(Date.parse(v.exportedAt) >= Date.parse(header.createdAt))) throw new Error('刪除清單比備份還舊，補不到備份之後的刪除。請重新匯出。');
  return v;
}
export const readDeletions = (path, header) => {
  let raw;
  try { raw = readFileSync(path, 'utf8'); } catch { throw new Error('讀不到刪除清單。'); }
  return parseDeletions(raw, header);
};

/** 照清單補刪一次。已經刪過的跳過，重複做也沒關係。 */
async function replayDeletions(query, deletions) {
  let whole = 0; let personal = 0; let winners = 0;
  for (const d of deletions) {
    const [e] = await query('select id, purged_at is not null as purged, winners_purged_at is not null as winners_purged from public.events where id = $1 and rehearsal_of is null', [d.event_id]);
    if (!e) continue;
    if (d.kind === 'trial' || d.kind === 'host_delete') {
      await query('select app.trial_delete($1, $2, null)', [e.id, d.kind]);
      whole += 1;
      continue;
    }
    if ((d.kind === 'event_data' || d.kind === 'host_purge') && !e.purged) { await query('select app.purge_event($1, $2, null)', [e.id, d.kind]); personal += 1; }
    if ((d.kind === 'winners' || d.kind === 'host_purge') && !e.winners_purged) { await query('select app.purge_winners($1, $2, null)', [e.id, d.kind]); winners += 1; }
  }
  return { whole, personal, winners };
}

/**
 * 備份之後才到期的試用活動：備份之後可能已經開通或付款。知道已開通、或根本無從得知的，重新起算 30 天，不刪。
 * 有清單、清單說沒開通的，照一般規則刪。
 */
async function holdTrials(query, header, list) {
  const due = await query(`select e.id, app.trial_due(e.created_at) < $2::timestamptz as known from public.events e
    where e.rehearsal_of is null and e.activated_at is null and app.trial_due(e.created_at) <= now() and app.trial_due(e.created_at) > $1::timestamptz`,
  [header.createdAt, list?.exportedAt ?? header.createdAt]);
  // 清單匯出時已經到期卻沒刪，也不在已開通裡：匯出前的排程還沒輪到它，照一般規則刪
  const hold = due.filter((e) => !list || !e.known || list.active.includes(e.id)).map((e) => e.id);
  if (hold.length) await query('update public.events set created_at = now() where id = any($1::uuid[])', [hold]);
  return hold.length;
}

/** 保存期限刪除跑到沒有東西可刪為止（一次最多 200 場）。有任何一場刪不掉就停。 */
async function runRetention(query) {
  const total = { trials: 0, events: 0, winners: 0 };
  for (let i = 0; i < 1000; i += 1) {
    const [{ v }] = await query('select app.retention_run_now() as v');
    if (v.failed > 0) throw new Error(`保存期限刪除有 ${v.failed} 場失敗，整個還原取消。`);
    for (const k of Object.keys(total)) total[k] += v[k];
    if (v.trials + v.events + v.winners === 0 && Object.values(v.short).every((n) => n < 5000)) return total;
  }
  throw new Error('保存期限刪除跑不完，整個還原取消。');
}

// ---------------------------------------------------------------- 還原

/** 備份的表和目標的表欄位、型別要一樣，才能照欄位寫回去。登入帳號的表由 Supabase 管，只要求備份有的欄位都在。 */
function matchTables(header, target) {
  return header.tables.map((t) => {
    const mine = target.find((x) => x.name === t.name);
    const type = (c) => mine?.columns.find((x) => x.name === c.name)?.type;
    const same = mine && t.columns.every((c) => type(c) === c.type) && (!t.name.startsWith('public.') || mine.columns.length === t.columns.length);
    if (!same) throw new Error(`目標資料庫的 ${t.name} 和備份的欄位不同，停止。`);
    // 型別與主鍵用目標資料庫自己回報的，不用檔案裡的文字組成指令
    return { name: mine.name, key: mine.key, columns: t.columns.map((c) => ({ name: c.name, type: type(c) })) };
  });
}

/**
 * 還原一次。query 是目標資料庫的連線（管理者身分、還沒開交易），files 是 repo 的 migration，list 是刪除清單（沒有就給 null）。
 * 呼叫前要先整份讀過備份檔、確認過目標；這裡在交易裡會再確認一次目標是空的。
 */
export async function restore({ io, conn, query, file, keyFile, header, files, list }) {
  const { wanted, pending } = await checkTarget(query, header, files);
  if (pending.length) await applyMigrations(io, conn, wanted, query);
  await query('begin');
  try {
    await fixedFormat(query);
    // 載入時關掉觸發與外鍵檢查：資料本來就是一致的，觸發會多寫資料或擋下已清除個資的活動
    // 要用 SET：Supabase 的管理者不是超級使用者，只特別開放這個寫法，用 set_config 會被拒絕
    await query("set local session_replication_role = 'replica'");
    const filled = await tablesWithData(query);
    if (filled.length) throw new Error('確認之後，目標資料庫被寫進了資料，停止。');
    const tables = matchTables(header, await describeTables(query));
    for (const name of SEEDED) await query(`delete from ${qualified(name)}`);
    const { digests } = await readBackup(file, keyFile, async ({ name }, lines) => {
      const t = tables.find((x) => x.name === name);
      await query(`insert into ${qualified(name)} (${t.columns.map((c) => ident(c.name)).join(', ')}) overriding system value
        select ${t.columns.map((c, i) => `(r->>${i})::${c.type}`).join(', ')} from json_array_elements($1::json) r`, [`[${lines.join(',')}]`]);
    });
    for (const s of header.sequences) await query('select setval(format(\'public.%I\', $1::text)::regclass, $2::bigint, $3::boolean)', [s.name, s.last, s.called]);
    const wrong = [];
    for (const t of tables) {
      const now = await tableDigest(query, t);
      if (now.rows !== digests[t.name].rows || now.sha256 !== digests[t.name].sha256) wrong.push(t.name);
    }
    if (wrong.length) throw new Error(`還原後的筆數或雜湊和備份不符：${wrong.join('、')}。整個還原取消。`);
    const shape = await structure(query);
    const differs = Object.keys({ ...shape, ...header.structure }).filter((k) => shape[k] !== header.structure[k]);

    await query("set local session_replication_role = 'origin'");
    const replayed = await replayDeletions(query, list?.deletions ?? []);
    const held = await holdTrials(query, header, list);
    // 備份之後才開通或付款的：還原後看起來還是試用，要由人重新開通，不然之後會被當成試用到期刪掉
    const reactivate = (await query(`select e.id from public.events e where e.id = any($1::uuid[]) and e.activated_at is null
      and not exists (select 1 from public.orders o where o.event_id = e.id and o.status in ('reported', 'paid')) order by 1`, [list?.active ?? []])).map((r) => r.id);
    const retention = await runRetention(query);
    const checks = await databaseChecks(query);
    const bad = checks.filter((c) => !c.ok);
    if (bad.length) throw new Error(`還原後的權限檢查沒過：${bad.map((c) => `${c.name}（${c.detail}）`).join('；')}。整個還原取消。`);
    await query('commit');
    const review = (list?.review ?? []).filter((r) => r.at > header.createdAt);
    return { digests, replayed, held, reactivate, retention, checks, differs, review };
  } catch (e) {
    await query('rollback').catch(() => undefined);
    throw e;
  }
}
