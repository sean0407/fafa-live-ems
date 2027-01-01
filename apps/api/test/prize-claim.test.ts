import { beforeAll, describe, expect, it } from 'vitest';
import { secretFromString, signRoomToken } from '@fafa/core';
import { call, holdControl, TEST_DEVICE, prized } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// T10 中獎通知、領獎核銷、中獎清冊與抽獎稽核匯出（AC-DRW-09、10）。需要本機 Supabase。

type Ctx = { userId: string; orgId: string };
const admin = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const one = async <T>(ctx: Partial<Ctx>, sql: string, params: unknown[] = []): Promise<T> =>
  asApp(ctx, async (c) => (await c.query(sql, params)).rows[0] as T);
const SECRET = secretFromString('test-room-secret-test-room-secret');
const uuid = () => crypto.randomUUID();

let owner: TestUser;
let ctx: Ctx;
const api = (method: string, path: string, body?: unknown) => call(method, path, { user: owner, org: ctx.orgId, body });

beforeAll(async () => {
  owner = await createUser('claim');
  const { id } = await one<{ id: string }>({ userId: owner.id }, 'select app.create_org($1) as id', ['領獎測試公司']);
  ctx = { userId: owner.id, orgId: id };
}, 60_000);

const people = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ name: `領獎同仁${String(i + 1).padStart(3, '0')}`, employee_no: `C${String(i + 1).padStart(4, '0')}`, department: `部門${(i % 3) + 1}` }));

async function makeEvent(n: number) {
  const res = await api('POST', '/api/events', { name: '領獎測試', date: '2027-01-22' });
  const ev = res.json.event as { id: string; code: string };
  await holdControl(ev.id);
  await admin('update events set activated_at = now(), attendee_limit = 5000 where id = $1', [ev.id]);
  const rows = await admin<{ id: string }>(
    `select app.attendee_insert($1, $2, r, 'manual', $3, null) as id from jsonb_array_elements($4::jsonb) with ordinality as x(r, n) order by n`,
    [ctx.orgId, ev.id, owner.id, JSON.stringify(people(n))]);
  const ids = rows.map((r) => r.id);
  expect((await api('POST', `/api/events/${ev.id}/open-checkin`)).status).toBe(200);
  await admin("select app.checkin_record($1, a, gen_random_uuid(), 'search', null, false) from unnest($2::uuid[]) a", [ev.id, ids]);
  return { id: ev.id, code: ev.code, ids };
}
async function consoleToken(eventId: string): Promise<string> {
  const x = Math.floor(Date.now() / 1000) + 600;
  return signRoomToken(SECRET, { e: eventId, r: 'console', u: owner.id, i: x - 600, x, d: TEST_DEVICE });
}
const codeVersion = async (attendee: string) => (await admin<{ v: number }>('select code_version as v from attendees where id = $1', [attendee]))[0]!.v;
const attendeeToken = async (eventId: string, attendee: string, v?: number) =>
  signRoomToken(SECRET, { e: eventId, r: 'attendee', a: attendee, v: v ?? await codeVersion(attendee), s: 0, x: Math.floor(Date.now() / 1000) + 600 });
/** 這場活動到目前為止房間收到的通知（別的測試晚到的通知不算）。 */
const noticed = (eventId: string) => prized.filter((p) => p.eventId === eventId);
/** 等先前那個動作的通知到了再清掉：不然它晚到，會被當成下一個動作的通知。 */
async function settle(eventId: string): Promise<void> {
  await expect.poll(() => noticed(eventId).length).toBeGreaterThan(0);
  prized.length = 0;
}
/** 這位得獎者目前那一筆領取的編號（報到站畫面上看到的）。 */
const claimOf = async (winner: string) => (await admin<{ id: string | null }>('select (app.winner_claim($1)).id as id', [winner]))[0]!.id;
const live = async (eventId: string, path: string, body: unknown = {}) =>
  call('POST', `/api/live/${eventId}/${path}`, { body, headers: { authorization: `Room ${await consoleToken(eventId)}` } });

async function addPrize(eventId: string, p: Record<string, unknown> = {}): Promise<string> {
  const res = await api('POST', `/api/events/${eventId}/prizes`, { name: '頭獎', quantity: 1, perDraw: 1, animation: 'slot', ...p });
  expect(res.status, res.text).toBe(200);
  return res.json.id as string;
}
type Winner = { id: string; n: string; d: string; v?: boolean };
type View = { phase: string; id: string; count: number; prize: { id: string }; winners?: Winner[] };
const viewOf = (res: { json: Record<string, unknown> }) => res.json.view as View;
async function start(eventId: string, prize: string, redraw = false) {
  const sel = await live(eventId, 'draw/select', { prize, redraw });
  expect(sel.status, sel.text).toBe(200);
  const s = await live(eventId, 'draw/start', { prize, epoch: 0, request: uuid(), version: sel.json.version, count: viewOf(sel).count, redraw });
  expect(s.status, s.text).toBe(200);
  return viewOf(s);
}
async function round(eventId: string, prize: string, redraw = false): Promise<View> {
  const s = await start(eventId, prize, redraw);
  const r = await live(eventId, 'draw/reveal', { draw: s.id, epoch: 0 });
  expect(r.status, r.text).toBe(200);
  return viewOf(r);
}
const attendeeOf = async (winner: string) => (await admin<{ attendee_id: string }>('select attendee_id from winners where id = $1', [winner]))[0]!.attendee_id;
const claims = (winner: string) => admin<{ id: string; kind: string; method: string; station_label: string | null }>(
  'select id, kind, method, station_label from prize_claims where winner_id = $1 order by seq', [winner]);

