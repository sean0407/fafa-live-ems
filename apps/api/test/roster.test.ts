import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { containsTwId, DEFAULT_RULES, isTwId, signPersonalCode } from '@fafa/core';
import { call } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// T05：名單匯入、人數上限、短編號、固定分片數、複製活動（AC-CHK-01、AC-PLT-03、AC-PLT-11、AC-PLT-13）。需要本機 Supabase。

type Ctx = { userId: string; orgId: string };
const one = async <T>(ctx: Partial<Ctx>, sql: string, params: unknown[] = []): Promise<T> =>
  asApp(ctx, async (c) => (await c.query(sql, params)).rows[0] as T);
const rows = async <T>(ctx: Partial<Ctx>, sql: string, params: unknown[] = []): Promise<T[]> =>
  asApp(ctx, async (c) => (await c.query(sql, params)).rows as T[]);
const admin = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);

let owner: TestUser;
let ctx: Ctx;

beforeAll(async () => {
  owner = await createUser('roster');
  const { id } = await one<{ id: string }>({ userId: owner.id }, 'select app.create_org($1) as id', ['名單測試公司']);
  ctx = { userId: owner.id, orgId: id };
}, 60_000);

async function makeEvent(opts: { limit?: number } = {}): Promise<{ id: string; code: string }> {
  const code = `t${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const { id } = await one<{ id: string }>(ctx, "insert into events (org_id, code, name, event_date) values ($1, $2, '名單測試', '2027-01-22') returning id", [ctx.orgId, code]);
  // 開通是平台管理員的事（T18），測試直接用管理者身分設定
  if (opts.limit) await admin('update events set activated_at = now(), attendee_limit = $2 where id = $1', [id, opts.limit]);
  return { id, code };
}

interface Row { row_no: number; seat_no?: string | null; nickname?: string | null; stage_ok?: boolean; employee_no?: string | null; name: string; department?: string | null; table_label?: string | null; category?: string; lottery_eligible?: boolean; hire_date?: string | null; diet?: string | null; tags?: string[]; note?: string | null; verify_code?: string | null }
const people = (n: number, from = 1): Row[] => Array.from({ length: n }, (_, i) => ({ row_no: i + 1, employee_no: `E${String(from + i).padStart(4, '0')}`, name: `員工${from + i}` }));

async function stage(eventId: string, list: Row[], as: Partial<Ctx> = ctx) {
  const { batch, roster_version } = await one<{ batch: string; roster_version: number }>(as, "select * from app.import_start($1, 'list.csv', $2)", [eventId, list.length]);
  for (let i = 0; i < list.length; i += 500) {
    await one(as, 'select app.import_add_rows($1, $2::jsonb)', [batch, JSON.stringify(list.slice(i, i + 500))]);
  }
  return { batch, version: roster_version };
}
const preview = async (batch: string, choices: Record<string, string> = {}) =>
  (await one<{ p: Record<string, any> }>(ctx, 'select app.import_preview($1, $2::jsonb) as p', [batch, JSON.stringify(choices)])).p;
/** 只套用，不先預覽（用來驗證「沒預覽過、或預覽之後有變動」會被擋）。 */
const applyRaw = async (batch: string, version: number, opts: { remove?: boolean; choices?: Record<string, string> } = {}) =>
  (await one<{ s: Record<string, number> }>(ctx, 'select app.import_apply($1, $2::jsonb, $3, $4) as s', [batch, JSON.stringify(opts.choices ?? {}), opts.remove ?? true, version])).s;
/** 和畫面一樣：先預覽，再套用剛剛預覽的那一份。 */
const apply = async (batch: string, version: number, opts: { remove?: boolean; choices?: Record<string, string> } = {}) => {
  await preview(batch, opts.choices ?? {});
  return applyRaw(batch, version, opts);
};
const lastBatch = async (eventId: string) => (await rows<{ batch: string }>(ctx, 'select batch from app.import_last($1)', [eventId]))[0]?.batch ?? null;
const undo = async (eventId: string, batch?: string | null) =>
  (await one<{ s: Record<string, number> }>(ctx, 'select app.import_undo($1, $2) as s', [eventId, batch === undefined ? await lastBatch(eventId) : batch])).s;
async function importList(eventId: string, list: Row[], opts: { remove?: boolean; choices?: Record<string, string> } = {}) {
  const s = await stage(eventId, list);
  return apply(s.batch, s.version, opts);
}
const roster = (eventId: string) =>
  admin<{ id: string; short_id: number; employee_no: string | null; name: string; department: string | null; source: string; code_version: number }>(
    'select id, short_id, employee_no, name, department, source, code_version from attendees where event_id = $1 order by short_id', [eventId]);
const add = (eventId: string, row: Record<string, unknown>, source = 'manual') =>
  one<{ id: string }>(ctx, 'select app.add_attendee($1, $2::jsonb, $3) as id', [eventId, JSON.stringify(row), source]);

describe('人數上限（AC-PLT-03、P5）', () => {
  it('試用活動：匯入 20 人可以，第 21 位不管用匯入還是新增都被擋', async () => {
    const ev = await makeEvent();
    await importList(ev.id, people(20));
    expect(await roster(ev.id)).toHaveLength(20);
    await expect(add(ev.id, { name: '第 21 位' })).rejects.toThrow('fafa:roster_limit');
    await expect(add(ev.id, { name: '現場來賓' }, 'walk_in')).rejects.toThrow('fafa:roster_limit');
    await expect(importList(ev.id, people(21), { remove: true })).rejects.toThrow('fafa:roster_limit');
    // 被擋下的那次匯入整筆取消，名單沒有變
    expect((await roster(ev.id)).map((r) => r.employee_no)).toEqual(people(20).map((p) => p.employee_no));
  });

  it('試用活動一次匯入 21 人整份被擋，一筆都不會寫入', async () => {
    const ev = await makeEvent();
    await expect(importList(ev.id, people(21))).rejects.toThrow('fafa:roster_limit');
    expect(await roster(ev.id)).toEqual([]);
  });

  it('開通後依級距：名單不能超過；現場新增可以多 10%，再多就擋', async () => {
    const ev = await makeEvent({ limit: 30 });
    await importList(ev.id, people(30));
    await expect(add(ev.id, { name: '後台多加一位' })).rejects.toThrow('fafa:roster_limit');
    for (let i = 0; i < 3; i++) await add(ev.id, { name: `現場來賓${i}` }, 'walk_in');
    await expect(add(ev.id, { name: '第 34 位' }, 'walk_in')).rejects.toThrow('fafa:roster_limit');
    expect(await rows(ctx, 'select * from app.roster_usage($1)', [ev.id])).toEqual([{ trial: false, roster_limit: 30, roster: 30, total: 33 }]);
  });

  it('兩個人同時搶最後一個名額，只有一個成功', async () => {
    for (let round = 0; round < 3; round++) {
      const ev = await makeEvent();
      await importList(ev.id, people(19));
      const results = await Promise.allSettled([add(ev.id, { name: '甲' }), add(ev.id, { name: '乙' })]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(await roster(ev.id)).toHaveLength(20);
    }
  });

  it('現場新增預設不參加抽獎、身分是來賓；後台新增預設參加', async () => {
    const ev = await makeEvent();
    await add(ev.id, { name: '現場來賓' }, 'walk_in');
    await add(ev.id, { name: '後台加的' });
    expect(await admin('select name, category, lottery_eligible, source from attendees where event_id = $1 order by short_id', [ev.id])).toEqual([
      { name: '現場來賓', category: 'guest', lottery_eligible: false, source: 'walk_in' },
      { name: '後台加的', category: 'employee', lottery_eligible: true, source: 'manual' },
    ]);
  });

  it('應用程式不能自己把活動改成已開通、改人數級距或狀態，也不能直接新增或刪除參加者', async () => {
    const ev = await makeEvent();
    for (const sql of [
      'update events set activated_at = now() where id = $1',
      'update events set attendee_limit = 5000 where id = $1',
      "update events set status = 'live' where id = $1",
      'update events set shard_count = 1 where id = $1',
      'update events set short_id_seq = 0 where id = $1',
      'update events set roster_version = 0 where id = $1',
      'delete from attendees where event_id = $1',
      "update attendees set source = 'walk_in' where event_id = $1",
      'select * from import_batches where event_id = $1',
      'select * from import_rows where org_id = $1',
    ]) {
      await expect(one(ctx, sql, [ev.id]), sql).rejects.toThrow(/permission denied/);
    }
    await expect(one(ctx, "insert into events (org_id, code, name, event_date, activated_at) values ($1, 'forged0003', 'x', '2027-01-01', now())", [ctx.orgId])).rejects.toThrow(/permission denied/);
    await expect(one(ctx, "insert into attendees (org_id, event_id, short_id, name) values ($1, $2, 1, 'x')", [ctx.orgId, ev.id])).rejects.toThrow(/permission denied/);
    await expect(one(ctx, 'select * from app.import_match($1, $2)', [crypto.randomUUID(), '{}'])).rejects.toThrow(/permission denied/);
  });
});

describe('短編號（印在個人 QR 裡）', () => {
  it('被移除的人的編號不會再發給別人：舊 QR 不會變成另一個人', async () => {
    const ev = await makeEvent();
    await importList(ev.id, people(3));
    const before = await roster(ev.id);
    expect(before.map((r) => r.short_id)).toEqual([1, 2, 3]);
    const [{ secret }] = await admin<{ secret: Buffer }>('select secret from event_secrets where event_id = $1', [ev.id]) as [{ secret: Buffer }];
    const oldCode = await signPersonalCode(new Uint8Array(secret), 3, 1);
    const session = (code: string) => rows({}, 'select attendee_name from app.attendee_session($1, $2, $3)', [ev.code, Number(code.split('-')[0]), code.slice(code.indexOf('-') + 1)]);
    expect(await session(oldCode)).toEqual([{ attendee_name: '員工3' }]);

    // 重新匯入：第 3 位不在檔案裡（被移除），多了兩位新人
    await importList(ev.id, [...people(2), { row_no: 3, employee_no: 'E0098', name: '新人甲' }, { row_no: 4, employee_no: 'E0099', name: '新人乙' }]);
    const after = await roster(ev.id);
    expect(after.map((r) => [r.short_id, r.name])).toEqual([[1, '員工1'], [2, '員工2'], [4, '新人甲'], [5, '新人乙']]);
    expect(await session(oldCode)).toEqual([]);
    await add(ev.id, { name: '再加一位' });
    expect((await roster(ev.id)).at(-1)!.short_id).toBe(6);
  });
});

describe('匯入的比對（AC-CHK-01）', () => {
  it('第一次匯入全部是新增；預覽不會寫入任何名單', async () => {
    const ev = await makeEvent();
    const s = await stage(ev.id, people(5));
    const p = await preview(s.batch);
    expect(p).toMatchObject({ staged: 5, expected: 5, added: 5, updated: 0, unchanged: 0, removable: 0, duplicates: [], ask: [], trial: true, limit: 20, currentTotal: 0 });
    expect(await roster(ev.id)).toEqual([]);
    expect(await apply(s.batch, s.version)).toEqual({ added: 5, updated: 0, removed: 0, total: 5 });
    // 套用後暫存的資料列就刪掉
    expect(await admin('select 1 from import_rows where batch_id = $1', [s.batch])).toEqual([]);
  });

  it('重新匯入：有員工編號的用編號比對，顯示新增、更新、移除各幾筆；同一個人的 QR 不變', async () => {
    const ev = await makeEvent();
    await importList(ev.id, people(4));
    const before = await roster(ev.id);
    const next: Row[] = [
      { row_no: 1, employee_no: 'E0001', name: '員工1' },                       // 沒變
      { row_no: 2, employee_no: 'e0002', name: '員工2', department: '業務部' },   // 更新（編號大小寫不同也算同一人）
      { row_no: 3, employee_no: 'E0009', name: '新人' },                         // 新增
    ];
    const s = await stage(ev.id, next);
    const p = await preview(s.batch);
    expect(p).toMatchObject({ added: 1, updated: 1, unchanged: 1, removable: 2, removableSample: ['員工3', '員工4'], kept: 0 });
    expect(await apply(s.batch, s.version, { remove: true })).toEqual({ added: 1, updated: 1, removed: 2, total: 3 });
    const after = await roster(ev.id);
    expect(after.map((r) => [r.short_id, r.employee_no, r.name, r.department])).toEqual([
      [1, 'E0001', '員工1', null], [2, 'E0002', '員工2', '業務部'], [5, 'E0009', '新人', null],
    ]);
    expect(after[1]!.id).toBe(before[1]!.id);
  });

  it('不勾「移除」時，檔案裡沒有的人留著', async () => {
    const ev = await makeEvent();
    await importList(ev.id, people(4));
    expect(await importList(ev.id, people(2), { remove: false })).toEqual({ added: 0, updated: 0, removed: 0, total: 4 });
  });

  it('移除只會移除先前匯入的人：後台新增、現場新增的人不會被重新匯入刪掉', async () => {
    const ev = await makeEvent();
    await importList(ev.id, people(2));
    await add(ev.id, { name: '後台加的貴賓' });
    await add(ev.id, { name: '現場來賓' }, 'walk_in');
    const s = await stage(ev.id, people(1));
    expect(await preview(s.batch)).toMatchObject({ removable: 1, kept: 2, walkIns: 1 });
    await apply(s.batch, s.version, { remove: true });
    expect((await roster(ev.id)).map((r) => r.name)).toEqual(['員工1', '後台加的貴賓', '現場來賓']);
  });

  it('沒有員工編號的人用「姓名＋身分類別＋部門」比對，全形半形、空白、大小寫不同也對得上；同名的照順序一對一', async () => {
    const ev = await makeEvent();
    await importList(ev.id, [
      { row_no: 1, name: '王太太', category: 'family', department: '業務部' },
      { row_no: 2, name: 'Amy Chen', category: 'guest' },
      { row_no: 3, name: '陳先生', category: 'guest' },
      { row_no: 4, name: '陳先生', category: 'guest' },
    ]);
    const before = await roster(ev.id);
    const s = await stage(ev.id, [
      { row_no: 1, name: '王太太', category: 'family', department: '業務部', table_label: '3' },
      { row_no: 2, name: 'ａｍｙ　chen', category: 'guest' },
      { row_no: 3, name: '陳先生', category: 'guest' },
      { row_no: 4, name: '陳先生', category: 'guest' },
      { row_no: 5, name: '陳先生', category: 'guest' },
    ]);
    const p = await preview(s.batch);
    expect(p).toMatchObject({ added: 1, updated: 2, unchanged: 2, removable: 0 });
    await apply(s.batch, s.version);
    const after = await roster(ev.id);
    expect(after.slice(0, 4).map((r) => r.id)).toEqual(before.map((r) => r.id));
    expect(after).toHaveLength(5);
  });

  it('對不出來的同名的人逐列列出，主辦可以選「同一人」或新增；選了同一人就保留原本的 QR', async () => {
    const ev = await makeEvent();
    await importList(ev.id, [{ row_no: 1, name: '林小姐', category: 'guest' }, { row_no: 2, employee_no: 'E0001', name: '員工1' }]);
    const [guest] = await roster(ev.id);
    // 林小姐這次補了員工編號、身分改成員工：自動對不上
    const next: Row[] = [{ row_no: 1, employee_no: 'E0500', name: '林小姐', category: 'employee' }, { row_no: 2, employee_no: 'E0001', name: '員工1' }];
    const s = await stage(ev.id, next);
    const p = await preview(s.batch);
    expect(p).toMatchObject({ added: 1, removable: 1 });
    expect(p).toMatchObject({ askTotal: 1, totalLimit: 20, limit: 20 });
    expect(p.ask).toEqual([{ row: 1, name: '林小姐', employeeNo: 'E0500', department: null, category: 'employee', chosen: null, sameName: 1,
      candidates: [{ id: guest!.id, employeeNo: null, department: null, category: 'guest', table: null }] }]);

    const choices = { '1': guest!.id };
    const p2 = await preview(s.batch, choices);
    expect(p2).toMatchObject({ added: 0, updated: 1, removable: 0 });
    expect(p2.ask[0].chosen).toBe(guest!.id);
    await apply(s.batch, s.version, { choices });
    const after = await roster(ev.id);
    expect(after.map((r) => [r.id, r.short_id, r.employee_no])).toEqual([[guest!.id, 1, 'E0500'], [after[1]!.id, 2, 'E0001']]);
  });

  it('「同一人」只能選同名、還沒被對到的人：亂填、填別場活動的人、同一個人指定兩次都不會被套用', async () => {
    const ev = await makeEvent();
    const other = await makeEvent();
    await importList(other.id, [{ row_no: 1, name: '林小姐' }]);
    const [outsider] = await roster(other.id);
    await importList(ev.id, [{ row_no: 1, name: '林小姐', category: 'guest' }, { row_no: 2, employee_no: 'E0001', name: '員工1' }]);
    const [guest, emp] = await roster(ev.id);
    const next: Row[] = [
      { row_no: 1, employee_no: 'E0500', name: '林小姐' }, { row_no: 2, employee_no: 'E0501', name: '林小姐' },
      { row_no: 3, employee_no: 'E0001', name: '員工1' }, { row_no: 4, employee_no: 'E0777', name: '別人' },
    ];
    for (const choices of [
      { '1': outsider!.id },                 // 別場活動的人
      { '4': guest!.id },                    // 不同名
      { '1': emp!.id },                      // 已經用員工編號對到別列的人
      { '1': guest!.id, '2': guest!.id },    // 同一個人指定兩次
      { '99': guest!.id },                   // 不存在的列
    ] as Record<string, string>[]) {
      const s = await stage(ev.id, next);
      await expect(apply(s.batch, s.version, { choices }), JSON.stringify(choices)).rejects.toThrow('fafa:import_bad_choices');
    }
    expect((await roster(ev.id)).map((r) => r.employee_no)).toEqual([null, 'E0001']);
  });

  it('檔案裡員工編號重複：預覽列出是哪幾列，不能套用', async () => {
    const ev = await makeEvent();
    const s = await stage(ev.id, [{ row_no: 1, employee_no: 'E1', name: '甲' }, { row_no: 2, employee_no: 'E2', name: '乙' }, { row_no: 3, employee_no: 'e 1', name: '丙' }]);
    expect((await preview(s.batch)).duplicates).toEqual([{ employeeNo: 'E1', rows: [1, 3] }]);
    await expect(apply(s.batch, s.version)).rejects.toThrow('fafa:import_duplicates');
    expect(await roster(ev.id)).toEqual([]);
  });

  it('預覽之後名單有變動就不套用，請主辦重新預覽', async () => {
    const ev = await makeEvent();
    const s = await stage(ev.id, people(3));
    const seen = await preview(s.batch);
    await add(ev.id, { name: '中途加的人' });
    await expect(applyRaw(s.batch, seen.rosterVersion)).rejects.toThrow('fafa:roster_changed');
    // 就算送出的是「現在」的名單版本（跳過畫面直接叫），沒重新預覽一樣不套用
    await expect(applyRaw(s.batch, seen.rosterVersion + 1)).rejects.toThrow('fafa:roster_changed');
    expect((await roster(ev.id)).map((r) => r.name)).toEqual(['中途加的人']);
  });

  it('沒傳完的檔案不能套用；重送同一批不會重複；超出原本說好的列數被擋', async () => {
    const ev = await makeEvent();
    const { batch, roster_version } = await one<{ batch: string; roster_version: number }>(ctx, "select * from app.import_start($1, 'x.csv', 3)", [ev.id]);
    const two = JSON.stringify(people(2));
    expect(await one(ctx, 'select app.import_add_rows($1, $2::jsonb) as n', [batch, two])).toEqual({ n: 2 });
    expect(await one(ctx, 'select app.import_add_rows($1, $2::jsonb) as n', [batch, two])).toEqual({ n: 2 });
    await expect(apply(batch, roster_version)).rejects.toThrow('fafa:import_incomplete');
    await expect(one(ctx, 'select app.import_add_rows($1, $2::jsonb)', [batch, JSON.stringify([{ row_no: 4, name: '多的' }])])).rejects.toThrow('fafa:import_bad_rows');
  });

  it('別人開的草稿不能用；同一場活動開新的匯入會取代舊的草稿；取消會把暫存資料刪掉', async () => {
    const ev = await makeEvent();
    const member = await createUser('roster-member');
    const { id: invite } = await one<{ id: string }>(ctx, 'select app.invite_member($1) as id', [member.email]);
    await one({ userId: member.id }, 'select app.accept_invite($1)', [invite]);
    const mctx = { userId: member.id, orgId: ctx.orgId };

    const mine = await stage(ev.id, people(2));
    await expect(one(mctx, 'select app.import_preview($1, $2)', [mine.batch, '{}'])).rejects.toThrow('fafa:import_not_found');
    await expect(one(mctx, 'select app.import_apply($1, $2, true, $3)', [mine.batch, '{}', mine.version])).rejects.toThrow('fafa:import_not_found');
    await expect(one(mctx, 'select app.import_cancel($1)', [mine.batch])).rejects.toThrow('fafa:import_not_found');

    const theirs = await stage(ev.id, people(1), mctx);
    await expect(preview(mine.batch)).rejects.toThrow('fafa:import_not_found');
    expect(await admin('select 1 from import_rows where batch_id = $1', [mine.batch])).toEqual([]);
    await one(mctx, 'select app.import_cancel($1)', [theirs.batch]);
    expect(await admin('select 1 from import_batches where event_id = $1', [ev.id])).toEqual([]);
  });

  it('活動結束後不能再匯入、新增或復原', async () => {
    const ev = await makeEvent();
    await importList(ev.id, people(2));
    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    await expect(stage(ev.id, people(1))).rejects.toThrow('fafa:event_closed');
    await expect(add(ev.id, { name: 'x' })).rejects.toThrow('fafa:event_closed');
    await expect(undo(ev.id)).rejects.toThrow('fafa:event_closed');
  });
});

describe('套用的一定是剛剛預覽的那一份', () => {
  it('沒預覽過不能套用；預覽之後草稿內容又改了，要重新預覽', async () => {
    const ev = await makeEvent();
    const s = await stage(ev.id, people(3));
    await expect(applyRaw(s.batch, s.version)).rejects.toThrow('fafa:roster_changed');
    await preview(s.batch);
    // 預覽之後又上傳一次（把第 2 列換成別人）：看到的和要套用的已經不一樣
    await one(ctx, 'select app.import_add_rows($1, $2::jsonb)', [s.batch, JSON.stringify([{ row_no: 2, employee_no: 'E9999', name: '預覽後才換的人' }])]);
    await expect(applyRaw(s.batch, s.version)).rejects.toThrow('fafa:roster_changed');
    expect(await roster(ev.id)).toEqual([]);
    await apply(s.batch, s.version);
    expect((await roster(ev.id)).map((r) => r.name)).toEqual(['員工1', '預覽後才換的人', '員工3']);
  });

  it('預覽時的「同一人」選擇和套用時送來的不一樣：不套用', async () => {
    const ev = await makeEvent();
    await importList(ev.id, [{ row_no: 1, name: '林小姐', category: 'guest' }]);
    const [guest] = await roster(ev.id);
    const s = await stage(ev.id, [{ row_no: 1, employee_no: 'E0500', name: '林小姐' }]);
    await preview(s.batch, {});
    await expect(applyRaw(s.batch, s.version, { choices: { '1': guest!.id } })).rejects.toThrow('fafa:import_bad_choices');
    await preview(s.batch, { '1': guest!.id });
    await expect(applyRaw(s.batch, s.version, { choices: {} })).rejects.toThrow('fafa:import_bad_choices');
    expect((await roster(ev.id)).map((r) => r.employee_no)).toEqual([null]);
  });

  it('列號寫成「1」和「01」不能讓同一列對到兩個人', async () => {
    const ev = await makeEvent();
    await importList(ev.id, [{ row_no: 1, name: '林小姐', category: 'guest' }, { row_no: 2, name: '林小姐', category: 'family' }]);
    const [a, b] = await roster(ev.id);
    const s = await stage(ev.id, [{ row_no: 1, employee_no: 'E0500', name: '林小姐' }]);
    for (const choices of [{ '1': a!.id, '01': b!.id }, { '01': a!.id }, { ' 1': a!.id }, { '1.0': a!.id }, { '+1': a!.id }] as Record<string, string>[]) {
      await expect(apply(s.batch, s.version, { choices }), JSON.stringify(choices)).rejects.toThrow('fafa:import_bad_choices');
    }
    expect((await roster(ev.id)).map((r) => [r.id, r.employee_no])).toEqual([[a!.id, null], [b!.id, null]]);
  });

  it('同一批裡列號重複、列號不是正整數：整批不收', async () => {
    const ev = await makeEvent();
    const { batch } = await one<{ batch: string }>(ctx, "select * from app.import_start($1, 'x.csv', 5)", [ev.id]);
    for (const bad of [
      [{ row_no: 1, name: '甲' }, { row_no: 1, name: '乙' }],
      [{ row_no: 0, name: '甲' }], [{ row_no: -1, name: '甲' }], [{ row_no: 1.5, name: '甲' }], [{ row_no: '01', name: '甲' }], [{ name: '甲' }], ['x'],
    ]) {
      await expect(one(ctx, 'select app.import_add_rows($1, $2::jsonb)', [batch, JSON.stringify(bad)]), JSON.stringify(bad)).rejects.toThrow('fafa:import_bad_rows');
    }
    expect(await admin('select 1 from import_rows where batch_id = $1', [batch])).toEqual([]);
  });

  it('草稿放超過一天就失效：不能再上傳、預覽、套用；還是可以取消', async () => {
    const ev = await makeEvent();
    const s = await stage(ev.id, people(2));
    await preview(s.batch);
    await admin("update import_batches set created_at = now() - interval '25 hours' where id = $1", [s.batch]);
    await expect(one(ctx, 'select app.import_add_rows($1, $2::jsonb)', [s.batch, JSON.stringify(people(1))])).rejects.toThrow('fafa:import_not_found');
    await expect(preview(s.batch)).rejects.toThrow('fafa:import_not_found');
    await expect(applyRaw(s.batch, s.version)).rejects.toThrow('fafa:import_not_found');
    expect(await roster(ev.id)).toEqual([]);
    await one(ctx, 'select app.import_cancel($1)', [s.batch]);
    expect(await admin('select 1 from import_rows where batch_id = $1', [s.batch])).toEqual([]);
  });

  it('活動結束後，還沒套用的草稿不能再上傳或預覽', async () => {
    const ev = await makeEvent();
    const s = await stage(ev.id, people(2));
    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    await expect(one(ctx, 'select app.import_add_rows($1, $2::jsonb)', [s.batch, JSON.stringify(people(1))])).rejects.toThrow('fafa:event_closed');
    await expect(preview(s.batch)).rejects.toThrow('fafa:event_closed');
    await expect(applyRaw(s.batch, s.version)).rejects.toThrow('fafa:event_closed');
  });

  it('預覽回報的總人數上限：試用＝上限；開通後＝級距加一成（給現場新增）', async () => {
    const trial = await makeEvent();
    expect(await preview((await stage(trial.id, people(1))).batch)).toMatchObject({ trial: true, limit: 20, totalLimit: 20 });
    const paid = await makeEvent({ limit: 25 });
    expect(await preview((await stage(paid.id, people(1))).batch)).toMatchObject({ trial: false, limit: 25, totalLimit: 28 });
  });
});

describe('同名的人很多的時候', () => {
  const sameName = (n: number, category: string, withNo: boolean): Row[] =>
    Array.from({ length: n }, (_, i) => ({ row_no: i + 1, name: '陳怡君', category, employee_no: withNo ? `N${String(i + 1).padStart(4, '0')}` : null }));

  it('一列最多列 30 位候選人，並說明同名的總共有幾位；主辦已選的那位一定列得出來', async () => {
    const ev = await makeEvent({ limit: 100 });
    await importList(ev.id, sameName(35, 'guest', false));
    const existing = await roster(ev.id);
    const s = await stage(ev.id, sameName(1, 'employee', true));
    const p = await preview(s.batch);
    expect(p.ask).toHaveLength(1);
    expect(p.ask[0]).toMatchObject({ row: 1, sameName: 35, chosen: null });
    expect(p.ask[0].candidates).toHaveLength(30);
    // 選第 35 位（原本排在 30 位之外）：還是列得出來，而且排第一個
    const last = existing[34]!.id;
    const p2 = await preview(s.batch, { '1': last });
    expect(p2.ask[0]).toMatchObject({ chosen: last, sameName: 35 });
    expect(p2.ask[0].candidates).toHaveLength(30);
    expect(p2.ask[0].candidates.map((c: { id: string }) => c.id)).toContain(last);
  });

  it('要確認的列超過 200 列：預覽只列前 200 列並回報總數，而且不能套用（不然沒列出來的會被當成新增）', async () => {
    const ev = await makeEvent({ limit: 1000 });
    await importList(ev.id, sameName(3, 'guest', false));
    const s = await stage(ev.id, sameName(201, 'employee', true));
    const p = await preview(s.batch);
    expect(p).toMatchObject({ askTotal: 201, added: 201 });
    expect(p.ask).toHaveLength(200);
    await expect(applyRaw(s.batch, s.version, { remove: false })).rejects.toThrow('fafa:import_too_many_asks');
    expect(await roster(ev.id)).toHaveLength(3);
    // 剛好 200 列可以
    const ok = await stage(ev.id, sameName(200, 'employee', true));
    expect(await apply(ok.batch, ok.version, { remove: false })).toMatchObject({ added: 200 });
  });

  it('1,000 位同名對 1,000 列：預覽在 10 秒內回來，回傳的資料量有上限', async () => {
    const ev = await makeEvent({ limit: 3000 });
    await importList(ev.id, sameName(1000, 'guest', false));
    const s = await stage(ev.id, sameName(1000, 'employee', true));
    const started = performance.now();
    const p = await preview(s.batch);
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(p).toMatchObject({ askTotal: 1000 });
    expect(p.ask).toHaveLength(200);
    expect(Math.max(...p.ask.map((a: { candidates: unknown[] }) => a.candidates.length))).toBe(30);
    expect(JSON.stringify(p).length).toBeLessThan(1_500_000);
  }, 60_000);
});

describe('名單的驗證碼（AC-CHK-04）', () => {
  /** 每個人現在的驗證碼是不是這一個（用資料庫自己的算法比；沒設是 null）。 */
  const codes = async (eventId: string, guess: Record<string, string>) => Object.fromEntries((await admin<{ name: string; hash: string | null }>(
    "select a.name, encode(v.code_hash, 'hex') as hash from attendees a left join attendee_verify_codes v on v.attendee_id = a.id where a.event_id = $1 order by a.short_id", [eventId]))
    .map((r) => [r.name, r.hash === null ? null : Object.keys(guess).find((k) => guess[k] === r.hash) ?? '別的']));
  const hashes = async (eventId: string, list: string[]) => Object.fromEntries(await Promise.all(list.map(async (c) =>
    [c, (await admin<{ h: string }>("select encode(app.verify_hash(app.verify_secret($1), $2), 'hex') as h", [eventId, c]))[0]!.h] as const)));

  it('匯入只存雜湊：暫存列一寫進來就沒有明碼；每場活動的雜湊不一樣；應用程式讀不到雜湊', async () => {
    const ev = await makeEvent();
    const other = await makeEvent();
    const list = [{ row_no: 1, name: '甲', verify_code: ' ｐl７７88 ' }, { row_no: 2, name: '乙' }];
    const s = await stage(ev.id, list);
    const h = await hashes(ev.id, ['PL7788']);
    expect((await hashes(other.id, ['PL7788'])).PL7788).not.toBe(h.PL7788);
    const staged = await admin<{ t: string }>('select r::text as t from import_rows r where batch_id = $1 order by row_no', [s.batch]);
    expect(staged[0]!.t).toContain(h.PL7788);
    for (const r of staged) expect(r.t.normalize('NFKC').toUpperCase()).not.toMatch(/PL7788/);
    await apply(s.batch, s.version);
    expect(await admin('select 1 from import_rows where batch_id = $1', [s.batch])).toEqual([]);
    expect(await codes(ev.id, h)).toEqual({ 甲: 'PL7788', 乙: null });
    await expect(rows(ctx, 'select code_hash from attendee_verify_codes where event_id = $1', [ev.id])).rejects.toThrow(/permission denied/);
    await expect(rows(ctx, 'select * from attendee_verify_codes where event_id = $1', [ev.id])).rejects.toThrow(/permission denied/);
    await expect(rows(ctx, 'delete from attendee_verify_codes where event_id = $1', [ev.id])).rejects.toThrow(/permission denied/);
    await expect(rows(ctx, 'select app.verify_secret($1)', [ev.id])).rejects.toThrow(/permission denied/);
    // 只看得到自己組織的「誰有設」
    expect(await rows(ctx, 'select event_id from attendee_verify_codes where event_id = $1', [ev.id])).toHaveLength(1);
    const outsider = await createUser('roster-codes');
    const o = await one<{ id: string }>({ userId: outsider.id }, 'select app.create_org($1) as id', ['別家公司']);
    expect(await rows({ userId: outsider.id, orgId: o.id }, 'select event_id from attendee_verify_codes where event_id = $1', [ev.id])).toEqual([]);
    expect(await rows({ userId: outsider.id, orgId: ctx.orgId }, 'select event_id from attendee_verify_codes where event_id = $1', [ev.id])).toEqual([]);
  });

  it('重新匯入：留空或沒有這一欄就保留，有填就更新，填「清除」就拿掉；只改驗證碼也算更新；沒變的不算', async () => {
    const ev = await makeEvent();
    const row = (n: number, verify_code?: string | null) => ({ row_no: n, employee_no: `E${n}`, name: `員工${n}`, ...(verify_code === undefined ? {} : { verify_code }) });
    await importList(ev.id, [row(1, 'AAAA11'), row(2, 'AAAA22'), row(3, 'AAAA33'), row(4, 'AAAA44'), row(5)]);
    const h = await hashes(ev.id, ['AAAA11', 'AAAA22', 'AAAA33', 'AAAA44', 'BBBB33', 'CCCC55']);
    const s = await stage(ev.id, [row(1), row(2, null), row(3, 'BBBB33'), row(4, '清除'), row(5, 'CCCC55'), row(6, '清除')]);
    expect(await preview(s.batch)).toMatchObject({ added: 1, updated: 3, unchanged: 2, codeClashes: [] });
    expect(await apply(s.batch, s.version)).toMatchObject({ added: 1, updated: 3 });
    const after = { 員工1: 'AAAA11', 員工2: 'AAAA22', 員工3: 'BBBB33', 員工4: null, 員工5: 'CCCC55', 員工6: null };
    expect(await codes(ev.id, h)).toEqual(after);
    // 同一份再匯一次：填了一樣的驗證碼、對沒有的人填「清除」都不算變動
    const again = await stage(ev.id, [row(1), row(2, 'aaaa 22'), row(3, 'BBBB33'), row(4, '清除'), row(5), row(6)]);
    expect(await preview(again.batch)).toMatchObject({ added: 0, updated: 0, unchanged: 6 });
    // 改名、改編號，驗證碼跟著人走
    await importList(ev.id, [{ ...row(1), name: '員工1改名' }], { remove: false });
    expect(await codes(ev.id, h)).toMatchObject({ 員工1改名: 'AAAA11' });
  });

  it('復原：更新的改回原本的、清掉與移除的放回來、新增的一起刪掉；用完的快照不留雜湊', async () => {
    const ev = await makeEvent();
    await importList(ev.id, [
      { row_no: 1, employee_no: 'E1', name: '甲', verify_code: 'OLD111' }, { row_no: 2, employee_no: 'E2', name: '乙', verify_code: 'OLD222' },
      { row_no: 3, employee_no: 'E3', name: '丙', verify_code: 'OLD333' }, { row_no: 4, employee_no: 'E4', name: '丁' },
    ]);
    const h = await hashes(ev.id, ['OLD111', 'OLD222', 'OLD333', 'NEW111', 'NEW444', 'NEW555']);
    const before = await codes(ev.id, h);
    await importList(ev.id, [
      { row_no: 1, employee_no: 'E1', name: '甲', verify_code: 'NEW111' }, { row_no: 2, employee_no: 'E2', name: '乙', verify_code: '清除' },
      { row_no: 3, employee_no: 'E4', name: '丁', verify_code: 'NEW444' }, { row_no: 4, employee_no: 'E5', name: '戊', verify_code: 'NEW555' },
    ]);
    expect(await codes(ev.id, h)).toEqual({ 甲: 'NEW111', 乙: null, 丁: 'NEW444', 戊: 'NEW555' });
    expect(await undo(ev.id)).toEqual({ removed: 1, restored: 1, reverted: 3, total: 4 });
    expect(await codes(ev.id, h)).toEqual(before);
    const [b] = await admin<{ t: string }>('select string_agg(b::text, $2) as t from import_batches b where event_id = $1', [ev.id, '\n']);
    for (const x of Object.values(h)) expect(b!.t).not.toContain(x);
  });

  it('姓名和驗證碼都一樣：檔案裡的、和名單上留著的人撞到的，預覽都標出列號，而且不能套用', async () => {
    const ev = await makeEvent();
    await add(ev.id, { name: '陳怡君', employee_no: 'M1', verify_code: 'SAME11' });
    await importList(ev.id, [{ row_no: 1, employee_no: 'E1', name: '林志明', verify_code: 'SAME22' }], { remove: false });
    // 第 1、3 列互撞；第 2 列撞到後台新增的人（不會被移除）；第 4 列撞到先前匯入、這次不在檔案裡的人（可以移除）；第 5 列同名不同碼，沒事
    const s = await stage(ev.id, [
      { row_no: 1, employee_no: 'A1', name: '王 小明', verify_code: 'dup999' }, { row_no: 2, employee_no: 'A2', name: '陳怡君', verify_code: 'SAME11' },
      { row_no: 3, employee_no: 'A3', name: '王小明', verify_code: 'ＤＵＰ999' }, { row_no: 4, employee_no: 'A4', name: '林志明', verify_code: 'SAME22' },
      { row_no: 5, employee_no: 'A5', name: '王小明', verify_code: 'DUP988' },
    ]);
    const p = await preview(s.batch);
    expect(p.codeClashes).toEqual([{ rows: [1, 3], kept: 0, removable: 0 }, { rows: [2], kept: 1, removable: 0 }, { rows: [4], kept: 0, removable: 1 }]);
    expect(JSON.stringify(p)).not.toMatch(/dup999|same(11|22)/i);
    for (const h of Object.values(await hashes(ev.id, ['DUP999', 'SAME11', 'SAME22']))) expect(JSON.stringify(p)).not.toContain(h);
    const before = await roster(ev.id);
    await expect(apply(s.batch, s.version)).rejects.toThrow('fafa:verify_code_taken');
    expect(await roster(ev.id)).toEqual(before);
    // 只和「可以移除的人」撞到：選移除就能匯入，選留著不行
    const only = await stage(ev.id, [{ row_no: 1, employee_no: 'A4', name: '林志明', verify_code: 'SAME22' }]);
    await expect(apply(only.batch, only.version, { remove: false })).rejects.toThrow('fafa:verify_code_taken');
    expect(await apply(only.batch, only.version, { remove: true })).toMatchObject({ added: 1, removed: 1 });
    // 留空保留的驗證碼也算：改名之後和別人撞到
    const renamed = await stage(ev.id, [{ row_no: 1, employee_no: 'A4', name: '林志明' }, { row_no: 2, employee_no: 'A6', name: '林志明', verify_code: 'SAME22' }]);
    expect((await preview(renamed.batch)).codeClashes).toEqual([{ rows: [1, 2], kept: 0, removable: 0 }]);
  });

  it('復原會讓兩個人撞在一起時不復原，名單原封不動', async () => {
    const ev = await makeEvent();
    await importList(ev.id, [{ row_no: 1, employee_no: 'E1', name: '甲', verify_code: 'FIRST1' }]);
    await importList(ev.id, [{ row_no: 1, employee_no: 'E1', name: '甲', verify_code: 'SECOND2' }]);
    await add(ev.id, { name: '甲', verify_code: 'FIRST1' });
    await expect(undo(ev.id)).rejects.toThrow('fafa:verify_code_taken');
    const h = await hashes(ev.id, ['FIRST1', 'SECOND2']);
    expect(await admin("select encode(code_hash, 'hex') as h from attendee_verify_codes v join attendees a on a.id = v.attendee_id where a.event_id = $1 order by a.short_id", [ev.id])).toEqual([{ h: h.SECOND2 }, { h: h.FIRST1 }]);
  });

  it('資料庫自己也檢查格式與證號；後台新增可以帶驗證碼，同名同碼擋下、整筆不寫入', async () => {
    const ev = await makeEvent();
    for (const bad of ['1234', '12345', 'AB-1234', 'x'.repeat(21), 'A123456789']) {
      await expect(stage(ev.id, [{ row_no: 1, name: '甲', verify_code: bad }]), bad).rejects.toThrow('fafa:bad_verify_code');
      await expect(add(ev.id, { name: '甲', verify_code: bad }), bad).rejects.toThrow('fafa:bad_verify_code');
    }
    expect(await roster(ev.id)).toEqual([]);
    const api = (body: unknown) => call('POST', `/api/events/${ev.id}/attendees`, { user: owner, org: ctx.orgId, body });
    expect((await api({ name: '甲', verifyCode: ' one111 ' })).status).toBe(201);
    expect((await api({ name: '甲', verifyCode: 'TWO222' })).status).toBe(201);
    expect((await api({ name: '乙', verifyCode: 'ONE111' })).status).toBe(201);
    const taken = await api({ name: ' 甲', verifyCode: 'ONE111' });
    expect([taken.status, taken.json.code]).toEqual([409, 'verify_code_taken']);
    for (const verifyCode of ['1234', '12345', 'A123456789', '有中文字在裡面']) {
      const res = await api({ name: '丙', verifyCode });
      expect(res.status).toBe(400);
      expect(res.text).not.toContain(verifyCode);
    }
    expect((await api({ name: '丁' })).status).toBe(201);
    const list = (await call('GET', `/api/events/${ev.id}`, { user: owner, org: ctx.orgId })).json.attendees as { name: string; hasVerifyCode: boolean }[];
    expect(list.map((a) => [a.name, a.hasVerifyCode])).toEqual([['甲', true], ['甲', true], ['乙', true], ['丁', false]]);
  });

  it('migration 檔頭的回滾步驟：復原用的快照裡的雜湊清得掉，其他復原資料都還在', async () => {
    const sql = readFileSync(new URL('../../../supabase/migrations/20261231000029_verify_code.sql', import.meta.url), 'utf8');
    const lines = sql.split('\n');
    const at = lines.findIndex((l) => /^--\s+update public\.import_batches b/.test(l));
    expect(at, '回滾說明沒有清掉 import_batches.before 的 verify_hash').toBeGreaterThan(0);
    const end = lines.findIndex((l, i) => i >= at && l.trimEnd().endsWith(';'));
    const cleanup = lines.slice(at, end + 1).map((l) => l.replace(/^--\s*/, '')).join('\n');

    const ev = await makeEvent();
    await importList(ev.id, [{ row_no: 1, employee_no: 'E1', name: '甲', verify_code: 'OLD111' }, { row_no: 2, employee_no: 'E2', name: '乙', verify_code: 'OLD222' }]);
    await importList(ev.id, [{ row_no: 1, employee_no: 'E1', name: '甲改', verify_code: 'NEW111' }, { row_no: 2, employee_no: 'E3', name: '丙' }]);
    const before = async () => (await admin<{ b: { removed: Record<string, unknown>[]; updated: Record<string, unknown>[]; hashes: unknown } }>("select before as b from import_batches where event_id = $1 and status = 'applied'", [ev.id]))[0]!.b;
    const was = await before();
    expect([...was.removed, ...was.updated].filter((r) => r.verify_hash)).toHaveLength(2);
    // 只跑這一場，不動其他測試的資料
    await admin(cleanup.replace(/;\s*$/, ` and b.event_id = '${ev.id}'`));
    const without = (list: Record<string, unknown>[]) => list.map(({ verify_hash: _, ...rest }) => rest);
    expect(await before()).toEqual({ ...was, removed: without(was.removed), updated: without(was.updated) });
    expect(JSON.stringify(await before())).not.toContain('verify_hash');
    expect(await undo(ev.id)).toMatchObject({ removed: 1, restored: 1, reverted: 1 });
  });

  it('複製活動不帶名單，也就沒有驗證碼', async () => {
    const ev = await makeEvent();
    await add(ev.id, { name: '甲', verify_code: 'ONE111' });
    const { id } = await one<{ id: string }>(ctx, "select app.copy_event($1, $2, '複製的', '2027-02-01') as id", [ev.id, `t${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`]);
    expect(await admin('select 1 from attendee_verify_codes where event_id = $1', [id])).toEqual([]);
  });
});

describe('復原最近一次匯入（AC-CHK-01）', () => {
  it('這次新增的人刪掉、被移除的人放回來（編號與 QR 不變）、被改的人改回去；匯入之後另外加的人不動', async () => {
    const ev = await makeEvent();
    await importList(ev.id, [...people(3), { row_no: 4, name: '王太太', category: 'family' }]);
    const original = await roster(ev.id);
    await importList(ev.id, [
      { row_no: 1, employee_no: 'E0001', name: '員工1改名', department: '新部門' },
      { row_no: 2, employee_no: 'E0050', name: '新人' },
    ]);
    await add(ev.id, { name: '匯入之後才加的' });
    expect((await roster(ev.id)).map((r) => r.name)).toEqual(['員工1改名', '新人', '匯入之後才加的']);
    expect(await rows(ctx, 'select can_undo, summary from app.import_last($1)', [ev.id])).toEqual([{ can_undo: true, summary: { added: 1, updated: 1, removed: 3, total: 2 } }]);

    const s = await undo(ev.id);
    expect(s).toEqual({ removed: 1, restored: 3, reverted: 1, total: 5 });
    const after = await roster(ev.id);
    expect(after.slice(0, 4)).toEqual(original);
    expect(after[4]!.name).toBe('匯入之後才加的');

    // 快照用完就清掉；不能再復原一次
    expect(await admin('select status, before from import_batches where event_id = $1', [ev.id])).toEqual([{ status: 'undone', before: null }]);
    await expect(undo(ev.id)).rejects.toThrow('fafa:nothing_to_undo');
  });

  it('復原要指定是哪一次：畫面上看到的那次已經不是最近一次，就不復原', async () => {
    const ev = await makeEvent();
    await importList(ev.id, people(2));
    const first = await lastBatch(ev.id);
    await importList(ev.id, people(3));
    const second = await lastBatch(ev.id);
    expect(second).not.toBe(first);
    await expect(undo(ev.id, first)).rejects.toThrow('fafa:undo_stale');
    await expect(undo(ev.id, crypto.randomUUID())).rejects.toThrow('fafa:undo_stale');
    await expect(undo(ev.id, null)).rejects.toThrow('fafa:undo_stale');
    expect(await roster(ev.id)).toHaveLength(3);
    expect(await undo(ev.id, second)).toMatchObject({ removed: 1 });
  });

  it('匯入之後有人被改過：不復原（不然後來的修改會被蓋掉或刪掉），名單原封不動', async () => {
    const ev = await makeEvent();
    await importList(ev.id, people(2));
    await importList(ev.id, [{ row_no: 1, employee_no: 'E0001', name: '員工1改名' }, { row_no: 2, employee_no: 'E0002', name: '員工2' }, { row_no: 3, employee_no: 'E0003', name: '新人' }]);
    const snapshot = async () => JSON.stringify(await admin('select id, name, table_label, note from attendees where event_id = $1 order by short_id', [ev.id]));

    // 這次新增的人後來被改了桌次
    await admin("update attendees set table_label = '第 9 桌' where event_id = $1 and employee_no = 'E0003'", [ev.id]);
    let before = await snapshot();
    await expect(undo(ev.id)).rejects.toThrow('fafa:undo_conflict');
    expect(await snapshot()).toBe(before);
    await admin("update attendees set table_label = null where event_id = $1 and employee_no = 'E0003'", [ev.id]);

    // 這次更新的人後來又被改了備註
    await admin("update attendees set note = '素食' where event_id = $1 and employee_no = 'E0001'", [ev.id]);
    before = await snapshot();
    await expect(undo(ev.id)).rejects.toThrow('fafa:undo_conflict');
    expect(await snapshot()).toBe(before);
    await admin("update attendees set note = null where event_id = $1 and employee_no = 'E0001'", [ev.id]);

    // 沒被這次匯入動到的人被改了：不影響復原，那個修改也留著
    await admin("update attendees set note = '後來補的' where event_id = $1 and employee_no = 'E0002'", [ev.id]);
    expect(await undo(ev.id)).toEqual({ removed: 1, restored: 0, reverted: 1, total: 2 });
    expect(await admin('select name, note from attendees where event_id = $1 order by short_id', [ev.id])).toEqual([{ name: '員工1', note: null }, { name: '員工2', note: '後來補的' }]);
  });

  it('參加者資料表的欄位和復原處理的欄位一致（加了新欄位要一起改復原）', async () => {
    const [{ cols }] = await admin<{ cols: string }>("select string_agg(column_name, ',' order by column_name) as cols from information_schema.columns where table_schema = 'public' and table_name = 'attendees'") as [{ cols: string }];
    // 新增欄位時：import_apply 的比對與更新、import_undo 的改回與放回、roster_hash、import_preview 的「有沒有變」都要一起看過，再更新這個清單
    // gone、source_id、source_mark 只有彩排分身會有（哪一筆正式名單來的）：在分身裡匯入又復原時不放回去，下次進彩排會重新對上
    expect(cols).toBe('category,code_version,created_at,department,diet,employee_no,event_id,gone,hire_date,id,import_batch_id,lottery_eligible,name,nickname,note,org_id,seat_no,short_id,source,source_id,source_mark,stage_ok,table_label,tags,updated_at');
    // 被移除又放回來的人，每一欄都和原本一樣
    const ev = await makeEvent();
    await importList(ev.id, [{ row_no: 1, employee_no: 'E1', name: '甲', department: '業務', table_label: '3', category: 'vendor', lottery_eligible: false, hire_date: '2020-01-05', diet: '素', tags: ['資深', '主管'], note: '備註', seat_no: '05', nickname: '阿甲', stage_ok: false }]);
    const full = async () => admin("select to_jsonb(a) - 'updated_at' as j from attendees a where event_id = $1", [ev.id]);
    const original = await full();
    await importList(ev.id, [{ row_no: 1, employee_no: 'E2', name: '乙' }]);
    await undo(ev.id);
    expect(await full()).toEqual(original);
    // 被更新又改回來的人也是
    await importList(ev.id, [{ row_no: 1, employee_no: 'E1', name: '甲改', department: null, table_label: null, category: 'guest', lottery_eligible: true, hire_date: null, diet: null, tags: [], note: null }]);
    await undo(ev.id);
    expect(await full()).toEqual(original);
  });

  it('每場活動只留最近一次的快照；沒匯入過就沒有東西可以復原', async () => {
    const ev = await makeEvent();
    await expect(undo(ev.id)).rejects.toThrow('fafa:nothing_to_undo');
    await importList(ev.id, people(2));
    await importList(ev.id, people(3));
    // 只留最近那一次，而且只記這次動過的人（新增的第 3 位）
    const kept = await admin<{ n: number; removed: number; updated: number }>(
      "select (select count(*) from jsonb_object_keys(before->'hashes'))::int as n, jsonb_array_length(before->'removed') as removed, jsonb_array_length(before->'updated') as updated from import_batches where event_id = $1", [ev.id]);
    expect(kept).toEqual([{ n: 1, removed: 0, updated: 0 }]);
  });

  it('匯入與復原都留操作紀錄，紀錄裡只有筆數，沒有姓名', async () => {
    const ev = await makeEvent();
    await importList(ev.id, [{ row_no: 1, name: '不該出現在紀錄裡的名字' }]);
    await undo(ev.id);
    const log = await admin<{ action: string; detail: unknown }>("select action, detail from audit_log where event_id = $1 and action like 'roster.%' order by id", [ev.id]);
    expect(log).toEqual([
      { action: 'roster.import', detail: { added: 1, updated: 0, removed: 0 } },
      { action: 'roster.import_undo', detail: { removed: 1, restored: 0, reverted: 0 } },
    ]);
    expect(JSON.stringify(await admin('select * from audit_log where event_id = $1', [ev.id]))).not.toContain('不該出現');
  });
});

describe('身分證字號不進資料庫（AC-PLT-11）', () => {
  it('資料表自己會擋：匯入的暫存列、新增的參加者，任何欄位夾著證號都寫不進去', async () => {
    const ev = await makeEvent();
    await expect(add(ev.id, { name: '甲', employee_no: 'A123456789' })).rejects.toThrow(/attendees_no_id_number/);
    await expect(add(ev.id, { name: '甲', note: '證號：A123456789' })).rejects.toThrow(/attendees_no_id_number/);
    await expect(add(ev.id, { name: '甲', tags: ['Ａ１２３４５６７８９'] })).rejects.toThrow(/attendees_no_id_number/);
    await expect(stage(ev.id, [{ row_no: 1, name: '甲', department: 'AB12345677' }])).rejects.toThrow(/violates check constraint/);
    // 中間夾空白、連字號、句點、看不見的字元，一樣認得出來
    for (const note of ['A 123456789', 'A-123-456-789', 'A1 2 3 4 5 6 7 8 9', 'A123.456.789', 'A12345\u200b6789', 'Ａ１２３－４５６７８９']) {
      await expect(add(ev.id, { name: '甲', note }), note).rejects.toThrow(/attendees_no_id_number/);
    }
    // 檔名也不能帶證號
    await expect(one(ctx, "select * from app.import_start($1, '王小明 A123456789.xlsx', 1)", [ev.id])).rejects.toThrow(/violates check constraint/);
    // 檢查碼不對的不是證號，照常收
    await add(ev.id, { name: '乙', employee_no: 'A123456788' });
    expect(await roster(ev.id)).toHaveLength(1);
  });

  it('資料庫與程式用的是同一套判斷', async () => {
    const samples = ['A123456789', 'a123456789', 'A123456788', 'A800000014', 'A900000016', 'AB12345677', 'AD12345678', 'Z299999999', 'I100000008', 'O100000002', 'W100000001', 'A12345678', 'A1234567890', '1234567890', 'AE12345678', ''];
    samples.push('A 123456789', 'A-123-456-789', 'A1 2 3 4 5 6 7 8 9', 'A123.456.789', 'A123/456/789', 'A123_456_789', 'A12345\u200b6789', 'A123    456789', 'A123--456789',
      'A1234567890', 'XA123456789', 'A123456789X', '訂單 A123-456-7890', 'AB-12345677', 'A 123456788', 'a 123 456 789', '2A123456789', 'A123\n456789');
    for (let i = 0; i < 300; i++) samples.push(String.fromCharCode(65 + (i % 26)) + String(1000000000 + ((i * 2654435761) % 2000000000)).slice(1, 10));
    const db = await admin<{ s: string; one: boolean; inside: boolean }>(
      "select s, app.is_tw_id(s) as one, app.contains_tw_id('備註 ' || s || '。') as inside from unnest($1::text[]) s", [samples]);
    for (const r of db) {
      expect(r.one, r.s).toBe(isTwId(r.s));
      expect(r.inside, r.s).toBe(containsTwId(`備註 ${r.s}。`));
    }
    expect(db.filter((r) => r.one).length).toBeGreaterThan(10);
  });
});

describe('開放報到與固定分片數（design.md 5.2）', () => {
  it('開放報到後分片數固定：之後名單增加，同一個人換憑證拿到的分片數不變', async () => {
    const ev = await makeEvent({ limit: 1000 });
    await importList(ev.id, people(5));
    const shardsOf = async () => (await rows<{ shard_count: number | null; roster_size: number }>({}, 'select shard_count, roster_size from app.attendee_session($1, 1, $2)', [ev.code, await sig(ev.id, 1)]))[0];
    expect(await shardsOf()).toEqual({ shard_count: null, roster_size: 5 });
    // 上限 1,000 人加上現場新增的 10% ＝ 1,100 人，每片 400 人 → 3 片
    await one(ctx, 'select app.open_checkin($1)', [ev.id]);
    await importList(ev.id, people(900), { remove: false });
    expect(await shardsOf()).toEqual({ shard_count: 3, roster_size: 900 });
    await expect(one(ctx, 'select app.open_checkin($1)', [ev.id])).rejects.toThrow('fafa:already_open');
    expect(await admin('select status, shard_count from events where id = $1', [ev.id])).toEqual([{ status: 'checkin_open', shard_count: 3 }]);
  });
});
async function sig(eventId: string, shortId: number): Promise<string> {
  const [{ secret }] = await admin<{ secret: Buffer }>('select secret from event_secrets where event_id = $1', [eventId]) as [{ secret: Buffer }];
  const code = await signPersonalCode(new Uint8Array(secret), shortId, 1);
  return code.slice(code.indexOf('-') + 1);
}

describe('複製活動（AC-PLT-13）', () => {
  it('帶走設定，不含名單、開通狀態與紀錄；新活動是草稿、有自己的代碼與金鑰', async () => {
    const ev = await makeEvent({ limit: 500 });
    await admin(`update events set settings = '{"theme": "gold"}' where id = $1`, [ev.id]);
    await importList(ev.id, people(3));
    await one(ctx, 'select app.open_checkin($1)', [ev.id]);
    await one(ctx, "select app.set_checkin_options($1, null, true)", [ev.id]);
    const { id } = await one<{ id: string }>(ctx, "select app.copy_event($1, $2, '明年的尾牙', '2028-01-20') as id", [ev.id, `c${crypto.randomUUID().replace(/-/g, '').slice(0, 9)}`]);
    const [copy] = await admin<Record<string, unknown>>('select name, event_date::text as d, status, settings, activated_at, attendee_limit, shard_count, short_id_seq, copied_from, org_id, walk_in_lottery, checkin_opens_at from events where id = $1', [id]);
    expect(copy).toEqual({ name: '明年的尾牙', d: '2028-01-20', status: 'draft', settings: { theme: 'gold' }, activated_at: null, attendee_limit: null, shard_count: null, short_id_seq: 0, copied_from: ev.id, org_id: ctx.orgId, walk_in_lottery: true, checkin_opens_at: null });
    expect(await roster(id)).toEqual([]);
    expect(await admin('select 1 from import_batches where event_id = $1', [id])).toEqual([]);
    const secrets = await admin<{ secret: Buffer }>('select secret from event_secrets where event_id = any($1)', [[ev.id, id]]);
    expect(secrets).toHaveLength(2);
    expect(Buffer.compare(secrets[0]!.secret, secrets[1]!.secret)).not.toBe(0);
    expect(await admin("select action, detail from audit_log where event_id = $1", [id])).toEqual([{ action: 'event.copy', detail: { from_event: ev.id } }]);
  });

  it('獎項與題庫（含圖片、順序）一起帶走，各自獨立；現場加碼的獎項不帶（驗收對照回歸）', async () => {
    const ev = await makeEvent({ limit: 500 });
    const rules = JSON.stringify(DEFAULT_RULES);
    await admin(`insert into prizes (org_id, event_id, name, quantity, per_draw, position, provider, value, animation, rules, kind) values
      ($1, $2, '頭獎', 1, 1, 1, '董事長', 30000, 'slot', $3::jsonb, 'normal'), ($1, $2, '普獎', 50, 10, 2, null, null, 'cards', $3::jsonb, 'normal'), ($1, $2, '現場加碼', 1, 1, 3, null, null, 'cards', $3::jsonb, 'bonus')`, [ctx.orgId, ev.id, rules]);
    await admin(`insert into prize_images (prize_id, org_id, event_id, content_type, bytes, hash) select id, org_id, event_id, 'image/png', '\\x89504e470d0a1a0a01'::bytea, repeat('a', 64) from prizes where event_id = $1 and name = '頭獎'`, [ev.id]);
    await admin(`with z as (insert into quizzes (org_id, event_id, name, position) values ($1, $2, '暖場題', 1) returning id),
      x as (insert into questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points)
        select $1, $2, z.id, g, 'truefalse', '第 ' || g || ' 題', '["對","錯"]'::jsonb, 1, 15, 'double' from z, generate_series(1, 2) g returning id, position)
      insert into question_images (question_id, org_id, event_id, content_type, bytes, hash) select id, $1, $2, 'image/png', '\\x89504e470d0a1a0a02'::bytea, repeat('b', 64) from x where position = 2`, [ctx.orgId, ev.id]);
    const { id } = await one<{ id: string }>(ctx, "select app.copy_event($1, $2, '明年', '2028-01-20') as id", [ev.id, `c${crypto.randomUUID().replace(/-/g, '').slice(0, 9)}`]);
    const prizesOf = (e: string) => admin(`select p.name, p.quantity, p.per_draw, p.provider, p.value, p.animation, p.rules, (select i.hash from prize_images i where i.prize_id = p.id) as image
      from prizes p where p.event_id = $1 and p.kind = 'normal' order by p.position`, [e]);
    const quizzesOf = (e: string) => admin(`select z.name, x.position, x.text, x.options, x.answer, x.time_limit, x.points, (select i.hash from question_images i where i.question_id = x.id) as image
      from quizzes z join questions x on x.quiz_id = z.id where z.event_id = $1 order by x.position`, [e]);
    expect(await prizesOf(id)).toHaveLength(2);
    expect(await prizesOf(id)).toEqual(await prizesOf(ev.id));
    expect(await quizzesOf(id)).toHaveLength(2);
    expect(await quizzesOf(id)).toEqual(await quizzesOf(ev.id));
    expect(await admin("select 1 from prizes where event_id = $1 and kind <> 'normal'", [id])).toEqual([]);
    // 改新的不影響舊的
    await admin("update prizes set quantity = 9 where event_id = $1 and name = '頭獎'", [id]);
    expect(await admin("select quantity from prizes where event_id = $1 and name = '頭獎'", [ev.id])).toEqual([{ quantity: 1 }]);
    // 共用的內部函式不能直接呼叫
    await expect(one(ctx, 'select app.copy_setup($1, $2)', [ev.id, id])).rejects.toThrow(/permission denied/);
  });
});

describe('名單匯入的 API', () => {
  const R = (n: number, patch: Record<string, unknown> = {}) => ({ row_no: n, employee_no: `E${String(n).padStart(4, '0')}`, name: `員工${n}`, department: null, table_label: null, category: 'employee', lottery_eligible: true, hire_date: null, diet: null, tags: [], note: null, ...patch });
  const api = (method: string, path: string, body?: unknown) => call(method, path, { user: owner, org: ctx.orgId, body });

  it('整個流程：開始 → 分批上傳 → 預覽 → 套用 → 活動頁看得到人數與最近一次匯入 → 復原', async () => {
    const ev = await makeEvent();
    const start = await api('POST', `/api/events/${ev.id}/imports`, { fileName: '名單.xlsx', rows: 3 });
    expect(start.status).toBe(201);
    const batch = start.json.batch as string;
    expect((await api('PUT', `/api/events/${ev.id}/imports/${batch}/rows`, { rows: [R(1), R(2)] })).json).toEqual({ staged: 2 });
    expect((await api('PUT', `/api/events/${ev.id}/imports/${batch}/rows`, { rows: [R(3, { employee_no: ' ｅ0003 ' })] })).json).toEqual({ staged: 3 });
    const pre = await api('POST', `/api/events/${ev.id}/imports/${batch}/preview`, { choices: {} });
    expect(pre.json.preview).toMatchObject({ added: 3, updated: 0, removable: 0, trial: true, limit: 20, rosterVersion: 0 });
    const done = await api('POST', `/api/events/${ev.id}/imports/${batch}/apply`, { choices: {}, remove: true, rosterVersion: 0 });
    expect(done.json).toEqual({ summary: { added: 3, updated: 0, removed: 0, total: 3 } });

    const page = await api('GET', `/api/events/${ev.id}`);
    expect(page.json.usage).toEqual({ trial: true, limit: 20, roster: 3, total: 3 });
    expect(page.json.lastImport).toMatchObject({ canUndo: true, summary: { added: 3 } });
    expect((page.json.attendees as { employeeNo: string }[]).map((x) => x.employeeNo)).toEqual(['E0001', 'E0002', 'E0003']);
    // 搜尋的字放在請求內容，不放網址；網址上的 q 不理會（不會因為放在網址就搜尋）
    const found = await api('POST', `/api/events/${ev.id}/search`, { q: '員工 2' });
    expect((found.json.attendees as { name: string }[]).map((x) => x.name)).toEqual(['員工2']);
    expect(((await api('POST', `/api/events/${ev.id}/search`, { q: '%' })).json.attendees as unknown[])).toEqual([]);
    expect(((await api('GET', `/api/events/${ev.id}?q=${encodeURIComponent('員工 2')}`)).json.attendees as unknown[])).toHaveLength(3);

    expect(page.json.lastImport).toMatchObject({ batch });
    // 復原要說是哪一次：沒說、格式不對都不做
    expect((await api('POST', `/api/events/${ev.id}/imports/undo`)).status).toBe(400);
    expect((await api('POST', `/api/events/${ev.id}/imports/undo`, { batch: 'x' })).status).toBe(400);
    expect((await api('POST', `/api/events/${ev.id}/imports/undo`, { batch: crypto.randomUUID() })).json).toMatchObject({ code: 'undo_stale' });
    expect((await api('POST', `/api/events/${ev.id}/imports/undo`, { batch })).json).toEqual({ summary: { removed: 3, restored: 0, reverted: 0, total: 0 } });
    expect((await api('POST', `/api/events/${ev.id}/imports/undo`, { batch })).status).toBe(409);
  });

  it('伺服器不信任瀏覽器送來的資料列：有問題的整批不收，並說明是哪一列', async () => {
    const ev = await makeEvent();
    const batch = (await api('POST', `/api/events/${ev.id}/imports`, { fileName: 'x.csv', rows: 3 })).json.batch as string;
    const res = await api('PUT', `/api/events/${ev.id}/imports/${batch}/rows`, { rows: [R(1), R(2, { name: '' }), R(3, { note: '身分證 A123456789' })] });
    expect(res.status).toBe(400);
    expect(res.json.problems).toEqual([
      { rowNo: 2, message: '沒有姓名，或姓名超過 100 個字。' },
      { rowNo: 3, message: '有像身分證字號或居留證號的內容。系統不收這些號碼，請移除後再匯入。' },
    ]);
    expect(await admin('select 1 from import_rows where batch_id = $1', [batch])).toEqual([]);
    for (const rows of [[], 'x', Array.from({ length: 501 }, (_, i) => R(i + 1))]) {
      expect((await api('PUT', `/api/events/${ev.id}/imports/${batch}/rows`, { rows })).status).toBe(400);
    }
  });

  it('「同一人」的選擇格式不對：回 400 請重新預覽，不會被默默丟掉後照樣套用', async () => {
    const ev = await makeEvent();
    const batch = (await api('POST', `/api/events/${ev.id}/imports`, { fileName: 'x.csv', rows: 1 })).json.batch as string;
    await api('PUT', `/api/events/${ev.id}/imports/${batch}/rows`, { rows: [R(1)] });
    const id = crypto.randomUUID();
    for (const choices of [{ '01': id }, { '1': 'not-a-uuid' }, { '1': 5 }, { '0': id }, { '99999': id }, [id], 'x', 7]) {
      for (const step of ['preview', 'apply']) {
        const res = await api('POST', `/api/events/${ev.id}/imports/${batch}/${step}`, { choices, remove: true, rosterVersion: 0 });
        expect(res.status, `${step} ${JSON.stringify(choices)}`).toBe(400);
        expect(res.json.code).toBe('import_bad_choices');
      }
    }
    expect(await roster(ev.id)).toEqual([]);
  });

  it('同一批裡列號重複：回 400 並說明是哪一列（不是伺服器錯誤）', async () => {
    const ev = await makeEvent();
    const batch = (await api('POST', `/api/events/${ev.id}/imports`, { fileName: 'x.csv', rows: 3 })).json.batch as string;
    const res = await api('PUT', `/api/events/${ev.id}/imports/${batch}/rows`, { rows: [R(1), R(2), R(2, { name: '重複的列號' })] });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.json.problems)).toContain('"rowNo":2');
    expect(await admin('select 1 from import_rows where batch_id = $1', [batch])).toEqual([]);
  });

  it('檔名帶著身分證字號：照樣可以匯入，但檔名不存', async () => {
    const ev = await makeEvent();
    const start = await api('POST', `/api/events/${ev.id}/imports`, { fileName: '王小明 A123-456-789.xlsx', rows: 1 });
    expect(start.status).toBe(201);
    expect(await admin('select file_name from import_batches where id = $1', [start.json.batch])).toEqual([{ file_name: '' }]);
  });

  it('不存在的日期（2 月 30 日、13 月）不收', async () => {
    for (const date of ['2027-02-30', '2027-13-01', '2027-00-10', '2027-04-31', '2027-2-3']) {
      expect((await api('POST', '/api/events', { name: '日期測試', date })).status, date).toBe(400);
    }
    const ev = await makeEvent();
    expect((await api('PATCH', `/api/events/${ev.id}`, { name: 'x', date: '2027-02-30' })).status).toBe(400);
    for (const startsAt of ['2027-02-30T18:00:00+08:00', '2027-02-05T25:00:00+08:00', '2027-02-05T18:61:00+08:00', '2027-02-05T18:00:00+15:00']) {
      expect((await api('PATCH', `/api/events/${ev.id}`, { name: 'x', date: '2027-02-05', startsAt })).status, startsAt).toBe(400);
    }
    expect((await api('POST', `/api/events/${ev.id}/copy`, { name: '複製', date: '2028-02-30' })).status).toBe(400);
  });

  it('送來的內容太大或不是 JSON 物件：回 413／400，不會變成伺服器錯誤', async () => {
    const ev = await makeEvent();
    const send = (path: string, body: string) => call('POST', path, { user: owner, org: ctx.orgId, raw: new TextEncoder().encode(body), headers: { 'content-type': 'application/json' } });
    for (const body of ['null', '[]', '"x"', '{']) {
      expect((await send(`/api/events/${ev.id}/imports`, body)).status, body).toBe(400);
      expect((await send(`/api/events/${ev.id}/attendees`, body)).status, body).toBe(400);
    }
    expect((await send(`/api/events/${ev.id}/attendees`, JSON.stringify({ name: '甲', note: 'x'.repeat(70 * 1024) }))).status).toBe(413);
    expect(await roster(ev.id)).toEqual([]);
  });

  it('試用活動匯入第 21 位：回 409 並說明原因，名單不變', async () => {
    const ev = await makeEvent();
    const batch = (await api('POST', `/api/events/${ev.id}/imports`, { fileName: 'x.csv', rows: 21 })).json.batch as string;
    await api('PUT', `/api/events/${ev.id}/imports/${batch}/rows`, { rows: Array.from({ length: 21 }, (_, i) => R(i + 1)) });
    const pre = await api('POST', `/api/events/${ev.id}/imports/${batch}/preview`, {});
    expect(pre.json.preview).toMatchObject({ added: 21, limit: 20, trial: true });
    const res = await api('POST', `/api/events/${ev.id}/imports/${batch}/apply`, { remove: true, rosterVersion: 0 });
    expect(res.status).toBe(409);
    expect(res.json).toMatchObject({ code: 'roster_limit' });
    expect(res.json.error).toContain('試用活動最多 20 人');
    expect(await roster(ev.id)).toEqual([]);
    const single = await api('POST', `/api/events/${ev.id}/attendees`, { name: '可以' });
    expect(single.status).toBe(201);
  });

  it('草稿只能用在它自己的活動：拿到另一場活動的網址下就當作不存在', async () => {
    const ev = await makeEvent();
    const other = await makeEvent();
    const batch = (await api('POST', `/api/events/${ev.id}/imports`, { fileName: 'x.csv', rows: 1 })).json.batch as string;
    await api('PUT', `/api/events/${ev.id}/imports/${batch}/rows`, { rows: [R(1)] });
    for (const [method, tail, body] of [['PUT', '/rows', { rows: [R(1)] }], ['POST', '/preview', {}], ['POST', '/apply', { rosterVersion: 0 }], ['DELETE', '', undefined]] as const) {
      expect((await api(method, `/api/events/${other.id}/imports/${batch}${tail}`, body)).status, `${method} ${tail}`).toBe(404);
    }
    expect(await roster(other.id)).toEqual([]);
    expect((await api('DELETE', `/api/events/${ev.id}/imports/${batch}`)).status).toBe(200);
  });

  it('後台新增：員工編號重複回 409；身分證字號回 400；員工編號會正規化', async () => {
    const ev = await makeEvent();
    expect((await api('POST', `/api/events/${ev.id}/attendees`, { name: '甲', employeeNo: ' a００1 ', table: '第 1 桌' })).status).toBe(201);
    expect((await api('POST', `/api/events/${ev.id}/attendees`, { name: '乙', employeeNo: 'A001' })).status).toBe(409);
    expect((await api('POST', `/api/events/${ev.id}/attendees`, { name: '丙', employeeNo: 'A123456789' })).status).toBe(400);
    expect((await api('POST', `/api/events/${ev.id}/attendees`, { name: '' })).json.error).toBe('請輸入姓名（100 字以內）。');
    expect((await roster(ev.id)).map((r) => [r.employee_no, r.source])).toEqual([['A001', 'manual']]);
  });

  it('修改活動、複製活動、開放報到', async () => {
    const ev = await makeEvent({ limit: 3000 });
    expect((await api('PATCH', `/api/events/${ev.id}`, { name: '改過的名字', date: '2027-02-05', startsAt: '2027-02-05T18:00:00+08:00' })).status).toBe(200);
    expect(await admin("select name, event_date::text as d, starts_at at time zone 'UTC' as s from events where id = $1", [ev.id]))
      .toEqual([{ name: '改過的名字', d: '2027-02-05', s: new Date('2027-02-05T10:00:00') }]);
    expect((await api('PATCH', `/api/events/${ev.id}`, { name: 'x', date: '2027-02-05', startsAt: '2027-02-05 18:00' })).status).toBe(400);
    expect((await api('PATCH', `/api/events/${ev.id}`, { name: '', date: '2027-02-05' })).status).toBe(400);

    const copy = await api('POST', `/api/events/${ev.id}/copy`, { name: '複製的', date: '2028-01-20' });
    expect(copy.status).toBe(201);
    const copied = await api('GET', `/api/events/${(copy.json.event as { id: string }).id}`);
    expect(copied.json).toMatchObject({ event: { name: '複製的', status: 'draft', trial: true }, usage: { limit: 20, total: 0 }, attendees: [] });

    expect((await api('POST', `/api/events/${ev.id}/open-checkin`)).json.code).toBe('no_roster');
    await importList(ev.id, people(1));
    // 3,000 人的級距：加上現場新增的額度 3,300 人，每片 400 人 → 9 片
    expect((await api('POST', `/api/events/${ev.id}/open-checkin`)).json).toEqual({ ok: true, shards: 9 });
    expect((await api('POST', `/api/events/${ev.id}/open-checkin`)).status).toBe(409);
    expect((await api('GET', `/api/events/${ev.id}`)).json.event).toMatchObject({ status: 'checkin_open', shard_count: 9 });
    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    expect((await api('PATCH', `/api/events/${ev.id}`, { name: '結束後', date: '2027-02-05' })).status).toBe(409);
  });

  it('3,000 人的名單：上傳、預覽、套用合計在 30 秒內（AC-CHK-01）', async () => {
    const ev = await makeEvent({ limit: 3000 });
    const all = Array.from({ length: 3000 }, (_, i) => R(i + 1, { department: `部門${i % 40}`, table_label: `第 ${i % 300} 桌`, tags: ['資深'] }));
    const started = performance.now();
    const batch = (await api('POST', `/api/events/${ev.id}/imports`, { fileName: 'big.xlsx', rows: 3000 })).json.batch as string;
    for (let i = 0; i < all.length; i += 500) {
      expect((await api('PUT', `/api/events/${ev.id}/imports/${batch}/rows`, { rows: all.slice(i, i + 500) })).status).toBe(200);
    }
    const pre = await api('POST', `/api/events/${ev.id}/imports/${batch}/preview`, {});
    expect(pre.json.preview).toMatchObject({ staged: 3000, added: 3000 });
    expect((await api('POST', `/api/events/${ev.id}/imports/${batch}/apply`, { remove: true, rosterVersion: 0 })).json.summary).toMatchObject({ added: 3000, total: 3000 });
    const firstImport = performance.now() - started;

    // 重新匯入同一份（改 100 人、少 50 人）也要快
    const again = all.slice(0, 2950).map((r, i) => (i < 100 ? { ...r, department: '調部門' } : r));
    const t2 = performance.now();
    const b2 = (await api('POST', `/api/events/${ev.id}/imports`, { fileName: 'big2.xlsx', rows: again.length })).json.batch as string;
    for (let i = 0; i < again.length; i += 500) await api('PUT', `/api/events/${ev.id}/imports/${b2}/rows`, { rows: again.slice(i, i + 500) });
    const pre2 = await api('POST', `/api/events/${ev.id}/imports/${b2}/preview`, {});
    expect(pre2.json.preview).toMatchObject({ added: 0, updated: 100, unchanged: 2850, removable: 50 });
    expect((await api('POST', `/api/events/${ev.id}/imports/${b2}/apply`, { remove: true, rosterVersion: pre2.json.preview && (pre2.json.preview as { rosterVersion: number }).rosterVersion })).json.summary)
      .toEqual({ added: 0, updated: 100, removed: 50, total: 2950 });
    const secondImport = performance.now() - t2;
    console.log(`3,000 人匯入：第一次 ${Math.round(firstImport)} ms，重新匯入 ${Math.round(secondImport)} ms`);
    expect(firstImport).toBeLessThan(30_000);
    expect(secondImport).toBeLessThan(30_000);
  }, 90_000);
});

describe('名單用到的字（T11b 舞台字型檢查）', () => {
  it('回傳姓名與部門用到的字，各一次、不含空白；別的組織拿不到', async () => {
    const ev = await makeEvent();
    await importList(ev.id, [
      { row_no: 1, employee_no: 'E1', name: '吳 婷婷', department: '研發一處' },
      { row_no: 2, employee_no: 'E2', name: 'Ann Lee', department: null },
    ] as Row[]);
    const res = await call('GET', `/api/events/${ev.id}/roster/chars`, { user: owner, org: ctx.orgId });
    expect(res.status, res.text).toBe(200);
    const chars = res.json.chars as string;
    expect([...chars].sort()).toEqual([...new Set('吳婷研發一處AnLe')].sort());
    // 別的組織的人：同一個活動編號，帶自己的組織或我們的組織都拿不到
    const stranger = await createUser('roster-chars-other');
    const { id: otherOrg } = await one<{ id: string }>({ userId: stranger.id }, 'select app.create_org($1) as id', ['別家公司']);
    for (const org of [otherOrg, ctx.orgId]) {
      const r = await call('GET', `/api/events/${ev.id}/roster/chars`, { user: stranger, org });
      expect(r.status, org).toBeGreaterThanOrEqual(403);
      expect(r.text).not.toContain('婷');
    }
    expect((await call('GET', `/api/events/${ev.id}/roster/chars`)).status).toBe(401);
  });
});
