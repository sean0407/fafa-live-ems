// 刪除清單：從原本的資料庫匯出「刪過哪些活動、出場頁與全螢幕圖片，哪些活動還在，哪些操作要由人補」，還原舊備份時用（scripts/ops/restore.mjs）。
// 只有編號、日期、時間與角色，沒有姓名、Email、名稱、連結內容或 PIN。
//
// 這份清單決定還原後刪掉哪些活動與洽詢，所以讀進來時一筆一筆核對；有任何看不懂、互相矛盾、和備份對不起來的地方就整份不用。
// 雜湊只能發現檔案不完整或被不小心改到，擋不了故意竄改的人：檔案要和備份放在同樣安全的地方。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { assertSettled, restoreState } from './restore-state.mjs';

export const DELETIONS_FORMAT = 'fafa-deletions-5';
const WHOLE = ['trial', 'host_delete'];
const KINDS = [...WHOLE, 'event_data', 'host_purge', 'winners'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uuid = (v) => typeof v === 'string' && UUID.test(v);
const role = (v) => v === 'owner' || v === 'member';
/**
 * 還原後要由人再做一次的操作（備份裡還是舊的狀態）。keep：從操作紀錄帶出哪些欄位，才知道要對誰、對哪一個做；
 * 只帶這裡列的編號與角色，操作紀錄裡的其他內容一律不帶。
 */
export const REVIEW = {
  'member.remove': { name: '移除成員', keep: { user_id: uuid } },
  'member.leave': { name: '成員離開組織', keep: { user_id: uuid } },
  'member.role': { name: '變更成員角色', keep: { user_id: uuid, to: role } },
  'member.invite_revoke': { name: '收回邀請', keep: { invite_id: uuid } },
  'station.link_revoke': { name: '停用報到站連結', keep: { link: uuid } },
  'stage.unpair': { name: '解除舞台配對', keep: { pairing: uuid } },
  'event.regenerate_codes': { name: '重新產生個人 QR', keep: {} },
  'support.close': { name: '關閉支援模式', keep: {} },
  'roster.import': { name: '匯入名單（可能刪過人）', keep: {} },
  'roster.import_undo': { name: '復原匯入', keep: {} },
};
/** 活動還在、只刪掉其中一個的東西（姓名、照片）：操作紀錄的動作、編號記在哪個欄位、資料在哪張表。還原時程式自己再刪一次 */
const ITEMS = {
  intro: { action: 'intro.delete', key: 'intro', table: 'public.intros' },
  stage_image: { action: 'stage_image.delete', key: 'image', table: 'public.stage_images' },
};
/** 洽詢結案或刪除時清掉的個資：這兩種狀態的，還原後要再清一次 */
const WIPED = ['closed', 'deleted'];
const UTC = `at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;
const digest = (body) => createHash('sha256').update(JSON.stringify(body)).digest('hex');

export async function exportDeletions(query, { environment, source }) {
  await query('begin isolation level repeatable read, read only');
  try {
    // 第一個查詢決定看到的是哪個時間點的資料；匯出時間要在那之後取，才不會寫成比內容還早。用資料庫的時鐘，這台電腦的可能不準
    assertSettled(await restoreState(query));
    const [{ at }] = await query(`select to_char(clock_timestamp() ${UTC}) as at`);
    const deletions = await query(`select id::text, event_id, kind, to_char(created_at ${UTC}) as at from public.deletion_log where event_id is not null order by deletion_log.id`);
    const events = await query(`select e.id, e.event_date::text as date, e.activated_at is not null
        or exists (select 1 from public.orders o where o.event_id = e.id and o.status in ('reported', 'paid')) as active,
        to_char(e.purged_at ${UTC}) as purged_at, to_char(e.winners_purged_at ${UTC}) as winners_purged_at
      from public.events e where e.rehearsal_of is null order by e.id`);
    // 平台取消過的訂單：活動整場刪掉後訂單也跟著不見，只有平台紀錄留著
    const cancelled = await query("select distinct target as id from public.platform_audit where action = 'order.cancel' and target is not null order by 1");
    const kindOf = Object.fromEntries(Object.entries(ITEMS).map(([kind, x]) => [x.action, kind]));
    const logged = await query(`select id::text, action, org_id, event_id, detail, to_char(created_at ${UTC}) as at
      from public.audit_log where action = any($1::text[]) order by audit_log.id`, [[...Object.keys(REVIEW), ...Object.keys(kindOf)]]);
    const items = logged.filter((r) => kindOf[r.action]).map((r) => ({ id: r.id, kind: kindOf[r.action], item: r.detail?.[ITEMS[kindOf[r.action]].key] ?? null, at: r.at }));
    const review = logged.filter((r) => !kindOf[r.action])
      .map(({ detail, ...row }) => ({ ...row, detail: Object.fromEntries(Object.keys(REVIEW[row.action].keep).map((k) => [k, detail?.[k] ?? null])) }));
    const inquiries = await query('select id, status from public.inquiries where status = any($1::text[]) order by id', [WIPED]);
    await query('commit');
    const body = { format: DELETIONS_FORMAT, environment, source, exportedAt: at, deletions, events, cancelled, items, inquiries, review };
    const list = { ...body, sha256: digest(body) };
    // 馬上用還原時的同一套規則讀一次：看不懂或自相矛盾的清單，要現在就知道，不是出事那天才發現
    try { parseDeletions(JSON.stringify(list), { environment, source, createdAt: at }); } catch (e) { throw new Error(`匯出的清單沒有通過檢查，還原時會用不了，請通知開發人員：${e.message}`); }
    return list;
  } catch (e) {
    await query('rollback').catch(() => undefined);
    throw e;
  }
}

const time = (v) => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(v) && !Number.isNaN(Date.parse(v));
const number = (v) => typeof v === 'string' && /^[1-9]\d{0,18}$/.test(v);
const day = (v) => typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v);
function isObject(v) { return typeof v === 'object' && v !== null && !Array.isArray(v); }
const maybe = (ok) => (v) => v === null || ok(v);
const FIELDS = {
  deletions: { id: number, event_id: uuid, kind: (v) => KINDS.includes(v), at: time },
  events: { id: uuid, date: day, active: (v) => typeof v === 'boolean', purged_at: maybe(time), winners_purged_at: maybe(time) },
  cancelled: { id: uuid },
  items: { id: number, kind: (v) => typeof v === 'string' && Object.hasOwn(ITEMS, v), item: uuid, at: time },
  inquiries: { id: uuid, status: (v) => WIPED.includes(v) },
  review: { id: number, action: (v) => typeof v === 'string' && Object.hasOwn(REVIEW, v), org_id: uuid, event_id: maybe(uuid), detail: isObject, at: time },
};
/** 欄位剛好是這幾個、每個都合格 */
const fits = (row, shape) => isObject(row) && Object.keys(row).length === Object.keys(shape).length && Object.entries(shape).every(([k, ok]) => Object.hasOwn(row, k) && ok(row[k]));

/** 讀清單並核對：格式、雜湊、來源、每一筆的欄位、前後矛盾。錯誤只說第幾筆，不印內容。 */
export function parseDeletions(raw, header) {
  let v;
  try { v = JSON.parse(raw); } catch { throw new Error('刪除清單不是正確的檔案。'); }
  if (!isObject(v) || v.format !== DELETIONS_FORMAT) throw new Error('刪除清單的格式不對，或是舊版的。請重新匯出。');
  const { sha256, ...body } = v;
  if (sha256 !== digest(body)) throw new Error('刪除清單的雜湊不符：檔案不完整或被改過。請重新匯出。');
  if (v.environment !== header.environment) throw new Error('刪除清單和備份不是同一個環境的，停止。');
  if (typeof v.source !== 'string' || v.source !== header.source) throw new Error('刪除清單和備份不是同一個資料庫來的，停止。');
  if (!time(v.exportedAt)) throw new Error('刪除清單的匯出時間不對。');
  if (v.exportedAt < header.createdAt) throw new Error('刪除清單比備份還舊，補不到備份之後的刪除。請用比較新的清單。');
  for (const [name, shape] of Object.entries(FIELDS)) {
    if (!Array.isArray(v[name])) throw new Error('刪除清單少了內容。');
    const bad = v[name].findIndex((row) => !fits(row, shape) || (name === 'review' && !fits(row.detail, Object.fromEntries(Object.entries(REVIEW[row.action].keep).map(([k, ok]) => [k, maybe(ok)])))));
    if (bad !== -1) throw new Error(`刪除清單的 ${name} 第 ${bad + 1} 筆看不懂（欄位不對，或是不認得的種類），停止。`);
    if (['deletions', 'items', 'review'].includes(name) && v[name].some((row, i) => row.at > v.exportedAt || (i > 0 && BigInt(row.id) <= BigInt(v[name][i - 1].id)))) throw new Error(`刪除清單的 ${name} 順序或時間不對，停止。`);
  }
  const alive = new Set(v.events.map((e) => e.id));
  if (alive.size !== v.events.length) throw new Error('刪除清單裡有重複的活動，停止。');
  const gone = new Set();
  v.deletions.forEach((d, i) => {
    if (gone.has(d.event_id)) throw new Error(`刪除清單第 ${i + 1} 筆矛盾：活動已經整場刪掉，後面又有它的紀錄。`);
    if (!WHOLE.includes(d.kind)) return;
    if (alive.has(d.event_id)) throw new Error(`刪除清單第 ${i + 1} 筆矛盾：寫著整場刪掉，活動卻還在。`);
    gone.add(d.event_id);
  });
  // 活動自己記的「清過沒有」和刪除紀錄要對得上：少一筆紀錄，還原就會少刪一場
  const logged = (...kinds) => new Set(v.deletions.filter((d) => kinds.includes(d.kind)).map((d) => d.event_id));
  const [personal, winners] = [logged('event_data', 'host_purge'), logged('winners', 'host_purge')];
  const mismatch = v.events.findIndex((e) => (e.purged_at !== null) !== personal.has(e.id) || (e.winners_purged_at !== null) !== winners.has(e.id));
  if (mismatch !== -1) throw new Error(`刪除清單的 events 第 ${mismatch + 1} 筆矛盾：活動記著的清除狀態和刪除紀錄對不起來，停止。`);
  if (v.deletions.some((d) => !alive.has(d.event_id) && !gone.has(d.event_id))) throw new Error('刪除清單有一場活動既沒有列在還在的，也沒有整場刪除的紀錄，停止。');
  return v;
}

export const readDeletions = (path, header) => {
  let raw;
  try { raw = readFileSync(path, 'utf8'); } catch { throw new Error('讀不到刪除清單。'); }
  return parseDeletions(raw, header);
};

/** 清單和剛載入的備份要接得起來：備份裡的刪除紀錄清單都有，備份裡的活動不是還在、就是有刪掉的紀錄。 */
export async function matchBackup(query, list) {
  const known = new Map(list.deletions.map((d) => [d.id, d]));
  const logged = await query('select id::text, event_id, kind from public.deletion_log where event_id is not null');
  const lost = logged.filter((r) => { const d = known.get(r.id); return !d || d.event_id !== r.event_id || d.kind !== r.kind; });
  const place = new Set([...list.events.map((e) => e.id), ...list.deletions.filter((d) => WHOLE.includes(d.kind)).map((d) => d.event_id)]);
  const orphan = (await query('select id from public.events where rehearsal_of is null')).filter((e) => !place.has(e.id));
  if (lost.length || orphan.length) throw new Error(`刪除清單和備份對不起來（${lost.length} 筆刪除紀錄、${orphan.length} 場活動在清單裡找不到），停止。`);
}

/** 清單裡哪些活動整場刪了、清了名單等個資、清了中獎清冊姓名 */
export const listedDeletions = (list) => {
  const of = (...kinds) => new Set((list?.deletions ?? []).filter((d) => kinds.includes(d.kind)).map((d) => d.event_id));
  return { whole: of(...WHOLE), personal: of('event_data', 'host_purge'), winners: of('winners', 'host_purge') };
};

/**
 * 照清單補刪一次。已經刪過的跳過，重複做也沒關係。
 * 整場刪除之前再看一次：系統只會整場刪「沒開通、沒有回報匯款或付款」的活動，備份裡不是這樣就代表清單有問題，整個還原取消。
 * 唯一的例外是備份時已回報匯款、後來被平台取消的訂單：清單裡有取消的紀錄才算。
 */
export async function replayDeletions(query, list) {
  const cancelled = (list?.cancelled ?? []).map((o) => o.id);
  let whole = 0; let personal = 0; let winners = 0; let items = 0;
  for (const d of list?.deletions ?? []) {
    if (!KINDS.includes(d.kind)) throw new Error('刪除清單有不認得的種類，停止。');
    const [e] = await query(`select e.id, e.purged_at is not null as purged, e.winners_purged_at is not null as winners_purged, e.activated_at is not null
        or exists (select 1 from public.orders o where o.event_id = e.id and (o.status = 'paid' or (o.status = 'reported' and not o.id = any($2::uuid[])))) as paid
      from public.events e where e.id = $1 and e.rehearsal_of is null`, [d.event_id, cancelled]);
    if (!e) continue;
    if (WHOLE.includes(d.kind)) {
      if (e.paid) throw new Error('刪除清單要整場刪掉一場備份裡已經開通或付款的活動，系統不會這樣刪，清單有問題，停止。');
      await query('select app.trial_delete($1, $2, null)', [e.id, d.kind]);
      whole += 1;
      continue;
    }
    if ((d.kind === 'event_data' || d.kind === 'host_purge') && !e.purged) { await query('select app.purge_event($1, $2, null)', [e.id, d.kind]); personal += 1; }
    if ((d.kind === 'winners' || d.kind === 'host_purge') && !e.winners_purged) { await query('select app.purge_winners($1, $2, null)', [e.id, d.kind]); winners += 1; }
  }
  // 出場頁與全螢幕圖片：照編號刪。備份裡沒有的（備份之前就刪掉、或備份之後才新增又刪掉）就是零筆
  for (const [kind, { table }] of Object.entries(ITEMS)) {
    items += (await query(`delete from ${table} where id = any($1::uuid[]) returning id`, [(list?.items ?? []).filter((x) => x.kind === kind).map((x) => x.item)])).length;
  }
  // 洽詢：備份之後結案或刪除的，聯絡資料跟著備份回來了，照當時的狀態再清一次
  // 還沒有洽詢功能時的舊備份：沒有這張表，也就沒有要清的
  let inquiries = 0;
  const [{ has }] = await query("select to_regclass('public.inquiries') is not null as has");
  if (has) for (const x of list?.inquiries ?? []) if ((await query('select app.inquiry_wipe($1, $2) as v', [x.id, x.status]))[0].v) inquiries += 1;
  return { whole, personal, winners, items, inquiries };
}
