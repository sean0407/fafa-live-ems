import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { secretFromString, signRoomToken } from '@fafa/core';
import { call, offlineSets, room } from './api-client';
import { asAdmin, asApp, createUser, local, type TestUser } from './local-db';

// T14：離線資料包（AC-OFF-01）與切換離線（AC-OFF-02）。

const SECRET = secretFromString('test-room-secret-test-room-secret');
const A = 'device-offline-aaaa-0001';
const B = 'device-offline-bbbb-0002';
let owner: TestUser;
let orgId: string;
let other: TestUser;

const admin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const api = (method: string, path: string, body?: unknown) => call(method, path, { user: owner, org: orgId, body });

beforeAll(async () => {
  owner = await createUser('offline');
  orgId = (await asApp({ userId: owner.id }, async (c) => (await c.query('select app.create_org($1) as id', ['離線測試公司'])).rows[0] as { id: string })).id;
  other = await createUser('offline-other');
  await asApp({ userId: other.id }, (c) => c.query('select app.create_org($1)', ['別家公司']));
}, 60_000);
beforeEach(() => { offlineSets.length = 0; room.down = false; });

async function makeEvent() {
  const res = await api('POST', '/api/events', { name: '離線測試', date: '2027-01-22' });
  const ev = res.json.event as { id: string };
  await admin('update events set activated_at = now(), attendee_limit = 5000 where id = $1', [ev.id]);
  const rows = await admin<{ id: string }>(
    `select app.attendee_insert($1, $2, jsonb_build_object('name', '同仁' || g, 'employee_no', 'F' || g, 'department', '業務部'), 'manual', $3, null) as id from generate_series(1, 6) g`, [orgId, ev.id, owner.id]);
  expect((await api('POST', `/api/events/${ev.id}/open-checkin`)).status).toBe(200);
  await admin("select app.checkin_record($1, a, gen_random_uuid(), 'search', null, false) from unnest($2::uuid[]) a", [ev.id, rows.slice(0, 4).map((r) => r.id)]);
  const prize = await api('POST', `/api/events/${ev.id}/prizes`, { name: '頭獎', quantity: 3, perDraw: 1, animation: 'slot' });
  const quiz = await api('POST', `/api/events/${ev.id}/quizzes`, { name: '第一輪' });
  return { id: ev.id, prize: prize.json.id as string, quiz: quiz.json.id as string, people: rows.map((r) => r.id) };
}
async function token(eventId: string, device: string | null, user = owner.id, role: 'console' | 'stage' = 'console') {
  const x = Math.floor(Date.now() / 1000) + 600;
  return signRoomToken(SECRET, { e: eventId, r: role, u: user, i: x - 600, x, ...(device ? { d: device } : {}) });
}
const live = async (eventId: string, path: string, device: string | null, body: unknown = {}, user = owner.id, role: 'console' | 'stage' = 'console') =>
  call('POST', `/api/live/${eventId}/${path}`, { body, headers: { authorization: `Room ${await token(eventId, device, user, role)}` } });
const take = async (eventId: string, device: string) => (await live(eventId, 'control/take', device, {})).json.epoch as number;
const audits = (eventId: string, like: string) => admin<{ action: string; detail: Record<string, unknown> }>(
  'select action, detail from audit_log where event_id = $1 and action like $2 order by created_at, id', [eventId, like]);

