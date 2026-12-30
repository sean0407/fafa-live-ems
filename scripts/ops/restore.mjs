// 把備份檔還原到「空的」資料庫，還原後把該刪的刪掉。
//
// 分兩段：
// 1. 建結構：用 supabase CLI 套用 migration。這一段不在交易裡，失敗會留下一部分結構。
// 2. 載入、比對、補刪、保存期限刪除、權限檢查：同一筆交易，任何一步不對就全部取消，資料一筆都不會留下。
// 動手前先把目標標成「做到一半」（scripts/ops/restore-state.mjs）。任何一段失敗，這個資料庫就不能再用，要刪掉重建；
// 成功也只是「等人確認」，部署工具會擋住，直到有人執行 db:restore-confirm。
//
// 備份之後才發生的事，備份檔裡沒有。做得到與做不到的：
// * 備份之後才刪的活動：靠刪除清單補刪（scripts/ops/deletions.mjs）。沒有清單，或清單匯出之後才刪的，程式不可能知道，由人處理。
// * 到期的資料：還原當下跑一次保存期限刪除。但付款或日期不確定的先保留 30 天（events 的 trial_hold_until、purge_hold_until），由人確認：
//   - 沒開通的試用活動，全部。清單匯出之後到資料庫停用之前仍可能有人付款，不能照備份裡的樣子刪。
//   - 清單裡的活動日和備份不同的（改過日期）。
//   - 沒有清單時，已經到期、或 30 天內會到期的活動：不知道有沒有改過日期。
//   有清單、清單裡的日期也沒變、已經開通的，到期就照刪：活動日過了 8 天就不能再改日期，不會有後來才改的情況。
// * 移除的成員、停用的報到站連結、重發的個人 QR：清單會列出來，由人處理。
// 刪完之後、存檔之前再驗一次結果（checkOutcome）：該刪的真的沒了，該留的一筆都沒少。
import { databaseChecks } from './db-checks.mjs';
import { applyMigrations, appliedMigrations, planMigrations } from './database.mjs';
import { describeTables, fixedFormat, ident, qualified, readBackup, sequences, structure, tableDigest } from './backup.mjs';
import { matchBackup, replayDeletions, REVIEW, listedDeletions } from './deletions.mjs';
import { plainError } from './io.mjs';
import { assertUsable, beginRestore, failRestore, finishRestore, restoreState } from './restore-state.mjs';

/** migration 自己會寫進內容的表：空的資料庫也有，還原時換成備份裡的 */
export const SEEDED = ['public.data_registry', 'public.price_tiers', 'public.site_settings'];
export const HOLD_DAYS = 30;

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

/** 目標能不能還原這份備份，只讀。不能就丟錯；能的話回傳還要先套用哪些 migration。 */
export async function checkTarget(query, header, files) {
  const state = await restoreState(query);
  if (['loading', 'failed', 'review'].includes(state?.status)) assertUsable(state);
  if (state) throw new Error('這個資料庫已經還原過了。還原只能用在全新的資料庫。');
  const filled = await tablesWithData(query);
  if (filled.length) throw new Error(`目標資料庫不是空的（${filled.length} 張表有資料）。還原只能用在空的資料庫，不會覆蓋既有資料。`);
  if (!header.tables.find((t) => t.name === 'public.events')?.columns.some((c) => c.name === 'purge_hold_until')) throw new Error('這份備份比 20270105000034 還舊，這個工具不能還原。');
  const wanted = files.filter((f) => header.migrations.includes(f.version));
  if (wanted.length !== header.migrations.length) throw new Error('這份程式沒有備份當時的全部 migration：請先切到備份那天之後的版本再還原。');
  const applied = await appliedMigrations(query);
  const [{ any }] = await query("select exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r') as any");
  if (!applied.length && any) throw new Error('目標資料庫已經有別的資料表，而且沒有 migration 紀錄。請用全新的資料庫。');
  const { pending, problem } = planMigrations(wanted, applied);
  if (problem) throw new Error('目標資料庫的結構比備份新，或順序不同。請用全新的資料庫，讓還原工具建到備份當時的版本。');
  return { wanted, pending };
}

