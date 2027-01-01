import { beforeAll, describe, expect, it } from 'vitest';
import { secretFromString, signRoomToken } from '@fafa/core';
import { call, holdControl, TEST_DEVICE, wiped } from './api-client';
import { asAdmin, asApp, createUser, ownsPastEvents, type TestUser } from './local-db';
import { solidPng } from './png';

// T19：資料保存與刪除（AC-PLT-06）、支援模式（AC-PLT-07）、刪除與支援存取的紀錄（AC-PLT-08）。需要本機 Supabase。
// 刪除排程用可調的時鐘跑。這個檔案的活動都用 2000 年的日期：時鐘只到 2001 年 4 月，碰不到其他測試的活動
// （其他測試最早用到 2001 年 3 月的活動日，90 天後是 2001 年 6 月）。

const admin = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const SECRET = secretFromString('test-room-secret-test-room-secret');
const H = (c: string) => c.repeat(64);

ownsPastEvents();

let owner: TestUser;
let member: TestUser;
let orgId: string;
let staff: TestUser;
let other: { user: TestUser; orgId: string };
const api = (method: string, path: string, body?: unknown, user = owner) => call(method, path, { user, org: orgId, body });
const platform = (method: string, path: string, body?: unknown, user = staff) => call(method, path, { user, body });
const run = (at: string) => admin<{ v: { trials: number; events: number; winners: number; wipe: { id: string }[] } }>('select app.retention_run($1) as v', [at]).then((r) => r[0]!.v);

beforeAll(async () => {
  owner = await createUser('keep');
  orgId = await asApp({ userId: owner.id }, async (c) => (await c.query('select app.create_org($1) as id', ['保存測試公司'])).rows[0].id as string);
  member = await createUser('keep-member');
  await admin("insert into org_members (org_id, user_id, role) values ($1, $2, 'member')", [orgId, member.id]);
  const u = await createUser('keep-other');
  other = { user: u, orgId: await asApp({ userId: u.id }, async (c) => (await c.query('select app.create_org($1) as id', ['別家公司'])).rows[0].id as string) };
  staff = await createUser('keep-platform');
  await admin('insert into platform_admins (user_id, note) values ($1, $2)', [staff.id, '測試']);
}, 60_000);

