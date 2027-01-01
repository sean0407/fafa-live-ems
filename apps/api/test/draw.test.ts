import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_RULES, isEligible, maskName, pickFromPool, poolFingerprint, secretFromString, signRoomToken, uniformInt, type DrawCandidate, type PrizeRules } from '@fafa/core';
import { call, holdControl, TEST_DEVICE, stage, staged, openEmpty } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';
import { makePng } from './png';

// T08 抽獎核心（AC-DRW-01、02、03、04、11；AC-DRW-07 的「沒有能指定得獎者的參數」）。需要本機 Supabase。

type Ctx = { userId: string; orgId: string };
const admin = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const one = async <T>(ctx: Partial<Ctx>, sql: string, params: unknown[] = []): Promise<T> =>
  asApp(ctx, async (c) => (await c.query(sql, params)).rows[0] as T);
const SECRET = secretFromString('test-room-secret-test-room-secret');
const uuid = () => crypto.randomUUID();
/** 只給一次的亂數：這一次被丟掉（會造成偏差的那一段）就丟例外，不會一直重取。 */
class Rejected extends Error {}
const once = (...bytes: number[]) => { let used = false; return () => { if (used) throw new Rejected(); used = true; return Uint8Array.from(bytes); }; };
const tryUniform = (n: number, ...bytes: number[]): number | null => {
  try { return uniformInt(n, once(...bytes)); } catch (e) { if (e instanceof Rejected) return null; throw e; }
};

let owner: TestUser;
let ctx: Ctx;
let other: { user: TestUser; orgId: string };
const api = (method: string, path: string, body?: unknown) => call(method, path, { user: owner, org: ctx.orgId, body });

beforeAll(async () => {
  owner = await createUser('draw');
  const { id } = await one<{ id: string }>({ userId: owner.id }, 'select app.create_org($1) as id', ['抽獎測試公司']);
  ctx = { userId: owner.id, orgId: id };
  const user = await createUser('draw-other');
  const o = await one<{ id: string }>({ userId: user.id }, 'select app.create_org($1) as id', ['別家公司']);
  other = { user, orgId: o.id };
}, 60_000);

interface Person { name: string; employee_no?: string | null; department?: string | null; category?: string; lottery_eligible?: boolean; hire_date?: string | null; tags?: string[] }
const people = (n: number, prefix = '員工'): Person[] => Array.from({ length: n }, (_, i) => ({ name: `${prefix}${String(i + 1).padStart(3, '0')}`, employee_no: `${prefix === '員工' ? 'E' : 'X'}${String(i + 1).padStart(4, '0')}`, department: i % 2 ? '業務部' : '研發部' }));

async function makeEvent(list: Person[], opts: { open?: boolean; checkIn?: boolean } = {}) {
  const res = await api('POST', '/api/events', { name: '抽獎測試', date: '2027-01-22' });
  const ev = res.json.event as { id: string; code: string };
  await holdControl(ev.id);
  await admin('update events set activated_at = now(), attendee_limit = 5000 where id = $1', [ev.id]);
  const rows = await admin<{ id: string }>(
    `select app.attendee_insert($1, $2, r, 'manual', $3, null) as id from jsonb_array_elements($4::jsonb) with ordinality as x(r, n) order by n`,
    [ctx.orgId, ev.id, owner.id, JSON.stringify(list)]);
  const ids = rows.map((r) => r.id);
  if (opts.open !== false && list.length === 0) await openEmpty(ev.id);
  else if (opts.open !== false) expect((await api('POST', `/api/events/${ev.id}/open-checkin`)).status).toBe(200);
  if (opts.checkIn !== false && opts.open !== false) await checkIn(ev.id, ids);
  return { ...ev, ids };
}
const checkIn = (eventId: string, ids: string[]) =>
  admin("select app.checkin_record($1, a, gen_random_uuid(), 'search', null, false) from unnest($2::uuid[]) a", [eventId, ids]);

async function token(eventId: string, role: 'console' | 'stage' = 'console', userId = owner.id): Promise<string> {
  const x = Math.floor(Date.now() / 1000) + 600;
  return signRoomToken(SECRET, { e: eventId, r: role, u: userId, i: x - 600, x, d: TEST_DEVICE });
}
const live = async (eventId: string, path: string, body: unknown = {}, tk?: string) =>
  call('POST', `/api/live/${eventId}/draw/${path}`, { body, headers: { authorization: `Room ${tk ?? (await token(eventId))}` } });

type PrizeInput = { name?: string; quantity?: number; perDraw?: number; provider?: string | null; value?: number | null; animation?: string; rules?: Partial<PrizeRules> };
async function addPrize(eventId: string, p: PrizeInput = {}): Promise<string> {
  const res = await api('POST', `/api/events/${eventId}/prizes`, { name: '頭獎', quantity: 1, perDraw: 1, animation: 'slot', ...p });
  expect(res.status, res.text).toBe(200);
  return res.json.id as string;
}
/**
 * 開始抽獎。和控台一樣：先選獎項（拿到設定的版本與這一輪抽幾位），再帶著這兩個數字開始。
 * 選不了（例如上一輪還沒揭曉）就直接送，讓伺服器回它自己的錯誤。
 */
async function start(eventId: string, prize: string, extra: Record<string, unknown> = {}, tk?: string) {
  let seen: Record<string, unknown> = { version: 1, count: 1 };
  if (!('version' in extra && 'count' in extra)) {
    const sel = await live(eventId, 'select', { prize }, tk);
    if (sel.status === 200) seen = { version: sel.json.version, count: (sel.json.view as { count: number }).count };
  }
  return live(eventId, 'start', { prize, epoch: 0, request: uuid(), ...seen, ...extra }, tk);
}
/** 這個獎項現在的設定版本（修改時要帶）。 */
async function versionOf(eventId: string, prize: string): Promise<number> {
  const list = (await api('GET', `/api/events/${eventId}/prizes`)).json.prizes as { id: string; version: number }[];
  return list.find((x) => x.id === prize)!.version;
}
const reveal = (eventId: string, draw: string) => live(eventId, 'reveal', { draw, epoch: 0 });
type View = { phase: string; id: string; seq: number; count: number; round: number; prize: { left: number; name: string }; sample?: string[]; winners?: { n: string; d: string }[] };
const viewOf = (res: { json: Record<string, unknown> }) => res.json.view as View;
const winnersOf = (drawId: string) =>
  admin<{ attendee_id: string; position: number; name: string; employee_no: string | null; department: string | null }>(
    'select attendee_id, position, name, employee_no, department from winners where draw_id = $1 order by position', [drawId]);
/** 抽一輪並揭曉，回傳得獎者的參加者編號。 */
async function round(eventId: string, prize: string): Promise<string[]> {
  const s = await start(eventId, prize);
  expect(s.status, s.text).toBe(200);
  const r = await reveal(eventId, viewOf(s).id);
  expect(r.status, r.text).toBe(200);
  return (await winnersOf(viewOf(s).id)).map((w) => w.attendee_id);
}

describe('抽選的算法（AC-DRW-01）', () => {
  it('資料庫裡的抽選和 packages/core 逐位元組相同：一個位元組的 256 種輸出、1 到 256 人全部比過', async () => {
    const rows = await admin<{ n: number; v: (number | null)[] }>(
      `select n, array_agg(app.uniform_from_bytes(n, set_byte('\\x00'::bytea, 0, b)) order by b) as v
       from generate_series(1, 256) n, generate_series(0, 255) b group by n order by n`);
    expect(rows).toHaveLength(256);
    for (const { n, v } of rows) {
      // 取 1 個數（n = 1）不需要亂數，兩邊都直接回 0
      expect(v, `n=${n}`).toEqual(Array.from({ length: 256 }, (_, b) => tryUniform(n, b)));
      // 被丟掉的正好是會造成偏差的那一段
      expect(v.filter((x) => x === null)).toHaveLength(n === 1 ? 0 : 256 % n);
    }
  }, 60_000);

  it('兩個位元組：257、1000、3000、65536 人，65,536 種輸出全部和 packages/core 相同', async () => {
    for (const n of [257, 1000, 3000, 65536]) {
      const [row] = await admin<{ v: (number | null)[] }>(
        `select array_agg(app.uniform_from_bytes($1, set_byte(set_byte('\\x0000'::bytea, 0, x >> 8), 1, x & 255)) order by x) as v from generate_series(0, 65535) x`, [n]);
      let same = true;
      for (let x = 0; x < 65536 && same; x++) same = row!.v[x] === tryUniform(n, x >> 8, x & 255);
      expect(same, `n=${n}`).toBe(true);
      // 每個號碼被選到的次數完全相同
      const hits = new Uint32Array(n);
      for (const v of row!.v) if (v !== null) hits[v]! += 1;
      expect(hits.every((h) => h === Math.floor(65536 / n)), `n=${n} 次數`).toBe(true);
    }
  }, 60_000);

  it('資料庫的抽選用真亂數抽 20,000 次，每個人被抽中的次數通過均勻性檢定（卡方，p > 0.000001）', async () => {
    const ids = Array.from({ length: 100 }, uuid);
    // 自由度 99、p = 0.000001 的臨界值約 181
    const run = async () => {
      const rows = await admin<{ id: string; n: string }>(
        'select (app.pick_random($1::uuid[], 1))[1] as id, count(*) as n from generate_series(1, 20000) group by 1', [ids]);
      const hits = new Map(rows.map((r) => [r.id, Number(r.n)]));
      expect([...hits.keys()].every((k) => ids.includes(k))).toBe(true);
      return ids.reduce((chi, id) => chi + ((hits.get(id) ?? 0) - 200) ** 2 / 200, 0);
    };
    let chi = await run();
    if (chi > 182) chi = await run();
    expect(chi).toBeLessThanOrEqual(182);
  }, 120_000);

  it('一次抽多位：不重複、都在名單裡、每個人中的次數均勻；全部抽完是一種排列；名額比人多會被擋下', async () => {
    const ids = Array.from({ length: 20 }, uuid);
    const run = async () => {
      const rows = await admin<{ v: string[] }>('select app.pick_random($1::uuid[], 5) as v from generate_series(1, 4000)', [ids]);
      const hits = new Map<string, number>();
      for (const { v } of rows) {
        expect(new Set(v).size).toBe(5);
        for (const id of v) { expect(ids).toContain(id); hits.set(id, (hits.get(id) ?? 0) + 1); }
      }
      return ids.reduce((chi, id) => chi + ((hits.get(id) ?? 0) - 1000) ** 2 / 1000, 0);
    };
    // 自由度 19、p = 0.000001 的臨界值約 61（一次抽出的 5 位彼此不獨立，實際分布更集中，這個門檻偏寬）。
    // 沒過就再跑一次：兩次都碰巧超過的機會小到可以不計，真的有偏差則兩次都會超過
    let chi = await run();
    if (chi > 61) chi = await run();
    expect(chi).toBeLessThanOrEqual(61);
    const [all] = await admin<{ v: string[] }>('select app.pick_random($1::uuid[], 20) as v', [ids]);
    expect([...all!.v].sort()).toEqual([...ids].sort());
    expect((await admin<{ v: string[] }>('select app.pick_random($1::uuid[], 0) as v', [ids]))[0]!.v).toEqual([]);
    await expect(admin('select app.pick_random($1::uuid[], 21)', [ids])).rejects.toThrow('fafa:bad_count');
    await expect(admin('select app.pick_random($1::uuid[], -1)', [ids])).rejects.toThrow('fafa:bad_count');
  }, 60_000);

  it('獎池指紋和 packages/core 算出來的一樣', async () => {
    const ids = Array.from({ length: 50 }, uuid);
    const [row] = await admin<{ v: string }>('select app.pool_fingerprint($1::uuid[]) as v', [ids]);
    expect(row!.v).toBe(await poolFingerprint(ids));
    expect((await admin<{ v: string }>("select app.pool_fingerprint('{}'::uuid[]) as v"))[0]!.v).toBe(await poolFingerprint([]));
  });

  it('正式程式只用密碼學等級的亂數：整個專案的程式裡沒有 Math.random，抽選只從 secureRandom 拿亂數', () => {
    const root = join(__dirname, '..', '..', '..');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'public' || entry.name.startsWith('.')) continue;
        const p = join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(entry.name) && /[\\/]src[\\/]/.test(p)) files.push(p);
      }
    };
    walk(join(root, 'apps'));
    walk(join(root, 'packages'));
    expect(files.length).toBeGreaterThan(20);
    // 允許的用途：錯開輪詢時間、重連的隨機延遲（和抽獎無關）。新增用途要在這裡登記並說明。
    const allowed = new Map([
      ['packages/protocol/src/client.ts', 2], // 重連的隨機延遲
      ['apps/attendee/src/main.tsx', 1],      // 換身分重試的隨機延遲
      ['apps/api/src/shard-core.ts', 1],      // 分片暫存答案用的鍵（不是抽獎）
    ]);
    for (const f of files) {
      const rel = f.slice(root.length + 1).split('\\').join('/');
      const uses = (readFileSync(f, 'utf8').match(/Math\.random/g) ?? []).length;
      expect(uses, `${rel} 用了 Math.random`).toBeLessThanOrEqual(allowed.get(rel) ?? 0);
    }
    const draw = readFileSync(join(root, 'packages/core/src/draw.ts'), 'utf8');
    expect(draw).toContain('crypto.getRandomValues');
    expect(draw).not.toContain('Math.random');
  });
});