describe('離線資料包（AC-OFF-01）', () => {
  it('主控的那台拿得到：名單、報到狀態、獎項與規則、得獎者、題庫含正解、主視覺；每個主控世代只記一筆操作紀錄', async () => {
    const ev = await makeEvent();
    const epoch = await take(ev.id, A);
    const res = await live(ev.id, 'offline/pack', A);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    const pack = res.json as { v: number; at: string; event: Record<string, unknown>; look: Record<string, unknown>; roster: Record<string, unknown>[]; here: { a: string }[]; prizes: Record<string, unknown>[]; won: unknown[]; pending: boolean; quizzes: Record<string, unknown>[] };
    expect(pack.v).toBe(2);
    expect(Date.parse(pack.at)).toBeGreaterThan(Date.now() - 60_000);
    expect(pack.event).toMatchObject({ id: ev.id, name: '離線測試', status: 'checkin_open', epoch, offline: null });
    expect(pack.look).toMatchObject({ rehearsal: false, theme: 'roundtable' });
    expect(pack.roster).toHaveLength(6);
    expect(pack.roster[0]).toMatchObject({ d: '業務部', l: true, w: false });
    expect(pack.roster.map((r) => r.id).sort()).toEqual([...ev.people].sort());
    expect(pack.here.map((h) => h.a).sort()).toEqual(ev.people.slice(0, 4).sort());
    expect(pack.prizes).toEqual([expect.objectContaining({ id: ev.prize, name: '頭獎', quantity: 3, perDraw: 1, kind: 'normal', image: null, rules: expect.any(Object) })]);
    expect(pack.won).toEqual([]);
    expect(pack.pending).toBe(false);
    expect(pack.quizzes).toEqual([expect.objectContaining({ id: ev.quiz, name: '第一輪', questions: [] })]);
    // 再下載（定期更新）：不重複記
    expect((await live(ev.id, 'offline/pack', A)).status).toBe(200);
    expect(await audits(ev.id, 'offline.pack')).toEqual([{ action: 'offline.pack', detail: { epoch, people: 6 } }]);
    // 操作紀錄裡沒有名單內容
    expect(JSON.stringify(await audits(ev.id, 'offline.%'))).not.toContain('同仁');
  });

  it('不是主控的拿不到：還沒開場、別台控台、舞台、別家公司、沒帶裝置編號', async () => {
    const ev = await makeEvent();
    expect((await live(ev.id, 'offline/pack', A)).status).toBe(409);
    await take(ev.id, A);
    const b = await live(ev.id, 'offline/pack', B);
    expect(b.status).toBe(409);
    expect(b.json.code).toBe('not_holder');
    expect(JSON.stringify(b.json)).not.toContain('同仁');
    expect((await live(ev.id, 'offline/pack', null)).json.code).toBe('not_holder');
    expect((await live(ev.id, 'offline/pack', A, {}, owner.id, 'stage')).status).toBe(403);
    expect((await live(ev.id, 'offline/pack', A, {}, other.id)).status).toBe(401);
    expect((await call('POST', `/api/live/${ev.id}/offline/pack`, { body: {} })).status).toBe(401);
    expect(await audits(ev.id, 'offline.pack')).toEqual([]);
  });

  it('審查回歸：還沒揭曉的那一輪，得獎者不在資料包裡（揭曉前主控的控台也拿不到）；揭曉後才有', async () => {
    const ev = await makeEvent();
    const epoch = await take(ev.id, A);
    const sel = await live(ev.id, 'draw/select', A, { prize: ev.prize });
    const started = await live(ev.id, 'draw/start', A, { prize: ev.prize, epoch, request: crypto.randomUUID(), version: sel.json.version, count: (sel.json.view as { count: number }).count });
    expect(started.status).toBe(200);
    const [row] = await admin<{ id: string; attendee_id: string }>('select d.id, w.attendee_id from draws d join winners w on w.draw_id = d.id where d.event_id = $1', [ev.id]);
    const before = await live(ev.id, 'offline/pack', A);
    expect(before.json).toMatchObject({ won: [], pending: true });
    expect(JSON.stringify({ ...before.json, roster: [], here: [] })).not.toContain(row!.attendee_id);
    expect((await live(ev.id, 'draw/reveal', A, { draw: row!.id, epoch })).status).toBe(200);
    const after = (await live(ev.id, 'offline/pack', A)).json as { won: { a: string; p: string; d: string }[]; pending: boolean };
    expect(after).toMatchObject({ won: [{ a: row!.attendee_id, p: ev.prize, d: row!.id }], pending: false });
  });
});