/** 一場已開通、每張有個資的表都有資料的活動 */
async function fullEvent(name: string, date: string): Promise<{ id: string; attendees: string[] }> {
  // 主辦不能選過去的日期：建好再直接改資料庫
  const ev = (await api('POST', '/api/events', { name, date: '2027-01-22' })).json.event as { id: string };
  await admin('update events set event_date = $2 where id = $1', [ev.id, date]);
  await holdControl(ev.id);
  await admin('update events set activated_at = now(), attendee_limit = 1000, usable_until = app.usable_until($2::date) where id = $1', [ev.id, date]);
  const list = [{ name: '王小明', employee_no: 'E001', department: '業務部' }, { name: '陳大華', employee_no: 'E002', department: '研發部' }];
  const ids = (await admin<{ id: string }>(
    `select app.attendee_insert($1, $2, r, 'manual', $3, null) as id from jsonb_array_elements($4::jsonb) with ordinality as x(r, n) order by n`,
    [orgId, ev.id, owner.id, JSON.stringify(list)])).map((r) => r.id);
  expect((await api('POST', `/api/events/${ev.id}/open-checkin`)).status).toBe(200);
  await admin("select app.checkin_record($1, a, gen_random_uuid(), 'search', null, false) from unnest($2::uuid[]) a", [ev.id, ids]);
  // 抽一輪：得獎者的姓名快照
  const prize = (await api('POST', `/api/events/${ev.id}/prizes`, { name: '頭獎', quantity: 1, perDraw: 1, animation: 'slot' })).json.id as string;
  const x = Math.floor(Date.now() / 1000) + 600;
  const tk = await signRoomToken(SECRET, { e: ev.id, r: 'console', u: owner.id, i: x - 600, x, d: TEST_DEVICE });
  const live = (path: string, body: unknown) => call('POST', `/api/live/${ev.id}/draw/${path}`, { body, headers: { authorization: `Room ${tk}` } });
  const sel = await live('select', { prize });
  const s = await live('start', { prize, epoch: 0, request: crypto.randomUUID(), version: sel.json.version, count: 1 });
  expect(s.status, s.text).toBe(200);
  expect((await live('reveal', { draw: (s.json.view as { id: string }).id, epoch: 0 })).status).toBe(200);
  // 其他有個資的表：直接寫一筆
  await admin(`
    with link as (
      insert into staff_links (org_id, event_id, label, key_hash, pin_hash, created_by) values ($1, $2, '入口', decode(md5(random()::text), 'hex'), 'x', $3) returning id
    ), st as (
      insert into stations (org_id, event_id, link_id, name, token_hash, expires_at) select $1, $2, id, '入口一號', decode(md5(random()::text), 'hex'), now() + interval '1 day' from link
    ), g as (
      insert into quiz_games (org_id, event_id, quiz_name, questions, request_id, control_epoch) values ($1, $2, '問答', '[{}]', gen_random_uuid(), 0) returning id
    ), qa as (
      insert into quiz_answers (game_id, org_id, event_id, idx, attendee_id, choice, time_ms, observed_ms, correct, points)
        select g.id, $1, $2, 0, $4, 1, 100, 100, true, 10 from g
    ), pg as (
      insert into party_games (org_id, event_id, kind, options, request_id, control_epoch, rounds, winners) values ($1, $2, 'rps', '{}', gen_random_uuid(), 0, jsonb_build_object('1', jsonb_build_object('kept', jsonb_build_array($4::uuid))), array[$4::uuid])
    ), pw as (
      insert into photo_walls (org_id, event_id, blocked) values ($1, $2, array[$4::uuid])
    ), wp as (
      insert into wall_photos (org_id, event_id, attendee_id, status, bytes, hash) values ($1, $2, $4, 'on', '\\xffd8ff00'::bytea, repeat('a', 16))
    ), ib as (
      insert into import_batches (org_id, event_id, created_by, expected_rows, status, before) values ($1, $2, $3, 1, 'applied', '{"names":["王小明"]}') returning id
    )
    select 1`, [orgId, ev.id, owner.id, ids[0]]);
  await admin('insert into attendee_verify_codes (attendee_id, org_id, event_id, code_hash) values ($3, $1, $2, sha256($4))', [orgId, ev.id, ids[0], Buffer.from(name)]);
  await admin(`insert into checkin_replays (id, org_id, event_id, attendee_id) values (gen_random_uuid(), $1, $2, $3)`, [orgId, ev.id, ids[0]]);
  await admin(`insert into stage_pairings (org_id, event_id, code_hash, secret_hash, expires_at) values ($1, $2, md5(random()::text) || md5(random()::text), $3, now())`, [orgId, ev.id, H('a')]);
  await admin(`insert into self_checkin_failures (event_id, org_id, kind, key_hash) values ($1, $2, 'emp', '\\x03')`, [ev.id, orgId]);
  await admin(`insert into control_holders (event_id, org_id, device, epoch) values ($1, $2, 'c-' || repeat('a', 40), 0)`, [ev.id, orgId]);
  await admin(`insert into control_records (event_id, org_id, device, seq, id, kind, epoch, at, since, prev, hash, hash_ok, linked, data, result)
    values ($1, $2, 'c-' || repeat('a', 40), 1, gen_random_uuid(), 'draw', 0, now(), 0, $3, $4, true, true, '{"winners":[{"name":"王小明"}]}', 'applied')`, [ev.id, orgId, H('0'), H('b')]);
  await admin(`insert into offline_records (event_id, org_id, device, seq, id, kind, prev, hash, hash_ok, result, occurred_at)
    values ($1, $2, repeat('d', 16), 1, gen_random_uuid(), 'walk_in', $3, $4, true, 'applied', now())`, [ev.id, orgId, H('0'), H('c')]);
  await admin(`insert into reconcile_items (org_id, event_id, kind, key, detail) values ($1, $2, 'walkin_dup', 'k1', '{"people":[{"name":"王小明"}]}')`, [orgId, ev.id]);
  await admin(`insert into intros (org_id, event_id, kind, name, title) values ($1, $2, 'guest', '林美華', '總經理')`, [orgId, ev.id]);
  await admin(`with c as (insert into cleared_rounds (org_id, event_id, round, counts, was, keep_until) values ($1, $2, 0, '{}', '{}', now() + interval '7 days') returning id),
    r as (insert into cleared_records (round_id, event_id, tbl, part, rows) select id, $2, 'winners', 0, '[{"name":"王小明"}]' from c)
    insert into cleared_photos (round_id, event_id, photo_id, bytes) select id, $2, gen_random_uuid(), '\\xffd8ff00'::bytea from c`, [orgId, ev.id]);
  return { id: ev.id, attendees: ids };
}

/**
 * 每張有個資的表：這場活動還剩多少個資。新增有個資的表時要加在這裡（下一條測試會檢查有沒有漏）。
 * short 規則的表（邀請、匯入草稿列）不跟活動走，另外測。
 */