describe('獎項設定（AC-DRW-03）', () => {
  it('新增、列出（含符合人數）、修改、調整順序、刪除', async () => {
    const ev = await makeEvent(people(6));
    const a = await addPrize(ev.id, { name: ' 頭獎 iPhone ', quantity: 3, perDraw: 2, provider: '董事長', value: 39900 });
    const b = await addPrize(ev.id, { name: '二獎', quantity: 5, perDraw: 5, rules: { departments: ['業務部'], requireCheckedIn: false } });
    const list = await api('GET', `/api/events/${ev.id}/prizes`);
    expect(list.status).toBe(200);
    expect(list.json).toMatchObject({ pending: false, departments: ['業務部', '研發部'], tags: [] });
    expect(list.json.prizes).toMatchObject([
      { id: a, name: '頭獎 iPhone', quantity: 3, perDraw: 2, provider: '董事長', value: 39900, animation: 'slot', kind: 'normal', drawn: 0, rounds: 0, eligible: 6, image: null, rules: DEFAULT_RULES },
      { id: b, name: '二獎', eligible: 3, rules: { ...DEFAULT_RULES, departments: ['業務部'], requireCheckedIn: false } },
    ]);

    // 還沒存的條件也算得出人數，和存起來之後的一樣；內容不對、別場活動的獎項都擋下
    const count = (body: unknown) => api('POST', `/api/events/${ev.id}/prizes/eligible`, body);
    expect((await count({ rules: {} })).json).toEqual({ pending: false, eligible: 6 });
    expect((await count({ rules: { departments: ['業務部'], requireCheckedIn: false }, prize: b })).json).toEqual({ pending: false, eligible: 3 });
    expect((await count({ rules: { categories: ['guest'] } })).json).toEqual({ pending: false, eligible: 0 });
    expect((await count({ rules: { categories: ['不存在的類別'] } })).status).toBe(400);
    const elsewhere = await makeEvent(people(1));
    expect((await count({ rules: {}, prize: await addPrize(elsewhere.id) })).json.code).toBe('prize_not_found');

    const upd = await api('PUT', `/api/events/${ev.id}/prizes/${a}`, { name: '頭獎', quantity: 4, perDraw: 1, animation: 'slot', rules: { categories: ['guest'] }, version: await versionOf(ev.id, a) });
    expect(upd.status, upd.text).toBe(200);
    expect((upd.json.prizes as unknown[])[0]).toMatchObject({ name: '頭獎', quantity: 4, perDraw: 1, provider: null, value: null, eligible: 0 });

    const order = await api('PUT', `/api/events/${ev.id}/prizes/order`, { ids: [b, a] });
    expect((order.json.prizes as { id: string }[]).map((p) => p.id)).toEqual([b, a]);
    // 離線時換的順序補傳：看到的順序和現在的不一樣（別人剛換過）就不換
    const late = await api('PUT', `/api/events/${ev.id}/prizes/order`, { ids: [a, b], was: [a, b] });
    expect([late.status, late.json.code]).toEqual([409, 'sort_changed']);
    expect((await api('PUT', `/api/events/${ev.id}/prizes/order`, { ids: [b, a], was: [b, a] })).status).toBe(200);
    expect((await api('PUT', `/api/events/${ev.id}/prizes/order`, { ids: [b] })).status).toBe(404);
    expect((await api('PUT', `/api/events/${ev.id}/prizes/order`, { ids: [b, b] })).status).toBe(404);

    const del = await api('DELETE', `/api/events/${ev.id}/prizes/${a}`);
    expect((del.json.prizes as { id: string }[]).map((p) => p.id)).toEqual([b]);
    expect((await api('DELETE', `/api/events/${ev.id}/prizes/${a}`)).json.code).toBe('prize_not_found');
    const actions = await admin<{ action: string }>("select action from audit_log where event_id = $1 and action like 'prize.%' order by id", [ev.id]);
    expect(actions.map((r) => r.action)).toEqual(['prize.create', 'prize.create', 'prize.update', 'prize.delete']);
  });

  it('內容不對的獎項存不進去', async () => {
    const ev = await makeEvent([]);
    const post = (body: Record<string, unknown>) => api('POST', `/api/events/${ev.id}/prizes`, { name: '獎', quantity: 2, perDraw: 1, animation: 'slot', ...body });
    for (const bad of [
      { name: '' }, { name: 'x'.repeat(61) }, { name: 'A123456789' }, { quantity: 0 }, { quantity: 5001 }, { quantity: 1.5 }, { quantity: '3' },
      { perDraw: 0 }, { perDraw: 3 }, { perDraw: 301, quantity: 400 }, { provider: 'x'.repeat(61) }, { value: -1 }, { value: 1.5 }, { value: 100_000_001 },
      { animation: 'wheel' }, { rules: { categories: ['boss'] } }, { rules: { hiredOnOrBefore: '2024-02-31x' } }, { rules: 'all' },
    ]) {
      const res = await post(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.json.code).toBe('bad_prize');
    }
    expect((await admin('select 1 from prizes where event_id = $1', [ev.id]))).toHaveLength(0);
    // 想在規則裡指定某個人：多的欄位被丟掉，存下來的只有那七項
    const ok = await post({ rules: { employeeNo: 'E0001', attendeeIds: [uuid()], winner: 'x' } });
    expect(ok.status).toBe(200);
    expect((await admin<{ rules: unknown }>('select rules from prizes where id = $1', [ok.json.id]))[0]!.rules).toEqual(DEFAULT_RULES);
    // 資料庫自己也擋：跳過 API 直接存奇怪的規則
    await expect(one(ctx, "select app.prize_save($1, null, '獎', 1, 1, null, null, 'slot', $2::jsonb, null)", [ev.id, JSON.stringify({ ...DEFAULT_RULES, pick: 'E0001' })])).rejects.toThrow('fafa:bad_prize');
    await expect(one(ctx, "select app.prize_save($1, null, '獎', 1, 1, null, null, 'slot', $2::jsonb, null)", [ev.id, JSON.stringify({ ...DEFAULT_RULES, tags: [1] })])).rejects.toThrow('fafa:bad_prize');
  });

  it('一場活動最多 100 個獎項；活動結束後不能改；別家公司看不到也改不了', async () => {
    const ev = await makeEvent([]);
    await admin(`insert into prizes (org_id, event_id, name, quantity, per_draw, rules) select $1, $2, '獎' || n, 1, 1, $3::jsonb from generate_series(1, 99) n`, [ctx.orgId, ev.id, JSON.stringify(DEFAULT_RULES)]);
    const last = await addPrize(ev.id);
    expect((await api('POST', `/api/events/${ev.id}/prizes`, { name: '多的', quantity: 1, perDraw: 1, animation: 'slot' })).json.code).toBe('too_many_prizes');

    const theirs = (method: string, path: string, body?: unknown) => call(method, path, { user: other.user, org: other.orgId, body });
    expect((await theirs('GET', `/api/events/${ev.id}/prizes`)).status).toBe(404);
    expect((await theirs('POST', `/api/events/${ev.id}/prizes`, { name: '偷加', quantity: 1, perDraw: 1, animation: 'slot' })).status).toBe(404);
    expect((await theirs('PUT', `/api/events/${ev.id}/prizes/${last}`, { name: '偷改', quantity: 1, perDraw: 1, animation: 'slot', version: 1 })).status).toBe(404);
    expect((await theirs('DELETE', `/api/events/${ev.id}/prizes/${last}`)).status).toBe(404);
    expect((await call('PUT', `/api/events/${ev.id}/prizes/${last}/image`, { user: other.user, org: other.orgId, raw: makePng(8, 8, () => [1, 2, 3]) })).status).toBe(404);
    expect(await admin('select 1 from prize_images where event_id = $1', [ev.id])).toHaveLength(0);
    // 用自己的活動編號配別人的獎項編號也不行
    const mine = await call('POST', '/api/events', { user: other.user, org: other.orgId, body: { name: '別家的活動', date: '2027-01-22' } });
    const mineId = (mine.json.event as { id: string }).id;
    expect((await theirs('PUT', `/api/events/${mineId}/prizes/${last}`, { name: '偷改', quantity: 1, perDraw: 1, animation: 'slot', version: 1 })).json.code).toBe('prize_not_found');
    expect((await theirs('DELETE', `/api/events/${mineId}/prizes/${last}`)).json.code).toBe('prize_not_found');
    expect((await admin<{ name: string }>('select name from prizes where id = $1', [last]))[0]!.name).toBe('頭獎');

    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    expect((await api('PUT', `/api/events/${ev.id}/prizes/${last}`, { name: '改', quantity: 1, perDraw: 1, animation: 'slot', version: 1 })).json.code).toBe('event_closed');
    expect((await api('DELETE', `/api/events/${ev.id}/prizes/${last}`)).json.code).toBe('event_closed');
  });

  it('獎項圖片：上傳後用公開網址讀得到；換圖後舊網址失效；不是圖片或太大會被擋下；刪除獎項後讀不到', async () => {
    const ev = await makeEvent([]);
    const prize = await addPrize(ev.id);
    const png = makePng(40, 30, () => [200, 30, 30]);
    const up = await call('PUT', `/api/events/${ev.id}/prizes/${prize}/image`, { user: owner, org: ctx.orgId, raw: png });
    expect(up.status, up.text).toBe(200);
    const url = (up.json.prizes as { image: string }[])[0]!.image;
    expect(url).toMatch(new RegExp(`^/api/look/${ev.id}/prize-${prize}-[0-9a-f]{16}$`));
    const got = await call('GET', url);
    expect(got.status).toBe(200);
    expect(got.headers.get('content-type')).toBe('image/png');
    expect(got.bytes).toEqual(png);

    const png2 = makePng(40, 30, () => [30, 30, 200]);
    const up2 = await call('PUT', `/api/events/${ev.id}/prizes/${prize}/image`, { user: owner, org: ctx.orgId, raw: png2 });
    const url2 = (up2.json.prizes as { image: string }[])[0]!.image;
    expect(url2).not.toBe(url);
    expect((await call('GET', url2)).bytes).toEqual(png2);
    expect((await call('GET', url)).status).toBe(404);
    // 別的活動編號配這個獎項的圖：讀不到
    const ev2 = await makeEvent([]);
    expect((await call('GET', url2.replace(ev.id, ev2.id))).status).toBe(404);

    const bad = await call('PUT', `/api/events/${ev.id}/prizes/${prize}/image`, { user: owner, org: ctx.orgId, raw: new TextEncoder().encode('<svg onload=alert(1)>') });
    expect(bad.status).toBe(400);
    expect((await call('PUT', `/api/events/${ev.id}/prizes/${prize}/image`, { user: owner, org: ctx.orgId, raw: new Uint8Array(160 * 1024) })).status).toBe(413);
    expect((await call('PUT', `/api/events/${ev.id}/prizes/${prize}/image`, { user: owner, org: ctx.orgId, raw: makePng(1100, 4, () => [0, 0, 0]) })).status).toBe(400);
    expect((await call('PUT', `/api/events/${ev.id}/prizes/${uuid()}/image`, { user: owner, org: ctx.orgId, raw: png })).json.code).toBe('prize_not_found');

    const del = await call('DELETE', `/api/events/${ev.id}/prizes/${prize}/image`, { user: owner, org: ctx.orgId });
    expect((del.json.prizes as { image: string | null }[])[0]!.image).toBeNull();
    expect(await admin('select 1 from prize_images where prize_id = $1', [prize])).toHaveLength(0);
    expect((await call('GET', url2)).status).toBe(404);

    // 再放一張圖，然後刪掉獎項：圖跟著消失
    const up3 = await call('PUT', `/api/events/${ev.id}/prizes/${prize}/image`, { user: owner, org: ctx.orgId, raw: png });
    const url3 = (up3.json.prizes as { image: string }[])[0]!.image;
    expect((await call('GET', url3)).status).toBe(200);
    expect((await api('DELETE', `/api/events/${ev.id}/prizes/${prize}`)).status).toBe(200);
    expect((await call('GET', url3)).status).toBe(404);
  });
});