/** 備份的表和目標的表要一樣多，欄位、型別也要一樣，才能照欄位寫回去。登入帳號的表由 Supabase 管，只要求備份有的欄位都在。 */
export function matchTables(header, target) {
  const extra = target.filter((t) => !header.tables.some((x) => x.name === t.name)).map((t) => t.name);
  if (extra.length) throw new Error(`目標資料庫有備份裡沒有的表：${extra.join('、')}，停止。`);
  return header.tables.map((t) => {
    const mine = target.find((x) => x.name === t.name);
    const type = (c) => mine?.columns.find((x) => x.name === c.name)?.type;
    const same = mine && t.columns.length > 0 && t.columns.every((c) => type(c) === c.type) && (!t.name.startsWith('public.') || mine.columns.length === t.columns.length);
    if (!same) throw new Error(`目標資料庫的 ${t.name} 和備份的欄位不同，停止。`);
    // 型別與主鍵用目標資料庫自己回報的，不用檔案裡的文字組成指令
    return { name: mine.name, key: mine.key, columns: t.columns.map((c) => ({ name: c.name, type: type(c) })), blank: mine.blank ?? [] };
  });
}

/** 清掉 migration 自己寫的內容，換成備份裡的。比較舊的備份還沒有後來才加的表，目標（建到備份當時的版本）也沒有。 */
export async function clearSeeded(query, tables) {
  for (const name of SEEDED) if (tables.some((t) => t.name === name)) await query(`delete from ${qualified(name)}`);
}

/** 寫入一批資料列。t.blank 的欄位（密碼與各種登入憑證）一律給空字串。 */
export const insertRows = (query, t, lines) => query(`insert into ${qualified(t.name)} (${[...t.columns, ...t.blank].map((c) => ident(c.name)).join(', ')}) overriding system value
  select ${[...t.columns.map((c, i) => `(r->>${i})::${c.type}`), ...t.blank.map((c) => `''::${c.type}`)].join(', ')} from json_array_elements($1::json) r`, [`[${lines.join(',')}]`]);

/**
 * 每個外鍵都找一次「有子資料、沒有父資料」的列。載入時外鍵檢查是關的，切回來資料庫不會自己補查；
 * 筆數與雜湊相同只代表和備份一樣，備份本身缺了資料也會相同。
 */
export async function orphans(query, tables) {
  const keys = await query(`
    select k.conname as name, k.confmatchtype::text as match, cn.nspname || '.' || c.relname as child, pn.nspname || '.' || p.relname as parent,
      (select json_agg(a.attname order by x.n) from unnest(k.conkey) with ordinality x(att, n) join pg_attribute a on a.attrelid = k.conrelid and a.attnum = x.att) as cols,
      (select json_agg(a.attname order by x.n) from unnest(k.confkey) with ordinality x(att, n) join pg_attribute a on a.attrelid = k.confrelid and a.attnum = x.att) as refs
    from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_namespace cn on cn.oid = c.relnamespace
      join pg_class p on p.oid = k.confrelid join pg_namespace pn on pn.oid = p.relnamespace
    where k.contype = 'f' and cn.nspname || '.' || c.relname = any($1::text[]) order by 3, 1`, [tables.map((t) => t.name)]);
  const bad = [];
  for (const k of keys) {
    // 一般外鍵：有一欄是空的就不檢查；match full：全部是空的才不檢查
    const set = k.cols.map((c) => `c.${ident(c)} is not null`).join(k.match === 'f' ? ' or ' : ' and ');
    const same = k.cols.map((c, i) => `p.${ident(k.refs[i])} = c.${ident(c)}`).join(' and ');
    const [{ n }] = await query(`select count(*)::int as n from ${qualified(k.child)} c where (${set}) and not exists (select 1 from ${qualified(k.parent)} p where ${same})`);
    if (n) bad.push(`${k.child}（${k.name}）${n} 筆`);
  }
  return { checked: keys.length, bad };
}

/** 自動編號接著編。用 restart 不用 setval：setval 不會跟著交易取消。 */
async function restartSequences(query, wanted) {
  const now = await sequences(query);
  if (JSON.stringify(now.map((s) => s.name)) !== JSON.stringify(wanted.map((s) => s.name))) throw new Error('目標資料庫的自動編號和備份不同，停止。');
  for (const s of wanted) {
    if (!/^\d+$/.test(s.next)) throw new Error('備份檔的自動編號不對，停止。');
    await query(`alter sequence public.${ident(s.name)} restart with ${s.next}`);
  }
  if (JSON.stringify(await sequences(query)) !== JSON.stringify(wanted)) throw new Error('自動編號沒有設定成功，停止。');
}