const LEFT: Record<string, string> = {
  attendees: 'select count(*)::int as n from attendees where event_id = $1',
  attendee_verify_codes: 'select count(*)::int as n from attendee_verify_codes where event_id = $1',
  checkin_events: 'select count(*)::int as n from checkin_events where event_id = $1',
  checkin_replays: 'select count(*)::int as n from checkin_replays where event_id = $1',
  quiz_answers: 'select count(*)::int as n from quiz_answers where event_id = $1',
  photo_walls: 'select count(*)::int as n from photo_walls where event_id = $1',
  wall_photos: 'select count(*)::int as n from wall_photos where event_id = $1',
  party_games: 'select count(*)::int as n from party_games where event_id = $1',
  stations: 'select count(*)::int as n from stations where event_id = $1',
  import_batches: 'select count(*)::int as n from import_batches where event_id = $1',
  offline_records: 'select count(*)::int as n from offline_records where event_id = $1',
  control_records: "select count(*)::int as n from control_records where event_id = $1 and data <> '{}'::jsonb",
  reconcile_items: "select count(*)::int as n from reconcile_items where event_id = $1 and detail <> '{}'::jsonb",
  intros: 'select count(*)::int as n from intros where event_id = $1',
  cleared_records: 'select count(*)::int as n from cleared_records where event_id = $1',
  cleared_photos: 'select count(*)::int as n from cleared_photos where event_id = $1',
  winners: 'select count(*)::int as n from winners where event_id = $1 and (name is not null or employee_no is not null or department is not null)',
};
// inquiries 在 inquiry.test.ts 測
const SHORT = ['org_invites', 'import_rows', 'inquiries'];
const left = async (event: string) => Object.fromEntries(await Promise.all(Object.entries(LEFT).map(async ([t, sql]) => [t, (await admin<{ n: number }>(sql, [event]))[0]!.n])));

describe('資料分類表（AC-PLT-06）', () => {
  it('每張有個資的表都寫了怎麼清，而且刪除測試都有檢查到', async () => {
    const rows = await admin<{ table_name: string; purge: string }>('select table_name, purge from data_registry where has_personal_data order by 1');
    const covered = new Set([...Object.keys(LEFT), ...SHORT]);
    for (const r of rows) {
      expect(['event', 'winner_snapshot', 'short'], r.table_name).toContain(r.purge);
      expect(covered.has(r.table_name), `${r.table_name} 有個資，但刪除測試沒有檢查（加進 LEFT 或 SHORT）`).toBe(true);
    }
    // 有個資卻標成不清的，資料庫自己就不收
    await expect(admin("update data_registry set purge = 'keep' where table_name = 'attendees'")).rejects.toThrow(/data_registry_personal_purge_check/);
  });
});