describe('資格規則：不符合資格的人永遠不會被抽到（AC-DRW-03）', () => {
  it('隨機產生的名單與規則：資料庫算出的獎池和 packages/core 的規則完全一樣', async () => {
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(Math.random() * xs.length)]!;
    const some = <T>(xs: readonly T[], p: number): T[] => xs.filter(() => Math.random() < p);
    const DEPTS = ['業務部', '研發部', '財務部', null];
    const TAGS = ['資深', '主管', '新人', '外派'];
    const CATS = ['employee', 'family', 'vendor', 'guest'];
    const DATES = ['2015-03-01', '2020-01-05', '2020-01-06', '2024-12-31', null];
    const list: Person[] = Array.from({ length: 80 }, (_, i) => ({
      name: `隨機${i}`, employee_no: `R${i}`, department: pick(DEPTS), category: pick(CATS), lottery_eligible: Math.random() < 0.8,
      hire_date: pick(DATES), tags: some(TAGS, 0.3),
    }));
    const ev = await makeEvent(list, { checkIn: false });
    const here = new Set(ev.ids.filter(() => Math.random() < 0.6));
    await checkIn(ev.id, [...here]);
    // 取消其中幾位的報到：取消後不算在場
    const cancelled = [...here].slice(0, 5);
    await admin(`insert into checkin_events (id, org_id, event_id, attendee_id, kind, method, occurred_at)
                 select gen_random_uuid(), $1, $2, a, 'cancel', 'search', now() + interval '1 second' from unnest($3::uuid[]) a`, [ctx.orgId, ev.id, cancelled]);
    for (const id of cancelled) here.delete(id);
    // 先抽出幾位得獎者（一輪已揭曉、一輪還沒揭曉：都算已中獎）
    const first = await addPrize(ev.id, { name: '先抽', quantity: 8, perDraw: 4, rules: { requireEligible: false, requireCheckedIn: false } });
    const won = new Set(await round(ev.id, first));
    const pending = await start(ev.id, first);
    for (const w of await winnersOf(viewOf(pending).id)) won.add(w.attendee_id);
    expect(won.size).toBe(8);

    const candidates: (DrawCandidate & { id: string })[] = list.map((p, i) => ({
      id: ev.ids[i]!, lotteryEligible: p.lottery_eligible!, category: p.category!, department: p.department ?? null, tags: p.tags!,
      hireDate: p.hire_date ?? null, checkedIn: here.has(ev.ids[i]!), alreadyWon: won.has(ev.ids[i]!),
    }));
    for (let i = 0; i < 60; i++) {
      const rules: PrizeRules = {
        requireEligible: Math.random() < 0.5, requireCheckedIn: Math.random() < 0.5, excludeWinners: Math.random() < 0.5,
        categories: some(CATS, 0.4), departments: some(['業務部', '研發部', '財務部', '不存在的部門'], 0.3), tags: some(TAGS, 0.3),
        hiredOnOrBefore: Math.random() < 0.5 ? pick(['2020-01-05', '2019-12-31', '2030-01-01']) : null,
      };
      const [row] = await admin<{ v: string[] }>('select coalesce(array_agg(x), \'{}\') as v from app.prize_pool($1, $2::jsonb, null) x', [ev.id, JSON.stringify(rules)]);
      const expected = candidates.filter((c) => isEligible(c, rules)).map((c) => c.id);
      expect([...row!.v].sort(), JSON.stringify(rules)).toEqual(expected.sort());
    }
  }, 120_000);

  it('實際抽 40 輪：抽出的每一位在當下都符合資格；設定要已報到時，沒報到的人不會中', async () => {
    const list: Person[] = [
      ...people(10),
      ...people(10, '眷屬').map((p) => ({ ...p, employee_no: null, category: 'family' })),
      ...people(5, '不抽').map((p) => ({ ...p, employee_no: null, lottery_eligible: false })),
    ];
    const ev = await makeEvent(list, { checkIn: false });
    const here = [...ev.ids.slice(0, 6), ...ev.ids.slice(10, 14), ...ev.ids.slice(20, 25)];
    await checkIn(ev.id, here);
    const allowed = new Set([...ev.ids.slice(0, 6)]); // 員工、已報到、有抽獎資格
    const prize = await addPrize(ev.id, { name: '員工獎', quantity: 40, perDraw: 1, rules: { categories: ['employee'], excludeWinners: false } });
    for (let i = 0; i < 40; i++) {
      const [w] = await round(ev.id, prize);
      expect(allowed.has(w!), `第 ${i + 1} 輪抽到不符合資格的人`).toBe(true);
    }
    const draws = await admin<{ pool_size: number; pool_hash: string }>('select pool_size, pool_hash from draws where prize_id = $1', [prize]);
    expect(draws.every((d) => d.pool_size === 6)).toBe(true);
    // 獎池指紋可以用當時的名單重算
    expect(new Set(draws.map((d) => d.pool_hash))).toEqual(new Set([await poolFingerprint([...allowed])]));
  }, 120_000);
});