/** 先保留、等人確認再刪的活動。一定要在任何刪除之前做。規則見檔案開頭。 */
async function hold(query, list) {
  const until = `now() + interval '${HOLD_DAYS} days'`;
  const ids = (rows) => rows.map((r) => r.id);
  const trials = ids(await query(`update public.events e set trial_hold_until = ${until}, purge_hold_until = ${until}
    where e.rehearsal_of is null and e.activated_at is null returning e.id`));
  const moved = !list ? [] : ids(await query(`update public.events e set purge_hold_until = ${until}
    from unnest($1::uuid[], $2::date[]) x(id, day) where x.id = e.id and x.day <> e.event_date returning e.id`, [list.events.map((e) => e.id), list.events.map((e) => e.date)]));
  const undated = list ? [] : ids(await query(`update public.events e set purge_hold_until = ${until}
    where e.rehearsal_of is null and e.activated_at is not null
      and ((e.purged_at is null and app.purge_due(e.event_date) < ${until}) or (e.winners_purged_at is null and app.winners_due(e.event_date) < ${until})) returning e.id`));
  return { trials, moved, undated };
}

/** 每場活動現在的樣子：到期沒、保留中沒、清過沒，以及名單與得獎者姓名各剩幾筆 */
const outcome = (query) => query(`select e.id, e.purged_at is not null as purged, e.winners_purged_at is not null as winners_purged,
    app.purge_due(e.event_date) <= now() and coalesce(e.purge_hold_until <= now(), true) as purge_due,
    app.winners_due(e.event_date) <= now() and coalesce(e.purge_hold_until <= now(), true) as winners_due,
    e.activated_at is null and app.trial_due(e.created_at) <= now() and coalesce(e.trial_hold_until <= now(), true)
      and not exists (select 1 from public.orders o where o.event_id = e.id and o.status in ('reported', 'paid')) as trial_due,
    (select count(*)::int from public.attendees a where a.event_id = e.id) as people,
    (select count(*)::int from public.winners w where w.event_id = e.id and (w.name is not null or w.employee_no is not null or w.department is not null)) as names
  from public.events e where e.rehearsal_of is null order by e.id`);

/** 清個資時只清內容、列留著的表（和 app.purge_event 相同）；其他有個資的表整列刪掉 */
const BLANKED = { control_records: 'data', reconcile_items: 'detail' };

/**
 * 刪完之後驗結果，不相信前面的步驟：用刪除之前的樣子（before）與清單，自己算出每場活動該變成什麼，再和資料庫比。
 * 有任何一場不符就丟錯，整筆取消。
 */
export async function checkOutcome(query, { before, list, tables }) {
  const listed = listedDeletions(list);
  const after = new Map((await outcome(query)).map((e) => [e.id, e]));
  const wrong = { 該整場刪除的還在: 0, 不該刪的活動不見了: 0, 該清的名單還在: 0, 不該清的名單少了: 0, 該清的得獎者姓名還在: 0, 不該清的得獎者姓名少了: 0, 到期又沒有保留的還留著: 0 };
  const cleaned = [];
  for (const b of before) {
    const a = after.get(b.id);
    if (listed.whole.has(b.id) || b.trial_due) { if (a) wrong.該整場刪除的還在 += 1; continue; }
    if (!a) { wrong.不該刪的活動不見了 += 1; continue; }
    if (b.purged || b.purge_due || listed.personal.has(b.id)) {
      if (!a.purged || a.people > 0) wrong.該清的名單還在 += 1;
      cleaned.push(b.id);
    } else if (a.purged || a.people !== b.people) wrong.不該清的名單少了 += 1;
    if (b.winners_purged || b.winners_due || listed.winners.has(b.id)) { if (!a.winners_purged || a.names > 0) wrong.該清的得獎者姓名還在 += 1; }
    else if (a.winners_purged || a.names !== b.names) wrong.不該清的得獎者姓名少了 += 1;
    if (a.trial_due || (a.purge_due && !a.purged) || (a.winners_due && !a.winners_purged)) wrong.到期又沒有保留的還留著 += 1;
  }
  const bad = Object.entries(wrong).filter(([, n]) => n > 0).map(([what, n]) => `${what} ${n} 場`);
  // 清過個資的活動：資料分類表登記「跟著活動日清掉」的每一張表都要真的空了
  for (const { t } of await query("select table_name as t from public.data_registry where has_personal_data and purge = 'event' order by 1")) {
    const kept = Object.hasOwn(BLANKED, t) ? ` and ${ident(BLANKED[t])} <> '{}'::jsonb` : '';
    const [{ n }] = await query(`select count(*)::int as n from public.${ident(t)} where event_id = any($1::uuid[])${kept}`, [cleaned]);
    if (n) bad.push(`${t} 還有 ${n} 筆該清的個資`);
  }
  if (bad.length) throw new Error(`刪除之後的結果不對：${bad.join('、')}。`);
  const links = await orphans(query, tables);
  if (links.bad.length) throw new Error(`刪除之後，有資料找不到它所屬的那一筆：${links.bad.join('、')}。`);
}

