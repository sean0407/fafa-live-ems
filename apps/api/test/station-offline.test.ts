import { createHash } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { CHAIN_START, chainRecord, parsePersonalCode, secretFromString, signRoomToken, type StationRecord, type StationRecordBody } from '@fafa/core';
import { call, openEmpty } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// T15 離線報到站（AC-OFF-03、AC-OFF-04）：名單下載、離線紀錄補傳、同步金鑰。需要本機 Supabase。

type Ctx = { userId: string; orgId: string };
const admin = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const one = async <T>(ctx: Partial<Ctx>, sql: string, params: unknown[] = []): Promise<T> =>
  asApp(ctx, async (c) => (await c.query(sql, params)).rows[0] as T);

let owner: TestUser;
let ctx: Ctx;
const api = (method: string, path: string, body?: unknown) => call(method, path, { user: owner, org: ctx.orgId, body });
const station = (token: string | null, method: string, path: string, body?: unknown) =>
  call(method, path, { body, headers: token ? { authorization: `Station ${token}` } : {} });
const uuid = () => crypto.randomUUID();
const DEV_A = 'aaaaaaaaaaaaaaaa';
const DEV_B = 'bbbbbbbbbbbbbbbb';

beforeAll(async () => {
  owner = await createUser('station-offline');
  const { id } = await one<{ id: string }>({ userId: owner.id }, 'select app.create_org($1) as id', ['離線報到測試公司']);
  ctx = { userId: owner.id, orgId: id };
}, 60_000);

interface Person { employee_no?: string | null; name: string; department?: string | null; table_label?: string | null; diet?: string | null; note?: string | null; category?: string }
async function makeEvent(people: Person[] = [], opts: { open?: boolean; limit?: number } = {}) {
  const res = await api('POST', '/api/events', { name: '離線報到測試', date: '2027-01-22' });
  const ev = res.json.event as { id: string; code: string };
  // 活動是先前建立的（補傳的時間不會早於活動建立）；名額預設開大，不受試用 20 人的限制
  await admin("update events set created_at = now() - interval '2 days', activated_at = now(), attendee_limit = $2 where id = $1", [ev.id, opts.limit ?? 5000]);
  const ids: string[] = [];
  const shorts: number[] = [];
  for (const p of people) {
    const id = (await one<{ id: string }>(ctx, "select app.add_attendee($1, $2::jsonb, 'manual') as id", [ev.id, JSON.stringify(p)])).id;
    ids.push(id);
    shorts.push((await admin<{ s: number }>('select short_id as s from attendees where id = $1', [id]))[0]!.s);
  }
  if (opts.open !== false && people.length === 0) await openEmpty(ev.id);
  else if (opts.open !== false) expect((await api('POST', `/api/events/${ev.id}/open-checkin`)).status).toBe(200);
  return { ...ev, ids, shorts };
}
async function openStation(ev: { id: string; code: string }, name = '手機 A', label = '一樓入口'): Promise<{ token: string; linkId: string }> {
  const res = await api('POST', `/api/events/${ev.id}/staff-links`, { label });
  expect(res.status).toBe(201);
  const link = res.json.link as { id: string; url: string; pin: string };
  const login = await call('POST', `/api/station/${ev.code}/login`, { body: { key: link.url.split('#k=')[1], pin: link.pin, name } });
  expect(login.status).toBe(200);
  return { token: login.json.token as string, linkId: link.id };
}

/** 一台裝置的離線紀錄：一筆接一筆。 */
function device(id: string) {
  let prev = CHAIN_START;
  let seq = 0;
  return {
    id,
    add(body: Partial<StationRecordBody> & Pick<StationRecordBody, 'kind'>): StationRecord {
      seq += 1;
      const full: StationRecordBody = { seq, id: uuid(), method: body.kind === 'walk_in' ? 'walk_in' : body.kind === 'cancel' ? 'search' : 'qr', at: new Date().toISOString(), since: 12, ...body };
      const r = chainRecord(id, prev, full);
      prev = r.hash;
      return r;
    },
  };
}
const sync = (token: string, dev: string, records: unknown[]) => station(token, 'POST', '/api/station/sync', { device: dev, records });
const results = (res: { json: Record<string, unknown> }) => (res.json.results as { result: string }[]).map((r) => r.result);
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const effective = async (attendee: string) => (await admin<{ id: string | null; at: string | null; source: string | null }>(
  'select (c).id as id, (c).occurred_at::text as at, (c).source as source from (select app.attendee_checkin($1) as c) x', [attendee]))[0]!;
const events = (eventId: string) => admin<{ id: string; kind: string; source: string; method: string; occurred_at: Date }>(
  'select id, kind, source, method, occurred_at from checkin_events where event_id = $1 order by seq', [eventId]);