async function openStation(ev: { id: string; code: string }, label = '領獎台'): Promise<string> {
  const res = await api('POST', `/api/events/${ev.id}/staff-links`, { label });
  expect(res.status).toBe(201);
  const link = res.json.link as { url: string; pin: string };
  const login = await call('POST', `/api/station/${ev.code}/login`, { body: { key: link.url.split('#k=')[1]!, pin: link.pin, name: '平板 A' } });
  expect(login.status, login.text).toBe(200);
  return login.json.token as string;
}
const st = (token: string | null, path: string, body?: unknown) =>
  call('POST', `/api/station/${path}`, { body, headers: token ? { authorization: `Station ${token}` } : {} });
type Mine = { id: string; prize: string; state: string; claimedAt: string | null; code: string | null };
async function myPrizes(eventId: string, attendee: string): Promise<Mine[]> {
  const res = await call('POST', '/api/a/prizes', { headers: { authorization: `Room ${await attendeeToken(eventId, attendee)}` } });
  expect(res.status, res.text).toBe(200);
  return res.json.prizes as Mine[];
}
const personalCode = async (attendee: string) =>
  (await admin<{ code: string }>('select app.personal_code(a.event_id, a.short_id, a.code_version) as code from attendees a where a.id = $1', [attendee]))[0]!.code;
/** 把 CSV 拆成一列一列（測試資料裡沒有換行與引號內的逗號以外的特殊情況）。 */
function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  for (const line of text.replace(/^﻿/, '').split('\r\n').filter((l) => l !== '')) {
    const cells: string[] = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (quoted) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i += 1; } else if (ch === '"') quoted = false; else cur += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',') { cells.push(cur); cur = ''; } else cur += ch;
    }
    cells.push(cur);
    rows.push(cells);
  }
  return rows;
}

describe('中獎通知：揭曉後才有，只給本人（AC-DRW-09）', () => {
  it('還在轉的時候誰都讀不到；揭曉後房間通知得獎者的手機，本人讀得到獎項與兌獎碼，別人讀不到', async () => {
    const ev = await makeEvent(5);
    const prize = await addPrize(ev.id, { quantity: 2, perDraw: 2 });
    const spinning = await start(ev.id, prize);
    // 結果已經寫進資料庫了，但還沒揭曉：每個人的手機都是空的，房間也沒收到通知
    for (const a of ev.ids) expect(await myPrizes(ev.id, a)).toEqual([]);
    expect(noticed(ev.id)).toEqual([]);

    const r = await live(ev.id, 'draw/reveal', { draw: spinning.id, epoch: 0 });
    expect(r.status).toBe(200);
    const winners = viewOf(r).winners!;
    const lucky = await Promise.all(winners.map((w) => attendeeOf(w.id)));
    await expect.poll(() => noticed(ev.id).length).toBe(1);
    expect([...noticed(ev.id)[0]!.who].sort()).toEqual([...lucky].sort());

    const mine = await myPrizes(ev.id, lucky[0]!);
    expect(mine).toEqual([{ id: winners[0]!.id, prize: '頭獎', state: 'won', claimedAt: null, code: expect.stringMatching(new RegExp(`^P\\.${winners[0]!.id}\\.[A-Za-z0-9_-]{16}$`)) }]);
    // 沒中獎的人：空的
    const loser = ev.ids.find((a) => !lucky.includes(a))!;
    expect(await myPrizes(ev.id, loser)).toEqual([]);
    // 換身分的回應也帶著（重新整理、重新連線時不必多問一次）
    const session = await call('POST', `/api/a/${ev.code}/session`, { body: { code: await personalCode(lucky[0]!) } });
    expect(session.status, session.text).toBe(200);
    expect(session.json.prizes).toEqual(mine);
    expect((await call('POST', `/api/a/${ev.code}/session`, { body: { code: await personalCode(loser) } })).json.prizes).toEqual([]);
  });

  it('手機一併拿到主辦寫的領獎說明；主辦之後改了，重讀就是新的；沒寫是空的；憑證不對什麼都拿不到（AC-DRW-13）', async () => {
    const ev = await makeEvent(1);
    const prize = await addPrize(ev.id);
    await round(ev.id, prize);
    const tk = await attendeeToken(ev.id, ev.ids[0]!);
    const mine = async () => (await call('POST', '/api/a/prizes', { headers: { authorization: `Room ${tk}` } })).json;
    const session = async () => (await call('POST', `/api/a/${ev.code}/session`, { body: { code: await personalCode(ev.ids[0]!) } })).json.look as { claim: string | null };
    expect(await mine()).toMatchObject({ claim: null, prizes: [{ state: 'won' }] });
    expect((await session()).claim).toBeNull();
    for (const claim of ['請到舞台左側服務台，九點半前領獎', '改到門口領獎']) {
      expect((await api('PUT', `/api/events/${ev.id}/look`, { claim })).status).toBe(200);
      expect(await mine()).toMatchObject({ claim, prizes: [{ state: 'won' }] });
      expect((await session()).claim).toBe(claim);
    }
    const denied = await call('POST', '/api/a/prizes', { headers: { authorization: `Room ${await attendeeToken(ev.id, ev.ids[0]!, 99)}` } });
    expect([denied.status, denied.json.claim]).toEqual([401, undefined]);
  });

  it('沒帶憑證、控台的憑證、過期的憑證都讀不到', async () => {
    const ev = await makeEvent(2);
    expect((await call('POST', '/api/a/prizes')).status).toBe(401);
    expect((await call('POST', '/api/a/prizes', { headers: { authorization: `Room ${await consoleToken(ev.id)}` } })).status).toBe(401);
    const old = await signRoomToken(SECRET, { e: ev.id, r: 'attendee', a: ev.ids[0]!, v: 1, s: 0, x: Math.floor(Date.now() / 1000) - 5 });
    expect((await call('POST', '/api/a/prizes', { headers: { authorization: `Room ${old}` } })).status).toBe(401);
  });

  it('個人碼重新產生之後，還沒過期的舊連線憑證讀不到得獎紀錄與兌獎碼；用新的個人碼換的憑證才讀得到', async () => {
    const ev = await makeEvent(2);
    const prize = await addPrize(ev.id);
    const w = (await round(ev.id, prize)).winners![0]!;
    const a = await attendeeOf(w.id);
    const before = await codeVersion(a);
    const stale = await attendeeToken(ev.id, a);
    expect((await call('POST', '/api/a/prizes', { headers: { authorization: `Room ${stale}` } })).json.prizes).toHaveLength(1);
    // 主辦發現個人 QR 外流，重新產生
    await admin('update attendees set code_version = code_version + 1 where id = $1', [a]);
    const res = await call('POST', '/api/a/prizes', { headers: { authorization: `Room ${stale}` } });
    expect([res.status, res.json.code, res.json.prizes]).toEqual([401, 'bad_token', undefined]);
    // 沒帶版本的憑證（這一版之前簽的）也不收
    const legacy = await signRoomToken(SECRET, { e: ev.id, r: 'attendee', a, s: 0, x: Math.floor(Date.now() / 1000) + 600 });
    expect((await call('POST', '/api/a/prizes', { headers: { authorization: `Room ${legacy}` } })).status).toBe(401);
    // 新的個人碼換來的憑證帶著新版本
    expect(await codeVersion(a)).toBe(before + 1);
    expect((await myPrizes(ev.id, a))[0]).toMatchObject({ id: w.id, code: expect.stringMatching(/^P\./) });
    // 名單上沒有這個人（被刪掉了）、或這個人不是這場活動的：也讀不到
    expect((await call('POST', '/api/a/prizes', { headers: { authorization: `Room ${await attendeeToken(ev.id, uuid(), 1)}` } })).status).toBe(401);
    const elsewhere = await makeEvent(1);
    expect((await call('POST', '/api/a/prizes', { headers: { authorization: `Room ${await attendeeToken(elsewhere.id, a)}` } })).status).toBe(401);
  });

  it('作廢、指定頒獎也會通知；作廢的那一筆標明已作廢、沒有兌獎碼', async () => {
    const ev = await makeEvent(4);
    const prize = await addPrize(ev.id, { quantity: 1 });
    const shown = await round(ev.id, prize);
    const w = shown.winners![0]!;
    const a = await attendeeOf(w.id);
    // 揭曉的通知到了才清掉，接下來收到的才是作廢的通知
    await settle(ev.id);
    expect((await live(ev.id, 'draw/void', { winner: w.id, epoch: 0, reason: 'absent', returnToPool: false })).status).toBe(200);
    await expect.poll(() => noticed(ev.id).length).toBe(1);
    expect(noticed(ev.id)[0]!.who).toEqual([a]);
    expect(await myPrizes(ev.id, a)).toEqual([{ id: w.id, prize: '頭獎', state: 'void', claimedAt: null, code: null }]);

    await settle(ev.id);
    const target = ev.ids.find((x) => x !== a)!;
    const res = await live(ev.id, 'award/assign', { epoch: 0, request: uuid(), name: '最佳服裝獎', provider: null, value: null, attendee: target });
    expect(res.status, res.text).toBe(200);
    await expect.poll(() => noticed(ev.id).length).toBe(1);
    expect(noticed(ev.id)[0]!.who).toEqual([target]);
    expect((await myPrizes(ev.id, target)).map((p) => [p.prize, p.state])).toEqual([['最佳服裝獎', 'won']]);
  });
});