/** 保存期限刪除跑到沒有東西可刪為止（一次最多 200 場）。有任何一場刪不掉就停。 */
async function runRetention(query) {
  const total = { trials: 0, events: 0, winners: 0 };
  for (let i = 0; i < 1000; i += 1) {
    const [{ v }] = await query('select app.retention_run_now() as v');
    if (v.failed > 0) throw new Error(`保存期限刪除有 ${v.failed} 場失敗，停止。`);
    for (const k of Object.keys(total)) total[k] += v[k];
    if (v.trials + v.events + v.winners === 0 && Object.values(v.short).every((n) => n < 5000)) return total;
  }
  throw new Error('保存期限刪除跑不完，停止。');
}

/** 開放使用之前要人處理的事（白話，不含編號；編號在 detail） */
export function todoList({ list, held, expired, reactivate, review, strangers }) {
  const todo = [list
    ? `刪除清單匯出的時間（${list.exportedAt.slice(0, 16).replace('T', ' ')} UTC）之後，到原本的資料庫停用之前，主辦提早刪除過的活動、刪掉的出場頁與全螢幕圖片、結案或刪除的洽詢要再刪一次；那段時間有沒有人付款，也要對帳。`
    : '沒有刪除清單：備份之後主辦提早刪除、或試用到期刪掉的活動，已經跟著回來，要逐一確認並補刪。'];
  if (held.trials.length) todo.push(`${held.trials.length} 場沒開通的試用活動不確定後來有沒有付款，先保留 ${HOLD_DAYS} 天（名單也留著），要逐一確認。`);
  if (expired.length) todo.push(`其中 ${expired.length} 場試用已經到期：原本可能已經刪掉，又跟著備份回來。確認沒有付款的，開放使用之前就要整場刪掉，不要等保留期滿。`);
  if (reactivate.length) todo.push(`${reactivate.length} 場活動是備份之後才開通或付款的，要重新開通。`);
  if (held.moved.length) todo.push(`${held.moved.length} 場活動在備份之後改過日期，要改回後來的日期；到期刪除先停 ${HOLD_DAYS} 天。`);
  if (held.undated.length) todo.push(`${held.undated.length} 場活動已經到期、或 ${HOLD_DAYS} 天內會到期，沒有清單就不知道有沒有改過日期：名單先保留 ${HOLD_DAYS} 天，確認日期沒變的要再刪一次。`);
  for (const [action, { name }] of Object.entries(REVIEW)) {
    const n = review.filter((x) => x.action === action).length;
    if (n) todo.push(`備份之後有 ${n} 次「${name}」，要再做一次。`);
  }
  if (!list) todo.push('沒有刪除清單：備份之後刪掉的出場頁與全螢幕圖片（姓名、照片）也跟著回來，要向各組織確認並補刪。');
  if (!list) todo.push('沒有刪除清單：備份之後結案或刪除的洽詢，聯絡資料也跟著回來，要在平台後台重新結案或刪除。');
  if (!list) todo.push('沒有刪除清單：備份之後移除的成員、停用的報到站連結、重新產生的個人 QR，都恢復成舊的狀態，要向各組織確認。');
  if (strangers) todo.push(`${strangers} 筆成員資料找不到登入帳號，要確認是不是已經刪掉的帳號。`);
  return todo;
}

/**
 * 還原一次。query 是目標資料庫的連線（管理者身分、還沒開交易），files 是 repo 的 migration，list 是刪除清單（沒有就給 null）。
 * header、digests 是呼叫前整份讀過一次的結果：載入時會再讀一次，兩次要完全相同（中間檔案可能被換掉）。
 */
