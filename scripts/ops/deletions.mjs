// 刪除清單：從原本的資料庫匯出「刪過哪些活動、哪些活動還在、哪些操作要由人補」，還原舊備份時用（scripts/ops/restore.mjs）。
// 只有編號、日期與時間，沒有姓名、Email 或名稱。
//
// 這份清單決定還原後刪掉哪些活動，所以讀進來時一筆一筆核對；有任何看不懂、互相矛盾、和備份對不起來的地方就整份不用。
// 雜湊只能發現檔案不完整或被不小心改到，擋不了故意竄改的人：檔案要和備份放在同樣安全的地方。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { assertSettled, restoreState } from './restore-state.mjs';

export const DELETIONS_FORMAT = 'fafa-deletions-2';
const WHOLE = ['trial', 'host_delete'];
const KINDS = [...WHOLE, 'event_data', 'host_purge', 'winners'];
/** 還原後要由人再做一次的操作（備份裡還是舊的狀態） */
export const REVIEW = {
  'member.remove': '移除成員', 'member.leave': '成員離開組織', 'member.role': '變更成員角色', 'member.invite_revoke': '收回邀請',
  'station.link_revoke': '停用報到站連結', 'stage.unpair': '解除舞台配對', 'event.regenerate_codes': '重新產生個人 QR',
  'support.close': '關閉支援模式', 'roster.import': '匯入名單（可能刪過人）', 'roster.import_undo': '復原匯入',
};
const UTC = `at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;
const digest = (body) => createHash('sha256').update(JSON.stringify(body)).digest('hex');

export async function exportDeletions(query, { environment, source }) {
  await query('begin isolation level repeatable read, read only');
  try {
    assertSettled(await restoreState(query));
    // 時間用資料庫的：這台電腦的時鐘可能不準
    const [{ at }] = await query(`select to_char(now() ${UTC}) as at`);
    const deletions = await query(`select id::text, event_id, kind, to_char(created_at ${UTC}) as at from public.deletion_log where event_id is not null order by deletion_log.id`);
    const events = await query(`select e.id, e.event_date::text as date, e.activated_at is not null
        or exists (select 1 from public.orders o where o.event_id = e.id and o.status in ('reported', 'paid')) as active
      from public.events e where e.rehearsal_of is null order by e.id`);
    const review = await query(`select id::text, action, org_id, event_id, detail->>'user_id' as user_id, to_char(created_at ${UTC}) as at
      from public.audit_log where action = any($1::text[]) order by audit_log.id`, [Object.keys(REVIEW)]);
    await query('commit');
    const body = { format: DELETIONS_FORMAT, environment, source, exportedAt: at, deletions, events, review };
    return { ...body, sha256: digest(body) };
  } catch (e) {
    await query('rollback').catch(() => undefined);
    throw e;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uuid = (v) => typeof v === 'string' && UUID.test(v);
const time = (v) => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(v) && !Number.isNaN(Date.parse(v));
const number = (v) => typeof v === 'string' && /^[1-9]\d{0,18}$/.test(v);
const day = (v) => typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v);
const FIELDS = {
  deletions: { id: number, event_id: uuid, kind: (v) => KINDS.includes(v), at: time },
  events: { id: uuid, date: day, active: (v) => typeof v === 'boolean' },
  review: { id: number, action: (v) => typeof v === 'string' && Object.hasOwn(REVIEW, v), org_id: uuid, event_id: (v) => v === null || uuid(v), user_id: (v) => v === null || uuid(v), at: time },
};
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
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
    const bad = v[name].findIndex((row) => !fits(row, shape));
    if (bad !== -1) throw new Error(`刪除清單的 ${name} 第 ${bad + 1} 筆看不懂（欄位不對，或是不認得的種類），停止。`);
    if (name !== 'events' && v[name].some((row, i) => row.at > v.exportedAt || (i > 0 && BigInt(row.id) <= BigInt(v[name][i - 1].id)))) throw new Error(`刪除清單的 ${name} 順序或時間不對，停止。`);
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

/** 照清單補刪一次。已經刪過的跳過，重複做也沒關係。 */
export async function replayDeletions(query, deletions) {
  let whole = 0; let personal = 0; let winners = 0;
  for (const d of deletions) {
    if (!KINDS.includes(d.kind)) throw new Error('刪除清單有不認得的種類，停止。');
    const [e] = await query('select id, purged_at is not null as purged, winners_purged_at is not null as winners_purged from public.events where id = $1 and rehearsal_of is null', [d.event_id]);
    if (!e) continue;
    if (WHOLE.includes(d.kind)) {
      await query('select app.trial_delete($1, $2, null)', [e.id, d.kind]);
      whole += 1;
      continue;
    }
    if ((d.kind === 'event_data' || d.kind === 'host_purge') && !e.purged) { await query('select app.purge_event($1, $2, null)', [e.id, d.kind]); personal += 1; }
    if ((d.kind === 'winners' || d.kind === 'host_purge') && !e.winners_purged) { await query('select app.purge_winners($1, $2, null)', [e.id, d.kind]); winners += 1; }
  }
  return { whole, personal, winners };
}