describe('領獎核銷：掃兌獎 QR 或搜尋後標示，不能重複領取（AC-DRW-09）', () => {
  it('掃兌獎 QR：標示已領取、通知本人；再掃一次回報已經領過（時間與站別）；同一個編號重送只有一筆', async () => {
    const ev = await makeEvent(3);
    const prize = await addPrize(ev.id);
    const shown = await round(ev.id, prize);
    const w = shown.winners![0]!;
    const a = await attendeeOf(w.id);
    const code = (await myPrizes(ev.id, a))[0]!.code!;
    const station = await openStation(ev);

    await settle(ev.id);
    const id = uuid();
    const first = await st(station, 'claim', { id, code });
    expect(first.status, first.text).toBe(200);
    expect(first.json).toMatchObject({ result: 'claimed', winner: w.id, prize: '頭獎', name: w.n });
    expect(first.json.station).toBe('領獎台');
    // 當事人的編號只用來通知，不會送到報到站
    expect(Object.keys(first.json)).not.toContain('attendee');
    expect(Object.keys(first.json)).not.toContain('eventId');
    await expect.poll(() => noticed(ev.id).length).toBe(1);
    expect(noticed(ev.id)[0]).toEqual({ eventId: ev.id, who: [a] });

    // 網路重試：同一個編號，結果一樣、不會多一筆
    expect((await st(station, 'claim', { id, code })).json.result).toBe('claimed');
    // 再掃一次（新的請求）：已經領過
    const again = await st(station, 'claim', { id: uuid(), code });
    expect(again.json).toMatchObject({ result: 'duplicate', at: first.json.at, station: first.json.station });
    expect(await claims(w.id)).toEqual([{ id, kind: 'claim', method: 'qr', station_label: first.json.station }]);
    // 手機上：已領取，兌獎碼收掉
    expect(await myPrizes(ev.id, a)).toEqual([{ id: w.id, prize: '頭獎', state: 'claimed', claimedAt: expect.any(String), code: null }]);
  });

  it('偽造的簽章、別場活動的兌獎碼、看不懂的內容：查無此獎，什麼都沒寫入；沒帶憑證 401', async () => {
    const ev = await makeEvent(2);
    const prize = await addPrize(ev.id);
    const w = (await round(ev.id, prize)).winners![0]!;
    const code = (await myPrizes(ev.id, await attendeeOf(w.id)))[0]!.code!;
    const station = await openStation(ev);
    const forged = `${code.slice(0, -1)}${code.endsWith('A') ? 'B' : 'A'}`;
    for (const bad of [forged, `P.${w.id}.`, `P.${uuid()}.${code.split('.')[2]}`, 'hello', '']) {
      const res = await st(station, 'claim', { id: uuid(), code: bad });
      expect(res.status, bad).toBe(200);
      expect(res.json, bad).toEqual({ result: 'not_found' });
    }
    // 別場活動的報到站拿真的兌獎碼來掃，或直接指定得獎紀錄的編號
    const elsewhere = await makeEvent(1);
    const outsider = await openStation(elsewhere);
    expect((await st(outsider, 'claim', { id: uuid(), code })).json).toEqual({ result: 'not_found' });
    expect((await st(outsider, 'claim', { id: uuid(), winner: w.id })).json).toEqual({ result: 'not_found' });
    expect((await st(outsider, 'claim/cancel', { id: uuid(), winner: w.id, claim: uuid() })).status).toBe(404);
    expect((await st(outsider, 'prizes', { q: '領獎同仁' })).json.rows).toEqual([]);
    expect(await claims(w.id)).toEqual([]);
    for (const path of ['claim', 'claim/cancel', 'prizes']) expect((await st(null, path, { id: uuid(), winner: w.id, q: 'x' })).status, path).toBe(401);
    expect((await st(station, 'claim', { id: 'nope', code })).status).toBe(400);
  });

  it('搜尋後標示已領取；按錯可以取消領取再領；每一步都是一筆新紀錄，舊的改不了也刪不掉', async () => {
    const ev = await makeEvent(4);
    const prize = await addPrize(ev.id, { quantity: 2, perDraw: 2 });
    const shown = await round(ev.id, prize);
    const w = shown.winners![0]!;
    const station = await openStation(ev);

    const found = await st(station, 'prizes', { q: w.n });
    expect(found.status, found.text).toBe(200);
    expect(found.json.rows).toEqual([{ winner: w.id, prize: '頭獎', name: w.n, employeeNo: expect.stringMatching(/^C\d{4}$/), department: w.d, state: 'won', at: null, claim: null, station: null }]);
    // 部門搜尋：兩位得獎者都在同一個結果裡（只有得獎的人，沒得獎的同部門同仁不會出現）
    const all = await st(station, 'prizes', { q: '領獎同仁' });
    expect((all.json.rows as { winner: string }[]).map((r) => r.winner).sort()).toEqual(shown.winners!.map((x) => x.id).sort());

    const c1 = uuid();
    expect((await st(station, 'claim', { id: c1, winner: w.id })).json.result).toBe('claimed');
    expect(((await st(station, 'prizes', { q: w.n })).json.rows as { state: string; at: string | null }[])[0]).toMatchObject({ state: 'claimed', at: expect.any(String) });
    // 沒領的不能取消
    const other = shown.winners![1]!;
    const none = await st(station, 'claim/cancel', { id: uuid(), winner: other.id, claim: uuid() });
    expect([none.status, none.json.code]).toEqual([409, 'not_claimed']);

    await settle(ev.id);
    const x1 = uuid();
    const undone = await st(station, 'claim/cancel', { id: x1, winner: w.id, claim: c1 });
    expect(undone.status, undone.text).toBe(200);
    expect(undone.json).toMatchObject({ result: 'unclaimed', winner: w.id, at: null });
    await expect.poll(() => noticed(ev.id).length).toBe(1);
    // 重送同一個取消：不會多一筆
    expect((await st(station, 'claim/cancel', { id: x1, winner: w.id, claim: c1 })).json.result).toBe('unclaimed');
    // 先前那一次領取的編號再送來（很晚才到的重試）：照實回報那一次已經被取消，不會又變成已領取
    expect((await st(station, 'claim', { id: c1, winner: w.id })).json.result).toBe('cancelled');
    const a = await attendeeOf(w.id);
    expect((await myPrizes(ev.id, a))[0]).toMatchObject({ state: 'won', code: expect.stringMatching(/^P\./) });

    const c2 = uuid();
    expect((await st(station, 'claim', { id: c2, winner: w.id })).json.result).toBe('claimed');
    // 取消的編號拿來領、領取的編號拿來取消：不收
    expect((await st(station, 'claim', { id: x1, winner: w.id })).status).toBe(400);
    expect((await st(station, 'claim/cancel', { id: c2, winner: w.id, claim: c2 })).status).toBe(400);
    expect((await claims(w.id)).map((c) => [c.id, c.kind, c.method])).toEqual([[c1, 'claim', 'search'], [x1, 'cancel', 'search'], [c2, 'claim', 'search']]);
    await expect(admin("update prize_claims set kind = 'cancel' where id = $1", [c2])).rejects.toThrow('fafa:append_only');
    await expect(admin('delete from prize_claims where id = $1', [c1])).rejects.toThrow('fafa:append_only');
  });

  it('掃這個人的個人 QR 也找得到他的得獎紀錄；沒得獎的人是空的；看不懂的 QR 回報查無此人', async () => {
    const ev = await makeEvent(3);
    const prize = await addPrize(ev.id);
    const w = (await round(ev.id, prize)).winners![0]!;
    const a = await attendeeOf(w.id);
    const station = await openStation(ev);
    const hit = await st(station, 'prizes', { code: await personalCode(a) });
    expect(hit.json).toMatchObject({ result: 'ok', rows: [{ winner: w.id, state: 'won' }] });
    const loser = ev.ids.find((x) => x !== a)!;
    expect((await st(station, 'prizes', { code: await personalCode(loser) })).json).toEqual({ result: 'ok', rows: [], more: false });
    expect((await st(station, 'prizes', { code: 'zz-nope' })).json).toEqual({ result: 'not_found', rows: [], more: false });
  });

  it('已作廢的不能領；已領取的不能作廢，取消領取之後才能作廢', async () => {
    const ev = await makeEvent(4);
    const prize = await addPrize(ev.id, { quantity: 2, perDraw: 2 });
    const [w1, w2] = (await round(ev.id, prize)).winners!;
    const station = await openStation(ev);
    const code1 = (await myPrizes(ev.id, await attendeeOf(w1!.id)))[0]!.code!;
    expect((await live(ev.id, 'draw/void', { winner: w1!.id, epoch: 0, reason: 'declined', returnToPool: false })).status).toBe(200);
    // 作廢前就拿到的兌獎碼、從清單標示：都不能領
    expect((await st(station, 'claim', { id: uuid(), code: code1 })).json).toMatchObject({ result: 'void', winner: w1!.id });
    expect((await st(station, 'claim', { id: uuid(), winner: w1!.id })).json.result).toBe('void');
    expect(await claims(w1!.id)).toEqual([]);

    expect((await st(station, 'claim', { id: uuid(), winner: w2!.id })).json.result).toBe('claimed');
    const blocked = await live(ev.id, 'draw/void', { winner: w2!.id, epoch: 0, reason: 'mistake', returnToPool: true });
    expect([blocked.status, blocked.json.code]).toEqual([409, 'winner_claimed']);
    expect(await admin('select 1 from winner_actions where winner_id = $1', [w2!.id])).toEqual([]);
    expect((await st(station, 'claim/cancel', { id: uuid(), winner: w2!.id, claim: await claimOf(w2!.id) })).json.result).toBe('unclaimed');
    expect((await live(ev.id, 'draw/void', { winner: w2!.id, epoch: 0, reason: 'mistake', returnToPool: true })).status).toBe(200);
  });

  it('還沒揭曉的得獎者：領不了、搜尋不到；活動結束後不能再領', async () => {
    const ev = await makeEvent(3);
    const prize = await addPrize(ev.id, { quantity: 2, perDraw: 1 });
    const done = (await round(ev.id, prize)).winners![0]!;
    const spinning = await start(ev.id, prize);
    const [hidden] = await admin<{ id: string; name: string }>('select id, name from winners where draw_id = $1', [spinning.id]);
    const station = await openStation(ev);
    expect((await st(station, 'claim', { id: uuid(), winner: hidden!.id })).json).toEqual({ result: 'not_found' });
    expect((await st(station, 'prizes', { q: hidden!.name })).json.rows).toEqual([]);
    expect((await st(station, 'claim/cancel', { id: uuid(), winner: hidden!.id, claim: uuid() })).status).toBe(404);
    expect(await claims(hidden!.id)).toEqual([]);

    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    const late = await st(station, 'claim', { id: uuid(), winner: done.id });
    expect([late.status, late.json.code]).toEqual([409, 'event_closed']);
    expect(await claims(done.id)).toEqual([]);
  });

  it('晚到的取消領取不會取消到後來另一筆領取：要指明取消哪一筆，對不上就擋下', async () => {
    const ev = await makeEvent(2);
    const prize = await addPrize(ev.id);
    const w = (await round(ev.id, prize)).winners![0]!;
    const s1 = await openStation(ev, '一號台');
    const s2 = await openStation(ev, '二號台');
    const c1 = uuid();
    const first = await st(s1, 'claim', { id: c1, winner: w.id });
    // 兩台都看到 c1 這一筆領取
    expect(first.json.claim).toBe(c1);
    expect(((await st(s2, 'prizes', { q: w.n })).json.rows as { claim: string }[])[0]!.claim).toBe(c1);
    // 一號台先取消，然後重新領取（獎品交出去了）
    expect((await st(s1, 'claim/cancel', { id: uuid(), winner: w.id, claim: c1 })).json.result).toBe('unclaimed');
    const c2 = uuid();
    expect((await st(s1, 'claim', { id: c2, winner: w.id })).json).toMatchObject({ result: 'claimed', claim: c2 });
    // 二號台的取消這時才到（它要取消的是 c1）：不能把 c2 取消掉
    const late = await st(s2, 'claim/cancel', { id: uuid(), winner: w.id, claim: c1 });
    expect([late.status, late.json.code]).toEqual([409, 'claim_changed']);
    // 沒指明哪一筆的也不收
    const blind = await st(s2, 'claim/cancel', { id: uuid(), winner: w.id });
    expect([blind.status, blind.json.code]).toEqual([409, 'claim_changed']);
    expect(await claimOf(w.id)).toBe(c2);
    expect((await claims(w.id)).map((c) => c.kind)).toEqual(['claim', 'cancel', 'claim']);
    // 紀錄上的站名只有主辦取的站別，沒有裝置名稱
    expect((await claims(w.id)).map((c) => c.station_label)).toEqual(['一號台', '一號台', '一號台']);
  });

  it('領取和作廢同時送：只有一邊成功，不會出現「已領取又已作廢」', async () => {
    const ev = await makeEvent(13);
    const prize = await addPrize(ev.id, { quantity: 12, perDraw: 12 });
    const winners = (await round(ev.id, prize)).winners!;
    const station = await openStation(ev);
    const pairs = await Promise.all(winners.map(async (w, i) => {
      const claim = () => st(station, 'claim', { id: uuid(), winner: w.id });
      const cancel = () => live(ev.id, 'draw/void', { winner: w.id, epoch: 0, reason: 'absent', returnToPool: false });
      const [c, v] = i % 2 ? await Promise.all([claim(), cancel()]) : (await Promise.all([cancel(), claim()])).reverse();
      return { w, claim: c!, void: v! };
    }));
    for (const p of pairs) {
      const claimed = (await claimOf(p.w.id)) !== null;
      const voided = (await admin('select 1 from winner_actions where winner_id = $1', [p.w.id])).length === 1;
      expect([claimed, voided].filter(Boolean), p.w.id).toHaveLength(1);
      if (claimed) expect([p.claim.json.result, p.void.status, p.void.json.code]).toEqual(['claimed', 409, 'winner_claimed']);
      else expect([p.claim.json.result, p.void.status]).toEqual(['void', 200]);
    }
  });

  it('同一個人得很多獎：手機與報到站都把還沒領的排最前面，不會被前面領過的擠掉', async () => {
    const ev = await makeEvent(2);
    const station = await openStation(ev);
    const target = ev.ids[0]!;
    const ids: string[] = [];
    for (let i = 0; i < 52; i++) {
      const res = await live(ev.id, 'award/assign', { epoch: 0, request: uuid(), name: `特別獎 ${String(i + 1).padStart(2, '0')}`, provider: null, value: null, attendee: target });
      expect(res.status, res.text).toBe(200);
      ids.push(viewOf(res).winners![0]!.id);
    }
    // 前 51 筆都領了，只剩最後一筆
    for (const id of ids.slice(0, 51)) expect((await st(station, 'claim', { id: uuid(), winner: id })).json.result).toBe('claimed');
    const mine = await myPrizes(ev.id, target);
    expect(mine).toHaveLength(50);
    expect(mine[0]).toMatchObject({ id: ids[51], prize: '特別獎 52', state: 'won', code: expect.stringMatching(/^P\./) });
    expect(mine.filter((p) => p.state === 'won')).toHaveLength(1);
    // 報到站掃他的個人 QR：最多 20 筆，沒領的那一筆在第一列
    const found = await st(station, 'prizes', { code: await personalCode(target) });
    const rows = found.json.rows as { winner: string; state: string }[];
    expect(rows).toHaveLength(20);
    expect(found.json.more).toBe(true);
    expect(rows[0]).toMatchObject({ winner: ids[51], state: 'won' });
  }, 60_000);

  it('揭曉後名稱與提供者鎖住，價值、類型、依據還能補：手機、報到站、清冊都還是抽出當下的內容；類型與依據的改動留在稽核紀錄', async () => {
    const ev = await makeEvent(2);
    const station = await openStation(ev);
    const prize = await addPrize(ev.id, { name: '禮券 3,000 元', quantity: 2, perDraw: 1, value: 3000, provider: '福委會', type: 'voucher', basis: 'invoice' });
    const w = (await round(ev.id, prize)).winners![0]!;
    const version = ((await api('GET', `/api/events/${ev.id}/prizes`)).json.prizes as { id: string; version: number }[]).find((p) => p.id === prize)!.version;
    const save = (more: object) => api('PUT', `/api/events/${ev.id}/prizes/${prize}`, { name: '禮券 3,000 元', quantity: 2, perDraw: 1, animation: 'slot', value: 5000, provider: '福委會', type: 'voucher', basis: 'cost', version, ...more });
    for (const more of [{ name: '禮券 5,000 元' }, { provider: '總經理室' }]) expect((await save(more)).json.code, JSON.stringify(more)).toBe('prize_locked');
    const put = await save({});
    expect(put.status, put.text).toBe(200);
    expect((await myPrizes(ev.id, await attendeeOf(w.id)))[0]!.prize).toBe('禮券 3,000 元');
    expect(((await st(station, 'prizes', { q: w.n })).json.rows as { prize: string }[])[0]!.prize).toBe('禮券 3,000 元');
    expect((await st(station, 'claim', { id: uuid(), winner: w.id })).json.prize).toBe('禮券 3,000 元');
    const [header, row] = csvRows((await api('GET', `/api/events/${ev.id}/winners/export`)).text);
    const col = (name: string) => header!.indexOf(name);
    expect([row![col('獎項')], row![col('價值（元）')], row![col('提供者')]]).toEqual(['禮券 3,000 元', '3000', '福委會']);
    // 類型與依據讀目前的設定，但每次改動都有紀錄
    expect(row![col('價值依據')]).toBe('成本');
    expect(await admin("select detail from audit_log where event_id = $1 and action = 'prize.record' order by id", [ev.id])).toEqual([
      { detail: { prize, from: { type: null, basis: null }, to: { type: 'voucher', basis: 'invoice' } } },
      { detail: { prize, from: { type: 'voucher', basis: 'invoice' }, to: { type: 'voucher', basis: 'cost' } } },
    ]);
    // 之後才抽的那一輪用新的價值
    const later = (await round(ev.id, prize)).winners![0]!;
    const rows2 = csvRows((await api('GET', `/api/events/${ev.id}/winners/export`)).text);
    expect(rows2.find((r) => r[col('姓名')] === later.n)!.slice(col('獎項'), col('獎項') + 1)).toEqual(['禮券 3,000 元']);
    expect(rows2.find((r) => r[col('姓名')] === later.n)![col('價值（元）')]).toBe('5000');
  });

  it('同一個獎同時送 12 個領取：只有一個成功，其餘都是已經領過，資料庫只有一筆', async () => {
    const ev = await makeEvent(2);
    const prize = await addPrize(ev.id);
    const w = (await round(ev.id, prize)).winners![0]!;
    const code = (await myPrizes(ev.id, await attendeeOf(w.id)))[0]!.code!;
    const s1 = await openStation(ev, '一號台');
    const s2 = await openStation(ev, '二號台');
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      st(i % 2 ? s1 : s2, 'claim', i % 3 ? { id: uuid(), code } : { id: uuid(), winner: w.id })));
    expect(results.map((r) => r.status)).toEqual(Array(12).fill(200));
    const kinds = results.map((r) => r.json.result as string).sort();
    expect(kinds).toEqual(['claimed', ...Array(11).fill('duplicate')]);
    expect(await claims(w.id)).toHaveLength(1);
  });
});