export async function restore({ io, conn, query, file, keyFile, header, digests, files, list }) {
  const { wanted, pending } = await checkTarget(query, header, files);
  await beginRestore(query);
  let committing = false;
  try {
    if (pending.length) await applyMigrations(io, conn, wanted, query);
    await query('begin');
    await fixedFormat(query);
    // 載入時關掉觸發與外鍵檢查：觸發會多寫資料，或擋下已清除個資的活動；外鍵在後面自己查。
    // 要用 SET：Supabase 的管理者不是超級使用者，只特別開放這個寫法，用 set_config 會被拒絕
    await query("set local session_replication_role = 'replica'");
    const filled = await tablesWithData(query);
    if (filled.length) throw new Error('確認之後，目標資料庫被寫進了資料，停止。');
    const tables = matchTables(header, await describeTables(query));
    await clearSeeded(query, tables);
    const again = await readBackup(file, keyFile, ({ name }, lines) => insertRows(query, tables.find((x) => x.name === name), lines), async (h) => {
      if (JSON.stringify(h) !== JSON.stringify(header)) throw new Error('備份檔和剛才核對的那一份不同，停止。');
    });
    if (JSON.stringify(again.digests) !== JSON.stringify(digests)) throw new Error('備份檔和剛才核對的那一份不同，停止。');
    await restartSequences(query, header.sequences);
    const wrong = [];
    for (const t of tables) {
      const now = await tableDigest(query, t);
      if (now.rows !== digests[t.name].rows || now.sha256 !== digests[t.name].sha256) wrong.push(t.name);
    }
    if (wrong.length) throw new Error(`還原後的筆數或雜湊和備份不符：${wrong.join('、')}。`);
    const shape = await structure(query);
    const differs = Object.keys({ ...shape, ...header.structure }).filter((k) => shape[k] !== header.structure[k]);
    if (differs.length) throw new Error(`目標的結構和備份當時不同：${differs.slice(0, 10).join('、')}${differs.length > 10 ? `……共 ${differs.length} 項` : ''}。線上可能有人手動改過。`);

    await query("set local session_replication_role = 'origin'");
    const links = await orphans(query, tables);
    if (links.bad.length) throw new Error(`備份的資料不完整，有資料找不到它所屬的那一筆：${links.bad.join('、')}。`);
    const checks = await databaseChecks(query);
    const bad = checks.filter((c) => !c.ok);
    if (bad.length) throw new Error(`權限檢查沒過：${bad.map((c) => `${c.name}（${c.detail}）`).join('；')}。`);

    if (list) await matchBackup(query, list);
    const before = new Set((await query('select id::text from public.audit_log')).map((r) => r.id));
    const review = (list?.review ?? []).filter((r) => !before.has(r.id));
    const paid = list?.events.filter((e) => e.active).map((e) => e.id) ?? [];
    const kept = await hold(query, list);
    const intact = await outcome(query);
    const replayed = await replayDeletions(query, list);
    const retention = await runRetention(query);
    await checkOutcome(query, { before: intact, list, tables });
    // 清單裡有刪除紀錄的，上面已經刪掉了：只列還在的
    const still = async (found) => (await query('select id from public.events where id = any($1::uuid[]) order by id', [found])).map((r) => r.id);
    const held = { trials: await still(kept.trials), moved: await still(kept.moved), undated: await still(kept.undated) };
    const reactivate = (await query(`select e.id from public.events e where e.id = any($1::uuid[]) and e.activated_at is null
      and not exists (select 1 from public.orders o where o.event_id = e.id and o.status in ('reported', 'paid')) order by 1`, [paid])).map((r) => r.id);
    // 試用已經到期、清單裡也沒有付款的：原本的資料庫可能在匯出清單之後就照排程刪掉了，不能放到保留期滿
    const expired = (await query(`select e.id from public.events e where e.id = any($1::uuid[]) and e.id <> all($2::uuid[]) and app.trial_due(e.created_at) <= now()
      and not exists (select 1 from public.orders o where o.event_id = e.id and o.status in ('reported', 'paid')) order by 1`, [held.trials, paid])).map((r) => r.id);
    const [{ n: strangers }] = await query('select count(*)::int as n from public.org_members m where not exists (select 1 from auth.users u where u.id = m.user_id)');
    const todo = todoList({ list, held, expired, reactivate, review, strangers });
    const detail = { ...held, expired, reactivate, review };
    await finishRestore(query, todo, detail);
    committing = true;
    await query('commit');
    return { digests, links: links.checked, checks, replayed, retention, todo, detail };
  } catch (e) {
    await query('rollback').catch(() => undefined);
    if (committing) throw new Error('最後存檔時連線斷了，不確定資料有沒有寫進去。請刪掉這個資料庫，重建一個空的再還原。');
    await failRestore(query).catch(() => undefined);
    throw new Error(`${plainError(e)}資料一筆都沒有寫入，但結構可能只建了一部分：這個資料庫已標成不可用，請刪掉它、重建一個空的再還原。`);
  }
}