describe('報到站下載名單（AC-OFF-03）', () => {
  it('只有必要欄位與個人碼簽章的雜湊；沒有備註、類別、個人碼本身', async () => {
    const ev = await makeEvent([
      { name: '王小明', employee_no: 'e001', department: '業務部', table_label: 'A1', diet: '素', note: '坐輪椅', category: 'guest' },
      { name: '乙' },
    ]);
    const st = await openStation(ev, '手機 A', '一樓');
    await station(st.token, 'POST', '/api/station/checkin', { id: uuid(), attendee: ev.ids[1] });
    const res = await station(st.token, 'GET', '/api/station/pack');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    const pack = res.json as { v: number; event: Record<string, unknown>; station: Record<string, unknown>; look: Record<string, unknown>; syncKey: string; roster: Record<string, unknown>[]; here: [number, number][] };
    expect(pack.event).toMatchObject({ id: ev.id, code: ev.code, name: '離線報到測試', date: '2027-01-22', status: 'checkin_open' });
    expect(pack.event.rosterVersion).toEqual(expect.any(Number));
    expect(pack.station.label).toBe('一樓／手機 A');
    expect(pack.syncKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pack.look).toHaveProperty('primary');
    expect(pack.look).toMatchObject({ theme: 'roundtable' });
    expect(pack.roster).toHaveLength(2);
    expect(Object.keys(pack.roster[0]!).sort()).toEqual(['d', 'e', 'f', 'h', 'i', 'n', 's', 't']);
    expect(pack.roster[0]).toMatchObject({ i: ev.ids[0], s: ev.shorts[0], n: '王小明', e: 'E001', d: '業務部', t: 'A1', f: '素' });
    expect(JSON.stringify(pack)).not.toContain('坐輪椅');
    expect(JSON.stringify(pack)).not.toContain('guest');
    // 雜湊＝「活動編號:短編號:個人碼簽章」的 SHA-256（前 22 個 base64url 字）；個人碼本身不在裡面。
    // 審查回歸：連同活動與短編號一起算，拿到名單的人不能一次比對整份名單
    const [{ code }] = await admin<{ code: string }>('select app.personal_code(event_id, short_id, code_version) as code from attendees where id = $1', [ev.ids[0]]);
    const sig = parsePersonalCode(code)!.sig;
    expect(pack.roster[0]!.h).toBe(createHash('sha256').update(`${ev.id}:${ev.shorts[0]}:${sig}`).digest('base64url').slice(0, 22));
    expect(pack.roster[0]!.h).not.toBe(createHash('sha256').update(sig).digest('base64url').slice(0, 22));
    expect(JSON.stringify(pack)).not.toContain(sig);
    // 已報到的人：[短編號, 時間]
    expect(pack.here).toHaveLength(1);
    expect(pack.here[0]![0]).toBe(ev.shorts[1]);
    expect(Math.abs(pack.here[0]![1] - Date.now() / 1000)).toBeLessThan(60);
  });

  it('每台裝置第一次下載記一筆操作紀錄（沒有名單內容）；還沒開放報到也能先下載', async () => {
    const ev = await makeEvent([{ name: '很特別的名字' }], { open: false });
    const a = await openStation(ev, '手機 A');
    const b = await openStation(ev, '手機 B', '二樓');
    expect((await station(a.token, 'GET', '/api/station/pack')).json.event).toMatchObject({ status: 'draft' });
    await station(a.token, 'GET', '/api/station/pack');
    await station(b.token, 'GET', '/api/station/pack');
    const logs = await admin<{ detail: Record<string, unknown> }>("select detail from audit_log where event_id = $1 and action = 'station.pack' order by id", [ev.id]);
    // 審查回歸：操作紀錄長期保留、登記為不含個資，裝置名稱（可能是人名）不能寫進去——只記是哪個連結的哪一站
    expect(logs.map((l) => l.detail.link)).toEqual([a.linkId, b.linkId]);
    expect(logs.every((l) => typeof l.detail.station === 'string')).toBe(true);
    expect(logs[0]!.detail.people).toBe(1);
    expect(JSON.stringify(logs)).not.toContain('很特別的名字');
    expect(JSON.stringify(logs)).not.toContain('手機');
    expect(JSON.stringify(logs)).not.toContain('入口');
  });

  it('沒有憑證、停用、活動結束、活動日過了都拿不到', async () => {
    const ev = await makeEvent([{ name: '甲' }]);
    const st = await openStation(ev);
    expect((await station(null, 'GET', '/api/station/pack')).status).toBe(401);
    expect((await station('A'.repeat(43), 'GET', '/api/station/here')).status).toBe(401);
    await admin("update events set event_date = current_date - 4 where id = $1", [ev.id]);
    expect((await station(st.token, 'GET', '/api/station/pack')).json.code).toBe('pack_expired');
    await admin("update events set event_date = current_date, status = 'ended' where id = $1", [ev.id]);
    expect((await station(st.token, 'GET', '/api/station/pack')).json.code).toBe('event_closed');
    await admin("update events set status = 'checkin_open' where id = $1", [ev.id]);
    expect((await api('DELETE', `/api/events/${ev.id}/staff-links/${st.linkId}`)).status).toBe(200);
    for (const path of ['/api/station/pack', '/api/station/here']) expect((await station(st.token, 'GET', path)).json.code).toBe('station_revoked');
    expect((await sync(st.token, DEV_A, [device(DEV_A).add({ kind: 'checkin', s: ev.shorts[0] })])).json.code).toBe('station_revoked');
  });

  it('憑證過期和連結停用分開回報：過期是 station_expired，兩個都有時算停用', async () => {
    const ev = await makeEvent([{ name: '甲' }]);
    const st = await openStation(ev);
    await admin("update stations set expires_at = now() - interval '1 second' where event_id = $1", [ev.id]);
    const res = await station(st.token, 'GET', '/api/station/here');
    expect(res.status).toBe(401);
    expect(res.json.code).toBe('station_expired');
    expect((await sync(st.token, DEV_A, [device(DEV_A).add({ kind: 'checkin', s: ev.shorts[0] })])).json.code).toBe('station_expired');
    expect((await api('DELETE', `/api/events/${ev.id}/staff-links/${st.linkId}`)).status).toBe(200);
    expect((await station(st.token, 'GET', '/api/station/here')).json.code).toBe('station_revoked');
  });

  it('定期詢問：誰已報到、名單版本、伺服器時間', async () => {
    const ev = await makeEvent([{ name: '甲' }, { name: '乙' }]);
    const st = await openStation(ev);
    const before = (await station(st.token, 'GET', '/api/station/here')).json as { rosterVersion: number; codeFloor: number; now: string; here: unknown[]; counts: unknown; status: string };
    expect(before).toMatchObject({ status: 'checkin_open', here: [], counts: { checkedIn: 0, total: 2 } });
    expect(Math.abs(Date.parse(before.now) - Date.now())).toBeLessThan(60_000);
    await station(st.token, 'POST', '/api/station/walk-in', { id: uuid(), name: '來賓' });
    const after = (await station(st.token, 'GET', '/api/station/here')).json as { rosterVersion: number; here: [number, number][]; counts: unknown };
    expect(after.rosterVersion).toBeGreaterThan(before.rosterVersion);
    expect(after.here).toHaveLength(1);
    expect(after.counts).toEqual({ checkedIn: 1, total: 3 });
    // 整場重新產生個人碼：裝置要知道（名單上的雜湊都換了）
    expect((await api('POST', `/api/events/${ev.id}/codes/regenerate`)).status).toBe(200);
    expect(((await station(st.token, 'GET', '/api/station/here')).json as { codeFloor: number }).codeFloor).toBeGreaterThan(before.codeFloor);
  });
});