describe('到期自動刪除（AC-PLT-06）', () => {
  it('活動日後 90 天清名單等個資，中獎清冊留到隔年 3 月 31 日；之後 API 讀不到', async () => {
    const ev = await fullEvent('保存期限', '2000-01-10');
    const before = await left(ev.id);
    for (const [t, n] of Object.entries(before)) expect(n, `${t} 沒有測試資料`).toBeGreaterThan(0);
    wiped.length = 0;

    // 第 90 天的最後一分鐘（台北時間 2000-04-09 23:59）還在
    expect((await run('2000-04-09T23:59:00+08:00')).events).toBe(0);
    expect((await left(ev.id)).attendees).toBe(2);
    // 第 91 天 00:00：名單等個資清掉；得獎者姓名還在
    const r = await run('2000-04-10T00:00:00+08:00');
    expect(r.events).toBe(1);
    expect(r.wipe.map((w) => w.id)).toContain(ev.id);
    const after = await left(ev.id);
    expect(after).toEqual({ ...Object.fromEntries(Object.keys(LEFT).map((t) => [t, 0])), winners: 1 });
    expect((await admin<{ status: string }>('select status from events where id = $1', [ev.id]))[0]!.status).toBe('readonly');
    // 再跑一次不會重複
    expect((await run('2000-04-11T00:00:00+08:00')).events).toBe(0);

    // API 讀不到名單、清冊還有姓名
    const detail = await api('GET', `/api/events/${ev.id}`);
    expect(detail.json.attendees).toEqual([]);
    let csv = (await api('GET', `/api/events/${ev.id}/winners/export`)).text;
    expect(csv).toMatch(/王小明,E001|陳大華,E002/);

    // 隔年 3 月 31 日的最後一分鐘還在；4 月 1 日 00:00 清掉
    expect((await run('2001-03-31T23:59:00+08:00')).winners).toBe(0);
    expect((await run('2001-04-01T00:00:00+08:00')).winners).toBe(1);
    expect((await left(ev.id)).winners).toBe(0);
    csv = (await api('GET', `/api/events/${ev.id}/winners/export`)).text;
    expect(csv).not.toMatch(/王小明|陳大華|E001|E002/);

    // 刪除紀錄：主辦下載得到；操作紀錄有兩次刪除
    const log = await api('GET', '/api/deletions/export');
    expect(log.status).toBe(200);
    expect(log.text).toContain('活動日後 90 天，自動刪除名單等個資');
    expect(log.text).toContain('中獎清冊保存期滿，自動刪除得獎者姓名');
    expect(log.text).toContain('參加者 2');
    const audit = await admin<{ action: string }>("select action from audit_log where event_id = $1 and action = 'data.purge'", [ev.id]);
    expect(audit).toHaveLength(2);
  });

  it('試用活動 30 天沒開通就整場刪除；前 7 天後台看得到刪除日期；已回報匯款的不刪', async () => {
    const trial = (await api('POST', '/api/events', { name: '試用到期', date: '2028-02-01' })).json.event as { id: string };
    const paidLater = (await api('POST', '/api/events', { name: '試用但已回報匯款', date: '2028-02-01' })).json.event as { id: string };
    await api('POST', `/api/events/${trial.id}/attendees`, { name: '試用者' });
    await admin("update events set created_at = '2000-01-01T00:00:00+08:00', event_date = '2000-02-01' where id = any($1)", [[trial.id, paidLater.id]]);
    await admin(`insert into orders (org_id, event_id, tier, people, base_price, rate, session_fee, addon_total, total, status, transfer_last5, created_by)
      values ($1, $2, 't100', 100, 6800, 1, 6800, 0, 6800, 'reported', '12345', $3)`, [orgId, paidLater.id, owner.id]);
    const list = (await api('GET', '/api/events')).json.events as { id: string; trial_delete_at: string }[];
    expect(list.find((e) => e.id === trial.id)!.trial_delete_at).toBe(new Date('2000-01-31T00:00:00+08:00').toISOString());

    expect((await run('2000-01-30T23:59:00+08:00')).trials).toBe(0);
    const r = await run('2000-01-31T00:00:00+08:00');
    expect(r.trials).toBe(1);
    expect(await admin('select 1 from events where id = $1', [trial.id])).toHaveLength(0);
    expect(await admin('select 1 from attendees where event_id = $1', [trial.id])).toHaveLength(0);
    expect(await admin('select 1 from events where id = $1', [paidLater.id])).toHaveLength(1);
    expect((await api('GET', `/api/events/${trial.id}`)).status).toBe(404);
    expect((await api('GET', '/api/deletions/export')).text).toContain('試用 30 天沒有開通，自動刪除整場活動');
  });

  it('處理完 30 天的邀請、放超過 1 天的匯入草稿會清掉', async () => {
    await admin(`insert into org_invites (org_id, email, invited_by, expires_at) values ($1, 'old.invite@example.test', $2, '2000-01-01')`, [orgId, owner.id]);
    const ev = (await api('POST', '/api/events', { name: '草稿', date: '2027-01-22' })).json.event as { id: string };
    const [b] = await admin<{ id: string }>(`insert into import_batches (org_id, event_id, created_by, expected_rows, created_at) values ($1, $2, $3, 1, '2000-01-01') returning id`, [orgId, ev.id, owner.id]);
    await admin(`insert into import_rows (batch_id, org_id, row_no, name) values ($1, $2, 1, '草稿裡的人')`, [b!.id, orgId]);
    await run('2000-02-01T00:00:00+08:00');
    expect(await admin("select 1 from org_invites where email = 'old.invite@example.test'")).toHaveLength(0);
    expect(await admin('select 1 from import_rows where batch_id = $1', [b!.id])).toHaveLength(0);
  });
});

describe('不能刪的不占名額（AC-PLT-06）', () => {
  it('前面有超過 200 場已回報匯款或已付款的試用活動，後面真的到期的照樣刪；有訂單的一場都沒少', async () => {
    const tag = crypto.randomUUID().replace(/-/g, '').slice(0, 6);
    const blocked = (await admin<{ id: string }>(`insert into events (org_id, code, name, event_date, created_at)
      select $1, $2 || lpad(n::text, 4, '0'), '有訂單的試用', '2027-01-22', '2000-01-01T00:00:00+08:00' from generate_series(1, 210) n returning id`, [orgId, tag])).map((r) => r.id);
    await admin(`insert into orders (org_id, event_id, tier, people, base_price, rate, session_fee, addon_total, total, status, transfer_last5, created_by)
      select $1, e, 't100', 100, 6800, 1, 6800, 0, 6800, case when n % 2 = 0 then 'paid' else 'reported' end, '12345', $2 from unnest($3::uuid[]) with ordinality as x(e, n)`, [orgId, owner.id, blocked]);
    const due = (await api('POST', '/api/events', { name: '排在後面的到期試用', date: '2027-01-22' })).json.event as { id: string };
    await admin("update events set created_at = '2000-01-05T00:00:00+08:00' where id = $1", [due.id]);
    try {
      await run('2000-02-10T00:00:00+08:00');
      expect(await admin('select 1 from events where id = $1', [due.id])).toHaveLength(0);
      expect(await admin('select 1 from events where id = any($1::uuid[])', [blocked])).toHaveLength(210);
    } finally {
      await admin('delete from events where id = any($1::uuid[])', [blocked]);
    }
  });
});