describe('切換離線（AC-OFF-02）', () => {
  it('主控切換離線：記下時間與報到資料來源、寫操作紀錄、通知房間；重送不多記；回到線上也記', async () => {
    const ev = await makeEvent();
    const epoch = await take(ev.id, A);
    const on = await live(ev.id, 'offline/set', A, { on: true, source: 'all', epoch });
    expect(on.status).toBe(200);
    expect(on.json).toMatchObject({ offline: { source: 'all', since: expect.any(String) }, epoch });
    expect(offlineSets).toEqual([{ eventId: ev.id, offline: on.json.offline }]);
    expect(await admin('select offline_source, offline_since is not null as since from events where id = $1', [ev.id])).toEqual([{ offline_source: 'all', since: true }]);
    // 主控權狀態與資料包都看得到「現在是離線」
    expect((await live(ev.id, 'control', B)).json).toMatchObject({ holder: 'other', offline: { source: 'all' } });
    expect(((await live(ev.id, 'offline/pack', A)).json.event as Record<string, unknown>).offline).toMatchObject({ source: 'all' });
    // 重送：同一個狀態，不多記；仍然通知房間
    const again = await live(ev.id, 'offline/set', A, { on: true, source: 'all', epoch });
    expect(again.json.offline).toEqual(on.json.offline);
    expect(offlineSets).toHaveLength(2);
    // 離線中改資料來源：另記一筆
    expect((await live(ev.id, 'offline/set', A, { on: true, source: 'synced', epoch })).json.offline).toMatchObject({ source: 'synced', since: (on.json.offline as { since: string }).since });
    const off = await live(ev.id, 'offline/set', A, { on: false, epoch });
    expect(off.json).toMatchObject({ offline: null });
    expect(offlineSets.at(-1)).toEqual({ eventId: ev.id, offline: null });
    expect((await live(ev.id, 'offline/set', A, { on: false, epoch })).status).toBe(200);
    expect((await audits(ev.id, 'offline.%')).filter((a) => a.action !== 'offline.pack')).toEqual([
      { action: 'offline.enter', detail: { source: 'all', epoch, since: expect.any(String), late: false } },
      { action: 'offline.source', detail: { source: 'synced', epoch } },
      { action: 'offline.leave', detail: expect.objectContaining({ source: 'synced', epoch, since: expect.any(String) }) },
    ]);
    expect(await admin('select offline_source, offline_since from events where id = $1', [ev.id])).toEqual([{ offline_source: null, offline_since: null }]);
  });

  it('只有主控能切；世代編號對不上、沒選資料來源、活動已結束都不切', async () => {
    const ev = await makeEvent();
    expect((await live(ev.id, 'offline/set', A, { on: true, source: 'all', epoch: 0 })).json.code).toBe('not_holder');
    const epoch = await take(ev.id, A);
    expect((await live(ev.id, 'offline/set', B, { on: true, source: 'all', epoch })).json.code).toBe('not_holder');
    expect((await live(ev.id, 'offline/set', A, { on: true, source: 'all', epoch: epoch + 1 })).json.code).toBe('control_lost');
    expect((await live(ev.id, 'offline/set', A, { on: true, epoch })).status).toBe(400);
    expect((await live(ev.id, 'offline/set', A, { on: true, source: 'everyone', epoch })).status).toBe(400);
    expect((await live(ev.id, 'offline/set', A, { on: true, source: 'all', epoch }, owner.id, 'stage')).status).toBe(403);
    expect((await live(ev.id, 'offline/set', A, { on: true, source: 'all', epoch }, other.id)).status).toBe(401);
    expect(offlineSets).toEqual([]);
    expect(await audits(ev.id, 'offline.enter')).toEqual([]);
    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    expect((await live(ev.id, 'offline/set', A, { on: true, source: 'all', epoch })).status).not.toBe(200);
    expect(await admin('select offline_since from events where id = $1', [ev.id])).toEqual([{ offline_since: null }]);
  });

  it('離線期間線上的抽獎與問答一律擋下（現場由主控那台自己進行）；回到線上後恢復；下載離線資料不受影響', async () => {
    const ev = await makeEvent();
    const epoch = await take(ev.id, A);
    expect((await live(ev.id, 'offline/set', A, { on: true, source: 'synced', epoch })).status).toBe(200);
    for (const [path, body] of [
      ['draw/select', { prize: ev.prize }],
      ['draw/start', { prize: ev.prize, epoch, request: crypto.randomUUID(), version: 1, count: 1 }],
      ['quiz/start', { quiz: ev.quiz, epoch, request: crypto.randomUUID() }],
    ] as const) {
      const res = await live(ev.id, path, A, body);
      expect([path, res.status, res.json.code]).toEqual([path, 409, 'event_offline']);
    }
    expect(await admin('select count(*)::int as n from draws where event_id = $1', [ev.id])).toEqual([{ n: 0 }]);
    expect((await live(ev.id, 'offline/pack', A)).status).toBe(200);
    expect((await live(ev.id, 'offline/set', A, { on: false, epoch })).status).toBe(200);
    expect((await live(ev.id, 'draw/select', A, { prize: ev.prize })).status).toBe(200);
  });

  it('沒有網路時先在本機切了離線：連上後補報當時的時間（只收 24 小時內、不能是未來）', async () => {
    const ev = await makeEvent();
    const epoch = await take(ev.id, A);
    const since = new Date(Date.now() - 20 * 60_000).toISOString();
    const on = await live(ev.id, 'offline/set', A, { on: true, source: 'all', epoch, since });
    expect((on.json.offline as { since: string }).since.slice(0, 19)).toBe(since.slice(0, 19));
    // 操作紀錄記得這是補報的，與補報的時間
    expect(await audits(ev.id, 'offline.enter')).toEqual([{ action: 'offline.enter', detail: expect.objectContaining({ late: true, since: expect.stringContaining(since.slice(0, 16)) }) }]);
    await live(ev.id, 'offline/set', A, { on: false, epoch });
    // 審查回歸：太久以前（或未來）的補報一律不收，不會悄悄改成「現在」把活動切成離線
    for (const bad of [new Date(Date.now() + 3600_000).toISOString(), new Date(Date.now() - 3 * 86400_000).toISOString(), new Date(Date.now() - 25 * 3600_000).toISOString(), 'x', 12345]) {
      const res = await live(ev.id, 'offline/set', A, { on: true, source: 'all', epoch, since: bad });
      expect([String(bad), res.status, res.json.code]).toEqual([String(bad), 400, 'bad_option']);
    }
    expect(await admin('select offline_since from events where id = $1', [ev.id])).toEqual([{ offline_since: null }]);
    expect(offlineSets.filter((o) => o.offline !== null)).toHaveLength(1);
  });

  it('審查回歸：沒有裝置編號的控台憑證（只能看的那種）不能切換離線、改資料來源、回到線上', async () => {
    const ev = await makeEvent();
    const epoch = await take(ev.id, A);
    for (const body of [{ on: true, source: 'all', epoch }, { on: false, epoch }]) {
      const res = await live(ev.id, 'offline/set', null, body);
      expect([res.status, res.json.code]).toEqual([409, 'not_holder']);
    }
    expect(await admin('select offline_since from events where id = $1', [ev.id])).toEqual([{ offline_since: null }]);
    // 資料庫函式自己也擋（不只靠 API）：裝置是 null 時不能因為比較結果是 null 而放行
    await expect(admin('select app.live_offline_set($1, $2, null, $3, true, $4, null)', [ev.id, owner.id, epoch, 'all'])).rejects.toThrow(/fafa:not_holder/);
    // 已經離線時，沒有裝置編號的也不能改來源或切回線上
    expect((await live(ev.id, 'offline/set', A, { on: true, source: 'synced', epoch })).status).toBe(200);
    expect((await live(ev.id, 'offline/set', null, { on: true, source: 'all', epoch })).json.code).toBe('not_holder');
    expect((await live(ev.id, 'offline/set', null, { on: false, epoch })).json.code).toBe('not_holder');
    expect(await admin('select offline_source from events where id = $1', [ev.id])).toEqual([{ offline_source: 'synced' }]);
    expect(offlineSets).toHaveLength(1);
  });

  it('審查回歸：少了 on 欄位（或不是真假值）不會被當成「回到線上」', async () => {
    const ev = await makeEvent();
    const epoch = await take(ev.id, A);
    expect((await live(ev.id, 'offline/set', A, { on: true, source: 'all', epoch })).status).toBe(200);
    for (const body of [{ epoch }, { on: null, epoch }, { on: 'false', epoch }, { on: 0, epoch }]) {
      expect((await live(ev.id, 'offline/set', A, body)).status).toBe(400);
    }
    expect(await admin('select offline_source from events where id = $1', [ev.id])).toEqual([{ offline_source: 'all' }]);
    expect(await audits(ev.id, 'offline.leave')).toEqual([]);
  });

  it('審查回歸：切換離線和抽獎搶在同一瞬間——離線之後不會多出正式的抽獎紀錄（主控確認和抽獎在同一筆交易）', async () => {
    const ev = await makeEvent();
    const epoch = await take(ev.id, A);
    const sel = await live(ev.id, 'draw/select', A, { prize: ev.prize });
    const start = () => live(ev.id, 'draw/start', A, { prize: ev.prize, epoch, request: crypto.randomUUID(), version: sel.json.version, count: 1 });
    // 資料庫這一層：主控確認（live_gate）鎖著活動那一列時，切換離線只能排在後面；排在前面時抽獎被擋下
    const { default: pg } = await import('pg');
    const a = new pg.Client({ connectionString: local.dbUrl }); const b = new pg.Client({ connectionString: local.dbUrl });
    await a.connect(); await b.connect();
    try {
      await a.query('begin');
      expect((await a.query('select app.live_gate($1, $2, $3, $4) as v', [ev.id, owner.id, A, epoch])).rows[0].v).toBe(epoch);
      let switched = false;
      const pending = b.query('select app.live_offline_set($1, $2, $3, $4, true, $5, null)', [ev.id, owner.id, A, epoch, 'all']).then(() => { switched = true; });
      await new Promise((r) => setTimeout(r, 300));
      expect(switched).toBe(false);
      await a.query('commit');
      await pending;
      expect(switched).toBe(true);
      // 離線之後：同一個確認擋下來
      await expect(a.query('select app.live_gate($1, $2, $3, $4)', [ev.id, owner.id, A, epoch])).rejects.toThrow(/fafa:event_offline/);
    } finally { await a.end(); await b.end(); }
    // API 這一層：同時送出很多次，離線之後一筆正式抽獎都沒有
    const results = await Promise.all([start(), start(), start()]);
    expect(results.map((r) => r.json.code)).toEqual(['event_offline', 'event_offline', 'event_offline']);
    expect(await admin('select count(*)::int as n from draws where event_id = $1', [ev.id])).toEqual([{ n: 0 }]);
  });

  it('審查回歸：活動日過了，伺服器不再給名單', async () => {
    const ev = await makeEvent();
    await take(ev.id, A);
    await admin("update events set event_date = (now() at time zone 'utc')::date - 2 where id = $1", [ev.id]);
    expect((await live(ev.id, 'offline/pack', A)).status).toBe(200);
    await admin("update events set event_date = (now() at time zone 'utc')::date - 4 where id = $1", [ev.id]);
    const late = await live(ev.id, 'offline/pack', A);
    expect([late.status, late.json.code]).toEqual([409, 'pack_expired']);
  });

  it('房間沒回應：回 503，資料庫已經記了；再按一次只會重新通知，不多記', async () => {
    const ev = await makeEvent();
    const epoch = await take(ev.id, A);
    room.down = true;
    expect((await live(ev.id, 'offline/set', A, { on: true, source: 'all', epoch })).status).toBe(503);
    room.down = false;
    expect((await live(ev.id, 'offline/set', A, { on: true, source: 'all', epoch })).status).toBe(200);
    expect(offlineSets).toHaveLength(1);
    expect(await audits(ev.id, 'offline.enter')).toHaveLength(1);
  });

  it('接手主控權的那台看得到離線狀態，也能把它切回線上', async () => {
    const ev = await makeEvent();
    const epoch = await take(ev.id, A);
    await live(ev.id, 'offline/set', A, { on: true, source: 'all', epoch });
    const took = await live(ev.id, 'control/take', B, { expect: epoch });
    expect(took.json).toMatchObject({ holder: 'me', offline: { source: 'all' } });
    expect((await live(ev.id, 'offline/set', A, { on: false, epoch })).json.code).toBe('not_holder');
    expect((await live(ev.id, 'offline/set', B, { on: false, epoch: took.json.epoch })).json.offline).toBeNull();
  });
});