describe('開始與揭曉：結果先定、揭曉前拿不到（AC-DRW-02）', () => {
  it('按下開始的當下得獎者已寫入資料庫；回應與送給舞台的內容都不含得獎者；揭曉才交出來', async () => {
    const ev = await makeEvent(people(100));
    const prize = await addPrize(ev.id, { name: '頭獎', quantity: 3, perDraw: 3, provider: '董事長', value: 50000 });
    const sel = await live(ev.id, 'select', { prize });
    expect(sel.status, sel.text).toBe(200);
    expect(sel.json.view).toMatchObject({ phase: 'ready', count: 3, eligible: 100, prize: { id: prize, name: '頭獎', quantity: 3, left: 3, animation: 'slot', image: null } });

    const before = staged.length;
    const s = await start(ev.id, prize);
    expect(s.status, s.text).toBe(200);
    expect(s.json).toMatchObject({ pool: 100, repeat: false, revealed: false, stage: true });
    const v = viewOf(s);
    expect(v).toMatchObject({ phase: 'spinning', count: 3, round: 1, prize: { left: 0 }, sample: [] });

    // 資料庫：這時已經有 3 位得獎者，還沒有揭曉紀錄
    const stored = await winnersOf(v.id);
    expect(stored).toHaveLength(3);
    expect(await admin('select 1 from draw_actions where draw_id = $1', [v.id])).toHaveLength(0);
    const [draw] = await admin<{ count: number; pool_size: number; pool_hash: string; rng: string; rules: unknown; control_epoch: number; actor_user_id: string; source: string }>(
      'select count, pool_size, pool_hash, rng, rules, control_epoch, actor_user_id, source from draws where id = $1', [v.id]);
    expect(draw).toMatchObject({ count: 3, pool_size: 100, rng: 'pgcrypto.gen_random_bytes', control_epoch: 0, actor_user_id: owner.id, source: 'online',
      rules: { prize: { name: '頭獎', quantity: 3, perDraw: 3, kind: 'normal', provider: '董事長', value: 50000 }, rules: DEFAULT_RULES } });
    expect(draw!.pool_hash).toBe(await poolFingerprint(ev.ids));

    // 揭曉前：回應、送給舞台的內容裡沒有得獎者的編號、員工編號；姓名只可能出現在「動畫用的名字」裡
    // 先送出的是選獎項的預備畫面，接著才是開始
    const sent = staged.slice(before).filter((x) => (x.view as View | null)?.phase !== 'ready');
    expect(sent).toHaveLength(1);
    const view = sent[0]!.view as View;
    expect(view.phase).toBe('spinning');
    expect(view.sample).toHaveLength(60);
    const poolNames = new Set(people(100).map((p) => p.name));
    expect(view.sample!.every((n) => poolNames.has(n))).toBe(true);
    const leak = JSON.stringify([s.json, { ...view, sample: [] }]);
    for (const w of stored) {
      expect(leak).not.toContain(w.attendee_id);
      expect(leak).not.toContain(w.employee_no!);
      expect(leak).not.toContain(w.name);
    }
    expect(leak).not.toContain('winners');
    // 這時去問面板、後台的獎項清單，也拿不到得獎者；符合人數不顯示（人數的變化會讓人猜出誰中了）
    const board = await live(ev.id, 'board');
    const list = await api('GET', `/api/events/${ev.id}/prizes`);
    expect(board.json).toMatchObject({ pending: v.id, epoch: 0 });
    expect(list.json).toMatchObject({ pending: true, prizes: [{ drawn: 3, eligible: null }] });
    // 設定獎項時邊點邊看的人數也一樣不給：不然一個條件一個條件試，就推得出是誰
    const probe = await api('POST', `/api/events/${ev.id}/prizes/eligible`, { rules: { categories: ['employee'] } });
    expect(probe.json).toEqual({ pending: true, eligible: null });
    for (const w of stored) {
      expect(board.text + list.text).not.toContain(w.attendee_id);
      expect(board.text + list.text).not.toContain(w.name);
    }

    const r = await reveal(ev.id, v.id);
    expect(r.status, r.text).toBe(200);
    expect(viewOf(r)).toMatchObject({ phase: 'revealed', id: v.id, count: 3, round: 1 });
    expect(viewOf(r).winners!.map(({ n, d }) => ({ n, d }))).toEqual(stored.map((w) => ({ n: w.name, d: w.department })));
    expect((staged.at(-1)!.view as View).winners).toEqual(viewOf(r).winners);
    // 得獎者的快照
    for (const w of stored) {
      const i = ev.ids.indexOf(w.attendee_id);
      expect(w).toMatchObject({ name: people(100)[i]!.name, employee_no: people(100)[i]!.employee_no, department: people(100)[i]!.department });
    }
    const audit = await admin<{ action: string; detail: Record<string, unknown> }>("select action, detail from audit_log where event_id = $1 and action like 'draw.%' order by id", [ev.id]);
    expect(audit.map((a) => a.action)).toEqual(['draw.start', 'draw.reveal']);
    expect(audit[0]!.detail).toEqual({ draw: v.id, prize, round: 1, count: 3, pool: 100 });
    // 操作紀錄不含姓名
    for (const w of stored) expect(JSON.stringify(audit)).not.toContain(w.name);
  });

  it('早揭曉、晚揭曉結果都一樣：開始之後名單與報到怎麼變，揭曉出來的都是開始當下寫入的那幾位', async () => {
    const ev = await makeEvent(people(30));
    const prize = await addPrize(ev.id, { quantity: 10, perDraw: 5 });
    const s = await start(ev.id, prize);
    const stored = await winnersOf(viewOf(s).id);
    // 開始之後：有人被取消抽獎資格、有人改名、又有新的人報到
    await admin("update attendees set lottery_eligible = false, name = name || '（改）' where id = any($1::uuid[])", [stored.map((w) => w.attendee_id)]);
    await admin(`select app.attendee_insert($1, $2, '{"name":"晚到的人"}'::jsonb, 'manual', $3, null)`, [ctx.orgId, ev.id, owner.id]);
    const r1 = await reveal(ev.id, viewOf(s).id);
    expect(viewOf(r1).winners!.map(({ n, d }) => ({ n, d }))).toEqual(stored.map((w) => ({ n: w.name, d: w.department })));
    // 再揭曉一次（控台重送）：同樣的內容，只有一筆揭曉紀錄
    const r2 = await reveal(ev.id, viewOf(s).id);
    expect(r2.status).toBe(200);
    expect(viewOf(r2).winners).toEqual(viewOf(r1).winners);
    expect(await admin('select 1 from draw_actions where draw_id = $1', [viewOf(s).id])).toHaveLength(1);
    expect(await winnersOf(viewOf(s).id)).toEqual(stored);
  });

  it('同一次按鍵重送（同一個編號）不會再抽一次；舞台沒收到時控台看得出來，重送就補上', async () => {
    const ev = await makeEvent(people(20));
    const prize = await addPrize(ev.id, { quantity: 6, perDraw: 2 });
    const request = uuid();
    stage.fails = true;
    const first = await start(ev.id, prize, { request });
    stage.fails = false;
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ stage: false, repeat: false });
    const before = staged.length;
    const again = await start(ev.id, prize, { request });
    expect(again.json).toMatchObject({ stage: true, repeat: true, revealed: false });
    expect(viewOf(again).id).toBe(viewOf(first).id);
    expect(staged.slice(before).map((x) => (x.view as View).id)).toEqual([viewOf(first).id]);
    expect(await admin('select 1 from draws where event_id = $1', [ev.id])).toHaveLength(1);
    expect(await winnersOf(viewOf(first).id)).toHaveLength(2);

    await reveal(ev.id, viewOf(first).id);
    // 揭曉之後又收到同一個編號的開始：不會把舞台退回轉動中，也不會再抽
    const late = await start(ev.id, prize, { request, version: 1, count: 2 });
    expect(late.json).toMatchObject({ repeat: true, revealed: true });
    expect((staged.at(-1)!.view as View).phase).toBe('revealed');
    expect(await admin('select 1 from draws where event_id = $1', [ev.id])).toHaveLength(1);
  });

  it('上一輪還沒揭曉：不能開始下一輪、不能選別的獎項；揭曉之後才行', async () => {
    const ev = await makeEvent(people(20));
    const a = await addPrize(ev.id, { name: '甲', quantity: 2, perDraw: 1 });
    const b = await addPrize(ev.id, { name: '乙', quantity: 2, perDraw: 1 });
    const s = await start(ev.id, a);
    expect((await start(ev.id, a)).json.code).toBe('draw_pending');
    expect((await start(ev.id, b)).json.code).toBe('draw_pending');
    expect((await live(ev.id, 'select', { prize: b })).json.code).toBe('draw_pending');
    // 轉動中不能把抽獎畫面收起來
    expect((await live(ev.id, 'select', { prize: null })).json.code).toBe('draw_pending');
    expect(await admin('select 1 from draws where event_id = $1', [ev.id])).toHaveLength(1);
    await reveal(ev.id, viewOf(s).id);
    const cleared = await live(ev.id, 'select', { prize: null });
    expect(cleared.json).toMatchObject({ view: null, stage: true, base: viewOf(s).seq });
    expect(staged.at(-1)).toEqual({ eventId: ev.id, view: null, base: viewOf(s).seq });
    expect((await live(ev.id, 'select', { prize: b })).status).toBe(200);
    expect((await start(ev.id, b)).status).toBe(200);
  });

  it('主控權的世代編號對不上：開始與揭曉都被退回，什麼都沒寫入', async () => {
    const ev = await makeEvent(people(10));
    const prize = await addPrize(ev.id);
    expect((await start(ev.id, prize, { epoch: 1 })).json.code).toBe('control_lost');
    expect(await admin('select 1 from draws where event_id = $1', [ev.id])).toHaveLength(0);
    const s = await start(ev.id, prize);
    // 開始之後主控權被接手（世代編號加一）：舊的控台不能揭曉，新的可以
    await admin('update events set control_epoch = control_epoch + 1 where id = $1', [ev.id]);
    expect((await reveal(ev.id, viewOf(s).id)).json.code).toBe('control_lost');
    expect(await admin('select 1 from draw_actions where draw_id = $1', [viewOf(s).id])).toHaveLength(0);
    expect((await live(ev.id, 'board')).json.epoch).toBe(1);
    expect((await live(ev.id, 'reveal', { draw: viewOf(s).id, epoch: 1 })).status).toBe(200);
    expect((await start(ev.id, prize)).json.code).toBe('control_lost');
  });

  it('還沒開放報到、活動已結束都不能抽；找不到的獎項、別場活動的抽獎也不行', async () => {
    const draft = await makeEvent(people(5), { open: false });
    const p1 = await addPrize(draft.id, { rules: { requireCheckedIn: false } });
    expect((await start(draft.id, p1)).json.code).toBe('draw_not_open');
    const ev = await makeEvent(people(5));
    const p2 = await addPrize(ev.id);
    expect((await start(ev.id, uuid())).json.code).toBe('prize_not_found');
    expect((await start(ev.id, p1)).json.code).toBe('prize_not_found');
    expect((await start(ev.id, 'abc')).status).toBe(404);
    expect((await live(ev.id, 'start', { prize: p2, epoch: 0 })).status).toBe(400);
    expect((await live(ev.id, 'start', { prize: p2, request: uuid() })).status).toBe(400);
    const s = await start(ev.id, p2);
    const other2 = await makeEvent(people(5));
    expect((await reveal(other2.id, viewOf(s).id)).json.code).toBe('draw_not_found');
    expect((await reveal(ev.id, uuid())).json.code).toBe('draw_not_found');
    await reveal(ev.id, viewOf(s).id);
    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    const p3 = (await admin<{ id: string }>('insert into prizes (org_id, event_id, name, quantity, per_draw, rules) values ($1, $2, $3, 1, 1, $4::jsonb) returning id', [ctx.orgId, ev.id, '結束後', JSON.stringify(DEFAULT_RULES)]))[0]!.id;
    expect((await start(ev.id, p3)).json.code).toBe('event_closed');
    expect(await admin('select 1 from draws where event_id = any($1::uuid[])', [[draft.id, ev.id, other2.id]])).toHaveLength(1);
  });

  it('只有這場活動的控台能操作：舞台的憑證、參加者的憑證、別家公司的人、被移除的成員、沒帶憑證都不行', async () => {
    const ev = await makeEvent(people(5));
    const prize = await addPrize(ev.id);
    const x = Math.floor(Date.now() / 1000) + 600;
    const member = await createUser('draw-member');
    await admin("insert into org_members (org_id, user_id, role) values ($1, $2, 'member')", [ctx.orgId, member.id]);
    const held = await token(ev.id, 'console', member.id);
    expect((await live(ev.id, 'board', {}, held)).status).toBe(200);
    await admin('delete from org_members where org_id = $1 and user_id = $2', [ctx.orgId, member.id]);
    const ev2 = await makeEvent(people(5));
    const tokens: [string, string, number][] = [
      ['舞台', await token(ev.id, 'stage'), 403],
      ['參加者', await signRoomToken(SECRET, { e: ev.id, r: 'attendee', a: ev.ids[0]!, s: 0, x }), 401],
      ['別家公司的人', await token(ev.id, 'console', other.user.id), 401],
      ['被移除的成員', held, 401],
      ['別場活動的憑證', await token(ev2.id), 401],
      ['沒有使用者的憑證', await signRoomToken(SECRET, { e: ev.id, r: 'console', x } as Parameters<typeof signRoomToken>[1]), 401],
      ['亂寫的', 'x'.repeat(40), 401],
    ];
    for (const [who, tk, status] of tokens) {
      for (const [path, body] of [['board', {}], ['select', { prize }], ['select', { prize: null }], ['start', { prize, epoch: 0, request: uuid(), version: 1, count: 1 }], ['reveal', { draw: uuid(), epoch: 0 }]] as const) {
        expect((await live(ev.id, path, body, tk)).status, `${who} ${path}`).toBe(status);
      }
    }
    expect((await call('POST', `/api/live/${ev.id}/draw/start`, { body: { prize, epoch: 0, request: uuid(), version: 1, count: 1 } })).status).toBe(401);
    expect(await admin('select 1 from draws where event_id = $1', [ev.id])).toHaveLength(0);
    // 登入的後台帳號（不是控台憑證）也不能從這裡開始抽獎
    expect((await call('POST', `/api/live/${ev.id}/draw/start`, { user: owner, org: ctx.orgId, body: { prize, epoch: 0, request: uuid(), version: 1, count: 1 } })).status).toBe(401);
  });

  it('動畫用的名字和結果無關：得獎者在那串名字裡的位置是均勻的；獎池比 60 人少時整個獎池都在裡面', async () => {
    const ev = await makeEvent(people(4));
    const prize = await addPrize(ev.id, { quantity: 5000, perDraw: 1, rules: { excludeWinners: false } });
    const names = people(4).map((p) => p.name).sort();
    const at = [0, 0, 0, 0];
    for (let i = 0; i < 240; i++) {
      const s = await one<{ v: { draw: string; sample: string[] } }>({}, 'select app.draw_start($1, $2, $3, 0, $4, 1, 1, false) as v', [ev.id, owner.id, prize, uuid()]);
      expect([...s.v.sample].sort()).toEqual(names);
      const r = await one<{ v: { winners: { n: string }[] } }>({}, 'select app.draw_reveal($1, $2, $3, 0) as v', [ev.id, owner.id, s.v.draw]);
      at[s.v.sample.indexOf(r.v.winners[0]!.n)]! += 1;
    }
    // 自由度 3、p = 0.000001 的臨界值約 30.7
    expect(at.reduce((chi, n) => chi + (n - 60) ** 2 / 60, 0)).toBeLessThanOrEqual(30.7);
  }, 120_000);
});

