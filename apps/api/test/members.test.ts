import { describe, expect, it } from 'vitest';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { OPEN_FUNCTIONS_SQL, TABLES_SQL } from '../../../scripts/ops/db-checks.mjs';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// T04：成員、邀請與組織隔離的資料庫規則（AC-PLT-01、02、08）。需要本機 Supabase。

const one = async <T>(ctx: { userId?: string; orgId?: string }, sql: string, params: unknown[] = []): Promise<T> =>
  asApp(ctx, async (c) => (await c.query(sql, params)).rows[0] as T);
const rows = async <T>(ctx: { userId?: string; orgId?: string }, sql: string, params: unknown[] = []): Promise<T[]> =>
  asApp(ctx, async (c) => (await c.query(sql, params)).rows as T[]);

async function orgWithOwner(name = '甲公司') {
  const owner = await createUser('owner');
  const { id: orgId } = await one<{ id: string }>({ userId: owner.id }, 'select app.create_org($1) as id', [name]);
  return { owner, orgId, ctx: { userId: owner.id, orgId } };
}

async function addMember(org: { ctx: { userId: string; orgId: string } }, user: TestUser) {
  const { id } = await one<{ id: string }>(org.ctx, 'select app.invite_member($1) as id', [user.email]);
  await one({ userId: user.id }, 'select app.accept_invite($1)', [id]);
  return id;
}