describe('還原之後先保留、等人確認的活動', () => {
  it('保留期間內到期也不刪，過了保留的時間才刪；應用程式角色改不了這兩欄', async () => {
    const kept = await fullEvent('改過日期的', '2000-01-10');
    await admin("update events set purge_hold_until = '2001-05-01T00:00:00+08:00' where id = $1", [kept.id]);
    const trial = (await api('POST', '/api/events', { name: '後來才付款的', date: '2027-01-22' })).json.event as { id: string };
    await admin("update events set created_at = '2000-01-01T00:00:00+08:00', trial_hold_until = '2000-03-01T00:00:00+08:00' where id = $1", [trial.id]);
    const alive = async () => (await admin('select 1 from events where id = $1', [trial.id])).length;
    await run('2000-02-20T00:00:00+08:00');
    expect(await alive()).toBe(1);
    // 名單與中獎清冊都已經到期，但還在保留期間
    await run('2001-04-02T00:00:00+08:00');
    expect(await alive()).toBe(0);
    expect(await left(kept.id)).toMatchObject({ attendees: 2, winners: 1 });
    await run('2001-05-01T00:00:00+08:00');
    expect(await left(kept.id)).toMatchObject({ attendees: 0, winners: 0 });
    await expect(asApp({ userId: owner.id, orgId }, (c) => c.query('update events set trial_hold_until = now(), purge_hold_until = now()'))).rejects.toThrow(/permission denied/);
  });

  it('主辦看到的名單與中獎清冊保存日期會跟著保留期限延後', async () => {
    const ev = (await api('POST', '/api/events', { name: '保留中的名單', date: '2027-01-22' })).json.event as { id: string };
    const before = (await api('GET', `/api/events/${ev.id}/data`)).json as { purgeAt: string; winnersPurgeAt: string };
    await admin("update events set purge_hold_until = '2027-05-01T00:00:00Z' where id = $1", [ev.id]);
    const after = (await api('GET', `/api/events/${ev.id}/data`)).json as { purgeAt: string; winnersPurgeAt: string };
    // 名單原本 4 月就到期，延到 5 月；中獎清冊原本就比較晚，不變
    expect(before.purgeAt).toMatch(/^2027-04-/);
    expect(after.purgeAt).toMatch(/^2027-05-01/);
    expect(after.winnersPurgeAt).toBe(before.winnersPurgeAt);
  });

  it('主辦看到的試用刪除日期會跟著延後', async () => {
    const ev = (await api('POST', '/api/events', { name: '保留中的試用', date: '2027-01-22' })).json.event as { id: string };
    await admin("update events set trial_hold_until = '2099-01-01T00:00:00Z' where id = $1", [ev.id]);
    expect((await api('GET', `/api/events/${ev.id}/data`)).json.trialDeleteAt).toMatch(/^2099-01-01/);
  });
});

describe('主辦提早刪除（AC-PLT-06）', () => {
  it('只有擁有者能刪，要打對活動名稱；已開通的清掉個資與清冊姓名、清房間暫存', async () => {
    const ev = await fullEvent('提早刪除', '2027-01-22');
    expect((await api('POST', `/api/events/${ev.id}/delete`, { confirmName: '提早刪除', whole: false }, member)).json.code).toBe('not_owner');
    expect((await api('POST', `/api/events/${ev.id}/delete`, { confirmName: '提早', whole: false })).json.code).toBe('confirm_name');
    expect((await api('POST', `/api/events/${ev.id}/delete`, { whole: false })).json.code).toBe('confirm_name');
    // 別家公司拿不到
    expect((await call('POST', `/api/events/${ev.id}/delete`, { user: other.user, org: other.orgId, body: { confirmName: '提早刪除', whole: false } })).status).toBe(404);
    const data = await api('GET', `/api/events/${ev.id}/data`);
    expect(data.json).toMatchObject({ deleteWhole: false, canDelete: true, purgedAt: null });

    wiped.length = 0;
    const res = await api('POST', `/api/events/${ev.id}/delete`, { confirmName: '提早刪除', whole: false });
    expect(res.json).toMatchObject({ ok: true, deleted: false, cleared: true });
    expect(wiped.map((w) => w.eventId)).toContain(ev.id);
    expect(await left(ev.id)).toEqual(Object.fromEntries(Object.keys(LEFT).map((t) => [t, 0])));
    expect((await api('GET', `/api/events/${ev.id}/data`)).json.purgedAt).toEqual(expect.any(String));
    // 活動還在（訂單、操作紀錄），但只能看
    expect((await api('POST', `/api/events/${ev.id}/attendees`, { name: '再加' })).json.code).toBe('event_closed');
    expect((await api('GET', '/api/deletions/export')).text).toMatch(/主辦提早刪除個資與中獎清冊,提早刪除,[0-9a-f-]+,(?=[^\n]*參加者 2)(?=[^\n]*得獎者姓名 1)[^\n]*,keep-[^,\n]*@example\.test/);
  });

  it('試用的活動整場刪掉', async () => {
    const ev = (await api('POST', '/api/events', { name: '試用直接刪', date: '2027-01-22' })).json.event as { id: string };
    const res = await api('POST', `/api/events/${ev.id}/delete`, { confirmName: '試用直接刪', whole: true });
    expect(res.json).toMatchObject({ deleted: true });
    expect(await admin('select 1 from events where id = $1', [ev.id])).toHaveLength(0);
    const audit = await admin<{ action: string; detail: { name: string } }>("select action, detail from audit_log where org_id = $1 and action = 'event.delete'", [orgId]);
    expect(audit.map((a) => a.detail.name)).toContain('試用直接刪');
  });
});