describe('批次與多輪（AC-DRW-04）', () => {
  it('分多輪抽到數量用完：每輪顯示剩餘數量，最後一輪只抽剩下的，抽完就不能再抽；得獎者不重複', async () => {
    const ev = await makeEvent(people(30));
    const prize = await addPrize(ev.id, { name: '普獎', quantity: 5, perDraw: 2 });
    const all: string[] = [];
    for (const [roundNo, count, left] of [[1, 2, 3], [2, 2, 1], [3, 1, 0]] as const) {
      const sel = await live(ev.id, 'select', { prize });
      expect(sel.json.view).toMatchObject({ count, prize: { left: left + count } });
      const s = await start(ev.id, prize);
      expect(viewOf(s)).toMatchObject({ round: roundNo, count, prize: { left } });
      await reveal(ev.id, viewOf(s).id);
      all.push(...(await winnersOf(viewOf(s).id)).map((w) => w.attendee_id));
    }
    expect(new Set(all).size).toBe(5);
    expect((await start(ev.id, prize)).json.code).toBe('prize_exhausted');
    const board = await live(ev.id, 'board');
    expect(board.json.prizes).toMatchObject([{ id: prize, quantity: 5, left: 0, rounds: 3, next: 0 }]);
    // 已經抽出 5 位：數量不能改成比 5 少；加大之後可以再抽
    expect((await api('PUT', `/api/events/${ev.id}/prizes/${prize}`, { name: '普獎', quantity: 4, perDraw: 2, animation: 'slot', version: await versionOf(ev.id, prize) })).json.code).toBe('prize_quantity_low');
    expect((await api('DELETE', `/api/events/${ev.id}/prizes/${prize}`)).json.code).toBe('prize_in_use');
    expect((await api('PUT', `/api/events/${ev.id}/prizes/${prize}`, { name: '普獎', quantity: 6, perDraw: 2, animation: 'slot', version: await versionOf(ev.id, prize) })).status).toBe(200);
    const more = await round(ev.id, prize);
    expect(more).toHaveLength(1);
    expect(all).not.toContain(more[0]);
  });

  it('抽過的獎項鎖住（AC-ONE-09）：名稱、提供者、資格、圖片改不了，數量只能加；清冊欄位和演出節奏還能改；沒抽過的不受影響', async () => {
    const ev = await makeEvent(people(10));
    const prize = await addPrize(ev.id, { name: '普獎', quantity: 5, perDraw: 1, provider: '董事長' });
    const other = await addPrize(ev.id, { name: '二獎', quantity: 1, perDraw: 1 });
    const save = async (id: string, body: object) => api('PUT', `/api/events/${ev.id}/prizes/${id}`, { name: '普獎', quantity: 5, perDraw: 1, provider: '董事長', animation: 'slot', version: await versionOf(ev.id, id), ...body });
    const image = (id: string, side: number) => call('PUT', `/api/events/${ev.id}/prizes/${id}/image`, { user: owner, org: ctx.orgId, raw: makePng(side, side, () => [1, 2, 3]) });
    expect((await image(prize, 8)).status).toBe(200);
    expect((await save(prize, { quantity: 4 })).status).toBe(200);
    expect((await save(prize, {})).status).toBe(200);
    await round(ev.id, prize);
    for (const body of [{ name: '頭獎' }, { provider: '總經理' }, { provider: null }, { rules: { requireCheckedIn: false } }, { rules: { departments: ['業務部'] } }, { quantity: 4 }]) {
      const r = await save(prize, body);
      expect([r.status, r.json.code], JSON.stringify(body)).toEqual([409, 'prize_locked']);
    }
    expect((await image(prize, 9)).json.code).toBe('prize_locked');
    expect((await call('DELETE', `/api/events/${ev.id}/prizes/${prize}/image`, { user: owner, org: ctx.orgId })).json.code).toBe('prize_locked');
    const ok = await save(prize, { quantity: 7, perDraw: 2, animation: 'cards', value: 3000, type: 'goods', basis: 'invoice' });
    expect(ok.status, ok.text).toBe(200);
    expect((ok.json.prizes as { id: string }[]).find((p) => p.id === prize)).toMatchObject({ name: '普獎', quantity: 7, perDraw: 2, value: 3000, type: 'goods', basis: 'invoice' });
    expect((await save(other, { name: '二獎改', provider: null, rules: { requireCheckedIn: false } })).status).toBe(200);
  });

  it('不同獎項之間預設不重複中獎；符合資格的人比名額少時只抽出那幾位；沒有人可以抽時擋下', async () => {
    const ev = await makeEvent(people(6));
    const a = await addPrize(ev.id, { name: '甲', quantity: 4, perDraw: 4 });
    const b = await addPrize(ev.id, { name: '乙', quantity: 4, perDraw: 4 });
    const first = await round(ev.id, a);
    const sel = await live(ev.id, 'select', { prize: b });
    expect(sel.json.view).toMatchObject({ count: 2, eligible: 2 });
    const s = await start(ev.id, b);
    expect(viewOf(s)).toMatchObject({ count: 2, prize: { left: 2 } });
    await reveal(ev.id, viewOf(s).id);
    const second = (await winnersOf(viewOf(s).id)).map((w) => w.attendee_id);
    expect(new Set([...first, ...second]).size).toBe(6);
    expect((await start(ev.id, b)).json.code).toBe('pool_empty');
    expect(await admin('select 1 from draws where prize_id = $1', [b])).toHaveLength(1);
  });

  it('一次抽 120 位：全部寫入、順位連續、沒有重複', async () => {
    const ev = await makeEvent(people(300));
    const prize = await addPrize(ev.id, { name: '參加獎', quantity: 120, perDraw: 120 });
    const s = await start(ev.id, prize);
    const r = await reveal(ev.id, viewOf(s).id);
    expect(viewOf(r).winners).toHaveLength(120);
    const stored = await winnersOf(viewOf(s).id);
    expect(stored.map((w) => w.position)).toEqual(Array.from({ length: 120 }, (_, i) => i + 1));
    expect(new Set(stored.map((w) => w.attendee_id)).size).toBe(120);
  });
});

describe('並行安全（AC-DRW-11）', () => {
  it('20 個抽獎請求同時送出：只有一個成立，沒有重複的得獎者，也不會超過獎項數量', async () => {
    const ev = await makeEvent(people(40));
    const prize = await addPrize(ev.id, { name: '搶著抽', quantity: 10, perDraw: 4 });
    const tk = await token(ev.id);
    let rounds = 0;
    for (;;) {
      const results = await Promise.all(Array.from({ length: 20 }, () => start(ev.id, prize, {}, tk)));
      const ok = results.filter((r) => r.status === 200);
      const codes = new Set(results.filter((r) => r.status !== 200).map((r) => r.json.code));
      if (ok.length === 0) {
        expect([...codes]).toEqual(['prize_exhausted']);
        break;
      }
      expect(ok).toHaveLength(1);
      expect([...codes]).toEqual(['draw_pending']);
      // 20 個同時揭曉同一輪：只寫一筆揭曉紀錄，每個人拿到的名單都一樣
      const reveals = await Promise.all(Array.from({ length: 20 }, () => live(ev.id, 'reveal', { draw: viewOf(ok[0]!).id, epoch: 0 }, tk)));
      expect(reveals.every((r) => r.status === 200)).toBe(true);
      expect(new Set(reveals.map((r) => JSON.stringify(viewOf(r).winners))).size).toBe(1);
      rounds += 1;
      expect(rounds).toBeLessThanOrEqual(3);
    }
    expect(rounds).toBe(3);
    const winners = await admin<{ attendee_id: string }>('select attendee_id from winners where prize_id = $1', [prize]);
    expect(winners).toHaveLength(10);
    expect(new Set(winners.map((w) => w.attendee_id)).size).toBe(10);
    const draws = await admin<{ round: number; count: number; n: string }>(
      'select d.round, d.count, (select count(*) from draw_actions x where x.draw_id = d.id) as n from draws d where d.prize_id = $1 order by d.round', [prize]);
    expect(draws.map((d) => [d.round, d.count, Number(d.n)])).toEqual([[1, 4, 1], [2, 4, 1], [3, 2, 1]]);
  }, 120_000);

  it('20 個請求同時抽兩個不同的獎項、同時有人改獎項數量：一樣只有一個成立，不會互相卡死', async () => {
    const ev = await makeEvent(people(40));
    const a = await addPrize(ev.id, { name: '甲', quantity: 3, perDraw: 3 });
    const b = await addPrize(ev.id, { name: '乙', quantity: 3, perDraw: 3 });
    const tk = await token(ev.id);
    const [starts, edits] = await Promise.all([
      Promise.all(Array.from({ length: 20 }, (_, i) => live(ev.id, 'start', { prize: i % 2 ? a : b, epoch: 0, request: uuid(), version: 1, count: 3 }, tk))),
      Promise.all(Array.from({ length: 5 }, (_, i) => api('PUT', `/api/events/${ev.id}/prizes/${a}`, { name: '甲', quantity: 3 + i, perDraw: 3, animation: 'slot', version: 1 }))),
    ]);
    // 乙沒有人改：一定有一個開始成立。其他的不是「上一輪還沒揭曉」，就是「甲的設定剛被改過、要重新確認」
    expect(starts.filter((r) => r.status === 200)).toHaveLength(1);
    for (const r of starts.filter((x) => x.status !== 200)) expect(['draw_pending', 'draw_changed'], r.text).toContain(r.json.code);
    // 五個人拿著同一版去改：最多一個成功，其他的被擋下（別人先改了，或甲正好在抽）
    expect(edits.filter((r) => r.status === 200).length).toBeLessThanOrEqual(1);
    for (const r of edits.filter((x) => x.status !== 200)) expect(['prize_changed', 'draw_pending'], r.text).toContain(r.json.code);
    expect(await admin('select 1 from winners where event_id = $1', [ev.id])).toHaveLength(3);
  }, 120_000);
});

describe('紀錄只增不改、沒有後門（AC-DRW-07）', () => {
  it('抽獎、揭曉、得獎者寫入後不能改也不能刪（連資料庫管理者直接下指令也不行）；整場活動刪除時跟著刪', async () => {
    const ev = await makeEvent(people(10));
    const prize = await addPrize(ev.id, { quantity: 2, perDraw: 2 });
    const s = await start(ev.id, prize);
    await reveal(ev.id, viewOf(s).id);
    const id = viewOf(s).id;
    for (const sql of [
      "update draws set count = 1 where id = $1", "update draws set pool_hash = repeat('0', 64) where id = $1", 'delete from draws where id = $1',
      "update draw_actions set action = 'cancel' where draw_id = $1", 'delete from draw_actions where draw_id = $1',
      'update winners set attendee_id = gen_random_uuid() where draw_id = $1', "update winners set name = '換人' where draw_id = $1",
      'update winners set position = position + 10 where draw_id = $1', 'delete from winners where draw_id = $1',
    ]) {
      await expect(admin(sql, [id]), sql).rejects.toThrow('fafa:append_only');
    }
    // 保存期限到了清掉姓名等快照：這是唯一允許的修改
    await admin('update winners set name = null, employee_no = null, department = null where draw_id = $1', [id]);
    expect((await winnersOf(id)).every((w) => w.name === null && w.attendee_id)).toBe(true);
    await admin('delete from events where id = $1', [ev.id]);
    expect(await admin('select 1 from draws where id = $1 union all select 1 from winners where draw_id = $1 union all select 1 from draw_actions where draw_id = $1', [id])).toHaveLength(0);
  });

  it('應用程式的資料庫角色讀不到得獎者與獎池、不能自己呼叫抽選函式；抽獎的函式沒有任何能指定人的參數', async () => {
    const ev = await makeEvent(people(5));
    const prize = await addPrize(ev.id);
    await start(ev.id, prize);
    for (const sql of [
      'select * from winners', 'select * from draws', 'select * from draw_actions', 'select * from prizes',
      `select app.prize_pool('${ev.id}', '${JSON.stringify(DEFAULT_RULES)}'::jsonb, null)`, `select * from app.valid_winners('${ev.id}')`,
      `select app.pick_random(array['${ev.ids[0]}']::uuid[], 1)`, `select app.pick_from_stream(array['${ev.ids[0]}']::uuid[], 1, '\\x00'::bytea)`, `select app.pending_draw('${ev.id}')`,
      `insert into winners (draw_id, org_id, event_id, prize_id, attendee_id, position) values (gen_random_uuid(), '${ctx.orgId}', '${ev.id}', '${prize}', '${ev.ids[0]}', 1)`,
    ]) {
      await expect(one(ctx, sql), sql).rejects.toThrow(/permission denied|row-level security/);
    }
    const fns = await admin<{ name: string; args: string }>(
      `select p.proname as name, pg_get_function_arguments(p.oid) as args from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'app' and p.proname in ('draw_start', 'draw_reveal', 'live_draw_select', 'live_draw_board')`);
    expect(fns.map((f) => f.name).sort()).toEqual(['draw_reveal', 'draw_start', 'live_draw_board', 'live_draw_select']);
    expect(fns.find((f) => f.name === 'draw_start')!.args).toBe('p_event uuid, p_user uuid, p_prize uuid, p_epoch integer, p_request uuid, p_version integer, p_expect integer, p_redraw boolean');
    for (const f of fns) expect(f.args).not.toMatch(/attendee|winner|employee|name|uuid\[\]|json/);
    // API：多送的欄位（想指定某個人）沒有任何作用
    const ev2 = await makeEvent(people(50));
    const p2 = await addPrize(ev2.id, { quantity: 50, perDraw: 1, rules: { excludeWinners: false } });
    let hits = 0;
    for (let i = 0; i < 30; i++) {
      const s = await start(ev2.id, p2, { winner: ev2.ids[0], attendee: ev2.ids[0], attendees: [ev2.ids[0]], employeeNo: 'E0001', winners: [ev2.ids[0]] });
      await reveal(ev2.id, viewOf(s).id);
      if ((await winnersOf(viewOf(s).id))[0]!.attendee_id === ev2.ids[0]) hits += 1;
    }
    // 50 人裡抽 30 次，同一個人被抽中 6 次以上的機率不到一億分之一
    expect(hits).toBeLessThan(6);
  }, 120_000);
});