async function makeEvent(ctx: { userId: string; orgId: string }) {
  const code = `t${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const { id } = await one<{ id: string }>(ctx, "insert into events (org_id, code, name, event_date) values ($1, $2, '測試', '2027-01-22') returning id", [ctx.orgId, code]);
  await one(ctx, "select app.add_attendee($1, '{\"name\": \"測試員工\"}', 'manual')", [id]);
  return id;
}

describe('組織隔離：資料庫自己確認成員資格', () => {
  it('別的組織的人就算把「目前組織」設成甲公司，也讀不到、寫不進任何資料', async () => {
    const a = await orgWithOwner('甲公司');
    const b = await orgWithOwner('乙公司');
    const eventId = await makeEvent(a.ctx);
    const forged = { userId: b.owner.id, orgId: a.orgId };

    expect(await rows(forged, 'select id from events')).toEqual([]);
    expect(await rows(forged, 'select id from attendees')).toEqual([]);
    expect(await rows(forged, 'select id from audit_log')).toEqual([]);
    expect(await rows(forged, 'select id from org_invites')).toEqual([]);
    expect(await rows(forged, 'select user_id from org_members where org_id = $1', [a.orgId])).toEqual([]);
    expect(await rows(forged, 'select id from orgs where id = $1', [a.orgId])).toEqual([]);
    expect(await rows(forged, 'select * from app.org_member_list()')).toEqual([]);
    expect(await rows(forged, 'select * from app.audit_list(null, null, 100)')).toEqual([]);

    await expect(one(forged, "insert into events (org_id, code, name, event_date) values ($1, 'forged01', 'x', '2027-01-01')", [a.orgId])).rejects.toThrow(/row-level security/);
    // 參加者只能經由函式新增；函式會確認活動屬於「自己真的是成員」的組織
    await expect(one(forged, "insert into attendees (org_id, event_id, short_id, name) values ($1, $2, 99, 'x')", [a.orgId, eventId])).rejects.toThrow(/permission denied/);
    await expect(one(forged, "select app.add_attendee($1, '{\"name\": \"x\"}', 'manual')", [eventId])).rejects.toThrow('fafa:event_not_found');
    await expect(one(forged, "select * from app.import_start($1, 'x.csv', 1)", [eventId])).rejects.toThrow('fafa:event_not_found');
    await expect(one(forged, 'select app.import_undo($1, $1)', [eventId])).rejects.toThrow('fafa:event_not_found');
    await expect(one(forged, 'select app.open_checkin($1)', [eventId])).rejects.toThrow('fafa:event_not_found');
    await expect(one(forged, "select app.copy_event($1, 'forged02', 'x', '2027-01-01')", [eventId])).rejects.toThrow('fafa:event_not_found');
    expect(await rows(forged, 'select * from app.roster_usage($1)', [eventId])).toEqual([]);
    expect(await rows(forged, 'select * from app.import_last($1)', [eventId])).toEqual([]);
    await expect(one(forged, "insert into audit_log (org_id, actor_user_id, action) values ($1, $2, 'x')", [a.orgId, b.owner.id])).rejects.toThrow(/permission denied/);
    await expect(one(forged, "select app.audit_write('event.create', $1, '{}')", [eventId])).rejects.toThrow('fafa:not_member');
    const upd = await asApp(forged, async (c) => (await c.query("update events set name = '被改了' where id = $1", [eventId])).rowCount);
    expect(upd).toBe(0);
    await expect(one(forged, 'select app.invite_member($1)', ['x@example.test'])).rejects.toThrow('fafa:not_member');
    await expect(one(forged, 'select app.remove_member($1)', [a.owner.id])).rejects.toThrow('fafa:not_member');
    await expect(one(forged, 'select app.leave_org()')).rejects.toThrow('fafa:not_member');
  });

  it('每張有 org_id 的資料表都擋得住假冒的組織；之後新增的表會自動被檢查', async () => {
    const a = await orgWithOwner('甲公司');
    const b = await orgWithOwner('乙公司');
    await makeEvent(a.ctx);
    await one(a.ctx, 'select app.invite_member($1)', ['someone-pending@example.test']);
    // 匯入到一半的草稿（暫存的名單）也要有資料
    const eventOfA = (await rows<{ id: string }>(a.ctx, 'select id from events'))[0]!.id;
    const { batch } = await one<{ batch: string }>(a.ctx, "select batch from app.import_start($1, 'x.csv', 1)", [eventOfA]);
    await one(a.ctx, `select app.import_add_rows($1, '[{"row_no": 1, "name": "暫存的人"}]')`, [batch]);
    // 有驗證碼的參加者
    await one(a.ctx, `select app.add_attendee($1, '{"name": "有驗證碼的人", "verify_code": "TREE88"}', 'manual')`, [eventOfA]);
    // 主視覺的圖
    await one(a.ctx, "select app.set_event_asset($1, 'logo', 'image/png', '\\x89504e470d0a1a0a00'::bytea)", [eventOfA]);
    // 一張全螢幕圖片
    await one(a.ctx, "select app.stage_image_add($1, '菜單', 'image/png', '\\x89504e470d0a1a0a00'::bytea)", [eventOfA]);
    // 報到站連結、登入的報到站、一筆報到紀錄
    const link = await one<{ key: string; pin: string }>(a.ctx, "select key, pin from app.create_staff_link($1, '入口')", [eventOfA]);
    await one(a.ctx, 'select app.open_checkin($1)', [eventOfA]);
    const codeOfA = (await rows<{ code: string }>(a.ctx, 'select code from events where id = $1', [eventOfA]))[0]!.code;
    const { token } = await one<{ token: string }>({}, 'select token from app.station_login($1, $2, $3, $4)', [codeOfA, link.key, link.pin, '手機']);
    await one({}, "select app.station_walk_in($1, gen_random_uuid(), '{\"name\": \"現場來賓\"}')", [token]);
    // 再掃一次同一個人（已經報到過）：留下一筆「處理過的請求」
    const guest = (await asAdmin(async (c) => (await c.query("select id from attendees where event_id = $1 and source = 'walk_in'", [eventOfA])).rows))[0].id as string;
    await one({}, 'select app.station_checkin_attendee($1, gen_random_uuid(), $2)', [token, guest]);
    // 報到站補傳一筆沒有網路時記的報到：留下一筆離線紀錄
    await one({}, `select app.station_sync($1, 'aaaaaaaaaaaaaaaa', jsonb_build_array(jsonb_build_object('seq', 1, 'id', gen_random_uuid(), 'kind', 'checkin', 'method', 'qr', 's', 999, 'at', now(), 'since', 5, 'prev', repeat('0', 64), 'hash', repeat('a', 64), 'hashOk', false)))`, [token]);
    // 自助報到輸入錯誤：留下一筆失敗次數
    await one({}, "select app.self_checkin($1, 'X1', '不存在', 'device-0123456789abcdef', gen_random_uuid(), false)", [codeOfA]);
    // 抽獎：一個有圖片的獎項、一輪已經揭曉的抽獎
    const { prize } = await one<{ prize: string }>(a.ctx, `select app.prize_save($1, null, '頭獎', 2, 1, null, null, 'slot', '{"requireEligible":false,"categories":[],"departments":[],"tags":[],"hiredOnOrBefore":null,"requireCheckedIn":true,"excludeWinners":true}', null) as prize`, [eventOfA]);
    await one(a.ctx, "select app.set_prize_image($1, $2, 'image/png', '\\x89504e470d0a1a0a00'::bytea)", [eventOfA, prize]);
    const { started } = await one<{ started: { draw: string } }>({}, 'select app.draw_start($1, $2, $3, 0, gen_random_uuid(), 1, 1, false) as started', [eventOfA, a.owner.id, prize]);
    await one({}, 'select app.draw_reveal($1, $2, $3, 0)', [eventOfA, a.owner.id, started.draw]);
    // 得獎者先領獎再取消領取（留下兩筆領取紀錄），然後作廢：留下一筆作廢紀錄
    const won = (await asAdmin(async (c) => (await c.query('select id from winners where draw_id = $1', [started.draw])).rows))[0].id as string;
    const claimId = crypto.randomUUID();
    await one({}, 'select app.station_claim($1, $2, $3)', [token, claimId, won]);
    await one({}, 'select app.station_claim_cancel($1, gen_random_uuid(), $2, $3)', [token, won, claimId]);
    await one({}, "select app.winner_void($1, $2, $3, 0, 'absent', false)", [eventOfA, a.owner.id, won]);
    // 問答：一份有圖片的題庫、一場問答與一筆答案
    const quiz = (await one<{ id: string }>(a.ctx, "select app.quiz_save($1, null, '暖身', null) as id", [eventOfA])).id;
    await one(a.ctx, `select app.quiz_set_questions($1, $2, '[{"kind":"single","text":"幾歲","options":["1","2"],"answer":0,"limit":10,"points":"standard"}]'::jsonb, 1)`, [eventOfA, quiz]);
    await one(a.ctx, "select app.set_company_font($1, '甲公司字型', 'font/woff2', '\\x774f4632000100000000003000010000'::bytea, true)", [eventOfA]);
    const question = (await asAdmin(async (c) => (await c.query('select id from questions where quiz_id = $1', [quiz])).rows))[0].id as string;
    await one(a.ctx, "select app.set_question_image($1, $2, 'image/png', '\\x89504e470d0a1a0a00'::bytea)", [eventOfA, question]);
    const game = (await one<{ v: { game: string } }>({}, "select app.quiz_game_start($1, $2, $3, 0, gen_random_uuid(), 'solo', null, 5) as v", [eventOfA, a.owner.id, quiz])).v.game;
    await one({}, `select app.quiz_record($3, $1, 0, jsonb_build_array(jsonb_build_object('a', $2::uuid, 'c', 0, 't', 100, 'r', 100, 'o', 100, 'ok', true, 'p', 1000)))`, [game, guest, eventOfA]);
    // 團康遊戲：打開、開一場（規則由 party.test.ts 測）
    await one(a.ctx, 'select app.party_set($1, true)', [eventOfA]);
    await one({}, "select app.party_start($1, $2, 'rps', 0, gen_random_uuid(), '{}'::jsonb)", [eventOfA, a.owner.id]);
    // 照片牆：設定與一張照片（規則由 photos.test.ts 測）
    await asAdmin(async (c) => {
      await c.query('insert into photo_walls (event_id, org_id) values ($1, $2)', [eventOfA, a.orgId]);
      await c.query("insert into wall_photos (event_id, org_id, attendee_id, status, bytes, hash) values ($1, $2, $3, 'on', '\\xffd8ff00'::bytea, repeat('a', 16))", [eventOfA, a.orgId, guest]);
    });
    // 退回並清除過一輪（規則由 retreat.test.ts 測）
    await asAdmin((c) => c.query("insert into cleared_rounds (org_id, event_id, round, counts, was, keep_until) values ($1, $2, 0, '{}', '{}', now() + interval '7 days')", [a.orgId, eventOfA]));
    // 離線補傳：當過主控的控台、一筆補傳的紀錄、一筆對帳（內容由 control-sync.test.ts 測；這裡只要有甲公司的資料）
    await asAdmin(async (c) => {
      await c.query("insert into control_holders (event_id, org_id, device, epoch) values ($1, $2, 'c-' || repeat('a', 40), 0)", [eventOfA, a.orgId]);
      await c.query(`insert into control_records (event_id, org_id, device, seq, id, kind, epoch, at, since, prev, hash, hash_ok, linked, data, result, uploaded_by)
        values ($1, $2, 'c-' || repeat('a', 40), 1, gen_random_uuid(), 'claim', 0, now(), 0, repeat('0', 64), repeat('1', 64), true, true, '{}', 'skipped:error', $3)`, [eventOfA, a.orgId, a.owner.id]);
      // 一張訂單（下單與開通的規則由 orders.test.ts 測）
      await c.query(`insert into orders (org_id, event_id, tier, people, base_price, rate, session_fee, addon_total, total, created_by)
        values ($1, $2, 't100', 100, 6800, 1, 6800, 0, 6800, $3)`, [a.orgId, eventOfA, a.owner.id]);
      await c.query("insert into platform_audit (actor_user_id, action, org_id, target) values ($1, 'org.discount', $2, 'members-test')", [a.owner.id, a.orgId]);
      // 支援模式的授權與一筆刪除紀錄（規則由 retention.test.ts 測）
      await c.query("insert into support_grants (org_id, event_id, opened_by, expires_at) values ($1, $2, $3, now() + interval '1 hour')", [a.orgId, eventOfA, a.owner.id]);
      await c.query(`insert into deletion_log (org_id, event_id, event_name, kind, counts) values ($1, $2, '測試', 'host_purge', '{"attendees": 1}')`, [a.orgId, eventOfA]);
      // 現場電腦回報的錯誤（規則由 onsite-watch.test.ts 測）
      await c.query("select app.device_errors_add($1, 'console', 'aaaaaaaa', '[{\"name\": \"TypeError\"}]'::jsonb)", [eventOfA]);
      await c.query("select app.reconcile_add($1, $2, 'chain_gap', 'members-test', null, null, null, null, 'c-' || repeat('a', 40), 1, '{\"reason\": \"apply\"}'::jsonb)", [a.orgId, eventOfA]);
    });
    await one({ userId: a.owner.id, orgId: a.orgId }, "select app.intro_save($1, null, 'host', '主持人', '', '', 'none', null, null)", [eventOfA]);
    // 舞台配對：一組等待中的配對碼
    await one({}, "select app.stage_pair_begin($1, repeat('a', 64), null)", [eventOfA]);
    const tables = await asAdmin(async (c) =>
      (await c.query("select table_name from information_schema.columns where table_schema = 'public' and column_name = 'org_id' order by 1")).rows.map((r) => r.table_name as string),
    );
    expect(tables).toEqual(expect.arrayContaining(['prizes', 'prize_images', 'draws', 'draw_actions', 'winners', 'winner_actions', 'prize_claims', 'events', 'attendees', 'audit_log', 'org_members', 'org_invites', 'import_batches', 'import_rows', 'event_assets', 'stage_images', 'intros', 'staff_links', 'stations', 'checkin_events', 'checkin_replays', 'offline_records', 'self_checkin_failures', 'quizzes', 'questions', 'question_images', 'quiz_games', 'quiz_answers']));
    for (const t of tables) {
      // 先確定甲公司在這張表真的有資料，不然「讀到 0 筆」什麼都沒證明
      const real = await asAdmin(async (c) => (await c.query(`select count(*)::int as n from public."${t}" where org_id = $1`, [a.orgId])).rows[0].n as number);
      expect(real, `${t} 在測試裡沒有甲公司的資料，請在這個測試補上`).toBeGreaterThan(0);
      const seen = await asApp({ userId: b.owner.id, orgId: a.orgId }, async (c) => {
        try {
          return (await c.query(`select count(*)::int as n from public."${t}" where org_id = $1`, [a.orgId])).rows[0].n as number;
        } catch (e) {
          if (/permission denied/.test((e as Error).message)) return 0; // 應用程式角色根本沒有讀取權限也算擋住
          throw e;
        }
      });
      expect(seen, `${t} 被假冒的組織讀到資料`).toBe(0);
    }
  });

  it('每張資料表都開了資料列權限、都登記在資料分類表', async () => {
    const info = await asAdmin(async (c) =>
      (await c.query(TABLES_SQL)).rows as { t: string; rls: boolean; registered: boolean }[],
    );
    expect(info.length).toBeGreaterThan(5);
    for (const r of info) {
      expect(r.rls, `${r.t} 沒開資料列權限`).toBe(true);
      expect(r.registered, `${r.t} 沒登記在 data_registry`).toBe(true);
    }
  });

  it('app 的函式都不開放給公開金鑰或一般登入者執行', async () => {
    const open = await asAdmin(async (c) =>
      (await c.query(OPEN_FUNCTIONS_SQL)).rows.map((r) => r.proname),
    );
    expect(open).toEqual([]);
  });
});

describe('邀請與成員', () => {
  it('擁有者邀請 Email，對方用同一個已驗證的 Email 才能接受', async () => {
    const a = await orgWithOwner();
    const invitee = await createUser('invitee');
    const stranger = await createUser('stranger');
    const { id } = await one<{ id: string }>(a.ctx, 'select app.invite_member($1) as id', [invitee.email.toUpperCase()]);

    expect(await rows({ userId: stranger.id }, 'select id from app.my_invites()')).toEqual([]);
    await expect(one({ userId: stranger.id }, 'select app.accept_invite($1)', [id])).rejects.toThrow('fafa:invite_not_found');
    expect(await rows({ userId: invitee.id }, 'select id from app.my_invites()')).toEqual([{ id }]);

    await one({ userId: invitee.id }, 'select app.accept_invite($1)', [id]);
    const members = await rows<{ user_id: string; role: string; email: string }>(a.ctx, 'select * from app.org_member_list()');
    expect(members.map((m) => [m.user_id, m.role])).toEqual([[a.owner.id, 'owner'], [invitee.id, 'member']]);
    // 用過的邀請不能再用
    await expect(one({ userId: invitee.id }, 'select app.accept_invite($1)', [id])).rejects.toThrow('fafa:invite_not_found');
  });

  it('信箱還沒驗證的帳號看不到也接受不了邀請', async () => {
    const a = await orgWithOwner();
    const unconfirmed = await createUser('unconfirmed', { confirmed: false });
    const { id } = await one<{ id: string }>(a.ctx, 'select app.invite_member($1) as id', [unconfirmed.email]);
    expect(await rows({ userId: unconfirmed.id }, 'select id from app.my_invites()')).toEqual([]);
    await expect(one({ userId: unconfirmed.id }, 'select app.accept_invite($1)', [id])).rejects.toThrow('fafa:invite_not_found');
  });

  it('撤回、婉拒、到期的邀請都不能接受；重新邀請會關掉舊的', async () => {
    const a = await orgWithOwner();
    const u = await createUser('u');
    const first = (await one<{ id: string }>(a.ctx, 'select app.invite_member($1) as id', [u.email])).id;
    const second = (await one<{ id: string }>(a.ctx, 'select app.invite_member($1) as id', [u.email])).id;
    await expect(one({ userId: u.id }, 'select app.accept_invite($1)', [first])).rejects.toThrow('fafa:invite_not_found');

    await one(a.ctx, 'select app.revoke_invite($1)', [second]);
    await expect(one({ userId: u.id }, 'select app.accept_invite($1)', [second])).rejects.toThrow('fafa:invite_not_found');

    const third = (await one<{ id: string }>(a.ctx, 'select app.invite_member($1) as id', [u.email])).id;
    await asAdmin((c) => c.query("update org_invites set expires_at = now() - interval '1 minute' where id = $1", [third]));
    await expect(one({ userId: u.id }, 'select app.accept_invite($1)', [third])).rejects.toThrow('fafa:invite_not_found');

    const fourth = (await one<{ id: string }>(a.ctx, 'select app.invite_member($1) as id', [u.email])).id;
    await one({ userId: u.id }, 'select app.decline_invite($1)', [fourth]);
    await expect(one({ userId: u.id }, 'select app.accept_invite($1)', [fourth])).rejects.toThrow('fafa:invite_not_found');
    expect(await rows(a.ctx, 'select user_id from app.org_member_list()')).toHaveLength(1);
  });

  it('一般成員不能邀請、撤回、移除、改角色，也看不到邀請名單', async () => {
    const a = await orgWithOwner();
    const member = await createUser('member');
    const other = await createUser('other');
    await addMember(a, member);
    const pending = (await one<{ id: string }>(a.ctx, 'select app.invite_member($1) as id', [other.email])).id;
    const m = { userId: member.id, orgId: a.orgId };
    await expect(one(m, 'select app.invite_member($1)', ['x@example.test'])).rejects.toThrow('fafa:not_owner');
    await expect(one(m, 'select app.revoke_invite($1)', [pending])).rejects.toThrow('fafa:not_owner');
    await expect(one(m, 'select app.remove_member($1)', [a.owner.id])).rejects.toThrow('fafa:not_owner');
    await expect(one(m, "select app.set_member_role($1, 'owner')", [member.id])).rejects.toThrow('fafa:not_owner');
    expect(await rows(m, 'select id from org_invites')).toEqual([]);
    // 但一般成員可以管理活動
    expect(await makeEvent(m)).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('被移除的成員馬上讀寫不到任何資料', async () => {
    const a = await orgWithOwner();
    const member = await createUser('member');
    await addMember(a, member);
    const eventId = await makeEvent(a.ctx);
    const m = { userId: member.id, orgId: a.orgId };
    expect(await rows(m, 'select id from events')).toHaveLength(1);

    await one(a.ctx, 'select app.remove_member($1)', [member.id]);
    expect(await rows(m, 'select id from events')).toEqual([]);
    expect(await rows(m, 'select id from attendees')).toEqual([]);
    expect(await one<{ s: unknown }>(m, 'select app.event_secret_in_org($1) as s', [eventId])).toEqual({ s: null });
    await expect(one(m, "select app.add_attendee($1, '{\"name\": \"x\"}', 'manual')", [eventId])).rejects.toThrow('fafa:event_not_found');
  });

  it('組織至少要有一位擁有者；一個人只能擁有一個組織', async () => {
    const a = await orgWithOwner();
    const member = await createUser('member');
    await addMember(a, member);
    await expect(one(a.ctx, 'select app.leave_org()')).rejects.toThrow('fafa:last_owner');
    await expect(one(a.ctx, "select app.set_member_role($1, 'member')", [a.owner.id])).rejects.toThrow('fafa:last_owner');
    await expect(one(a.ctx, 'select app.remove_member($1)', [a.owner.id])).rejects.toThrow('fafa:use_leave');
    await expect(one({ userId: a.owner.id }, 'select app.create_org($1)', ['第二個'])).rejects.toThrow('fafa:already_owner');

    await one(a.ctx, "select app.set_member_role($1, 'owner')", [member.id]);
    await one(a.ctx, 'select app.leave_org()');
    const left = await rows<{ user_id: string; role: string }>({ userId: member.id, orgId: a.orgId }, 'select user_id, role from app.org_member_list()');
    expect(left.map((m) => [m.user_id, m.role])).toEqual([[member.id, 'owner']]);

    // 已經擁有別的組織的人不能再被設成擁有者
    const b = await orgWithOwner('乙公司');
    await addMember({ ctx: { userId: member.id, orgId: a.orgId } }, b.owner);
    await expect(one({ userId: member.id, orgId: a.orgId }, "select app.set_member_role($1, 'owner')", [b.owner.id])).rejects.toThrow('fafa:already_owner');
  });

  it('已經是成員的人不能再邀請；Email 格式不對會被擋', async () => {
    const a = await orgWithOwner();
    await expect(one(a.ctx, 'select app.invite_member($1)', [a.owner.email])).rejects.toThrow('fafa:already_member');
    await expect(one(a.ctx, 'select app.invite_member($1)', ['不是信箱'])).rejects.toThrow('fafa:bad_email');
  });
});

describe('操作紀錄', () => {
  it('成員異動都留下誰、何時、做了什麼，而且不含 Email', async () => {
    const a = await orgWithOwner();
    const member = await createUser('member');
    await addMember(a, member);
    await one(a.ctx, "select app.set_member_role($1, 'owner')", [member.id]);
    await one(a.ctx, "select app.set_member_role($1, 'member')", [member.id]);
    await one(a.ctx, 'select app.remove_member($1)', [member.id]);
    const log = await rows<{ action: string; actor_user_id: string; detail: Record<string, unknown>; created_at: Date }>(a.ctx, 'select * from app.audit_list(null, null, 100)');
    expect(log.map((l) => l.action).reverse()).toEqual(['org.create', 'member.invite', 'member.join', 'member.role', 'member.role', 'member.remove']);
    expect(log.find((l) => l.action === 'member.join')!.actor_user_id).toBe(member.id);
    expect(log.find((l) => l.action === 'member.remove')!.detail).toMatchObject({ user_id: member.id });
    expect(JSON.stringify(log.map((l) => l.detail))).not.toContain('@');
    for (const l of log) expect(l.created_at).toBeInstanceOf(Date);
  });

  it('應用程式不能直接寫紀錄，只能經由限定動作的入口；也不能改或刪', async () => {
    const a = await orgWithOwner();
    const b = await orgWithOwner('乙公司');
    const other = await createUser('other');
    const eventOfB = await makeEvent(b.ctx);
    await expect(one(a.ctx, "insert into audit_log (org_id, actor_user_id, action) values ($1, $2, 'x')", [a.orgId, other.id])).rejects.toThrow(/permission denied/);
    await expect(one(a.ctx, "insert into audit_log (org_id, actor_user_id, action) values ($1, $2, 'member.remove')", [a.orgId, a.owner.id])).rejects.toThrow(/permission denied/);
    // 不在清單裡的動作（例如假造「移除成員」）寫不進去
    await expect(one(a.ctx, "select app.audit_write('member.remove', null, '{}')")).rejects.toThrow('fafa:bad_action');
    // 不能把別的組織的活動掛到自己的紀錄上
    await expect(one(a.ctx, "select app.audit_write('audit.export', $1, '{}')", [eventOfB])).rejects.toThrow('fafa:event_not_found');
    await one(a.ctx, "select app.audit_write('audit.export', null, '{\"rows\":1}')");
    const last = await asAdmin(async (c) => (await c.query('select actor_user_id, action from audit_log where org_id = $1 order by id desc limit 1', [a.orgId])).rows[0]);
    expect(last).toEqual({ actor_user_id: a.owner.id, action: 'audit.export' });
    await expect(one(a.ctx, "update audit_log set action = 'x' where org_id = $1", [a.orgId])).rejects.toThrow(/permission denied/);
    await expect(one(a.ctx, 'delete from audit_log where org_id = $1', [a.orgId])).rejects.toThrow(/permission denied/);
    await expect(one(a.ctx, 'truncate audit_log')).rejects.toThrow(/permission denied/);
  });
});

describe('審查補的規則', () => {
  it('一個人不能同時成為兩個組織的擁有者：兩邊同時升級只會成功一個', async () => {
    for (let round = 0; round < 3; round++) {
      const a = await orgWithOwner('甲公司');
      const b = await orgWithOwner('乙公司');
      const x = await createUser('x');
      await addMember(a, x);
      await addMember(b, x);
      const results = await Promise.allSettled([
        one(a.ctx, "select app.set_member_role($1, 'owner')", [x.id]),
        one(b.ctx, "select app.set_member_role($1, 'owner')", [x.id]),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason.message).toContain('fafa:already_owner');
      const owned = await asAdmin(async (c) => (await c.query("select count(*)::int as n from org_members where user_id = $1 and role = 'owner'", [x.id])).rows[0].n);
      expect(owned).toBe(1);
    }
  });

  it('資料庫本身不允許同一個人有兩筆擁有者（就算繞過函式）', async () => {
    const a = await orgWithOwner('甲公司');
    const b = await orgWithOwner('乙公司');
    await expect(asAdmin((c) => c.query("insert into org_members (org_id, user_id, role) values ($1, $2, 'owner')", [b.orgId, a.owner.id])))
      .rejects.toThrow(/org_members_one_owner_idx/);
  });

  it('自己建立組織和被別人升為擁有者同時發生，也只會成功一個', async () => {
    const a = await orgWithOwner('甲公司');
    const x = await createUser('x');
    await addMember(a, x);
    const results = await Promise.allSettled([
      one(a.ctx, "select app.set_member_role($1, 'owner')", [x.id]),
      one({ userId: x.id }, 'select app.create_org($1)', ['自己的公司']),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const owned = await asAdmin(async (c) => (await c.query("select count(*)::int as n from org_members where user_id = $1 and role = 'owner'", [x.id])).rows[0].n);
    expect(owned).toBe(1);
  });

  it('移除或離開時，這個人還沒接受的邀請一併失效，不能拿舊邀請再加入', async () => {
    const a = await orgWithOwner();
    const m = await createUser('m');
    await addMember(a, m);
    // 模擬「重新邀請」和「接受舊邀請」同時發生後留下的一張有效邀請
    const stray = await asAdmin(async (c) => (await c.query('insert into org_invites (org_id, email, invited_by) values ($1, $2, $3) returning id', [a.orgId, m.email, a.owner.id])).rows[0].id as string);
    await one(a.ctx, 'select app.remove_member($1)', [m.id]);
    await expect(one({ userId: m.id }, 'select app.accept_invite($1)', [stray])).rejects.toThrow('fafa:invite_not_found');
    expect(await rows({ userId: m.id }, 'select id from app.my_invites()')).toEqual([]);

    // 離開也一樣
    await addMember(a, m);
    const stray2 = await asAdmin(async (c) => (await c.query('insert into org_invites (org_id, email, invited_by) values ($1, $2, $3) returning id', [a.orgId, m.email, a.owner.id])).rows[0].id as string);
    await one({ userId: m.id, orgId: a.orgId }, 'select app.leave_org()');
    await expect(one({ userId: m.id }, 'select app.accept_invite($1)', [stray2])).rejects.toThrow('fafa:invite_not_found');
  });

  it('已經是成員的人接受另一張邀請：不會多一筆「加入組織」，邀請也都關掉', async () => {
    const a = await orgWithOwner();
    const m = await createUser('m');
    await addMember(a, m);
    const stray = await asAdmin(async (c) => (await c.query('insert into org_invites (org_id, email, invited_by) values ($1, $2, $3) returning id', [a.orgId, m.email, a.owner.id])).rows[0].id as string);
    await one({ userId: m.id }, 'select app.accept_invite($1)', [stray]);
    const joins = await asAdmin(async (c) => (await c.query("select count(*)::int as n from audit_log where org_id = $1 and action = 'member.join'", [a.orgId])).rows[0].n);
    expect(joins).toBe(1);
    const open = await asAdmin(async (c) => (await c.query('select count(*)::int as n from org_invites where org_id = $1 and accepted_at is null and closed_at is null', [a.orgId])).rows[0].n);
    expect(open).toBe(0);
  });

  it('同時接受同一張邀請與擁有者重新邀請：結束後不會同時「是成員」又「有一張有效邀請」', async () => {
    for (let round = 0; round < 3; round++) {
      const a = await orgWithOwner();
      const u = await createUser('u');
      const first = (await one<{ id: string }>(a.ctx, 'select app.invite_member($1) as id', [u.email])).id;
      await Promise.allSettled([
        one({ userId: u.id }, 'select app.accept_invite($1)', [first]),
        one(a.ctx, 'select app.invite_member($1)', [u.email]),
      ]);
      const state = await asAdmin(async (c) => (await c.query(
        `select (select count(*)::int from org_members where org_id = $1 and user_id = $2) as member,
                (select count(*)::int from org_invites where org_id = $1 and email = $3 and accepted_at is null and closed_at is null) as open`,
        [a.orgId, u.id, u.email])).rows[0]);
      expect(state.member === 1 && state.open === 1, JSON.stringify(state)).toBe(false);
    }
  });

  it('滿 50 張邀請時，重新邀請同一個 Email（取代舊的）仍然可以', async () => {
    const a = await orgWithOwner();
    await asAdmin((c) => c.query(
      "insert into org_invites (org_id, email, invited_by) select $1, 'bulk' || g || '@example.test', $2 from generate_series(1, 50) g", [a.orgId, a.owner.id]));
    await expect(one(a.ctx, 'select app.invite_member($1)', ['one-more@example.test'])).rejects.toThrow('fafa:too_many_invites');
    await expect(one(a.ctx, 'select app.invite_member($1)', ['bulk7@example.test'])).resolves.toBeTruthy();
  });

  it('活動底下的資料一定跟活動同一個組織（資料庫的外鍵保證）', async () => {
    const a = await orgWithOwner('甲公司');
    const b = await orgWithOwner('乙公司');
    const eventOfB = await makeEvent(b.ctx);
    await expect(asAdmin((c) => c.query("insert into attendees (org_id, event_id, short_id, name) values ($1, $2, 77, 'x')", [a.orgId, eventOfB])))
      .rejects.toThrow(/attendees_event_org_fkey/);
    await expect(asAdmin((c) => c.query("insert into audit_log (org_id, event_id, action) values ($1, $2, 'x')", [a.orgId, eventOfB])))
      .rejects.toThrow(/audit_log_event_org_fkey/);
  });

  it('操作紀錄只有擁有者看得到；已離開的人不顯示 Email', async () => {
    const a = await orgWithOwner();
    const m = await createUser('m');
    await addMember(a, m);
    const asMember = { userId: m.id, orgId: a.orgId };
    expect(await rows(asMember, 'select * from app.audit_list(null, null, 100)')).toEqual([]);
    expect(await rows(asMember, 'select id from audit_log')).toEqual([]);

    type Row = { action: string; actor_email: string | null; target_email: string | null; target_user_id: string | null };
    const before = await rows<Row>(a.ctx, 'select * from app.audit_list(null, null, 100)');
    expect(before.find((r) => r.action === 'member.join')).toMatchObject({ actor_email: m.email, target_email: m.email });

    await one(a.ctx, 'select app.remove_member($1)', [m.id]);
    const after = await rows<Row>(a.ctx, 'select * from app.audit_list(null, null, 100)');
    expect(after.find((r) => r.action === 'member.join')).toMatchObject({ actor_email: null, target_email: null, target_user_id: m.id });
    expect(after.find((r) => r.action === 'member.remove')).toMatchObject({ actor_email: a.owner.email, target_email: null, target_user_id: m.id });
  });

  it('房間問「誰還是成員」只回答問到的人，別的組織的人不算', async () => {
    const a = await orgWithOwner('甲公司');
    const b = await orgWithOwner('乙公司');
    const m = await createUser('m');
    await addMember(a, m);
    const eventId = await makeEvent(a.ctx);
    const ask = async (ids: string[]) => (await rows<{ id: string }>({}, 'select app.event_members($1, $2::uuid[]) as id', [eventId, ids])).map((r) => r.id).sort();
    expect(await ask([a.owner.id, m.id, b.owner.id])).toEqual([a.owner.id, m.id].sort());
    await one(a.ctx, 'select app.remove_member($1)', [m.id]);
    expect(await ask([a.owner.id, m.id, b.owner.id])).toEqual([a.owner.id]);
  });
});