describe('支援模式（AC-PLT-07）', () => {
  it('沒開啟時平台讀不到；開啟後限時讀得到，每次讀取都記在主辦看得到的操作紀錄；可提早關閉', async () => {
    const ev = await fullEvent('支援模式', '2027-01-22');
    let res = await platform('GET', `/api/platform/events/${ev.id}/support`);
    expect([res.status, res.json.code]).toEqual([403, 'support_not_granted']);
    // 一般主辦打不到平台路徑
    expect((await platform('GET', `/api/platform/events/${ev.id}/support`, undefined, owner)).status).toBe(403);
    // 時間要 1～72 小時
    expect((await api('POST', `/api/events/${ev.id}/support`, { hours: 100 })).status).toBe(400);
    // 別家公司開不了
    expect((await call('POST', `/api/events/${ev.id}/support`, { user: other.user, org: other.orgId, body: {} })).status).toBe(404);

    res = await api('POST', `/api/events/${ev.id}/support`, {});
    expect(res.status).toBe(200);
    const until = Date.parse(res.json.until as string);
    expect(Math.abs(until - (Date.now() + 24 * 3600_000))).toBeLessThan(60_000);
    expect((await api('GET', `/api/events/${ev.id}/data`)).json.supportUntil).toEqual(expect.any(String));
    const overview = (await platform('GET', '/api/platform/overview')).json.events as { id: string; support_until: string | null }[];
    expect(overview.find((e) => e.id === ev.id)!.support_until).toEqual(expect.any(String));

    res = await platform('GET', `/api/platform/events/${ev.id}/support`);
    expect(res.status).toBe(200);
    expect((res.json.attendees as { name: string; checkedIn: boolean }[]).map((a) => [a.name, a.checkedIn])).toEqual([['王小明', true], ['陳大華', true]]);
    expect((res.json.winners as { name: string }[])).toHaveLength(1);
    await platform('GET', `/api/platform/events/${ev.id}/support`);
    const audit = (await api('GET', `/api/audit?event=${ev.id}`)).json.entries as { action: string }[];
    expect(audit.filter((a) => a.action === 'support.access')).toHaveLength(2);
    expect(audit.map((a) => a.action)).toContain('support.open');

    // 提早關閉後讀不到
    expect((await api('DELETE', `/api/events/${ev.id}/support`)).status).toBe(200);
    expect((await platform('GET', `/api/platform/events/${ev.id}/support`)).json.code).toBe('support_not_granted');
    // 過期也讀不到
    await api('POST', `/api/events/${ev.id}/support`, { hours: 1 });
    await admin("update support_grants set expires_at = now() - interval '1 second' where event_id = $1", [ev.id]);
    expect((await platform('GET', `/api/platform/events/${ev.id}/support`)).json.code).toBe('support_not_granted');
    // 平台清單本身沒有個資
    expect((await platform('GET', '/api/platform/overview')).text).not.toContain('王小明');
  });

  it('應用程式角色不能自己開支援、改刪除紀錄、或直接跑可調時鐘的刪除', async () => {
    await expect(asApp({ userId: owner.id, orgId }, (c) => c.query("insert into support_grants (org_id, event_id, opened_by, expires_at) select $1, id, $2, now() + interval '1 day' from events where org_id = $1 limit 1", [orgId, owner.id])))
      .rejects.toThrow(/permission denied/);
    await expect(asApp({ userId: owner.id, orgId }, (c) => c.query('delete from deletion_log'))).rejects.toThrow(/permission denied/);
    await expect(asApp({}, (c) => c.query("select app.retention_run('2100-01-01')"))).rejects.toThrow(/permission denied/);
    await expect(asApp({}, (c) => c.query("select app.purge_event(gen_random_uuid(), 'x', null)"))).rejects.toThrow(/permission denied/);
    await expect(asApp({ userId: owner.id, orgId }, (c) => c.query('update events set purged_at = now()'))).rejects.toThrow(/permission denied/);
  });
});