describe('審查後補上的保護（T08 交叉審查）', () => {
  it('用同一串亂數，資料庫和 packages/core 抽出的整份名單（含順位）完全一樣', async () => {
    // 可重現的位元組串（測試用的線性同餘，不是正式的亂數來源）
    const stream = (seed: number, length: number) => {
      const out = new Uint8Array(length);
      let x = seed >>> 0;
      for (let i = 0; i < length; i++) { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; out[i] = x >>> 24; }
      return out;
    };
    for (const [n, k, seed] of [[1, 1, 1], [2, 1, 2], [7, 7, 3], [100, 10, 4], [256, 50, 5], [257, 120, 6], [300, 300, 7], [1000, 3, 8], [3000, 120, 9]] as const) {
      const ids = Array.from({ length: n }, uuid);
      const bytes = stream(seed, k * 12 + 64);
      let at = 0;
      const mine = pickFromPool(ids, k, (len) => { const b = bytes.slice(at, at + len); at += len; return b; });
      // 資料庫那邊故意倒著給：兩邊都是先排序再抽
      const [row] = await admin<{ v: string[] }>(
        'select app.pick_from_stream((select array_agg(x order by x) from unnest($1::uuid[]) x), $2, $3::bytea) as v',
        [[...ids].reverse(), k, Buffer.from(bytes)]);
      expect(row!.v, `n=${n} k=${k}`).toEqual(mine);
    }
    // 位元組不夠用：回 null，不會抽出不完整的結果
    const [short] = await admin<{ v: string[] | null }>("select app.pick_from_stream($1::uuid[], 3, '\\x01'::bytea) as v", [Array.from({ length: 5 }, uuid)]);
    expect(short!.v).toBeNull();
  });

  it('名單重新匯入後（同一個人拿到新的編號）：中過獎的人用員工編號認得出來，不會再中一次', async () => {
    // 已報到的人刪不掉（報到紀錄連著），所以這只會發生在不要求報到的獎項
    const ev = await makeEvent(people(3), { checkIn: false });
    const a = await addPrize(ev.id, { name: '甲', quantity: 1, perDraw: 1, rules: { requireCheckedIn: false } });
    const b = await addPrize(ev.id, { name: '乙', quantity: 3, perDraw: 3, rules: { requireCheckedIn: false } });
    const [wonId] = await round(ev.id, a);
    const [won] = await admin<{ employee_no: string }>('select employee_no from attendees where id = $1', [wonId]);
    // 重新匯入：同樣三個人、同樣的員工編號（大小寫與空白不同），全部是新的編號
    await admin('delete from attendees where event_id = $1', [ev.id]);
    const again = people(3).map((p) => ({ ...p, employee_no: ` ${p.employee_no!.toLowerCase()} ` }));
    const rows = await admin<{ id: string }>(
      `select app.attendee_insert($1, $2, r, 'manual', $3, null) as id from jsonb_array_elements($4::jsonb) with ordinality as x(r, n) order by n`,
      [ctx.orgId, ev.id, owner.id, JSON.stringify(again)]);
    expect(rows.map((r) => r.id)).not.toContain(wonId);
    const board = await live(ev.id, 'select', { prize: b });
    expect((board.json.view as { eligible: number; count: number })).toMatchObject({ eligible: 2, count: 2 });
    const second = await round(ev.id, b);
    expect(second).toHaveLength(2);
    const nos = await admin<{ employee_no: string }>('select employee_no from attendees where id = any($1::uuid[])', [second]);
    expect(nos.map((x) => x.employee_no.trim().toLowerCase())).not.toContain(won!.employee_no.toLowerCase());
  });

  it('還沒揭曉時獎項不能改名、換圖；揭曉之後也鎖住；就算設定真的變了，那一輪顯示的還是開始當下的名稱', async () => {
    const ev = await makeEvent(people(10));
    const prize = await addPrize(ev.id, { name: '原本的名稱', quantity: 4, perDraw: 2 });
    const png = makePng(20, 20, () => [9, 9, 9]);
    const up = await call('PUT', `/api/events/${ev.id}/prizes/${prize}/image`, { user: owner, org: ctx.orgId, raw: png });
    const image = (up.json.prizes as { image: string }[])[0]!.image;
    const s = await start(ev.id, prize);
    expect(viewOf(s).prize).toMatchObject({ name: '原本的名稱', image });
    const version = await versionOf(ev.id, prize);
    const rename = { name: '偷換的名稱', quantity: 4, perDraw: 2, animation: 'slot', version };
    expect((await api('PUT', `/api/events/${ev.id}/prizes/${prize}`, rename)).json.code).toBe('draw_pending');
    expect((await call('PUT', `/api/events/${ev.id}/prizes/${prize}/image`, { user: owner, org: ctx.orgId, raw: makePng(20, 20, () => [1, 1, 1]) })).json.code).toBe('draw_pending');
    expect((await call('DELETE', `/api/events/${ev.id}/prizes/${prize}/image`, { user: owner, org: ctx.orgId })).json.code).toBe('draw_pending');
    const r = await reveal(ev.id, viewOf(s).id);
    expect(viewOf(r).prize.name).toBe('原本的名稱');
    // 揭曉後主辦也改不了（AC-ONE-09）
    expect((await api('PUT', `/api/events/${ev.id}/prizes/${prize}`, rename)).json.code).toBe('prize_locked');
    expect((await call('PUT', `/api/events/${ev.id}/prizes/${prize}/image`, { user: owner, org: ctx.orgId, raw: makePng(20, 20, () => [1, 1, 1]) })).json.code).toBe('prize_locked');
    // 直接改資料庫：再讀一次那一輪（重送揭曉）名稱不變，已經不在的圖不再顯示
    await admin('update prizes set name = $2, version = version + 1 where id = $1', [prize, rename.name]);
    await admin('delete from prize_images where prize_id = $1', [prize]);
    const again = await reveal(ev.id, viewOf(s).id);
    expect(viewOf(again).prize).toMatchObject({ name: '原本的名稱', image: null, left: 2 });
    const [draw] = await admin<{ rules: { prize: Record<string, unknown> } }>('select rules from draws where id = $1', [viewOf(s).id]);
    expect(draw!.rules.prize).toMatchObject({ name: '原本的名稱', animation: 'slot', version, image: image.slice(-16) });
    // 下一輪用新的名稱
    expect(viewOf(await start(ev.id, prize)).prize.name).toBe('偷換的名稱');
  });

  it('確認之後設定或人數變了：開始被擋下，什麼都沒抽；重新確認後才行', async () => {
    const ev = await makeEvent(people(6), { checkIn: false });
    await checkIn(ev.id, ev.ids.slice(0, 4));
    const prize = await addPrize(ev.id, { quantity: 5, perDraw: 5 });
    const sel = await live(ev.id, 'select', { prize });
    expect(sel.json).toMatchObject({ version: 1, view: { count: 4, eligible: 4 } });
    // 確認框開著的時候又有一個人報到：這一輪會變成抽 5 位
    await checkIn(ev.id, [ev.ids[4]!]);
    expect((await start(ev.id, prize, { version: 1, count: 4 })).json.code).toBe('draw_changed');
    // 人數對、但設定被改過（版本不同）
    expect((await api('PUT', `/api/events/${ev.id}/prizes/${prize}`, { name: '頭獎', quantity: 5, perDraw: 5, animation: 'slot', rules: { requireCheckedIn: false }, version: 1 })).status).toBe(200);
    expect((await start(ev.id, prize, { version: 1, count: 5 })).json.code).toBe('draw_changed');
    expect(await admin('select 1 from draws where event_id = $1', [ev.id])).toHaveLength(0);
    for (const bad of [{ version: -1, count: 5 }, { version: 2 ** 31, count: 5 }, { version: 2, count: 1.5 }, { version: '2', count: 5 }, { version: 2, count: 5, epoch: 2 ** 40 }, { version: 2, count: 5, epoch: -1 }]) {
      const res = await start(ev.id, prize, bad);
      expect([res.status, res.json.code], JSON.stringify(bad)).toEqual([400, 'bad_option']);
    }
    expect((await live(ev.id, 'reveal', { draw: uuid(), epoch: 2 ** 40 })).status).toBe(400);
    const ok = await start(ev.id, prize);
    expect(ok.status, ok.text).toBe(200);
    expect(viewOf(ok).count).toBe(5);
  });

  it('兩個人同時改同一個獎項：後存的不會蓋掉先存的；沒帶版本也不行', async () => {
    const ev = await makeEvent(people(5));
    const prize = await addPrize(ev.id, { name: '頭獎', quantity: 2, perDraw: 1 });
    const body = { name: '頭獎', quantity: 2, perDraw: 1, animation: 'slot' };
    expect((await api('PUT', `/api/events/${ev.id}/prizes/${prize}`, { ...body, rules: { departments: ['業務部'] }, version: 1 })).status).toBe(200);
    const stale = await api('PUT', `/api/events/${ev.id}/prizes/${prize}`, { ...body, rules: { categories: ['guest'] }, version: 1 });
    expect([stale.status, stale.json.code]).toEqual([409, 'prize_changed']);
    expect((await api('PUT', `/api/events/${ev.id}/prizes/${prize}`, body)).json.code).toBe('prize_changed');
    const list = (await api('GET', `/api/events/${ev.id}/prizes`)).json.prizes as { version: number; rules: PrizeRules }[];
    expect(list[0]).toMatchObject({ version: 2, rules: { departments: ['業務部'], categories: [] } });
  });

  it('同一個請求編號配另一個獎項：回衝突，不會把原本那一輪當成這個獎項的結果', async () => {
    const ev = await makeEvent(people(10));
    const a = await addPrize(ev.id, { name: '甲', quantity: 2, perDraw: 1 });
    const b = await addPrize(ev.id, { name: '乙', quantity: 2, perDraw: 1 });
    const request = uuid();
    const s = await start(ev.id, a, { request });
    expect(s.status).toBe(200);
    const clash = await start(ev.id, b, { request, version: 1, count: 1 });
    expect([clash.status, clash.json.code]).toEqual([409, 'request_conflict']);
    await reveal(ev.id, viewOf(s).id);
    expect((await start(ev.id, b, { request, version: 1, count: 1 })).json.code).toBe('request_conflict');
    expect(await admin('select 1 from draws where event_id = $1', [ev.id])).toHaveLength(1);
  });

  it('別場活動抽過的獎項：刪除時一律回「找不到」，看不出它有沒有抽過', async () => {
    const mine = await makeEvent(people(3));
    const used = await addPrize(mine.id);
    await round(mine.id, used);
    const unused = await addPrize(mine.id, { name: '沒抽過' });
    const theirs = (method: string, path: string) => call(method, path, { user: other.user, org: other.orgId });
    const evB = (await call('POST', '/api/events', { user: other.user, org: other.orgId, body: { name: '別家的活動', date: '2027-01-22' } })).json.event as { id: string };
    for (const id of [used, unused, uuid()]) {
      const res = await theirs('DELETE', `/api/events/${evB.id}/prizes/${id}`);
      expect([res.status, res.json.code], id).toEqual([404, 'prize_not_found']);
    }
    // 自己同一家公司的另一場活動也一樣
    const mine2 = await makeEvent([]);
    expect((await api('DELETE', `/api/events/${mine2.id}/prizes/${used}`)).json.code).toBe('prize_not_found');
    expect((await api('DELETE', `/api/events/${mine.id}/prizes/${used}`)).json.code).toBe('prize_in_use');
  });

  it('房間說沒換上去：回應照實說舞台沒收到；選獎項與收起來會帶上最新一輪的序號', async () => {
    const ev = await makeEvent(people(10));
    const prize = await addPrize(ev.id, { quantity: 4, perDraw: 1 });
    const first = await start(ev.id, prize);
    await reveal(ev.id, viewOf(first).id);
    stage.refuses = true;
    try {
      expect((await live(ev.id, 'select', { prize })).json).toMatchObject({ stage: false });
      expect((await live(ev.id, 'select', { prize: null })).json).toMatchObject({ stage: false });
      const s = await live(ev.id, 'start', { prize, epoch: 0, request: uuid(), version: 1, count: 1 });
      expect(s.json).toMatchObject({ stage: false, repeat: false });
      expect((await reveal(ev.id, viewOf(s).id)).json).toMatchObject({ stage: false });
    } finally { stage.refuses = false; }
    const before = staged.length;
    const sel = await live(ev.id, 'select', { prize });
    const latest = Number((await admin<{ seq: string }>('select max(seq) as seq from draws where event_id = $1', [ev.id]))[0]!.seq);
    expect(sel.json).toMatchObject({ stage: true, base: latest });
    expect(staged.slice(before)).toMatchObject([{ base: latest }]);
  });

  it('日曆上沒有的日期存不進去；長的標籤可以；選項照順序、不會漏掉排在後面的', async () => {
    const ev = await makeEvent([
      ...people(3),
      { name: '長標籤', employee_no: 'T1', department: 'A' + '部'.repeat(59), category: 'employee', tags: ['標'.repeat(100)], hire_date: '2024-02-29' },
    ]);
    for (const day of ['2025-02-29', '2026-02-30', '2026-04-31', '2026-13-01', '2026-00-10']) {
      const res = await api('POST', `/api/events/${ev.id}/prizes`, { name: '獎', quantity: 1, perDraw: 1, animation: 'slot', rules: { hiredOnOrBefore: day } });
      expect(res.status, day).toBe(400);
      await expect(one(ctx, "select app.prize_save($1, null, '獎', 1, 1, null, null, 'slot', $2::jsonb, null)", [ev.id, JSON.stringify({ ...DEFAULT_RULES, hiredOnOrBefore: day })]), day).rejects.toThrow();
    }
    const rows = await admin<{ d: string; ok: boolean }>("select d, app.valid_date(d) as ok from unnest(array['2024-02-29','2025-02-28','2025-02-29','2026-02-30','2026-04-31','2026-12-31','abcd-ef-gh', null]) d");
    expect(rows.map((r) => r.ok)).toEqual([true, true, false, false, false, true, false, false]);
    // 閏年的 2 月 29 日是真的日期；用長標籤、長部門設資格，抽得到那個人
    const prize = await addPrize(ev.id, { rules: { hiredOnOrBefore: '2024-02-29', tags: ['標'.repeat(100)], departments: ['A' + '部'.repeat(59)] } });
    const list = await api('GET', `/api/events/${ev.id}/prizes`);
    expect((list.json.prizes as { id: string; eligible: number }[]).find((x) => x.id === prize)!.eligible).toBe(1);
    expect(list.json.tags).toEqual([...(list.json.tags as string[])].sort());
    expect(list.json.tags).toContain('標'.repeat(100));
    expect(list.json.departments).toContain('A' + '部'.repeat(59));
    const won = await round(ev.id, prize);
    expect(won).toEqual([ev.ids[3]]);
  });
});