describe('獎項的清冊欄位：獎品類型與價值依據', () => {
  it('新增與修改都存得進去；選項不對不收；沒選就是空的', async () => {
    const ev = await makeEvent(1);
    const id = await addPrize(ev.id, { name: '禮券', value: 3000, type: 'voucher', basis: 'receipt' });
    const list = async () => ((await api('GET', `/api/events/${ev.id}/prizes`)).json.prizes as { id: string; type: string | null; basis: string | null; version: number }[]).find((p) => p.id === id)!;
    expect(await list()).toMatchObject({ type: 'voucher', basis: 'receipt' });
    const put = (body: Record<string, unknown>) => api('PUT', `/api/events/${ev.id}/prizes/${id}`, { name: '禮券', quantity: 1, perDraw: 1, animation: 'slot', value: 3000, ...body });
    expect((await put({ version: (await list()).version, type: 'cash', basis: '' })).status).toBe(200);
    expect(await list()).toMatchObject({ type: 'cash', basis: null });
    for (const bad of [{ type: 'gold' }, { basis: 'guess' }, { type: 5 }]) {
      const res = await put({ version: (await list()).version, ...bad });
      expect([res.status, res.json.code], JSON.stringify(bad)).toEqual([400, 'bad_prize']);
    }
    expect(await list()).toMatchObject({ type: 'cash', basis: null });
  });
});