// 審查回歸（T19）：以下每一條在修正前都會失敗。
describe('審查回歸（T19）', () => {
  it('支援模式只列已揭曉、沒作廢的得獎者（轉動中、整輪取消的看不到）', async () => {
    const ev = await fullEvent('支援只看揭曉', '2027-01-22');
    // 另外抽一輪但不揭曉
    const prize = (await api('POST', `/api/events/${ev.id}/prizes`, { name: '二獎', quantity: 1, perDraw: 1, animation: 'slot' })).json.id as string;
    const x = Math.floor(Date.now() / 1000) + 600;
    const tk = await signRoomToken(SECRET, { e: ev.id, r: 'console', u: owner.id, i: x - 600, x, d: TEST_DEVICE });
    const live = (path: string, body: unknown) => call('POST', `/api/live/${ev.id}/draw/${path}`, { body, headers: { authorization: `Room ${tk}` } });
    const sel = await live('select', { prize });
    expect((await live('start', { prize, epoch: 0, request: crypto.randomUUID(), version: sel.json.version, count: 1 })).status).toBe(200);
    await api('POST', `/api/events/${ev.id}/support`, {});
    const res = await platform('GET', `/api/platform/events/${ev.id}/support`);
    expect((res.json.winners as { prize: string }[]).map((w) => w.prize)).toEqual(['頭獎']);
  });

  it('支援模式只有擁有者能開；一般成員可以關', async () => {
    const ev = (await api('POST', '/api/events', { name: '成員開支援', date: '2027-01-22' })).json.event as { id: string };
    expect((await api('POST', `/api/events/${ev.id}/support`, {}, member)).json.code).toBe('not_owner');
    expect((await api('GET', `/api/events/${ev.id}/data`, undefined, member)).json.canSupport).toBe(false);
    expect((await api('POST', `/api/events/${ev.id}/support`, {})).status).toBe(200);
    expect((await api('DELETE', `/api/events/${ev.id}/support`, undefined, member)).status).toBe(200);
    expect((await platform('GET', `/api/platform/events/${ev.id}/support`)).json.code).toBe('support_not_granted');
  });

  it('確認期間刪除範圍變了就不刪（畫面說只清個資，伺服器判斷是整場刪）', async () => {
    const ev = (await api('POST', '/api/events', { name: '範圍改變', date: '2027-01-22' })).json.event as { id: string };
    const res = await api('POST', `/api/events/${ev.id}/delete`, { confirmName: '範圍改變', whole: false });
    expect([res.status, res.json.code]).toEqual([409, 'scope_changed']);
    expect(await admin('select 1 from events where id = $1', [ev.id])).toHaveLength(1);
    expect((await api('POST', `/api/events/${ev.id}/delete`, { confirmName: '範圍改變' })).json.code).toBe('scope_changed');
  });

  it('已回報匯款的試用活動不顯示整場刪除的時間', async () => {
    const ev = (await api('POST', '/api/events', { name: '回報後不提醒', date: '2027-01-22' })).json.event as { id: string };
    await admin(`insert into orders (org_id, event_id, tier, people, base_price, rate, session_fee, addon_total, total, status, transfer_last5, created_by)
      values ($1, $2, 't100', 100, 6800, 1, 6800, 0, 6800, 'reported', '12345', $3)`, [orgId, ev.id, owner.id]);
    expect((await api('GET', `/api/events/${ev.id}/data`)).json.trialDeleteAt).toBeNull();
    const list = (await api('GET', '/api/events')).json.events as { id: string; trial_delete_at: string | null }[];
    expect(list.find((e) => e.id === ev.id)!.trial_delete_at).toBeNull();
  });

  it('個資刪除後不能再寫入作答、名單、報到（和刪除互斥，不會留下沒人清的資料）', async () => {
    const ev = await fullEvent('刪後不能寫', '2027-01-22');
    const [game] = await admin<{ id: string }>('select id from quiz_games where event_id = $1', [ev.id]);
    expect((await api('POST', `/api/events/${ev.id}/delete`, { confirmName: '刪後不能寫', whole: false })).status).toBe(200);
    await expect(admin(`insert into quiz_answers (game_id, org_id, event_id, idx, attendee_id, choice, time_ms, observed_ms, correct, points)
      values ($1, $2, $3, 1, $4, 1, 100, 100, true, 10)`, [game!.id, orgId, ev.id, ev.attendees[0]])).rejects.toThrow(/fafa:event_closed/);
    await expect(admin(`select app.attendee_insert($1, $2, '{"name":"晚到"}'::jsonb, 'manual', $3, null)`, [orgId, ev.id, owner.id])).rejects.toThrow(/fafa:event_closed/);
  });

  it('座位圖（可能印著姓名）跟著個資一起刪', async () => {
    const ev = await fullEvent('座位圖', '2027-01-22');
    expect((await call('PUT', `/api/events/${ev.id}/assets/seatmap`, { user: owner, org: orgId, raw: solidPng([1, 2, 3]) })).status).toBe(200);
    expect(await admin("select 1 from event_assets where event_id = $1 and kind = 'seatmap'", [ev.id])).toHaveLength(1);
    await api('POST', `/api/events/${ev.id}/delete`, { confirmName: '座位圖', whole: false });
    expect(await admin("select 1 from event_assets where event_id = $1 and kind = 'seatmap'", [ev.id])).toHaveLength(0);
  });

  it('房間沒清到的留在待清清單，排程再試；清到才算完成', async () => {
    const { room } = await import('./api-client');
    const { retryRoomWipes } = await import('../src/scheduled');
    const { env } = await import('./api-client');
    const ev = await fullEvent('房間重試', '2027-01-22');
    room.wipeOk = false;
    try {
      expect((await api('POST', `/api/events/${ev.id}/delete`, { confirmName: '房間重試', whole: false })).json.cleared).toBe(false);
    } finally { room.wipeOk = true; }
    expect((await admin<{ done_at: string | null }>('select done_at from room_wipes where event_id = $1', [ev.id]))[0]!.done_at).toBeNull();
    wiped.length = 0;
    // 只跑「再清房間」這一段：整個排程會用現在的時間刪到其他測試檔的資料
    const r = await retryRoomWipes(env());
    expect(wiped.map((w) => w.eventId)).toContain(ev.id);
    expect(r.retried).toBeGreaterThan(0);
    expect((await admin<{ done_at: string | null }>('select done_at from room_wipes where event_id = $1', [ev.id]))[0]!.done_at).not.toBeNull();
  });

  it('整場刪除後，主辦仍看得到平台讀過名單的紀錄', async () => {
    const ev = (await api('POST', '/api/events', { name: '試用支援後刪', date: '2027-01-22' })).json.event as { id: string };
    await api('POST', `/api/events/${ev.id}/support`, {});
    await platform('GET', `/api/platform/events/${ev.id}/support`);
    expect((await api('POST', `/api/events/${ev.id}/delete`, { confirmName: '試用支援後刪', whole: true })).json.deleted).toBe(true);
    const rows = await admin<{ action: string; detail: { name: string } }>("select action, detail from audit_log where org_id = $1 and event_id is null and action = 'support.access'", [orgId]);
    expect(rows.map((r) => r.detail.name)).toContain('試用支援後刪');
    // 操作紀錄裡的操作人顯示成平台人員，不是「已離開的成員」
    const csv = (await api('GET', '/api/audit/export')).text;
    expect(csv).toMatch(/平台支援人員（[0-9a-f]{8}）/);
  });

  it('刪除紀錄寫出是哪一位擁有者刪的，下載本身也留操作紀錄', async () => {
    const csv = (await api('GET', '/api/deletions/export')).text;
    expect(csv).toContain(`,${owner.email}`);
    expect(await admin("select 1 from audit_log where org_id = $1 and action = 'deletions.export'", [orgId])).not.toHaveLength(0);
  });

  it('排程裡一場出錯不會讓整批回滾', async () => {
    const good = await fullEvent('排程好的', '2000-03-01');
    const bad = await fullEvent('排程壞的', '2000-03-01');
    // 讓壞的那場在刪除時出錯（測試用的觸發器）
    await admin(`create function public.t19_boom() returns trigger language plpgsql as $$ begin if old.event_id = '${bad.id}' then raise exception 'boom'; end if; return old; end $$`);
    await admin('create trigger t19_boom before delete on public.attendees for each row execute function public.t19_boom()');
    try {
      const r = await run('2000-06-01T00:00:00+08:00');
      expect(r.events).toBeGreaterThanOrEqual(1);
      expect((r as unknown as { failed: number }).failed).toBeGreaterThanOrEqual(1);
      expect((await left(good.id)).attendees).toBe(0);
      expect((await left(bad.id)).attendees).toBe(2);
    } finally {
      await admin('drop trigger t19_boom on public.attendees');
      await admin('drop function public.t19_boom()');
    }
    // 拿掉觸發器後下一次排程接著把它刪掉
    await run('2000-06-01T01:00:00+08:00');
    expect((await left(bad.id)).attendees).toBe(0);
  });
});