describe('舞台上的得獎者顯示（T11b，AC-DRW-12）', () => {
  /** 抽一輪並揭曉，回傳揭曉畫面的得獎者與資料庫裡的得獎者（同樣順序）。 */
  async function revealRound(eventId: string, prize: string) {
    const s = await start(eventId, prize);
    expect(s.status, s.text).toBe(200);
    const r = await reveal(eventId, viewOf(s).id);
    expect(r.status, r.text).toBe(200);
    return { shown: viewOf(r).winners as { n: string; d: string; e?: string }[], stored: await winnersOf(viewOf(s).id), text: r.text };
  }
  const setDisplay = (eventId: string, winner: unknown) => api('PUT', `/api/events/${eventId}/look`, { winner });

  it('只有設定要顯示末三碼時，揭曉的資料才帶員工編號末三碼；沒有編號的人不帶', async () => {
    const list: Person[] = [...people(4), { name: '沒有編號', employee_no: null, department: '來賓' }];
    const ev = await makeEvent(list);
    const prize = await addPrize(ev.id, { quantity: 15, perDraw: 5 });
    // 預設（姓名＋部門）：完全不帶編號
    const first = await revealRound(ev.id, prize);
    expect(first.shown.every((w) => !('e' in w))).toBe(true);
    expect(first.text).not.toContain('"e":');

    expect((await setDisplay(ev.id, { show: 'name_dept_no', mask: false })).status).toBe(200);
    const prize2 = await addPrize(ev.id, { name: '二獎', quantity: 5, perDraw: 5, rules: { excludeWinners: false } });
    const second = await revealRound(ev.id, prize2);
    expect(second.shown).toHaveLength(5);
    second.shown.forEach((w, i) => {
      const no = second.stored[i]!.employee_no;
      if (no) expect(w.e).toBe(no.slice(-3));
      else expect('e' in w).toBe(false);
    });
    expect(second.shown.some((w) => w.n === '沒有編號')).toBe(true);

    // 改回只有姓名：又不帶了
    expect((await setDisplay(ev.id, { show: 'name', mask: true })).status).toBe(200);
    const prize3 = await addPrize(ev.id, { name: '三獎', quantity: 5, perDraw: 5, rules: { excludeWinners: false } });
    const third = await revealRound(ev.id, prize3);
    expect(third.shown.every((w) => !('e' in w))).toBe(true);
    // 遮名是舞台的事：控台與舞台拿到的資料一樣是全名
    expect(third.shown.map((w) => w.n).sort()).toEqual(third.stored.map((w) => w.name).sort());
  });
});

describe('舞台的抽獎規則與得獎者總覽（T11c，AC-DRW-13）', () => {
  const board = async (eventId: string, tk?: string) =>
    call('POST', `/api/live/${eventId}/stage/board`, { headers: { authorization: `Room ${tk ?? (await token(eventId, 'stage'))}` } });
  type Board = { rules: string[]; winners: { prize: string; list: { id: string; n: string; d: string; e?: string }[] }[] };

  it('依獎項列出已揭曉、沒作廢的得獎者；還沒揭曉的不列；規則依獎項設定自動產生，主辦寫了就用寫的', async () => {
    const ev = await makeEvent(people(12));
    const first = await addPrize(ev.id, { name: '頭獎', quantity: 2, perDraw: 2 });
    const second = await addPrize(ev.id, { name: '二獎', quantity: 6, perDraw: 3, rules: { requireCheckedIn: false } });
    const empty = await board(ev.id);
    expect(empty.status, empty.text).toBe(200);
    expect(empty.json).toEqual({
      rules: ['「頭獎」要報到、人在現場才抽得到；其他獎項不在現場也可能中獎。', '每人最多中一個獎。', expect.stringContaining('領獎 QR')],
      winners: [],
    });
    expect(empty.headers.get('cache-control')).toContain('no-store');

    // 先抽二獎再抽頭獎：總覽仍依獎項順序
    const b = await round(ev.id, second);
    const a = await round(ev.id, first);
    const [gone] = a;
    const drawOf = (await admin<{ id: string }>('select w.id from winners w where w.attendee_id = $1', [gone]))[0]!.id;
    const v = await live(ev.id, 'void', { winner: drawOf, epoch: 0, reason: 'absent', returnToPool: false });
    expect(v.status, v.text).toBe(200);
    // 下一輪還沒揭曉：不列
    const pending = await start(ev.id, second);
    expect(pending.status, pending.text).toBe(200);

    const got = (await board(ev.id)).json as Board;
    expect(got.winners.map((g) => g.prize)).toEqual(['頭獎', '二獎']);
    const nameOf = async (ids: string[]) => (await admin<{ name: string }>('select name from attendees where id = any($1::uuid[]) order by array_position($1::uuid[], id)', [ids])).map((r) => r.name);
    expect(got.winners[0]!.list.map((w) => w.n)).toEqual(await nameOf(a.slice(1)));
    expect(got.winners[1]!.list.map((w) => w.n)).toEqual(await nameOf(b));
    expect(JSON.stringify(got)).not.toContain('"e":');

    // 要顯示末三碼才帶編號末三碼；自訂規則
    expect((await api('PUT', `/api/events/${ev.id}/look`, { winner: { show: 'name_no', mask: true }, rules: '第一條\n\n 第二條 ' })).status).toBe(200);
    const shown = (await board(ev.id)).json as Board;
    expect(shown.rules).toEqual(['第一條', '第二條']);
    for (const w of shown.winners.flatMap((g) => g.list)) expect(w.e).toMatch(/^\d{3}$/);
    // 改回自動產生
    expect((await api('PUT', `/api/events/${ev.id}/look`, { rules: null })).status).toBe(200);
    expect(((await board(ev.id)).json as Board).rules).toEqual(empty.json.rules);
  });

  it('控台與舞台的憑證都能讀；別場活動、參加者、別家公司的人、不存在的配對、沒帶憑證都不行', async () => {
    const ev = await makeEvent(people(2));
    const otherEv = await makeEvent([]);
    expect((await board(ev.id, await token(ev.id, 'console'))).status).toBe(200);
    expect((await board(ev.id, await token(otherEv.id, 'stage'))).status).toBe(401);
    expect((await board(ev.id, await token(ev.id, 'stage', other.user.id))).status).toBe(401);
    const x = Math.floor(Date.now() / 1000) + 600;
    expect((await board(ev.id, await signRoomToken(SECRET, { e: ev.id, r: 'attendee', a: uuid(), s: 0, x }))).status).toBe(401);
    // 配對舞台的憑證：配對編號不存在就不行
    expect((await board(ev.id, await signRoomToken(SECRET, { e: ev.id, r: 'stage', p: uuid(), i: x - 600, x }))).status).toBe(401);
    expect((await call('POST', `/api/live/${ev.id}/stage/board`)).status).toBe(401);
    // 資料庫函式自己也擋：不是成員拿到 null
    expect(await one<{ v: unknown }>({}, 'select app.stage_board($1, $2, null) as v', [ev.id, other.user.id])).toEqual({ v: null });
    // 審查回歸：同時帶成員與配對的憑證不收（不讓配對解除的舞台改走成員身分）
    expect((await board(ev.id, await signRoomToken(SECRET, { e: ev.id, r: 'stage', u: owner.id, p: uuid(), i: x - 600, x } as never))).status).toBe(401);
  });

  it('審查回歸：選了遮名，舞台總覽回的就是遮好的名字；送進房間的轉動與揭曉畫面帶 mask，由房間遮給舞台（AC-DRW-12）', async () => {
    const ev = await makeEvent(people(6));
    const prize = await addPrize(ev.id, { name: '頭獎', quantity: 4, perDraw: 2 });
    const nameOf = async (ids: string[]) => (await admin<{ name: string }>('select name from attendees where id = any($1::uuid[]) order by array_position($1::uuid[], id)', [ids])).map((r) => r.name);
    // 沒選遮名：完整姓名，送進房間的 mask 是 false
    const before = staged.length;
    const plain = await round(ev.id, prize);
    expect(((await board(ev.id)).json as Board).winners[0]!.list.map((w) => w.n)).toEqual(await nameOf(plain));
    const sent = staged.slice(before).map((s) => s.view as { phase: string; mask?: boolean } | null).filter((v) => v && v.phase !== 'ready');
    expect(sent.length).toBeGreaterThan(0);
    for (const v of sent) expect(v!.mask).toBe(false);
    // 選了遮名：總覽的 n 已經遮好、原始回應裡找不到全名；之後送進房間的都帶 mask
    expect((await api('PUT', `/api/events/${ev.id}/look`, { winner: { show: 'name', mask: true } })).status).toBe(200);
    const res = await board(ev.id);
    const full = await nameOf(plain);
    expect((res.json as Board).winners[0]!.list.map((w) => w.n)).toEqual(full.map(maskName));
    for (const n of full) if ([...n].length > 1) expect(res.text).not.toContain(n);
    const mid = staged.length;
    await round(ev.id, prize);
    const masked = staged.slice(mid).map((s) => s.view as { phase: string; mask?: boolean } | null).filter((v) => v && v.phase !== 'ready');
    expect(masked.length).toBeGreaterThan(0);
    for (const v of masked) expect(v!.mask).toBe(true);
  });
});