describe('補傳離線紀錄（AC-OFF-03）', () => {
  it('照裝置當時的時間寫入、標示離線；重傳不會變兩筆', async () => {
    const ev = await makeEvent([{ name: '甲' }, { name: '乙' }]);
    const st = await openStation(ev);
    const d = device(DEV_A);
    const records = [d.add({ kind: 'checkin', s: ev.shorts[0], at: ago(30) }), d.add({ kind: 'checkin', s: ev.shorts[1], at: ago(20), method: 'search' })];
    const res = await sync(st.token, DEV_A, records);
    expect(res.status).toBe(200);
    expect(results(res)).toEqual(['ok', 'ok']);
    const state = res.json.state as { counts: unknown; here: [number, number][]; now: string };
    expect(state.counts).toEqual({ checkedIn: 2, total: 2 });
    expect(state.here.map((h) => h[0])).toEqual(ev.shorts);
    expect(res.json).not.toHaveProperty('changed');
    expect(res.json).not.toHaveProperty('eventId');
    const rows = await events(ev.id);
    expect(rows.map((r) => [r.id, r.kind, r.source, r.method])).toEqual([[records[0]!.id, 'checkin', 'offline', 'qr'], [records[1]!.id, 'checkin', 'offline', 'search']]);
    expect(Math.abs(rows[0]!.occurred_at.getTime() - Date.parse(records[0]!.at))).toBeLessThan(1000);
    // 整批重傳、和新的一筆一起重傳：都不會多出來
    expect(results(await sync(st.token, DEV_A, records))).toEqual(['dup', 'dup']);
    const more = d.add({ kind: 'cancel', s: ev.shorts[1], at: ago(10) });
    expect(results(await sync(st.token, DEV_A, [...records, more]))).toEqual(['dup', 'dup', 'ok']);
    expect(await events(ev.id)).toHaveLength(3);
    expect((await effective(ev.ids[1]!)).id).toBeNull();
    // 紀錄鏈也留著：每台裝置每個序號一筆
    const log = await admin<{ seq: number; hash_ok: boolean; result: string; since_sync: number }>('select seq, hash_ok, result, since_sync from offline_records where event_id = $1 and device = $2 order by seq', [ev.id, DEV_A]);
    expect(log).toEqual([{ seq: 1, hash_ok: true, result: 'ok', since_sync: 12 }, { seq: 2, hash_ok: true, result: 'ok', since_sync: 12 }, { seq: 3, hash_ok: true, result: 'ok', since_sync: 12 }]);
  });

  it('同一個人以最早的一筆為準：離線的比較早就換成離線那一筆，不論誰先傳到', async () => {
    const run = async (offlineFirst: boolean) => {
      const ev = await makeEvent([{ name: '甲' }]);
      const a = await openStation(ev, '手機 A');
      const b = await openStation(ev, '手機 B', '二樓');
      const early = device(DEV_A).add({ kind: 'checkin', s: ev.shorts[0], at: ago(15) });
      const late = device(DEV_B).add({ kind: 'checkin', s: ev.shorts[0], at: ago(5) });
      const online = () => station(b.token, 'POST', '/api/station/checkin', { id: uuid(), attendee: ev.ids[0] });
      if (offlineFirst) { await sync(a.token, DEV_A, [early]); await sync(b.token, DEV_B, [late]); expect((await online()).json.result).toBe('duplicate'); }
      else { expect((await online()).json.result).toBe('ok'); await sync(b.token, DEV_B, [late]); await sync(a.token, DEV_A, [early]); }
      const eff = await effective(ev.ids[0]!);
      expect((await api('GET', `/api/events/${ev.id}/checkin`)).json.counts).toEqual({ checkedIn: 1, total: 1 });
      return eff;
    };
    const one = await run(true);
    const two = await run(false);
    expect(one.source).toBe('offline');
    expect(two.source).toBe('offline');
    // 兩種順序，有效的那一筆都是 15 分鐘前離線報到的
    for (const e of [one, two]) expect(Math.abs(Date.parse(e.at!) - (Date.now() - 15 * 60_000))).toBeLessThan(60_000);
  });

  it('線上那一次其實有成功（回應沒收到）：補傳同一個編號不會再寫一筆', async () => {
    const ev = await makeEvent([{ name: '甲' }, { name: '乙' }]);
    const st = await openStation(ev);
    const id = uuid();
    expect((await station(st.token, 'POST', '/api/station/checkin', { id, attendee: ev.ids[0] })).json.result).toBe('ok');
    // 乙已經報到過：線上那一次回的是「已經報到過」（編號記在重送表）
    await station(st.token, 'POST', '/api/station/checkin', { id: uuid(), attendee: ev.ids[1] });
    const replay = uuid();
    expect((await station(st.token, 'POST', '/api/station/checkin', { id: replay, attendee: ev.ids[1] })).json.result).toBe('duplicate');
    const d = device(DEV_A);
    const res = await sync(st.token, DEV_A, [d.add({ kind: 'checkin', s: ev.shorts[0], id }), d.add({ kind: 'checkin', s: ev.shorts[1], id: replay })]);
    expect(results(res)).toEqual(['dup', 'dup']);
    expect(await events(ev.id)).toHaveLength(2);
    expect((await events(ev.id)).every((r) => r.source === 'online')).toBe(true);
  });

  it('離線現場新增：補傳後才有這個人；重傳不會多一個；之後的取消對得到他', async () => {
    const ev = await makeEvent([{ name: '甲' }]);
    const st = await openStation(ev);
    const d = device(DEV_A);
    const walk = d.add({ kind: 'walk_in', walkIn: { name: '  陳來賓 ', category: 'guest', table: 'B2' }, at: ago(9) });
    const cancel = d.add({ kind: 'cancel', w: walk.id, at: ago(5) });
    const first = await sync(st.token, DEV_A, [walk]);
    expect(results(first)).toEqual(['ok']);
    // 審查回歸：伺服器把這位來賓的短編號告訴裝置（裝置才對得上之後伺服器回報的「誰已報到」）；重傳也一樣
    const [{ short_id }] = await admin<{ short_id: number }>("select short_id from attendees where event_id = $1 and source = 'walk_in'", [ev.id]);
    expect((first.json.results as { s?: number }[])[0]!.s).toBe(short_id);
    const second = await sync(st.token, DEV_A, [walk, cancel]);
    expect(results(second)).toEqual(['dup', 'ok']);
    expect((second.json.results as { s?: number }[]).map((r) => r.s)).toEqual([short_id, undefined]);
    const people = await admin<{ id: string; name: string; source: string; table_label: string; lottery_eligible: boolean; category: string }>(
      "select id, name, source, table_label, lottery_eligible, category from attendees where event_id = $1 and source = 'walk_in'", [ev.id]);
    expect(people).toEqual([expect.objectContaining({ name: '陳來賓', table_label: 'B2', lottery_eligible: false, category: 'guest' })]);
    expect((await effective(people[0]!.id)).id).toBeNull();
    expect((await events(ev.id)).map((r) => [r.kind, r.method, r.source])).toEqual([['checkin', 'walk_in', 'offline'], ['cancel', 'search', 'offline']]);
    // 取消指向一筆不存在的現場新增：對不到人
    expect(results(await sync(st.token, DEV_A, [d.add({ kind: 'cancel', w: uuid() })]))).toEqual(['not_found']);
  });

  it('名額滿了的現場新增、姓名不合規定的、名單上已經沒有的人：那一筆標記出來，同一批其他的照樣寫入', async () => {
    const ev = await makeEvent([{ name: '甲' }, { name: '乙' }], { limit: 2 });
    const st = await openStation(ev);
    const d = device(DEV_A);
    // 級距 2 人：加上現場新增最多 3 人（110% 無條件進位）
    const res = await sync(st.token, DEV_A, [
      d.add({ kind: 'walk_in', walkIn: { name: '最後一位', category: 'guest', table: null } }),
      d.add({ kind: 'walk_in', walkIn: { name: '擠不進來', category: 'guest', table: null } }),
      d.add({ kind: 'checkin', s: ev.shorts[0] }),
      d.add({ kind: 'checkin', s: 999_999 }),
      d.add({ kind: 'walk_in', walkIn: { name: 'A123456789', category: 'guest', table: null } }),
      d.add({ kind: 'walk_in', walkIn: { name: '\u3164\u200b', category: 'guest', table: null } }),
      d.add({ kind: 'checkin', s: ev.shorts[1] }),
    ]);
    expect(results(res)).toEqual(['ok', 'roster_limit', 'ok', 'not_found', 'bad_row', 'bad_row', 'ok']);
    expect((res.json.state as { counts: unknown }).counts).toEqual({ checkedIn: 3, total: 3 });
    expect((await admin<{ result: string }>('select result from offline_records where event_id = $1 order by seq', [ev.id])).map((r) => r.result)).toEqual(['ok', 'roster_limit', 'ok', 'not_found', 'bad_row', 'bad_row', 'ok']);
  });

  it('裝置的時鐘不準：未來的時間算現在，比活動建立還早的算活動建立的時間', async () => {
    const ev = await makeEvent([{ name: '甲' }, { name: '乙' }]);
    const st = await openStation(ev);
    const d = device(DEV_A);
    const start = Date.now();
    await sync(st.token, DEV_A, [d.add({ kind: 'checkin', s: ev.shorts[0], at: new Date(start + 86_400_000).toISOString() }), d.add({ kind: 'checkin', s: ev.shorts[1], at: '2001-01-01T00:00:00.000Z' })]);
    const rows = await events(ev.id);
    expect(rows[0]!.occurred_at.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    expect(rows[0]!.occurred_at.getTime()).toBeGreaterThanOrEqual(start - 5000);
    const [made] = await admin<{ created_at: Date }>('select created_at from events where id = $1', [ev.id]);
    expect(rows[1]!.occurred_at.getTime()).toBe(made!.created_at.getTime());
    // 裝置回報的原始時間留在紀錄鏈裡
    const [raw] = await admin<{ y: number }>('select extract(year from occurred_at)::int as y from offline_records where event_id = $1 and seq = 2', [ev.id]);
    expect(raw!.y).toBe(2001);
  });

  it('編號已經用在別的事上（別人的報到、取消、別場活動）：不寫入，回 conflict', async () => {
    const ev = await makeEvent([{ name: '甲' }, { name: '乙' }]);
    const other = await makeEvent([{ name: '別場的人' }]);
    const st = await openStation(ev);
    const st2 = await openStation(other);
    const used = uuid();
    await station(st.token, 'POST', '/api/station/checkin', { id: used, attendee: ev.ids[0] });
    const elsewhere = uuid();
    await station(st2.token, 'POST', '/api/station/checkin', { id: elsewhere, attendee: other.ids[0] });
    const d = device(DEV_A);
    const res = await sync(st.token, DEV_A, [
      d.add({ kind: 'checkin', s: ev.shorts[1], id: used }),      // 這個編號是甲的報到
      d.add({ kind: 'cancel', s: ev.shorts[0], id: used }),       // 同一個編號拿來取消
      d.add({ kind: 'checkin', s: ev.shorts[1], id: elsewhere }), // 別場活動的編號
    ]);
    expect(results(res)).toEqual(['conflict', 'conflict', 'conflict']);
    expect((await effective(ev.ids[0]!)).id).toBe(used);
    expect((await effective(ev.ids[1]!)).id).toBeNull();
    // 短編號只在自己的活動裡找人：別場活動的報到站碰不到這一場
    const d2 = device(DEV_B);
    expect(results(await sync(st2.token, DEV_B, [d2.add({ kind: 'checkin', s: ev.shorts[1] + 1000 })]))).toEqual(['not_found']);
    expect((await events(ev.id))).toHaveLength(1);
  });

  it('內容和雜湊對不上的紀錄照樣收（報到不能掉），但標記出來', async () => {
    const ev = await makeEvent([{ name: '甲' }, { name: '乙' }]);
    const st = await openStation(ev);
    const d = device(DEV_A);
    const r = d.add({ kind: 'checkin', s: ev.shorts[0] });
    expect(results(await sync(st.token, DEV_A, [{ ...r, s: ev.shorts[1] }]))).toEqual(['ok']);
    expect((await admin<{ hash_ok: boolean }>('select hash_ok from offline_records where event_id = $1', [ev.id]))[0]!.hash_ok).toBe(false);
    expect((await effective(ev.ids[1]!)).id).toBe(r.id);
  });

  it('格式不對的請求整批退回，什麼都不寫', async () => {
    const ev = await makeEvent([{ name: '甲' }]);
    const st = await openStation(ev);
    const d = device(DEV_A);
    const good = d.add({ kind: 'checkin', s: ev.shorts[0] });
    const later = d.add({ kind: 'cancel', s: ev.shorts[0] });
    for (const body of [
      { device: DEV_A, records: [] },
      { device: 'nope', records: [good] },
      { device: DEV_B, records: [good] },                       // 紀錄是別台裝置的
      { device: DEV_A, records: [later, good] },                // 沒有照序號
      { device: DEV_A, records: [good, good] },
      { device: DEV_A, records: [{ ...good, kind: 'draw' }] },
      { device: DEV_A, records: [{ ...good, at: 'yesterday' }] },
      { device: DEV_A, records: Array.from({ length: 201 }, () => good) },
      { device: DEV_A },
    ]) {
      const res = await station(st.token, 'POST', '/api/station/sync', body);
      expect(res.status).toBe(400);
      expect(res.json.code).toBe('bad_sync');
    }
    expect((await station(null, 'POST', '/api/station/sync', { device: DEV_A, records: [good] })).status).toBe(401);
    expect(await events(ev.id)).toHaveLength(0);
    expect(await admin('select 1 from offline_records where event_id = $1', [ev.id])).toHaveLength(0);
  });

  it('活動還沒開放、已經封存：不收。審查回歸：活動結束之後照樣收——離線記的報到不能因為回線比較晚就傳不上來', async () => {
    const ev = await makeEvent([{ name: '甲' }, { name: '乙' }], { open: false });
    const st = await openStation(ev);
    const d = device(DEV_A);
    const r = d.add({ kind: 'checkin', s: ev.shorts[0] });
    const early = await sync(st.token, DEV_A, [r]);
    expect([early.status, early.json.code]).toEqual([409, 'checkin_not_open']);
    expect((await api('POST', `/api/events/${ev.id}/open-checkin`)).status).toBe(200);
    expect(results(await sync(st.token, DEV_A, [r]))).toEqual(['ok']);
    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    const late = d.add({ kind: 'checkin', s: ev.shorts[1], at: ago(40) });
    expect(results(await sync(st.token, DEV_A, [late]))).toEqual(['ok']);
    expect((await effective(ev.ids[1]!)).id).toBe(late.id);
    await admin("update events set status = 'readonly' where id = $1", [ev.id]);
    const closed = await sync(st.token, DEV_A, [d.add({ kind: 'cancel', s: ev.shorts[0] })]);
    expect([closed.status, closed.json.code]).toEqual([409, 'event_closed']);
    expect(await events(ev.id)).toHaveLength(2);
  });

  it('審查回歸：同一個編號只有「同一種動作、同一個人」才算重傳；換了人、換成現場新增、對到別人的重送紀錄都是 conflict', async () => {
    const ev = await makeEvent([{ name: '甲' }, { name: '乙' }]);
    const st = await openStation(ev);
    const used = uuid();
    await station(st.token, 'POST', '/api/station/checkin', { id: used, attendee: ev.ids[0] });
    // 甲已經報到，再報到一次：伺服器回「已經報到過」，這個編號記在重送表裡（是甲的）
    const replay = uuid();
    expect((await station(st.token, 'POST', '/api/station/checkin', { id: replay, attendee: ev.ids[0] })).json.result).toBe('duplicate');
    const d = device(DEV_A);
    const res = await sync(st.token, DEV_A, [
      d.add({ kind: 'walk_in', id: used, walkIn: { name: '冒用編號的來賓', category: 'guest', table: null } }),
      d.add({ kind: 'checkin', s: ev.shorts[1], id: replay }),
      d.add({ kind: 'cancel', s: ev.shorts[0], id: replay }),
      d.add({ kind: 'checkin', s: ev.shorts[0], id: replay }), // 真的是同一筆：甲的報到
    ]);
    expect(results(res)).toEqual(['conflict', 'conflict', 'conflict', 'dup']);
    expect(await admin("select 1 from attendees where event_id = $1 and source = 'walk_in'", [ev.id])).toHaveLength(0);
    expect((await effective(ev.ids[1]!)).id).toBeNull();
    expect((await effective(ev.ids[0]!)).id).toBe(used);
  });

  it('審查回歸：同一台裝置的同一個序號只收一次——換了內容再送是 conflict，不寫入，留一筆操作紀錄', async () => {
    const ev = await makeEvent([{ name: '甲' }, { name: '乙' }]);
    const st = await openStation(ev);
    const first = device(DEV_A).add({ kind: 'checkin', s: ev.shorts[0] });
    expect(results(await sync(st.token, DEV_A, [first]))).toEqual(['ok']);
    // 同一台、序號又是 1，卻是另一筆（紀錄被改過，或有人冒用這台的編號）
    const forged = device(DEV_A).add({ kind: 'checkin', s: ev.shorts[1] });
    expect(results(await sync(st.token, DEV_A, [forged]))).toEqual(['conflict']);
    expect((await effective(ev.ids[1]!)).id).toBeNull();
    expect(await events(ev.id)).toHaveLength(1);
    const log = await admin<{ id: string }>('select id from offline_records where event_id = $1 and device = $2', [ev.id, DEV_A]);
    expect(log.map((l) => l.id)).toEqual([first.id]);
    const audit = await admin<{ detail: Record<string, unknown> }>("select detail from audit_log where event_id = $1 and action = 'station.sync_conflict'", [ev.id]);
    expect(audit.map((a) => a.detail)).toEqual([expect.objectContaining({ device: DEV_A, seq: 1, id: forged.id, kept: first.id })]);
    // 原本那一筆重送：照舊算收過
    expect(results(await sync(st.token, DEV_A, [first]))).toEqual(['dup']);
  });

  it('審查回歸：時間離譜到資料庫存不下、姓名有壞字元的紀錄，只影響那一筆，同一批其他的照樣寫入', async () => {
    const ev = await makeEvent([{ name: '甲' }, { name: '乙' }, { name: '丙' }]);
    const st = await openStation(ev);
    const d = device(DEV_A);
    const res = await sync(st.token, DEV_A, [
      d.add({ kind: 'checkin', s: ev.shorts[0], at: '+275760-09-13T00:00:00.000Z' }),
      d.add({ kind: 'checkin', s: ev.shorts[1], at: '0000-01-01T00:00:00.000Z' }),
      d.add({ kind: 'walk_in', walkIn: { name: '壞字\ud800元', category: 'guest', table: null } }),
      d.add({ kind: 'checkin', s: ev.shorts[2] }),
    ]);
    expect(res.status).toBe(200);
    expect(results(res)).toEqual(['ok', 'ok', 'bad_row', 'ok']);
    expect((res.json.state as { counts: unknown }).counts).toEqual({ checkedIn: 3, total: 3 });
    const rows = await events(ev.id);
    expect(rows.every((r) => r.occurred_at.getTime() <= Date.now() + 1000 && r.occurred_at.getTime() > Date.UTC(2020, 0, 1))).toBe(true);
  });

  it('審查回歸：一個報到站補傳的總量有上限', async () => {
    const ev = await makeEvent([{ name: '甲' }]);
    const st = await openStation(ev);
    await admin(`insert into offline_records (event_id, org_id, device, seq, id, kind, prev, hash, hash_ok, result, occurred_at, since_sync, station_id)
      select s.event_id, s.org_id, $2, g, gen_random_uuid(), 'checkin', repeat('0', 64), repeat('0', 64), true, 'not_found', now(), 0, s.id
      from stations s, generate_series(1000, 20999) g where s.event_id = $1`, [ev.id, DEV_B]);
    const res = await sync(st.token, DEV_A, [device(DEV_A).add({ kind: 'checkin', s: ev.shorts[0] })]);
    expect([res.status, res.json.code]).toEqual([409, 'sync_limit']);
    expect(await events(ev.id)).toHaveLength(0);
  });

  it('審查回歸：兩台同時送同一個編號（不同的人）：一筆寫入、一筆 conflict，同一批其他的不受影響', async () => {
    const ev = await makeEvent([{ name: '甲' }, { name: '乙' }, { name: '丙' }, { name: '丁' }]);
    const a = await openStation(ev, '手機 A');
    const b = await openStation(ev, '手機 B', '二樓');
    for (let round = 0; round < 5; round++) {
      const same = uuid();
      const da = device(DEV_A.slice(0, 15) + round);
      const db = device(DEV_B.slice(0, 15) + round);
      await admin('delete from checkin_events where event_id = $1', [ev.id]);
      const [ra, rb] = await Promise.all([
        sync(a.token, da.id, [da.add({ kind: 'checkin', s: ev.shorts[0], id: same }), da.add({ kind: 'checkin', s: ev.shorts[2] })]),
        sync(b.token, db.id, [db.add({ kind: 'checkin', s: ev.shorts[1], id: same }), db.add({ kind: 'checkin', s: ev.shorts[3] })]),
      ]);
      expect([ra.status, rb.status]).toEqual([200, 200]);
      expect([results(ra)[0], results(rb)[0]].sort()).toEqual(['conflict', 'ok']);
      expect([results(ra)[1], results(rb)[1]]).toEqual(['ok', 'ok']);
      expect(await events(ev.id)).toHaveLength(3);
    }
  });

  it('審查回歸：兩台同時取消同兩位現場新增的來賓（順序相反）：不會互相卡死', async () => {
    const ev = await makeEvent([{ name: '甲' }]);
    const a = await openStation(ev, '手機 A');
    const b = await openStation(ev, '手機 B', '二樓');
    const da = device(DEV_A);
    const db = device(DEV_B);
    const w1 = da.add({ kind: 'walk_in', walkIn: { name: '來賓一', category: 'guest', table: null } });
    const w2 = da.add({ kind: 'walk_in', walkIn: { name: '來賓二', category: 'guest', table: null } });
    expect(results(await sync(a.token, DEV_A, [w1, w2]))).toEqual(['ok', 'ok']);
    for (let round = 0; round < 4; round++) {
      const [ra, rb] = await Promise.all([
        sync(a.token, DEV_A, [da.add({ kind: 'cancel', w: w1.id }), da.add({ kind: 'cancel', w: w2.id })]),
        sync(b.token, DEV_B, [db.add({ kind: 'cancel', w: w2.id }), db.add({ kind: 'cancel', w: w1.id })]),
      ]);
      expect([ra.status, rb.status]).toEqual([200, 200]);
      expect([...results(ra), ...results(rb)]).toEqual(['ok', 'ok', 'ok', 'ok']);
    }
  });

  it('兩台報到站同時補傳同一批人（順序相反）：不會互相卡死，每人一筆有效報到', async () => {
    const people = Array.from({ length: 30 }, (_, i) => ({ name: `同仁${i}` }));
    const ev = await makeEvent(people);
    const a = await openStation(ev, '手機 A');
    const b = await openStation(ev, '手機 B', '二樓');
    const da = device(DEV_A);
    const db = device(DEV_B);
    const ra = ev.shorts.map((s) => da.add({ kind: 'checkin', s, at: ago(10) }));
    const rb = [...ev.shorts].reverse().map((s) => db.add({ kind: 'checkin', s, at: ago(8) }));
    const [x, y] = await Promise.all([sync(a.token, DEV_A, ra), sync(b.token, DEV_B, rb)]);
    expect(x.status).toBe(200);
    expect(y.status).toBe(200);
    expect((await api('GET', `/api/events/${ev.id}/checkin`)).json.counts).toEqual({ checkedIn: 30, total: 30 });
    // 每個人有效的都是比較早的那一筆（A 的）
    const ids = new Set(ra.map((r) => r.id));
    for (const attendee of ev.ids.slice(0, 5)) expect(ids.has((await effective(attendee)).id!)).toBe(true);
  });
});

describe('同步金鑰（AC-OFF-04）', () => {
  const SECRET = secretFromString('test-room-secret-test-room-secret');
  const live = async (eventId: string, path: string, dev: string | null, body: unknown = {}) => {
    const x = Math.floor(Date.now() / 1000) + 600;
    const token = await signRoomToken(SECRET, { e: eventId, r: 'console', u: owner.id, i: x - 600, x, ...(dev ? { d: dev } : {}) });
    return call('POST', `/api/live/${eventId}/${path}`, { body, headers: { authorization: `Room ${token}` } });
  };

  it('主控的控台和報到站拿到同一把；別場活動的不一樣；不是主控的拿不到', async () => {
    const ev = await makeEvent([{ name: '甲' }]);
    const other = await makeEvent([{ name: '乙' }]);
    const st = await openStation(ev);
    const st2 = await openStation(other);
    const key = (await station(st.token, 'GET', '/api/station/pack')).json.syncKey as string;
    expect((await station(st2.token, 'GET', '/api/station/pack')).json.syncKey).not.toBe(key);
    expect((await live(ev.id, 'control/take', 'device-sync-aaaa-0001')).status).toBe(200);
    const pack = await live(ev.id, 'offline/pack', 'device-sync-aaaa-0001');
    expect(pack.status).toBe(200);
    expect(pack.json.syncKey).toBe(key);
    const no = await live(ev.id, 'offline/pack', 'device-sync-bbbb-0002');
    expect(no.status).toBe(409);
    expect(JSON.stringify(no.json)).not.toContain(key);
  });
});