describe('中獎清冊與抽獎稽核紀錄匯出（AC-DRW-10）', () => {
  it('清冊：每一筆揭曉的得獎都在，欄位齊全、沒有身分證欄位；看得到領取狀態、作廢原因與抽出方式；匯出會留紀錄', async () => {
    const ev = await makeEvent(8);
    const station = await openStation(ev);
    const prize = await addPrize(ev.id, { name: '頭獎', quantity: 3, perDraw: 2, provider: '福委會', value: 12000, type: 'goods', basis: 'invoice' });
    const first = await round(ev.id, prize);
    const [w1, w2] = first.winners!;
    expect((await st(station, 'claim', { id: uuid(), winner: w1!.id })).json.result).toBe('claimed');
    expect((await live(ev.id, 'draw/void', { winner: w2!.id, epoch: 0, reason: 'absent', returnToPool: false })).status).toBe(200);
    const redraw = await round(ev.id, prize, true);
    // 加碼
    const bonus = await live(ev.id, 'draw/bonus', { epoch: 0, request: uuid(), name: '董事長加碼', quantity: 1, provider: '董事長' });
    expect(bonus.status, bonus.text).toBe(200);
    const bonusShown = await round(ev.id, viewOf(bonus).prize.id);
    // 指定頒獎
    const awarded = ev.ids[7]!;
    expect((await live(ev.id, 'award/assign', { epoch: 0, request: uuid(), name: '年度貢獻獎', provider: '總經理', value: 5000, attendee: awarded })).status).toBe(200);
    // 還沒揭曉的一輪：不會出現在清冊
    const pending = await addPrize(ev.id, { name: '還沒揭曉的獎' });
    await start(ev.id, pending);

    const res = await api('GET', `/api/events/${ev.id}/winners/export`);
    expect(res.status, res.text).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/csv');
    expect(res.bytes.slice(0, 3)).toEqual(new Uint8Array([0xef, 0xbb, 0xbf]));
    const [header, ...rows] = csvRows(res.text);
    expect(header).toEqual(['活動', '日期', '輪次', '獎項', '姓名', '員工編號', '部門', '身分類別', '獎品類型', '價值（元）', '價值依據', '提供者', '抽出方式', '狀態', '領取時間（台北）', '領取站別', '來源']);
    expect(header!.join('')).not.toMatch(/身分證|身份證/);
    const col = (name: string) => header!.indexOf(name);
    const pickCols = (r: string[]) => ['輪次', '獎項', '姓名', '獎品類型', '價值（元）', '價值依據', '提供者', '抽出方式', '狀態', '來源'].map((n) => r[col(n)]);
    expect(rows.map(pickCols)).toEqual([
      ['1', '頭獎', w1!.n, '實物', '12000', '發票', '福委會', '抽獎', '已領取', '線上'],
      ['1', '頭獎', w2!.n, '實物', '12000', '發票', '福委會', '抽獎', '已作廢（不在場）', '線上'],
      ['2', '頭獎', redraw.winners![0]!.n, '實物', '12000', '發票', '福委會', '抽獎（重抽）', '未領取', '線上'],
      ['1', '董事長加碼', bonusShown.winners![0]!.n, '', '', '', '董事長', '加碼', '未領取', '線上'],
      ['1', '年度貢獻獎', '領獎同仁008', '', '5000', '', '總經理', '指定', '未領取', '線上'],
    ]);
    for (const r of rows) {
      expect(r[col('活動')]).toBe('領獎測試');
      expect(r[col('日期')]).toBe('2027-01-22');
      expect(r[col('員工編號')]).toMatch(/^C\d{4}$/);
      expect(r[col('身分類別')]).toBe('員工');
    }
    expect(rows[0]![col('領取時間（台北）')]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    // 只記主辦取的站別名稱，不記工作人員替裝置取的名字（可能是人名）
    expect(rows[0]![col('領取站別')]).toBe('領獎台');
    expect(rows[1]![col('領取時間（台北）')]).toBe('');
    expect(res.text).not.toContain('還沒揭曉的獎');
    expect(await admin("select detail from audit_log where event_id = $1 and action = 'winners.export'", [ev.id])).toEqual([{ detail: { rows: 5 } }]);

    // 後台畫面用的清單：同一份資料
    const list = await api('GET', `/api/events/${ev.id}/winners`);
    expect(list.status).toBe(200);
    expect((list.json.rows as { prize: string; name: string; state: string; status: string; method: string }[]).map((x) => [x.prize, x.name, x.state, x.status, x.method])).toEqual([
      ['頭獎', w1!.n, 'claimed', '已領取', '抽獎'],
      ['頭獎', w2!.n, 'void', '已作廢（不在場）', '抽獎'],
      ['頭獎', redraw.winners![0]!.n, 'won', '未領取', '抽獎（重抽）'],
      ['董事長加碼', bonusShown.winners![0]!.n, 'won', '未領取', '加碼'],
      ['年度貢獻獎', '領獎同仁008', 'won', '未領取', '指定'],
    ]);
  });

  it('稽核紀錄：每次抽獎的獎池人數、指紋、規則快照、操作人、時間、來源；每一筆作廢、重抽、整輪取消、領取都有；沒揭曉的那一輪沒有名字', async () => {
    const ev = await makeEvent(6);
    const station = await openStation(ev);
    const prize = await addPrize(ev.id, { name: '二獎', quantity: 2, perDraw: 2 });
    const shown = await round(ev.id, prize);
    const [w1, w2] = shown.winners!;
    expect((await live(ev.id, 'draw/void', { winner: w1!.id, epoch: 0, reason: 'ineligible', returnToPool: true })).status).toBe(200);
    const redraw = await round(ev.id, prize, true);
    expect((await st(station, 'claim', { id: uuid(), winner: w2!.id })).json.result).toBe('claimed');
    expect((await st(station, 'claim/cancel', { id: uuid(), winner: w2!.id, claim: await claimOf(w2!.id) })).json.result).toBe('unclaimed');
    // 整輪取消：開始了但沒揭曉
    const other = await addPrize(ev.id, { name: '三獎' });
    const cancelled = await start(ev.id, other);
    const [hidden] = await admin<{ name: string; employee_no: string }>('select name, employee_no from winners where draw_id = $1', [cancelled.id]);
    // 還沒揭曉時匯出：那一輪只有「抽獎」一列，沒有任何得獎者
    const cellsOf = (text: string, prizeName: string) => { const [h, ...rs] = csvRows(text); return rs.filter((r) => r[h!.indexOf('獎項')] === prizeName); };
    const pending = await api('GET', `/api/events/${ev.id}/draws/export`);
    expect(cellsOf(pending.text, '三獎')).toHaveLength(1);
    for (const cell of cellsOf(pending.text, '三獎').flat()) { expect(cell).not.toContain(hidden!.name); expect(cell).not.toContain(hidden!.employee_no); }
    // 取消要選原因
    expect((await live(ev.id, 'draw/cancel', { draw: cancelled.id, epoch: 0 })).status).toBe(400);
    expect((await live(ev.id, 'draw/cancel', { draw: cancelled.id, epoch: 0, reason: 'because' })).status).toBe(400);
    expect((await live(ev.id, 'draw/cancel', { draw: cancelled.id, epoch: 0, reason: 'host' })).status).toBe(200);
    expect(await admin("select reason from draw_actions where draw_id = $1", [cancelled.id])).toEqual([{ reason: 'host' }]);

    const res = await api('GET', `/api/events/${ev.id}/draws/export`);
    expect(res.status, res.text).toBe(200);
    const w1emp = (await admin<{ e: string }>('select employee_no as e from winners where id = $1', [w1!.id]))[0]!.e;
    const [header, ...rows] = csvRows(res.text);
    expect(header).toEqual(['時間（台北）', '紀錄', '抽獎序號', '獎項', '輪次', '抽出方式', '抽出人數', '獎池人數', '獎池指紋', '規則快照', '亂數來源', '得獎者', '員工編號', '原因', '放回獎池', '操作人', '來源']);
    expect(header!.join('')).not.toMatch(/身分證|身份證/);
    const col = (name: string) => header!.indexOf(name);
    expect(rows.map((r) => [r[col('紀錄')], r[col('獎項')], r[col('輪次')], r[col('抽出方式')], r[col('得獎者')], r[col('原因')], r[col('放回獎池')]])).toEqual([
      ['抽獎', '二獎', '1', '抽獎', '', '', ''],
      ['揭曉', '二獎', '1', '抽獎', '', '', ''],
      ['作廢', '二獎', '1', '抽獎', w1!.n, '資格不符', '是'],
      ['抽獎', '二獎', '2', '抽獎（重抽）', '', `補缺額：${w1!.n}（${w1emp}）資格不符`, ''],
      ['揭曉', '二獎', '2', '抽獎（重抽）', '', '', ''],
      ['領取', '二獎', '1', '抽獎', w2!.n, '', ''],
      ['取消領取', '二獎', '1', '抽獎', w2!.n, '', ''],
      ['抽獎', '三獎', '1', '抽獎', '', '', ''],
      ['整輪取消', '三獎', '1', '抽獎', '', '主持人要求重來', ''],
    ]);
    const draws = rows.filter((r) => r[col('紀錄')] === '抽獎');
    expect(draws.map((r) => [r[col('抽出人數')], r[col('獎池人數')]])).toEqual([['2', '6'], ['1', '4'], ['1', '4']]);
    for (const r of draws) {
      expect(r[col('獎池指紋')]).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.parse(r[col('規則快照')]!)).toMatchObject({ rules: { requireEligible: expect.any(Boolean), excludeWinners: true }, prize: { name: r[col('獎項')], quantity: expect.any(Number) } });
      expect(r[col('亂數來源')]).not.toBe('');
      expect(r[col('操作人')]).toBe(owner.email);
      expect(r[col('來源')]).toBe('線上');
      expect(r[col('時間（台北）')]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    }
    expect(rows.find((r) => r[col('紀錄')] === '作廢')![col('操作人')]).toBe(owner.email);
    expect(rows.find((r) => r[col('紀錄')] === '領取')![col('操作人')]).toBe('報到站：領獎台');
    // 整輪取消的那一輪從來沒有人看過名單：匯出也不會有
    // （同一個人可能在別的輪次合法出現，所以只看被取消那一輪的每一格）
    expect(cellsOf(res.text, '三獎')).toHaveLength(2);
    for (const cell of cellsOf(res.text, '三獎').flat()) { expect(cell).not.toContain(hidden!.name); expect(cell).not.toContain(hidden!.employee_no); }
    expect(redraw.winners).toHaveLength(1);
    expect(await admin("select detail from audit_log where event_id = $1 and action = 'draw_audit.export' order by id", [ev.id])).toEqual([{ detail: { rows: 8 } }, { detail: { rows: 9 } }]);
  });
});