describe('領獎說明與自動揭曉', () => {
  const NOTE = '請到舞台左側服務台，九點半前領獎';
  const boardOf = async (eventId: string) =>
    (await call('POST', `/api/live/${eventId}/stage/board`, { headers: { authorization: `Room ${await token(eventId, 'stage')}` } })).json as { rules: string[] };
  type Auto = { auto?: { s: number; epoch: number; at?: number }; prize: Record<string, unknown> };
  const revealAudit = (eventId: string, draw: string) =>
    admin<{ detail: Record<string, unknown> }>("select detail from audit_log where event_id = $1 and action = 'draw.reveal' and detail->>'draw' = $2", [eventId, draw]);
  const autoOf = async (eventId: string, prize: string) =>
    ((await api('GET', `/api/events/${eventId}/prizes`)).json.prizes as { id: string; autoReveal: number | null }[]).find((x) => x.id === prize)!.autoReveal;
  const edit = async (eventId: string, prize: string, body: Record<string, unknown>) =>
    api('PUT', `/api/events/${eventId}/prizes/${prize}`, { name: '頭獎', quantity: 4, perDraw: 1, animation: 'slot', version: await versionOf(eventId, prize), ...body });

  it('舞台規則自動產生的最後一條換成主辦寫的領獎說明；整段自己寫的規則照舊', async () => {
    const ev = await makeEvent(people(2));
    await addPrize(ev.id);
    const before = (await boardOf(ev.id)).rules;
    expect((await api('PUT', `/api/events/${ev.id}/look`, { claim: NOTE })).status).toBe(200);
    expect((await boardOf(ev.id)).rules).toEqual([...before.slice(0, -1), NOTE]);
    expect((await api('PUT', `/api/events/${ev.id}/look`, { rules: '只看這條' })).status).toBe(200);
    expect((await boardOf(ev.id)).rules).toEqual(['只看這條']);
    expect((await api('PUT', `/api/events/${ev.id}/look`, { rules: null, claim: null })).status).toBe(200);
    expect((await boardOf(ev.id)).rules).toEqual(before);
  });

  it('獎項預設手動；可以設 3～30 秒；舊的頁面沒帶這個欄位時不動；超出範圍不收，也不會存進去；改了留紀錄', async () => {
    const ev = await makeEvent(people(2));
    const prize = await addPrize(ev.id, { quantity: 4 });
    expect(await autoOf(ev.id, prize)).toBeNull();
    for (const autoReveal of [3, 30, 10]) {
      const res = await edit(ev.id, prize, { autoReveal });
      expect(res.status, res.text).toBe(200);
      expect(await autoOf(ev.id, prize)).toBe(autoReveal);
    }
    expect((await edit(ev.id, prize, { name: '改名' })).status).toBe(200);
    expect(await autoOf(ev.id, prize)).toBe(10);
    for (const autoReveal of [2, 31, 0, -3, 3.5, '10', true, {}]) {
      const res = await edit(ev.id, prize, { autoReveal, name: '不該存進去' });
      expect([res.status, res.json.code], JSON.stringify(autoReveal)).toEqual([400, 'bad_prize']);
      expect((await api('POST', `/api/events/${ev.id}/prizes`, { name: '新的', quantity: 1, perDraw: 1, animation: 'slot', autoReveal })).status, JSON.stringify(autoReveal)).toBe(400);
    }
    expect((await api('GET', `/api/events/${ev.id}/prizes`)).json.prizes).toMatchObject([{ name: '改名', autoReveal: 10 }]);
    expect((await edit(ev.id, prize, { autoReveal: null })).status).toBe(200);
    expect(await autoOf(ev.id, prize)).toBeNull();
    const audit = await admin<{ detail: unknown }>("select detail from audit_log where event_id = $1 and action = 'prize.auto_reveal' order by id", [ev.id]);
    expect(audit.map((a) => a.detail)).toEqual([[null, 3], [3, 30], [30, 10], [10, null]].map(([from, to]) => ({ prize, from, to })));
    // 新增時就能設
    const made = await addPrize(ev.id, { name: '二獎', autoReveal: 5 } as PrizeInput);
    expect(await autoOf(ev.id, made)).toBe(5);
  });

  it('資料庫函式自己也擋：範圍、現場加碼、別家公司、不是成員、已結束的活動；應用程式的角色不能直接改那一欄', async () => {
    const ev = await makeEvent(people(2));
    const prize = await addPrize(ev.id, { quantity: 4 });
    const set = (who: Partial<Ctx>, id: string, n: number | null) => asApp(who, (c) => c.query('select app.prize_set_auto_reveal($1, $2, $3)', [ev.id, id, n]));
    for (const n of [2, 31, 0, -1]) await expect(set(ctx, prize, n), String(n)).rejects.toThrow('fafa:bad_prize');
    await expect(admin('update prizes set auto_reveal = 31 where id = $1', [prize])).rejects.toThrow(/check constraint/);
    await expect(asApp(ctx, (c) => c.query('update prizes set auto_reveal = 5 where id = $1', [prize]))).rejects.toThrow(/permission denied/);
    // 現場加碼一律手動
    const bonus = await live(ev.id, 'bonus', { epoch: 0, request: uuid(), name: '加碼', quantity: 1, provider: null, repeat: true });
    expect(bonus.status, bonus.text).toBe(200);
    const bonusId = (viewOf(bonus).prize as unknown as { id: string }).id;
    await expect(set(ctx, bonusId, 5)).rejects.toThrow('fafa:bad_prize');
    await expect(admin('update prizes set auto_reveal = 5 where id = $1', [bonusId])).rejects.toThrow(/check constraint/);
    expect((await api('PUT', `/api/events/${ev.id}/prizes/${bonusId}`, { name: '加碼', quantity: 1, perDraw: 1, animation: 'slot', autoReveal: 5, version: await versionOf(ev.id, bonusId) })).status).toBe(400);
    const s = await start(ev.id, bonusId);
    expect(viewOf(s)).not.toHaveProperty('auto');
    expect((await reveal(ev.id, viewOf(s).id)).status).toBe(200);
    // 別家公司、沒登入、不存在的獎項
    for (const who of [{ userId: other.user.id, orgId: ctx.orgId }, { userId: other.user.id, orgId: other.orgId }, {}]) {
      await expect(set(who, prize, 5), JSON.stringify(who)).rejects.toThrow(/fafa:event_not_found|fafa:not_member|fafa:not_signed_in/);
    }
    await expect(set(ctx, uuid(), 5)).rejects.toThrow('fafa:prize_not_found');
    await admin("update events set status = 'ended' where id = $1", [ev.id]);
    await expect(set(ctx, prize, 5)).rejects.toThrow('fafa:event_closed');
    expect((await admin<{ n: number | null }>('select auto_reveal as n from prizes where id = $1', [prize]))[0]!.n).toBeNull();
  });

  it('開始的回應與送給房間的畫面帶秒數與主控世代，但沒有得獎者、也沒有時刻（房間送出去時才算）；時間到了伺服器不會自己揭曉', async () => {
    const ev = await makeEvent(people(30));
    const prize = await addPrize(ev.id, { quantity: 6, perDraw: 3, autoReveal: 3 } as PrizeInput);
    const board = await live(ev.id, 'board');
    expect(board.json.prizes).toMatchObject([{ id: prize, autoReveal: 3 }]);
    const before = staged.length;
    const request = uuid();
    const sel = await live(ev.id, 'select', { prize });
    const body = { version: sel.json.version, count: (sel.json.view as View).count, request };
    const s = await start(ev.id, prize, body);
    expect(s.status, s.text).toBe(200);
    const id = viewOf(s).id;
    expect(await admin("select (rules->'prize'->'autoReveal')::int as snap from draws where id = $1", [id])).toEqual([{ snap: 3 }]);
    // 審查回歸：不能用資料庫交易開始的時間算揭曉的時刻（等抽獎鎖時會早很多）
    expect((s.json.view as Auto).auto).toEqual({ s: 3, epoch: 0 });
    // 送給房間的也有（控台重新整理靠它接著倒數）；兩份都沒有得獎者
    const sent = staged.slice(before).map((x) => x.view as (Auto & View) | null).filter((v) => v?.phase === 'spinning');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.auto).toEqual((s.json.view as Auto).auto);
    const leak = JSON.stringify([s.json, { ...sent[0], sample: [] }]);
    expect(leak).not.toContain('winners');
    for (const w of await winnersOf(id)) for (const secret of [w.attendee_id, w.employee_no!, w.name]) expect(leak).not.toContain(secret);
    // 重送：同一輪（時刻由房間記著，不會重新起算）
    const again = await start(ev.id, prize, body);
    expect(again.json).toMatchObject({ repeat: true, view: { id, auto: (s.json.view as Auto).auto } });
    // 時間到了：沒有人送揭曉就還是沒揭曉
    await new Promise((r) => setTimeout(r, 3_500));
    expect(await admin('select 1 from draw_actions where draw_id = $1', [id])).toHaveLength(0);
    expect((await live(ev.id, 'board')).json.pending).toBe(id);
    // 兩個視窗同時送揭曉：只有一筆紀錄，兩邊拿到同一份名單
    const [a, b] = await Promise.all([reveal(ev.id, id), reveal(ev.id, id)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(viewOf(a).winners).toEqual(viewOf(b).winners);
    expect(await admin("select 1 from draw_actions where draw_id = $1 and action = 'reveal'", [id])).toHaveLength(1);
    // 手動的獎項沒有揭曉的時刻
    const manual = await addPrize(ev.id, { name: '二獎' });
    const m = await start(ev.id, manual);
    expect(viewOf(m)).not.toHaveProperty('auto');
    await reveal(ev.id, viewOf(m).id);
  }, 30_000);

  it('操作紀錄看得出是倒數到了自己送的還是自己按的；這個標記不影響能不能揭曉', async () => {
    const ev = await makeEvent(people(6));
    const prize = await addPrize(ev.id, { quantity: 6, autoReveal: 5 } as PrizeInput);
    const marks: unknown[] = [];
    for (const body of [{ auto: true }, {}, { auto: false }, { auto: 'yes' }, { auto: 1 }]) {
      const id = viewOf(await start(ev.id, prize)).id;
      // 帶了標記也一樣要對得上世代
      expect((await live(ev.id, 'reveal', { draw: id, epoch: 7, ...body })).json.code).toBe('control_lost');
      expect((await live(ev.id, 'reveal', { draw: id, epoch: 0, ...body })).status).toBe(200);
      // 之後再送一次不會多記，也改不了原本的標記
      expect((await live(ev.id, 'reveal', { draw: id, epoch: 0, auto: true })).status).toBe(200);
      const rows = await revealAudit(ev.id, id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.detail).toMatchObject({ draw: id, prize });
      marks.push(rows[0]!.detail.auto);
    }
    expect(marks).toEqual([true, undefined, undefined, undefined, undefined]);
    // 匯出的操作紀錄寫得出來；舊版 API 用四個參數呼叫資料庫函式照樣可以
    expect((await api('GET', `/api/audit/export?event=${ev.id}`)).text).toContain('自動揭曉：是');
    const old = viewOf(await start(ev.id, prize)).id;
    await one({}, 'select app.draw_reveal($1, $2, $3, 0) as v', [ev.id, owner.id, old]);
    expect((await revealAudit(ev.id, old))[0]!.detail).not.toHaveProperty('auto');
  }, 30_000);

  it('接手之後，舊主控的倒數送出的揭曉會被擋下，什麼都沒寫入', async () => {
    const ev = await makeEvent(people(5));
    const prize = await addPrize(ev.id, { autoReveal: 3 } as PrizeInput);
    const id = viewOf(await start(ev.id, prize)).id;
    const x = Math.floor(Date.now() / 1000) + 600;
    const next = await signRoomToken(SECRET, { e: ev.id, r: 'console', u: owner.id, i: x - 600, x, d: 'test-device-0000000002' });
    const taken = await call('POST', `/api/live/${ev.id}/control/take`, { body: { expect: 0 }, headers: { authorization: `Room ${next}` } });
    expect(taken.status, taken.text).toBe(200);
    const epoch = taken.json.epoch as number;
    // 舊主控：不管帶舊的還是新的世代都不行
    for (const e of [0, epoch]) {
      const res = await live(ev.id, 'reveal', { draw: id, epoch: e });
      expect([res.status, res.json.code], String(e)).toEqual([409, 'not_holder']);
    }
    expect(await admin('select 1 from draw_actions where draw_id = $1', [id])).toHaveLength(0);
    // 新主控自己按就可以
    expect((await live(ev.id, 'reveal', { draw: id, epoch }, next)).status).toBe(200);
  });

  it('複製活動帶走自動揭曉的秒數', async () => {
    const ev = await makeEvent([], { open: false });
    await addPrize(ev.id, { name: '頭獎', autoReveal: 12 } as PrizeInput);
    await addPrize(ev.id, { name: '二獎' });
    const copy = ((await api('POST', `/api/events/${ev.id}/copy`, { name: '複製的活動', date: '2028-01-20' })).json.event as { id: string }).id;
    expect((await api('GET', `/api/events/${copy}/prizes`)).json.prizes).toMatchObject([{ name: '頭獎', autoReveal: 12 }, { name: '二獎', autoReveal: null }]);
  });
});
