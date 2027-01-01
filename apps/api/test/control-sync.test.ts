import { beforeAll, describe, expect, it } from 'vitest';
import {
  boardPrize, chainControl, CONTROL_CHAIN_START, controlDeviceTag, makeControlFile, planBonus, planCancel, planClaim, planReveal, planStart, planTeamCommand,
  planTeamStart, planVoid, offlinePool, replayControl, secretFromString, signRoomToken, syncKeyBytes,
  type BaseDraw, type BasePending, type BasePerson, type BasePrize, type BaseQuiz, type ControlKind, type ControlRecord, type OfflineBase, type TeamCommand,
} from '@fafa/core';
import { call, prized, stage, staged } from './api-client';
import { asAdmin, asApp, createUser, type TestUser } from './local-db';

// T17：控台的離線紀錄回線上傳、入帳、六種對帳（AC-OFF-06）。

const SECRET = secretFromString('test-room-secret-test-room-secret');
const A = 'device-ctlsync-aaaa-0001';
const B = 'device-ctlsync-bbbb-0002';
let owner: TestUser;
let orgId: string;

const admin = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => asAdmin(async (c) => (await c.query(sql, params)).rows as T[]);
const api = (method: string, path: string, body?: unknown, who: { user: TestUser; org: string } = { user: owner, org: orgId }) => call(method, path, { ...who, body });
async function token(eventId: string, device: string | null = A) {
  const x = Math.floor(Date.now() / 1000) + 600;
  return signRoomToken(SECRET, { e: eventId, r: 'console', u: owner.id, i: x - 600, x, ...(device ? { d: device } : {}) });
}
const live = async (eventId: string, path: string, body: unknown = {}, device: string | null = A) =>
  call('POST', `/api/live/${eventId}/${path}`, { body, headers: { authorization: `Room ${await token(eventId, device)}` } });
const ok = async (eventId: string, path: string, body: unknown = {}, device: string | null = A) => {
  const r = await live(eventId, path, body, device);
  expect(r.status, `${path}: ${JSON.stringify(r.json)}`).toBeLessThan(300);
  return r.json as Record<string, unknown>;
};

beforeAll(async () => {
  owner = await createUser('ctlsync');
  orgId = (await asApp({ userId: owner.id }, async (c) => (await c.query('select app.create_org($1) as id', ['回線同步測試公司'])).rows[0] as { id: string })).id;
}, 60_000);

interface Pack {
  event: { status: string; epoch: number }; roster: (BasePerson & { s: string })[]; here: { a: string }[]; prizes: BasePrize[];
  draws: BaseDraw[]; lastSeq: number; pendingDraw: BasePending | null; quizzes: BaseQuiz[]; syncKey: string; controlKey: string;
}
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));

/** 一台離線的控台：照正式的規則產生紀錄（和瀏覽器裡的引擎用同一套函式）。 */
class Offline {
  records: ControlRecord[] = [];
  private prev = CONTROL_CHAIN_START;
  // 時間在活動建立之後、上傳之前（伺服器會把離譜的時間收進這個範圍）
  private clock = Date.now();
  readonly tag: string;
  constructor(readonly ev: string, readonly base: OfflineBase, public epoch: number, readonly quizzes: BaseQuiz[] = [], device = A) {
    this.tag = controlDeviceTag(ev, device);
  }
  /** 這台電腦的時鐘差多少毫秒 */
  shift(ms: number) { this.clock += ms; }
  state() { return replayControl(this.base, this.records, this.quizzes); }
  add(kind: ControlKind, data: Record<string, unknown>) {
    this.clock += 1;
    const r = chainControl(this.tag, this.prev, { seq: this.records.length + 1, id: crypto.randomUUID(), kind, at: new Date(this.clock).toISOString(), since: 30, epoch: this.epoch, data: JSON.stringify(data) });
    this.records.push(r);
    this.prev = r.hash;
    return r;
  }
  private take<T>(plan: { ok: true; kind: ControlKind | null; data?: Record<string, unknown>; result: T } | { ok: false; error: string }): T {
    if (!plan.ok) throw new Error(`離線規則不讓做：${plan.error}`);
    if (plan.kind === null) throw new Error('這一步沒有產生紀錄');
    this.add(plan.kind, plan.data!);
    return plan.result;
  }
  /** 抽一輪並揭曉；回傳這一輪與得獎者 */
  round(prize: string, redraw = false, reveal = true, source: 'synced' | 'all' = 'synced') {
    const s = this.state();
    const p = s.prizes.find((x) => x.id === prize)!;
    const b = boardPrize(s, p, offlinePool(this.base, s, p).length);
    const draw = crypto.randomUUID();
    this.take(planStart(this.base, s, { prize, request: crypto.randomUUID(), version: b.version, count: redraw ? b.nextRedraw : b.next, redraw, drawId: draw, winnerId: () => crypto.randomUUID(), source }, random));
    if (reveal) this.take(planReveal(this.state(), draw, this.epoch));
    return { draw, winners: this.state().draws.find((d) => d.id === draw)!.winners };
  }
  void(winner: string, reason: string, back: boolean) { this.take(planVoid(this.base, this.state(), winner, reason, back)); }
  bonus(name: string, quantity: number) {
    const prize = crypto.randomUUID();
    this.take(planBonus(this.base, this.state(), { request: crypto.randomUUID(), prizeId: prize, name, quantity, provider: null, repeat: true }));
    return prize;
  }
  claim(winner: string) { const id = crypto.randomUUID(); this.take(planClaim(this.state(), winner, id)); return id; }
  team(quiz: string, teams: string[], cmds: TeamCommand[]) {
    const game = crypto.randomUUID();
    this.take(planTeamStart(this.state(), this.quizzes, { game, quiz, teams, status: this.base.status }, this.epoch));
    for (const cmd of cmds) this.take(planTeamCommand(this.state(), game, cmd, this.state().team!.flow.step, this.epoch));
    return game;
  }
}

async function makeEvent(name: string, people = 8) {
  const res = await api('POST', '/api/events', { name, date: '2027-01-22' });
  const ev = (res.json.event as { id: string }).id;
  await admin('update events set activated_at = now(), attendee_limit = 5000 where id = $1', [ev]);
  const ids = (await admin<{ id: string }>(
    `select app.attendee_insert($1, $2, jsonb_build_object('name', '來賓' || g, 'employee_no', 'S' || g, 'department', '業務部', 'category', 'employee', 'lottery_eligible', true), 'manual', $3, null) as id
     from generate_series(1, $4::int) g`, [orgId, ev, owner.id, people])).map((r) => r.id);
  expect((await api('POST', `/api/events/${ev}/open-checkin`)).status).toBe(200);
  await admin("select app.checkin_record($1, a, gen_random_uuid(), 'search', null, false) from unnest($2::uuid[]) a", [ev, ids]);
  const epoch = (await live(ev, 'control/take')).json.epoch as number;
  return { ev, ids, epoch };
}
const prize = async (ev: string, name: string, quantity: number, perDraw = quantity) =>
  (await api('POST', `/api/events/${ev}/prizes`, { name, quantity, perDraw, animation: 'slot' })).json.id as string;
const reportOffline = (ev: string) => admin(`insert into audit_log (org_id, event_id, actor_user_id, action, detail)
  values ($1, $2, $3, 'offline.enter', jsonb_build_object('source', 'synced', 'since', now() - interval '1 minute'))`, [orgId, ev, owner.id]);
async function offlineOf(ev: string, device = A) {
  const pack = (await ok(ev, 'offline/pack', {}, device)) as unknown as Pack;
  const base: OfflineBase = { status: pack.event.status, roster: pack.roster, prizes: pack.prizes, draws: pack.draws, lastSeq: Number(pack.lastSeq), pendingDraw: pack.pendingDraw, here: new Set(pack.here.map((h) => h.a)) };
  // 正式的控台離線抽獎之前（或連上之後補報）一定會留下切換離線的紀錄
  await reportOffline(ev);
  return { off: new Offline(ev, base, pack.event.epoch, pack.quizzes, device), pack };
}
type Item = { id: string; kind: string; sight?: string; status: string; detail: Record<string, unknown>; winner: { name: string; voided: boolean; claimed: boolean } | null; draw: { valid: number } | null; people: { id: string; here: boolean }[] };
const items = async (ev: string) => ((await api('GET', `/api/events/${ev}/reconcile`)).json.items as Item[]);
const upload = (ev: string, records: ControlRecord[], device = A) => live(ev, 'offline/upload', { records }, device);

describe('控台的離線紀錄回線上傳（AC-OFF-06）', () => {
  it('抽獎、作廢、重抽、加碼、領取、舞台問答照當時的結果入帳並標示離線；分批傳、重傳都不會重複；沒有衝突就不列對帳；得獎者的手機收到通知', async () => {
    const { ev } = await makeEvent('回線入帳');
    const first = await prize(ev, '頭獎', 2);
    const quiz = (await api('POST', `/api/events/${ev}/quizzes`, { name: '離線題庫' })).json.id as string;
    await admin(`insert into questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points)
      select org_id, event_id, id, g, 'truefalse', '第 ' || g || ' 題', '["對","錯"]'::jsonb, 0, 20, 'standard' from quizzes, generate_series(1, 2) g where id = $1`, [quiz]);
    const { off } = await offlineOf(ev);

    const r1 = off.round(first);
    off.void(r1.winners[0]!.id, 'absent', false);
    const r2 = off.round(first, true);
    const bonus = off.bonus('加碼紅包', 1);
    const r3 = off.round(bonus);
    const claim = off.claim(r1.winners[1]!.id);
    const game = off.team(quiz, ['紅隊', '藍隊'], [{ cmd: 'next' }, { cmd: 'next' }, { cmd: 'score', correct: [1] }, { cmd: 'adjust', team: 0, delta: 5 }] as TeamCommand[]);
    const local = off.state();
    expect(local.skipped).toBe(0);

    // 伺服器上還什麼都沒有
    expect((await ok(ev, 'offline/synced')).seq).toBe(0);
    prized.length = 0;
    // 分兩批，第二批和第一批重疊；最後整份再傳一次
    const half = Math.floor(off.records.length / 2);
    const a = await upload(ev, off.records.slice(0, half));
    expect(a.json, JSON.stringify(a.json)).toMatchObject({ seq: half, added: half, open: 0 });
    const b = await upload(ev, off.records.slice(half - 2));
    expect(b.json).toMatchObject({ seq: off.records.length, added: off.records.length - half, hash: off.records.at(-1)!.hash, open: 0 });
    expect((await upload(ev, off.records)).json).toMatchObject({ seq: off.records.length, added: 0 });
    expect(await ok(ev, 'offline/synced')).toMatchObject({ seq: off.records.length, hash: off.records.at(-1)!.hash, open: 0 });

    // 抽獎：來源離線、時間是當時的、得獎者就是當時抽出的
    const draws = await admin<{ id: string; source: string; kind: string; started_at: Date; device: string; action: string }>(
      'select d.id, d.source, d.kind, d.started_at, d.device, (select action from draw_actions a where a.draw_id = d.id) as action from draws d where d.event_id = $1 order by d.started_at', [ev]);
    expect(draws.map((d) => [d.id, d.source, d.kind, d.action])).toEqual([[r1.draw, 'offline', 'draw', 'reveal'], [r2.draw, 'offline', 'redraw', 'reveal'], [r3.draw, 'offline', 'draw', 'reveal']]);
    expect(draws[0]!.started_at.toISOString()).toBe(off.records[0]!.at);
    // 和線上抽獎同一個格式：當時的獎項快照與規則；重抽記下補的是哪一位被作廢的人（稽核匯出會列出來）
    const rules = await admin<{ id: string; name: string; exclude: boolean; redraw_for: unknown }>(
      `select id, rules->'prize'->>'name' as name, (rules->'rules'->>'excludeWinners')::boolean as exclude, rules->'redrawFor' as redraw_for from draws where event_id = $1 order by started_at`, [ev]);
    expect(rules.map((r) => [r.name, r.exclude, r.redraw_for])).toEqual([['頭獎', true, null], ['頭獎', true, [r1.winners[0]!.id]], ['加碼紅包', false, null]]);
    expect(draws.every((d) => d.device === off.tag)).toBe(true);
    const winners = await admin<{ id: string; attendee_id: string; name: string; employee_no: string; category: string; voided: boolean }>(
      'select w.id, w.attendee_id, w.name, w.employee_no, w.category, app.winner_voided(w.id) as voided from winners w where w.event_id = $1', [ev]);
    const want = [...r1.winners, ...r2.winners, ...r3.winners];
    expect(winners.map((w) => w.id).sort()).toEqual(want.map((w) => w.id).sort());
    for (const w of want) expect(winners.find((x) => x.id === w.id)).toMatchObject({ attendee_id: w.attendee, name: w.n, category: 'employee' });
    expect(winners.filter((w) => w.voided).map((w) => w.id)).toEqual([r1.winners[0]!.id]);
    expect(await admin('select kind, method, source, station_id from prize_claims where id = $1', [claim])).toEqual([{ kind: 'claim', method: 'search', source: 'offline', station_id: null }]);
    expect(await admin('select name, kind, quantity from prizes where id = $1', [bonus])).toEqual([{ name: '加碼紅包', kind: 'bonus', quantity: 1 }]);

    // 問答：入帳時就是結束的，分數照每一步重算
    const [g] = await admin<{ status: string; mode: string; source: string; teams: string[]; team_state: { points: (number[] | null)[]; adjust: number[]; step: number } }>(
      'select status, mode, source, teams, team_state from quiz_games where id = $1', [game]);
    expect(g).toMatchObject({ status: 'ended', mode: 'stage', source: 'offline', teams: ['紅隊', '藍隊'] });
    expect(g!.team_state.points[0]).toEqual([0, 10]);
    expect(g!.team_state.adjust).toEqual([5, 0]);
    expect(g!.team_state).toEqual(JSON.parse(JSON.stringify(local.team!.flow)));

    // 沒有對帳項目；通知到每一位有效與作廢的得獎者
    expect(await items(ev)).toEqual([]);
    const told = new Set(prized.filter((p) => p.eventId === ev).flatMap((p) => p.who));
    for (const w of want) expect(told.has(w.attendee), w.n ?? '').toBe(true);
    // 伺服器存的紀錄不含姓名、員編、部門
    const stored = JSON.stringify(await admin('select data from control_records where event_id = $1', [ev]));
    expect(stored).not.toContain('來賓');
    expect(stored).not.toMatch(/"S\d"/);

    // 回線後重新下載的資料包（沒有任何本機紀錄）算出來的，和離線那台當時算的一樣
    const { off: fresh } = await offlineOf(ev);
    const now = fresh.state();
    expect(now.skipped).toBe(0);
    for (const p of local.prizes) {
      const x = boardPrize(local, p);
      const y = boardPrize(now, now.prizes.find((q) => q.id === p.id)!);
      expect({ left: y.left, vacant: y.vacant, rounds: y.rounds }, p.name).toEqual({ left: x.left, vacant: x.vacant, rounds: x.rounds });
    }
    expect(await admin("select detail->>'records' as n from audit_log where event_id = $1 and action = 'offline.upload' order by id", [ev]))
      .toEqual([{ n: String(half) }, { n: String(off.records.length - half) }]);
  }, 60_000);

  it('離線時選「全部名單都算已到」：記進規則快照，抽獎稽核與操作紀錄的匯出都看得到（AC-OFF-02）', async () => {
    const { ev, epoch } = await makeEvent('全部算已到');
    const p = await prize(ev, '頭獎', 2);
    await ok(ev, 'offline/set', { on: true, source: 'all', epoch });
    const { off } = await offlineOf(ev);
    const all = off.round(p, false, true, 'all');
    const synced = off.round(off.bonus('加碼', 1));
    expect((await upload(ev, off.records)).status).toBe(200);
    const saved = await admin<{ id: string; a: string }>("select id, rules->>'attendance' as a from draws where event_id = $1", [ev]);
    expect(Object.fromEntries(saved.map((d) => [d.id, d.a]))).toEqual({ [all.draw]: 'all', [synced.draw]: 'synced' });
    const lines = (await api('GET', `/api/events/${ev}/draws/export`)).text.split('\r\n');
    expect(lines.find((l) => l.includes('頭獎'))).toContain('全部名單都算已到');
    // 中獎清冊也標示來源是離線（AC-DRW-10）
    const book = (await api('GET', `/api/events/${ev}/winners/export`)).text.split('\r\n').filter((l) => l.includes('來賓'));
    expect(book).toHaveLength(3);
    for (const l of book) expect(l).toContain('離線');
    const log = (await api('GET', `/api/audit/export?event=${ev}`)).text;
    expect(log.split('\r\n').filter((l) => l.includes('切換離線')).join('\n')).toContain('報到資料：全部名單都算已到');
  }, 60_000);

  it('對帳的每一種事項、保留與作廢：每個決定都留下誰、哪一種、怎麼決定，匯出看得到（AC-PLT-08）', async () => {
    const { ev } = await makeEvent('對帳紀錄', 14);
    const p = await prize(ev, '普獎', 12);
    const { off } = await offlineOf(ev);
    const r = off.round(p);
    expect((await upload(ev, off.records)).status).toBe(200);
    // 名額真的超出（作廢之前會再核對一次）
    await admin('update prizes set quantity = 6, per_draw = 6 where id = $1', [p]);
    const kinds = ['removed_winner', 'double_win', 'over_quota', 'stale_epoch', 'chain_gap', 'walkin_dup'];
    for (const [i, kind] of [...kinds, ...kinds].entries()) {
      await admin("select app.reconcile_add($1, $2, $3, $4, $5, null, null, null, null, null, '{}')", [orgId, ev, kind, `測試-${i}`, ['chain_gap', 'walkin_dup'].includes(kind) ? null : r.winners[i]!.id]);
    }
    // 這幾筆是直接寫進去的：當成剛看到，重掃不會把它們自動結案
    await admin("update reconcile_items set seen_at = now() + interval '1 day' where event_id = $1", [ev]);
    const ids = await admin<{ id: string; kind: string; key: string }>("select id, kind, key from reconcile_items where event_id = $1 and key like '測試-%'", [ev]);
    expect(ids).toHaveLength(12);
    for (const it of ids) {
      const keep = Number(it.key.split('-')[1]) < 6;
      const sight = (await items(ev)).find((i) => i.id === it.id)!.sight;
      expect((await api('POST', `/api/events/${ev}/reconcile/${it.id}`, { keep, sight })).json, `${it.kind} ${keep}`).toEqual({ status: keep ? 'kept' : 'voided' });
    }
    const logged = await admin<{ kind: string; keep: boolean; actor: string }>("select detail->>'kind' as kind, (detail->>'keep')::boolean as keep, actor_user_id as actor from audit_log where event_id = $1 and action = 'reconcile.decide'", [ev]);
    expect(logged.map((l) => `${l.kind}:${l.keep}`).sort()).toEqual(kinds.flatMap((k) => [`${k}:true`, `${k}:false`]).sort());
    expect(new Set(logged.map((l) => l.actor))).toEqual(new Set([owner.id]));
    const text = (await api('GET', `/api/audit/export?event=${ev}`)).text;
    expect(text.split('\r\n').filter((l) => l.includes('決定一筆離線對帳'))).toHaveLength(12);
  }, 60_000);

  it('報到站比控台晚回線（伺服器上那個人還沒報到）：照樣入帳，不算衝突', async () => {
    const { ev, ids } = await makeEvent('報到站晚回線', 3);
    const p = await prize(ev, '頭獎', 3);
    // 伺服器上有一位其實還沒報到（報到站還沒回線）：控台離線時是靠同步碼知道他到了
    const late = (await admin<{ id: string }>(`select app.attendee_insert($1, $2, jsonb_build_object('name', '晚到', 'employee_no', 'L1', 'category', 'employee', 'lottery_eligible', true), 'manual', $3, null) as id`, [orgId, ev, owner.id]))[0]!.id;
    const { off } = await offlineOf(ev);
    off.base.here.add(late);
    // 只剩他一個在獎池
    for (const id of ids) off.base.here.delete(id);
    const r = off.round(p);
    expect(r.winners.map((w) => w.attendee)).toEqual([late]);
    expect((await upload(ev, off.records)).json).toMatchObject({ added: 2, open: 0 });
    expect(await items(ev)).toEqual([]);
    expect(await admin('select attendee_id from winners where draw_id = $1', [r.draw])).toEqual([{ attendee_id: late }]);
  }, 60_000);

  it('只收這台裝置自己的紀錄；沒有憑證、沒帶裝置、格式不對都不收', async () => {
    const { ev } = await makeEvent('上傳權限', 3);
    const p = await prize(ev, '頭獎', 1);
    const { off } = await offlineOf(ev);
    off.round(p);
    expect((await call('POST', `/api/live/${ev}/offline/upload`, { body: { records: off.records } })).status).toBe(401);
    expect((await upload(ev, off.records, B)).status).toBe(400);
    expect((await live(ev, 'offline/upload', { records: off.records }, null)).status).toBe(409);
    // 空的一批收（控台傳完之後用來補做重算與通知），什麼都不新增
    expect((await upload(ev, [])).json).toMatchObject({ seq: 0, added: 0 });
    expect((await upload(ev, [off.records[1]!, off.records[0]!])).status).toBe(400);
    expect((await upload(ev, [{ ...off.records[0]!, kind: 'mystery' } as unknown as ControlRecord])).status).toBe(400);
    expect(await admin('select count(*)::int as n from control_records where event_id = $1', [ev])).toEqual([{ n: 0 }]);
    // 審查回歸：從來沒當過主控（沒下載過這場的離線資料）的控台，自己算一條紀錄也傳不上來
    const forged = new Offline(ev, off.base, off.epoch, [], B);
    forged.round(p);
    const refused = await upload(ev, forged.records, B);
    expect(refused.status, JSON.stringify(refused.json)).toBe(409);
    expect(refused.json).toMatchObject({ code: 'not_holder' });
    // 當過主控，但紀錄上的世代是它沒當過主控的：收下但不入帳，列進對帳
    const { off: mine } = await offlineOf(ev);
    const later = new Offline(ev, mine.base, mine.epoch + 5, [], A);
    later.round(p);
    expect((await upload(ev, later.records)).json).toMatchObject({ added: 2, seq: 2 });
    expect(await admin(`select result from control_records where event_id = $1 order by seq`, [ev])).toEqual([{ result: 'skipped:epoch' }, { result: 'skipped:epoch' }]);
    expect(await admin('select count(*)::int as n from draws where event_id = $1', [ev])).toEqual([{ n: 0 }]);
    // 別的公司的人拿不到對帳清單
    const stranger = await createUser('ctlsync-x');
    const other = (await asApp({ userId: stranger.id }, async (c) => (await c.query('select app.create_org($1) as id', ['別的公司'])).rows[0] as { id: string })).id;
    expect((await api('GET', `/api/events/${ev}/reconcile`, undefined, { user: stranger, org: other })).status).toBe(404);
  }, 60_000);

  it('備份檔匯入：原本那台不能用了，別台匯入備份檔一樣入帳；被改過的、別場活動的不收', async () => {
    const { ev } = await makeEvent('備份檔匯入', 4);
    const p = await prize(ev, '頭獎', 2);
    const { off, pack } = await offlineOf(ev);
    const r = off.round(p);
    const key = syncKeyBytes(pack.controlKey);
    const text = makeControlFile(key, { event: ev, code: 'ABC123', device: off.tag, made: new Date().toISOString(), records: off.records });
    const tampered = text.replace(r.winners[0]!.id, crypto.randomUUID());
    const imp = (event: string, file: string) => api('POST', `/api/events/${event}/control-import`, { file });
    expect((await imp(ev, tampered)).status).toBe(400);
    expect((await imp(ev, 'not json')).status).toBe(400);
    const other = await makeEvent('別場活動', 2);
    expect((await imp(other.ev, text)).status).toBe(400);
    // 審查回歸：報到站拿得到的同步金鑰做不出控台的備份檔
    expect(pack.controlKey).not.toBe(pack.syncKey);
    expect((await imp(ev, makeControlFile(syncKeyBytes(pack.syncKey), { event: ev, code: 'ABC123', device: off.tag, made: new Date().toISOString(), records: off.records }))).status).toBe(400);
    // 檔案裡的裝置沒有在這場當過主控：不收
    const stranger = new Offline(ev, off.base, off.epoch, [], B);
    stranger.round(p);
    expect((await imp(ev, makeControlFile(key, { event: ev, code: 'ABC123', device: stranger.tag, made: new Date().toISOString(), records: stranger.records }))).json)
      .toMatchObject({ code: 'not_holder' });
    // 別家公司的人匯入不了
    const outsider = await createUser('ctlsync-imp');
    const otherOrg = (await asApp({ userId: outsider.id }, async (c) => (await c.query('select app.create_org($1) as id', ['別的公司'])).rows[0] as { id: string })).id;
    expect((await api('POST', `/api/events/${ev}/control-import`, { file: text }, { user: outsider, org: otherOrg })).status).toBe(404);
    const done = await imp(ev, text);
    expect(done.json, JSON.stringify(done.json)).toMatchObject({ added: 2, records: 2, seq: 2 });
    expect((await imp(ev, text)).json).toMatchObject({ added: 0 });
    expect(await admin('select count(*)::int as n from winners where draw_id = $1', [r.draw])).toEqual([{ n: 2 }]);
    // 原本那台之後連上來：伺服器已經有了，不會重複
    expect((await upload(ev, off.records)).json).toMatchObject({ added: 0, seq: 2 });
  }, 60_000);
});

describe('六種列進對帳的情況（AC-OFF-06）', () => {
  it('得獎者已經被移出名單：列出來；作廢之後名額空出來', async () => {
    const { ev, ids } = await makeEvent('移出名單', 2);
    const p = await prize(ev, '頭獎', 1);
    const gone = (await admin<{ id: string }>(`select app.attendee_insert($1, $2, jsonb_build_object('name', '已離職', 'employee_no', 'G1', 'category', 'employee', 'lottery_eligible', true), 'manual', $3, null) as id`, [orgId, ev, owner.id]))[0]!.id;
    const { off } = await offlineOf(ev);
    off.base.here.add(gone);
    for (const id of ids) off.base.here.delete(id);
    const r = off.round(p);
    await admin('delete from attendees where id = $1', [gone]);
    expect((await upload(ev, off.records)).json).toMatchObject({ added: 2, open: 1 });
    const list = await items(ev);
    expect(list).toEqual([expect.objectContaining({ kind: 'removed_winner', status: 'open', winner: expect.objectContaining({ name: '已離職', voided: false }) })]);
    // 照樣入帳了（不自動刪）
    expect(await admin('select count(*)::int as n from winners where draw_id = $1 and not app.winner_voided(id)', [r.draw])).toEqual([{ n: 1 }]);
    expect((await api('POST', `/api/events/${ev}/reconcile/${list[0]!.id}`, { keep: false })).json).toEqual({ status: 'voided' });
    expect(await admin('select reason, return_to_pool from winner_actions where winner_id = $1', [r.winners[0]!.id])).toEqual([{ reason: 'ineligible', return_to_pool: false }]);
    expect((await items(ev))[0]).toMatchObject({ status: 'voided', winner: { voided: true } });
    expect(await admin("select detail->>'keep' as keep, detail->>'kind' as kind from audit_log where event_id = $1 and action = 'reconcile.decide'", [ev])).toEqual([{ keep: 'false', kind: 'removed_winner' }]);
    // 重傳、重掃不會再列一次
    await upload(ev, off.records);
    expect(await items(ev)).toHaveLength(1);
  }, 60_000);

  it('不可重複中獎的規則下同一人中了兩次、名額超出：離線資料下載之後線上又抽了', async () => {
    const { ev, ids, epoch } = await makeEvent('重複與超額', 1);
    const one = await prize(ev, '頭獎', 1);
    const two = await prize(ev, '二獎', 1);
    // 可以重複中獎的加碼獎（1 個名額）
    const extra = ((await ok(ev, 'draw/bonus', { epoch, request: crypto.randomUUID(), name: '加碼', quantity: 1, provider: null, repeat: true })).view as { prize: { id: string } }).prize.id;
    const { off } = await offlineOf(ev);
    // 下載之後，線上抽了二獎和加碼（都是唯一的那一位）
    for (const p of [two, extra]) {
      const sel = await ok(ev, 'draw/select', { prize: p, redraw: false });
      const started = await ok(ev, 'draw/start', { prize: p, epoch, request: crypto.randomUUID(), version: sel.version, count: 1, redraw: false });
      await ok(ev, 'draw/reveal', { draw: (started.view as { id: string }).id, epoch });
    }
    // 離線那台不知道：頭獎抽到同一個人（重複中獎）、加碼又抽一次（超額）
    const a = off.round(one);
    const b = off.round(extra);
    expect([a.winners[0]!.attendee, b.winners[0]!.attendee]).toEqual([ids[0], ids[0]]);
    expect((await upload(ev, off.records)).json).toMatchObject({ added: 4, open: 2 });
    const list = await items(ev);
    expect(list.map((i) => i.kind).sort()).toEqual(['double_win', 'over_quota']);
    // 輪次被線上用掉了：排到下一輪
    expect(await admin('select round, source from draws where prize_id = $1 order by round', [extra])).toEqual([{ round: 1, source: 'online' }, { round: 2, source: 'offline' }]);
    // 保留：什麼都不動
    const over = list.find((i) => i.kind === 'over_quota')!;
    expect(over.detail).toMatchObject({ quantity: 1, valid: 2 });
    expect(await admin('select winner_id from reconcile_items where id = $1', [over.id])).toEqual([{ winner_id: b.winners[0]!.id }]);
    expect((await api('POST', `/api/events/${ev}/reconcile/${over.id}`, { keep: true })).json).toEqual({ status: 'kept' });
    expect(await admin('select count(*)::int as n from winner_actions where event_id = $1', [ev])).toEqual([{ n: 0 }]);
    // 同一筆再決定一次：同樣的決定沒事，相反的不行
    expect((await api('POST', `/api/events/${ev}/reconcile/${over.id}`, { keep: true })).status).toBe(200);
    const again = await api('POST', `/api/events/${ev}/reconcile/${over.id}`, { keep: false });
    expect([again.status, again.json.code]).toEqual([409, 'reconcile_decided']);
    // 已經領獎的不能直接作廢
    // 列的是時間比較晚的那一筆（離線那台的時間比線上抽二獎早，所以列的是線上抽的二獎；審查回歸：線上的也要列）
    const dup = list.find((i) => i.kind === 'double_win')!;
    const later = (await admin<{ id: string }>('select id from winners where prize_id = $1', [two]))[0]!.id;
    expect(await admin('select winner_id from reconcile_items where id = $1', [dup.id])).toEqual([{ winner_id: later }]);
    await admin("insert into prize_claims (id, winner_id, org_id, event_id, kind, method) values (gen_random_uuid(), $1, $2, $3, 'claim', 'search')", [later, orgId, ev]);
    const blocked = await api('POST', `/api/events/${ev}/reconcile/${dup.id}`, { keep: false });
    expect([blocked.status, blocked.json.code]).toEqual([409, 'winner_claimed']);
    expect((await items(ev)).find((i) => i.id === dup.id)).toMatchObject({ status: 'open', winner: { claimed: true }, affected: 1, claimed: 1 });
  }, 60_000);

  it('審查回歸：線上那一輪在離線抽獎之後才開始、補傳之後才揭曉：揭曉時才列出重複中獎', async () => {
    const { ev, ids, epoch } = await makeEvent('補傳後線上揭曉', 1);
    const one = await prize(ev, '頭獎', 1);
    const two = await prize(ev, '二獎', 1);
    const { off } = await offlineOf(ev);
    expect(off.round(one).winners[0]!.attendee).toBe(ids[0]);
    // 線上開始抽二獎（伺服器還不知道離線那一輪），抽到同一位，但還沒揭曉
    const sel = await ok(ev, 'draw/select', { prize: two, redraw: false });
    const started = await ok(ev, 'draw/start', { prize: two, epoch, request: crypto.randomUUID(), version: sel.version, count: 1, redraw: false });
    const draw = (started.view as { id: string }).id;
    // 補傳：線上那一輪還沒揭曉，先不列
    expect((await upload(ev, off.records)).json).toMatchObject({ open: 0 });
    // 揭曉之後重掃：比較晚的是線上那一位，列出來
    await ok(ev, 'draw/reveal', { draw, epoch });
    await expect.poll(async () => (await items(ev)).map((i) => i.kind), { timeout: 5000 }).toEqual(['double_win']);
    expect(await admin("select w.draw_id from reconcile_items i join winners w on w.id = i.winner_id where i.event_id = $1", [ev])).toEqual([{ draw_id: draw }]);
  }, 60_000);

  it('主控被接手之後才上傳的離線抽獎：整輪列出來；作廢是那一輪每一位', async () => {
    const { ev } = await makeEvent('主控被接手', 4);
    const p = await prize(ev, '頭獎', 2);
    const { off } = await offlineOf(ev);
    const r = off.round(p);
    // 別台接手了
    expect((await live(ev, 'control/take', { expect: off.epoch }, B)).status).toBe(200);
    expect((await upload(ev, off.records)).json).toMatchObject({ added: 2, open: 1 });
    const [it] = await items(ev);
    expect(it).toMatchObject({ kind: 'stale_epoch', draw: { valid: 2 } });
    expect((await api('POST', `/api/events/${ev}/reconcile/${it!.id}`, { keep: false })).status).toBe(200);
    expect(await admin('select count(*)::int as n from winners where draw_id = $1 and app.winner_voided(id)', [r.draw])).toEqual([{ n: 2 }]);
    expect((await items(ev))[0]).toMatchObject({ status: 'voided', draw: { valid: 0 } });
  }, 60_000);

  it('紀錄不連續：中間少一筆、內容對不上雜湊、同一個序號內容不同、接不上的動作，都收下並列出來，其他照樣入帳', async () => {
    const { ev } = await makeEvent('紀錄不連續', 6);
    const p = await prize(ev, '參加獎', 6, 2);
    const { off } = await offlineOf(ev);
    const r1 = off.round(p);          // 1 抽、2 揭曉
    const r2 = off.round(p);          // 3 抽、4 揭曉
    off.void(r2.winners[0]!.id, 'absent', false); // 5
    const r3 = off.round(p);          // 6 抽、7 揭曉
    const rec = off.records;
    // 第 2 筆（揭曉）沒傳到；第 5 筆被改過（內容和雜湊對不上）
    const bad = { ...rec[4]!, data: rec[4]!.data.replace('absent', 'mistake') };
    const res = await upload(ev, [rec[0]!, rec[2]!, rec[3]!, bad, rec[5]!, rec[6]!]);
    // 伺服器回報的「收到第幾筆」只算從第 1 筆起連續、完整的（第 2 筆缺了：只到第 1 筆，控台不會清掉自己的紀錄）
    expect(res.json, JSON.stringify(res.json)).toMatchObject({ added: 6, seq: 1 });
    const rows = await admin<{ seq: number; linked: boolean; result: string; hash_ok: boolean }>('select seq, linked, result, hash_ok from control_records where event_id = $1 order by seq', [ev]);
    expect(rows).toEqual([
      { seq: 1, linked: true, result: 'ok', hash_ok: true },
      { seq: 3, linked: false, result: 'ok', hash_ok: true },
      { seq: 4, linked: true, result: 'ok', hash_ok: true },
      { seq: 5, linked: false, result: 'held', hash_ok: false },
      // 第 5 筆的雜湊是對的（被改的是內容），所以第 6 筆接得上
      { seq: 6, linked: true, result: 'ok', hash_ok: true },
      { seq: 7, linked: true, result: 'ok', hash_ok: true },
    ]);
    // 對不上雜湊的那一筆沒有入帳（沒有人被作廢）；其他的都入帳了
    expect(await admin('select count(*)::int as n from winner_actions where event_id = $1', [ev])).toEqual([{ n: 0 }]);
    expect(await admin('select count(*)::int as n from winners where event_id = $1', [ev])).toEqual([{ n: 6 }]);
    let list = await items(ev);
    expect(list.map((i) => [i.kind, i.detail.reason]).sort()).toEqual([['chain_gap', 'gap'], ['chain_gap', 'hash']]);
    // 之後補傳第 2 筆（同一個序號沒收過：收下）；第 1 筆換了內容再傳：不寫，列出來
    // 第 2 筆補到之後連到第 4 筆（第 5 筆內容壞了）
    expect((await upload(ev, [rec[1]!])).json).toMatchObject({ added: 1, seq: 4 });
    // 審查回歸：壞掉的第 5 筆，再傳一次完整的就換成完整的入帳，收到的序號接到最後
    expect((await upload(ev, [rec[4]!, rec[5]!, rec[6]!])).json).toMatchObject({ added: 1, seq: 7 });
    expect(await admin('select result, hash_ok from control_records where event_id = $1 and seq = 5', [ev])).toEqual([{ result: 'ok', hash_ok: true }]);
    expect(await admin('select count(*)::int as n from winner_actions where event_id = $1', [ev])).toEqual([{ n: 1 }]);
    const fake = chainControlLike(rec[0]!);
    expect((await upload(ev, [fake])).json).toMatchObject({ added: 0 });
    list = await items(ev);
    expect(list.filter((i) => i.detail.reason === 'different')).toHaveLength(1);
    expect(await admin('select hash from control_records where event_id = $1 and seq = 1', [ev])).toEqual([{ hash: rec[0]!.hash }]);
    // 缺的第 2 筆、壞掉的第 5 筆都補齊了：那兩項自動結案
    expect(list.filter((i) => i.status === 'open').map((i) => i.detail.reason)).toEqual(['different']);
    expect(list.filter((i) => i.status === 'cleared').map((i) => i.detail.reason).sort()).toEqual(['gap', 'hash']);

    // 作廢「第 3 筆接不上」（第 2 筆一直沒傳來）：那一台從第 3 筆之後抽出的人作廢，之前的（第一輪）不動
    const { ev: ev3 } = await makeEvent('一直少一筆', 4);
    const p3 = await prize(ev3, '參加獎', 4, 2);
    const { off: gone } = await offlineOf(ev3);
    const g1 = gone.round(p3);
    const g2 = gone.round(p3);
    await upload(ev3, gone.records.filter((x) => x.seq !== 2));
    const gap3 = (await items(ev3)).find((i) => i.detail.reason === 'gap')!;
    expect((await api('POST', `/api/events/${ev3}/reconcile/${gap3.id}`, { keep: false, sight: gap3.sight })).status).toBe(200);
    const voided = (await admin<{ id: string }>('select id from winners where event_id = $1 and app.winner_voided(id)', [ev3])).map((w) => w.id).sort();
    expect(voided).toEqual(g2.winners.map((w) => w.id).sort());
    expect(await admin('select count(*)::int as n from winners where draw_id = $1 and not app.winner_voided(id)', [g1.draw])).toEqual([{ n: 2 }]);

    // 接不上的動作：揭曉一輪伺服器上沒有的抽獎
    const { ev: ev2 } = await makeEvent('接不上的動作', 2);
    await offlineOf(ev2);
    const solo = new Offline(ev2, off.base, 1);
    solo.add('reveal', { draw: crypto.randomUUID(), prize: p, round: 1 });
    expect((await upload(ev2, solo.records)).json).toMatchObject({ added: 1, open: 1 });
    expect(await admin('select result from control_records where event_id = $1', [ev2])).toEqual([{ result: 'skipped:no_draw' }]);
    expect((await items(ev2))[0]).toMatchObject({ kind: 'chain_gap', detail: { reason: 'apply', kind: 'reveal' } });
  }, 60_000);

  it('可能重複的現場新增：兩站離線各新增同一位；作廢是比較晚的那一位取消報到，名單資料留著', async () => {
    const { ev } = await makeEvent('重複的現場新增', 1);
    const walk = async (name: string, source: 'online' | 'offline') => {
      const id = (await admin<{ id: string }>(`select app.attendee_insert($1, $2, jsonb_build_object('name', $4::text, 'category', 'guest'), 'walk_in', $3, null) as id`, [orgId, ev, owner.id, name]))[0]!.id;
      await admin(`insert into checkin_events (id, org_id, event_id, attendee_id, kind, method, source, occurred_at) values (gen_random_uuid(), $1, $2, $3, 'checkin', 'walk_in', $4, now())`, [orgId, ev, id, source]);
      return id;
    };
    const a = await walk('王小明', 'offline');
    const b = await walk(' 王小明 ', 'offline');
    // 都是線上新增的同名（工作人員當場看得到彼此）：不列
    await walk('李大華', 'online');
    await walk('李大華', 'online');
    expect((await admin<{ v: number }>('select app.reconcile_rescan($1) as v', [ev]))[0]!.v).toBe(1);
    const [it] = await items(ev);
    expect(it).toMatchObject({ kind: 'walkin_dup', people: [{ id: a, here: true }, { id: b, here: true }] });
    expect((await api('POST', `/api/events/${ev}/reconcile/${it!.id}`, { keep: false })).status).toBe(200);
    expect((await items(ev))[0]).toMatchObject({ status: 'voided', people: [{ id: a, here: true }, { id: b, here: false }] });
    expect(await admin('select count(*)::int as n from attendees where id = any($1::uuid[])', [[a, b]])).toEqual([{ n: 2 }]);
  }, 60_000);
});

describe('離線紀錄和伺服器資料對不起來、對帳之後的收尾（AC-OFF-06、AC-DRW-07）', () => {
  const start = async (ev: string, p: string, epoch: number) => {
    const sel = await ok(ev, 'draw/select', { prize: p, redraw: false });
    return ((await ok(ev, 'draw/start', { prize: p, epoch, request: crypto.randomUUID(), version: sel.version, count: (sel.view as { count: number }).count, redraw: false })).view as { id: string }).id;
  };
  const decide = (ev: string, id: string, keep: boolean, sight?: string) => api('POST', `/api/events/${ev}/reconcile/${id}`, { keep, sight });
  const actionOf = async (draw: string) => (await admin<{ action: string }>('select action from draw_actions where draw_id = $1', [draw]))[0]?.action;

  it('資格、規則、姓名和伺服器對不起來的離線抽獎：照樣入帳，逐項列進對帳', async () => {
    const { ev, ids } = await makeEvent('離線核對', 4);
    const p = await prize(ev, '頭獎', 1);
    const q = await prize(ev, '二獎', 1);
    const { off } = await offlineOf(ev);
    // 那台的資料和伺服器不一樣：名單上沒有抽獎資格的人、規則、姓名
    await admin('update attendees set lottery_eligible = false where id = $1', [ids[0]]);
    off.base.here.clear();
    off.base.here.add(ids[0]!);
    const r = off.round(p);
    expect(r.winners[0]!.attendee).toBe(ids[0]);
    off.base.here.add(ids[1]!);
    const prev = off.records.length;
    off.round(q);
    const data = JSON.parse(off.records[prev]!.data) as { draw: string; rules: Record<string, unknown>; winners: { n: string }[] };
    const again = new Offline(ev, off.base, off.epoch);
    for (const x of off.records.slice(0, prev)) again.add(x.kind, JSON.parse(x.data) as Record<string, unknown>);
    again.add('draw', { ...data, rules: { ...data.rules, requireCheckedIn: false }, winners: [{ ...data.winners[0]!, n: '別的名字' }] });
    again.add('reveal', { draw: data.draw, prize: q, round: 1 });
    expect((await upload(ev, again.records)).json).toMatchObject({ added: 4, open: 2 });
    const list = await items(ev);
    expect(list.map((i) => [i.kind, i.winner?.name ?? null, i.detail.reasons]).sort()).toEqual([
      ['offline_check', null, ['rules', 'name']], ['offline_check', '來賓1', ['ineligible']],
    ].sort());
    // 作廢：沒有資格的那一位記成資格不符；整輪的那一筆是那一輪每一位
    for (const i of list) expect((await decide(ev, i.id, false)).json).toEqual({ status: 'voided' });
    expect(await admin('select reason from winner_actions where winner_id = $1', [r.winners[0]!.id])).toEqual([{ reason: 'ineligible' }]);
    expect(await admin('select count(*)::int as n from winners where event_id = $1 and not app.winner_voided(id)', [ev])).toEqual([{ n: 0 }]);
  }, 60_000);

  it('那段時間沒有切換離線的紀錄：列進對帳；之後補報了離線就自動結案', async () => {
    const { ev } = await makeEvent('沒有離線紀錄', 3);
    const p = await prize(ev, '頭獎', 1);
    const { off } = await offlineOf(ev);
    await admin("update audit_log set action = 'test.hidden' where event_id = $1 and action = 'offline.enter'", [ev]);
    off.round(p);
    expect((await upload(ev, off.records)).json).toMatchObject({ added: 2, open: 1 });
    expect((await items(ev))[0]).toMatchObject({ kind: 'offline_check', status: 'open', detail: { reasons: ['no_offline'] } });
    await reportOffline(ev);
    expect((await admin<{ v: number }>('select app.reconcile_rescan($1) as v', [ev]))[0]!.v).toBe(0);
    expect((await items(ev))[0]).toMatchObject({ kind: 'offline_check', status: 'cleared' });
  }, 60_000);

  it('控台電腦的時鐘差很多：補報離線與上傳時照當下的差換算，不會列成沒有切換離線；先後照實際的時間', async () => {
    for (const diff of [-2 * 3600_000, 2 * 3600_000]) {
      const { ev, epoch } = await makeEvent(`時鐘差 ${diff}`, 4);
      // 活動早就建立了（時間會被收在活動建立之後，不能靠它蓋掉時鐘的差）
      await admin("update events set created_at = now() - interval '3 days' where id = $1", [ev]);
      const p = await prize(ev, '頭獎', 1);
      const { off } = await offlineOf(ev);
      await admin("delete from audit_log where event_id = $1 and action = 'offline.enter'", [ev]).catch(() => admin("update audit_log set action = 'test.hidden' where event_id = $1 and action = 'offline.enter'", [ev]));
      const deviceNow = () => Date.now() + diff;
      const since = new Date(deviceNow() - 60_000).toISOString();
      const set = await live(ev, 'offline/set', { on: true, source: 'synced', epoch, since, now: deviceNow() });
      expect(set.status, JSON.stringify(set.json)).toBe(200);
      const at = Date.parse((set.json.offline as { since: string }).since);
      expect(Math.abs(Date.now() - 60_000 - at)).toBeLessThan(10_000);
      off.shift(diff);
      off.round(p);
      const r = await live(ev, 'offline/upload', { records: off.records, now: deviceNow() });
      expect(r.json).toMatchObject({ added: 2, open: 0 });
      const [d] = await admin<{ off: number }>('select extract(epoch from (now() - started_at))::float as off from draws where event_id = $1', [ev]);
      expect(Math.abs(d!.off)).toBeLessThan(30);
    }
  }, 60_000);

  it('時鐘只快幾秒就補報離線：收在現在，不會被退回', async () => {
    const { ev, epoch } = await makeEvent('時鐘快幾秒', 2);
    const since = new Date(Date.now() + 20_000).toISOString();
    const set = await live(ev, 'offline/set', { on: true, source: 'synced', epoch, since, now: Date.now() + 25_000 });
    expect(set.status, JSON.stringify(set.json)).toBe(200);
  }, 60_000);

  it('主控被接手之後才上傳：同一輪只列「被接手」，不再多列一筆沒有切換離線', async () => {
    const { ev } = await makeEvent('接手後只列一筆', 4);
    const p = await prize(ev, '頭獎', 1);
    const { off } = await offlineOf(ev);
    await admin("update audit_log set action = 'test.hidden' where event_id = $1 and action = 'offline.enter'", [ev]);
    off.round(p);
    await ok(ev, 'control/take', { expect: off.epoch }, B);
    await upload(ev, off.records);
    expect((await items(ev)).filter((i) => i.status === 'open').map((i) => i.kind)).toEqual(['stale_epoch']);
  }, 60_000);

  it('得獎者被移出名單又補回（同一個員工編號與姓名）：自動結案；編號換了人就照樣列', async () => {
    const { ev, ids } = await makeEvent('移除又補回', 1);
    const p = await prize(ev, '頭獎', 1);
    const { off } = await offlineOf(ev);
    off.round(p);
    expect((await upload(ev, off.records)).json).toMatchObject({ added: 2, open: 0 });
    // 沒有報到紀錄的人才能移除
    await admin('delete from checkin_events where event_id = $1', [ev]);
    await admin('delete from attendees where id = $1', [ids[0]]);
    const rescan = async () => (await admin<{ v: number }>('select app.reconcile_rescan($1) as v', [ev]))[0]!.v;
    expect(await rescan()).toBe(1);
    const [item] = await items(ev);
    expect(item).toMatchObject({ kind: 'removed_winner', status: 'open' });
    const back = (name: string) => admin<{ id: string }>("select app.attendee_insert($1, $2, jsonb_build_object('name', $4::text, 'employee_no', 's1', 'category', 'employee', 'lottery_eligible', true), 'manual', $3, null) as id", [orgId, ev, owner.id, name]);
    const [other] = await back('另一位');
    expect(await rescan()).toBe(1);
    await admin('delete from attendees where id = $1', [other!.id]);
    await back('來賓1');
    // 畫面還是舊的就按作廢：先重算，已經解決的不作廢人
    expect((await decide(ev, item!.id, false)).json).toEqual({ status: 'cleared' });
    expect(await admin('select count(*)::int as n from winners where event_id = $1 and not app.winner_voided(id)', [ev])).toEqual([{ n: 1 }]);
  }, 60_000);

  it('線上開始、還沒揭曉就斷線，離線時整輪取消：回線後那一輪是取消，不能再揭曉，舞台跟著收掉', async () => {
    const { ev, epoch } = await makeEvent('離線取消線上那一輪', 5);
    const p = await prize(ev, '頭獎', 1);
    const draw = await start(ev, p, epoch);
    const { off } = await offlineOf(ev);
    const plan = planCancel(off.state(), draw, 'host');
    if (!plan.ok || plan.kind === null) throw new Error('離線規則不讓取消');
    off.add(plan.kind, plan.data as Record<string, unknown>);
    off.round(p);
    stage.showing[ev] = draw;
    expect((await upload(ev, off.records)).json).toMatchObject({ added: 3, open: 0 });
    expect(await actionOf(draw)).toBe('cancel');
    expect((await live(ev, 'draw/reveal', { draw, epoch })).json).toMatchObject({ code: 'draw_cancelled' });
    expect(await admin('select count(*)::int as n from app.valid_winners($1) v where v.prize_id = $2', [ev, p])).toEqual([{ n: 1 }]);
    await expect.poll(() => staged.filter((s) => s.eventId === ev).at(-1)).toMatchObject({ view: null, only: draw });
  }, 60_000);

  it('主控換過之後才傳上來的「取消線上那一輪」不照做，列進對帳', async () => {
    const { ev, epoch } = await makeEvent('舊主控的取消', 5);
    const p = await prize(ev, '頭獎', 1);
    const draw = await start(ev, p, epoch);
    const { off } = await offlineOf(ev);
    const plan = planCancel(off.state(), draw, 'host');
    if (!plan.ok || plan.kind === null) throw new Error('離線規則不讓取消');
    off.add(plan.kind, plan.data as Record<string, unknown>);
    expect((await live(ev, 'control/take', { expect: off.epoch }, B)).status).toBe(200);
    expect((await upload(ev, off.records)).json).toMatchObject({ added: 1, open: 1 });
    expect(await actionOf(draw)).toBeUndefined();
  }, 60_000);

  it('作廢還沒揭曉的離線那一輪：整輪取消，之後不能再揭曉', async () => {
    const { ev } = await makeEvent('作廢未揭曉', 4);
    const p = await prize(ev, '頭獎', 2);
    const { off } = await offlineOf(ev);
    const r = off.round(p, false, false);
    const took = await ok(ev, 'control/take', { expect: off.epoch }, B);
    expect((await upload(ev, off.records)).json).toMatchObject({ added: 1, open: 1 });
    const [it] = (await items(ev)) as (Item & { pending: number; affected: number })[];
    expect(it).toMatchObject({ kind: 'stale_epoch', pending: 1, affected: 0 });
    // 舊版的畫面不知道會取消整輪：請重新整理；看過新的說明才照做
    expect((await decide(ev, it!.id, false)).json).toMatchObject({ code: 'reconcile_changed' });
    expect(await actionOf(r.draw)).toBeUndefined();
    expect((await decide(ev, it!.id, false, it!.sight)).json).toEqual({ status: 'voided' });
    expect(await actionOf(r.draw)).toBe('cancel');
    expect((await live(ev, 'draw/reveal', { draw: r.draw, epoch: took.epoch }, B)).json).toMatchObject({ code: 'draw_cancelled' });
  }, 60_000);

  it('線上那一輪轉動中，離線紀錄補傳進來之後再取消：舞台照樣離開轉動畫面', async () => {
    const { ev, epoch } = await makeEvent('補傳後取消', 5);
    const p = await prize(ev, '頭獎', 1);
    const q = await prize(ev, '二獎', 1);
    const { off } = await offlineOf(ev);
    off.round(q);
    const draw = await start(ev, p, epoch);
    expect((await upload(ev, off.records)).status).toBe(200);
    const res = await ok(ev, 'draw/cancel', { draw, epoch, reason: 'mistake' });
    expect(res.stale).toBeUndefined();
    expect(res.view).toMatchObject({ phase: 'ready', prize: { id: p } });
    // 重送同一個取消：之後已經有別的抽獎，不動舞台
    expect(await ok(ev, 'draw/cancel', { draw, epoch, reason: 'mistake' })).toMatchObject({ view: null, stale: true });
  }, 60_000);

  it('重掃對帳和存獎項同時進行：不會互相卡死', async () => {
    const { ev } = await makeEvent('同時存獎項', 3);
    const p = await prize(ev, '頭獎', 1);
    const { off } = await offlineOf(ev);
    off.round(p);
    expect((await upload(ev, off.records)).status).toBe(200);
    // 讓這次重掃有東西要寫（寫對帳項目時要用到活動那一列）
    await admin("update audit_log set action = 'test.hidden' where event_id = $1 and action = 'offline.enter'", [ev]);
    // 存獎項的順序是先活動、再抽獎鎖：先拿活動，讓重掃開始等，再拿抽獎鎖
    await asAdmin(async (c) => {
      await c.query('begin');
      await c.query('select 1 from events where id = $1 for update', [ev]);
      const scan = admin<{ v: number }>('select app.reconcile_rescan($1) as v', [ev]);
      await new Promise((r) => setTimeout(r, 400));
      await c.query("set local lock_timeout = '3s'");
      await c.query("select pg_advisory_xact_lock(hashtextextended('fafa:draw:' || $1, 0))", [ev]);
      await c.query('commit');
      expect((await scan)[0]!.v).toBe(1);
    });
  }, 60_000);

  it('名額超出已經用別的方式處理掉：對帳那一筆自動結案，按作廢也不會把剩下唯一有效的人作廢', async () => {
    const { ev, epoch } = await makeEvent('超額已處理', 6);
    const p = await prize(ev, '頭獎', 1);
    const { off } = await offlineOf(ev);
    const online = await start(ev, p, epoch);
    await ok(ev, 'draw/reveal', { draw: online, epoch });
    // 離線那台抽到的是另一位（不然會多一筆重複中獎）
    off.base.here.delete((await admin<{ a: string }>('select attendee_id as a from winners where draw_id = $1', [online]))[0]!.a);
    const r = off.round(p);
    expect((await upload(ev, off.records)).json).toMatchObject({ open: 1 });
    const [it] = await items(ev);
    expect(it).toMatchObject({ kind: 'over_quota', detail: { quantity: 1, valid: 2 } });
    // 直接在資料庫作廢線上那一位（還沒重掃）：這時按下對帳的作廢
    const [w] = await admin<{ id: string }>('select id from winners where draw_id = $1', [online]);
    await admin("insert into winner_actions (winner_id, org_id, event_id, action, reason, return_to_pool, control_epoch) values ($1, $2, $3, 'void', 'absent', false, $4)", [w!.id, orgId, ev, epoch]);
    expect((await decide(ev, it!.id, false)).json).toEqual({ status: 'cleared' });
    expect(await admin('select id from winners where event_id = $1 and not app.winner_voided(id)', [ev])).toEqual([{ id: r.winners[0]!.id }]);
    // 重掃：不再超出就維持結案
    expect((await admin<{ v: number }>('select app.reconcile_rescan($1) as v', [ev]))[0]!.v).toBe(0);
  }, 60_000);

  it('對帳作廢的正好是舞台上那一輪：舞台的名單跟著更新；停在別輪就不動', async () => {
    const { ev } = await makeEvent('作廢更新舞台', 5);
    const p = await prize(ev, '頭獎', 2);
    const { off } = await offlineOf(ev);
    const r = off.round(p);
    expect((await live(ev, 'control/take', { expect: off.epoch }, B)).status).toBe(200);
    await upload(ev, off.records);
    const [it] = await items(ev);
    stage.showing[ev] = r.draw;
    expect((await decide(ev, it!.id, false)).status).toBe(200);
    await expect.poll(() => staged.filter((s) => s.eventId === ev).at(-1)).toMatchObject({
      showing: r.draw, view: { phase: 'revealed', id: r.draw, winners: [expect.objectContaining({ v: true }), expect.objectContaining({ v: true })] } });
  }, 60_000);

  it('離線進行時不能刪獎項；沒有網路時被刪掉的獎項，補傳時照當時的內容補回來，得獎者不會不見', async () => {
    const { ev, epoch } = await makeEvent('離線刪獎項', 4);
    const p = await prize(ev, '會被刪的獎', 1);
    await ok(ev, 'offline/set', { on: true, source: 'synced', epoch });
    const blocked = await api('DELETE', `/api/events/${ev}/prizes/${p}`);
    expect([blocked.status, blocked.json.code]).toEqual([409, 'prize_offline']);
    // 審查回歸（AC-ONE-09）：結果還在現場那台，伺服器不知道抽過沒有，公布的內容與資格先不能改；只加數量、補價值可以
    const saved = ((await api('GET', `/api/events/${ev}/prizes`)).json.prizes as Record<string, unknown>[]).find((x) => x.id === p)!;
    const edit = (body: object) => api('PUT', `/api/events/${ev}/prizes/${p}`, { ...saved, ...body });
    for (const body of [{ name: '偷改' }, { rules: { requireCheckedIn: false } }]) {
      const r = await edit(body);
      expect([r.status, r.json.code], JSON.stringify(body)).toEqual([409, 'prize_locked_offline']);
    }
    expect((await api('DELETE', `/api/events/${ev}/prizes/${p}/image`)).json.code).toBe('prize_locked_offline');
    expect((await edit({ value: 500 })).status).toBe(200);
    await ok(ev, 'offline/set', { on: false, epoch });
    // 那台斷線了、還沒報離線：伺服器不知道，刪得掉
    const { off } = await offlineOf(ev);
    const r = off.round(p);
    expect((await api('DELETE', `/api/events/${ev}/prizes/${p}`)).status).toBeLessThan(300);
    expect((await upload(ev, off.records)).json).toMatchObject({ added: 2, open: 1 });
    expect(await admin('select name, quantity, kind from prizes where id = $1', [p])).toEqual([{ name: '會被刪的獎', quantity: 1, kind: 'normal' }]);
    expect(await admin('select id from winners where draw_id = $1 and not app.winner_voided(id)', [r.draw])).toEqual([{ id: r.winners[0]!.id }]);
    expect((await items(ev))[0]).toMatchObject({ kind: 'offline_check', detail: { reasons: ['prize_deleted'] } });
    // 從來沒有過的獎項不會被補出來
    const { off: other } = await offlineOf((await makeEvent('沒有這個獎', 3)).ev);
    other.add('draw', { ...(JSON.parse(off.records[0]!.data) as Record<string, unknown>), draw: crypto.randomUUID(), prize: crypto.randomUUID(), request: crypto.randomUUID() });
    expect((await upload(other.ev, other.records)).json).toMatchObject({ open: 1 });
    expect(await admin('select result from control_records where event_id = $1', [other.ev])).toEqual([{ result: 'skipped:no_prize' }]);
  }, 60_000);

  it('得獎者被移出名單後重新匯入（同一個員工編號）：手機上還看得到他的獎；別的員工編號看不到', async () => {
    const { ev, epoch } = await makeEvent('重新匯入', 1);
    const p = await prize(ev, '頭獎', 1);
    // 這個獎不用報到就能抽，只抽貴賓（報到過的人不能移出名單）
    await admin(`update prizes set rules = rules || '{"requireCheckedIn": false, "categories": ["guest"]}' where id = $1`, [p]);
    const add = async (no: string, name = '貴賓甲') => (await admin<{ id: string }>(`select app.attendee_insert($1, $2, jsonb_build_object('name', $5::text, 'employee_no', $4::text, 'category', 'guest', 'lottery_eligible', true), 'manual', $3, null) as id`, [orgId, ev, owner.id, no, name]))[0]!.id;
    const prizesOf = async (id: string) => (await admin<{ v: { prize: string; state: string }[] }>('select app.attendee_prizes($1, $2, (select code_version from attendees where id = $2)) as v', [ev, id]))[0]!.v;
    const first = await add('V1');
    const draw = await start(ev, p, epoch);
    await ok(ev, 'draw/reveal', { draw, epoch });
    expect(await prizesOf(first)).toHaveLength(1);
    await admin('delete from attendees where id = $1', [first]);
    expect(await prizesOf(await add('v1 '))).toEqual([expect.objectContaining({ prize: '頭獎', state: 'won' })]);
    expect(await prizesOf(await add('V2'))).toEqual([]);
    // 同一個編號換了別人用：看不到前一位的獎
    await admin("delete from attendees where event_id = $1 and app.norm_employee_no(employee_no) = app.norm_employee_no('V1')", [ev]);
    expect(await prizesOf(await add('V1', '貴賓乙'))).toEqual([]);
  }, 60_000);

  it('抽獎前報到已經被取消的得獎者：列進對帳；從來沒有報到紀錄的不列（報到站可能還沒回線）', async () => {
    const { ev, ids } = await makeEvent('報到已取消', 2);
    const p = await prize(ev, '頭獎', 2);
    const { off: { base, epoch } } = await offlineOf(ev);
    // 控台下載資料之後：第一位在報到站取消報到；第二位的報到紀錄還沒傳到伺服器
    await admin("insert into checkin_events (id, org_id, event_id, attendee_id, kind, method, occurred_at) values (gen_random_uuid(), $1, $2, $3, 'cancel', 'search', now())", [orgId, ev, ids[0]]);
    await admin('delete from checkin_events where event_id = $1 and attendee_id = $2', [ev, ids[1]]);
    await new Promise((r) => setTimeout(r, 20));
    const off = new Offline(ev, base, epoch);
    off.round(p);
    expect((await upload(ev, off.records)).json).toMatchObject({ added: 2, open: 1 });
    expect((await items(ev)).map((i) => [i.kind, i.winner?.name, i.detail.reasons])).toEqual([['offline_check', '來賓1', ['uncheckedin']]]);
  }, 60_000);

  it('另一輪還在轉動：重複中獎的對帳要等它揭曉才列，不會先看出抽到誰', async () => {
    const { ev, epoch } = await makeEvent('轉動中的重複', 1);
    const p = await prize(ev, '頭獎', 1);
    const q = await prize(ev, '二獎', 1);
    const { off: before } = await offlineOf(ev);
    const online = await start(ev, p, epoch);
    await new Promise((r) => setTimeout(r, 20));
    const off = new Offline(ev, before.base, before.epoch);
    off.round(q);
    expect((await upload(ev, off.records)).json).toMatchObject({ added: 2, open: 0 });
    expect(await items(ev)).toEqual([]);
    await ok(ev, 'draw/reveal', { draw: online, epoch });
    await admin('select app.reconcile_rescan($1)', [ev]);
    expect((await items(ev)).map((i) => [i.kind, i.winner?.name])).toEqual([['double_win', '來賓1']]);
  }, 60_000);

  it('看完說明之後又補傳了別的得獎者：按作廢先請主辦重新確認，不會多作廢人', async () => {
    const { ev } = await makeEvent('確認後變多', 6);
    const p = await prize(ev, '參加獎', 6, 2);
    const { off } = await offlineOf(ev);
    off.round(p);
    off.round(p);
    off.round(p);
    const rec = off.records;
    await upload(ev, [rec[0]!, rec[2]!, rec[3]!]);
    const seen = (await items(ev)).find((i) => i.detail.reason === 'gap')!;
    await upload(ev, [rec[4]!, rec[5]!]);
    const late = await decide(ev, seen.id, false, seen.sight);
    // 舊版的畫面不會說看到的是哪一版：範圍會變大的這一種一律先擋
    const old = await decide(ev, seen.id, false);
    expect([old.status, old.json.code]).toEqual([409, 'reconcile_changed']);
    expect([late.status, late.json.code]).toEqual([409, 'reconcile_changed']);
    expect(await admin('select count(*)::int as n from winner_actions where event_id = $1', [ev])).toEqual([{ n: 0 }]);
    const now = (await items(ev)).find((i) => i.id === seen.id)!;
    expect((await decide(ev, seen.id, false, now.sight)).json).toEqual({ status: 'voided' });
    expect(await admin('select count(*)::int as n from winner_actions where event_id = $1', [ev])).toEqual([{ n: 4 }]);
  }, 60_000);

  it('看完說明之後名額超出的人數變了：按作廢先請主辦重新確認', async () => {
    const { ev } = await makeEvent('超出人數變多', 6);
    const p = await prize(ev, '頭獎', 4, 2);
    const { off } = await offlineOf(ev);
    off.round(p);
    off.round(p);
    await admin('update prizes set quantity = 1, per_draw = 1 where id = $1', [p]);
    await upload(ev, off.records.slice(0, 2));
    const seen = (await items(ev)).find((i) => i.kind === 'over_quota')!;
    expect(seen.detail).toEqual({ quantity: 1, valid: 2 });
    await upload(ev, off.records.slice(2));
    const late = await decide(ev, seen.id, false, seen.sight);
    expect([late.status, late.json.code]).toEqual([409, 'reconcile_changed']);
    const now = (await items(ev)).find((i) => i.id === seen.id)!;
    expect(now.detail).toEqual({ quantity: 1, valid: 4 });
    expect((await decide(ev, seen.id, false, now.sight)).json).toEqual({ status: 'voided' });
  }, 60_000);

  it('壞掉的那一筆先補傳、前面缺的後來才到：都補齊了就自動結案', async () => {
    const { ev } = await makeEvent('補傳的順序', 4);
    const p = await prize(ev, '參加獎', 4, 2);
    const { off } = await offlineOf(ev);
    off.round(p);
    off.round(p);
    const rec = off.records;
    await upload(ev, [rec[0]!, { ...rec[2]!, data: rec[2]!.data.replace('draw', 'drew') }]);
    await upload(ev, [rec[2]!]);
    expect((await items(ev)).filter((i) => i.status === 'open')).not.toEqual([]);
    expect((await upload(ev, [rec[1]!, rec[3]!])).json).toMatchObject({ seq: 4 });
    expect((await items(ev)).filter((i) => i.status === 'open')).toEqual([]);
  }, 60_000);

  it('重複中獎的另一筆已經作廢並放回獎池：剩下這一筆算數，按作廢只會結案', async () => {
    const { ev, epoch } = await makeEvent('重複已處理', 1);
    const p = await prize(ev, '頭獎', 1);
    const q = await prize(ev, '二獎', 1);
    const { off } = await offlineOf(ev);
    const online = await start(ev, p, epoch);
    await ok(ev, 'draw/reveal', { draw: online, epoch });
    await new Promise((r) => setTimeout(r, 20));
    off.round(q);
    expect((await upload(ev, off.records)).json).toMatchObject({ open: 1 });
    const [it] = await items(ev);
    expect(it).toMatchObject({ kind: 'double_win' });
    await admin("insert into winner_actions (winner_id, org_id, event_id, action, reason, return_to_pool, control_epoch) select id, org_id, event_id, 'void', 'mistake', true, $2 from winners where draw_id = $1", [online, epoch]);
    expect((await decide(ev, it!.id, false, it!.sight)).json).toEqual({ status: 'cleared' });
    expect(await admin('select count(*)::int as n from winners where event_id = $1 and not app.winner_voided(id)', [ev])).toEqual([{ n: 1 }]);
  }, 60_000);
});

/** 同一個序號、內容不同、自己的雜湊是對的（另一份紀錄） */
function chainControlLike(r: ControlRecord): ControlRecord {
  return chainControl(r.device, r.prev, { seq: r.seq, id: crypto.randomUUID(), kind: r.kind, at: r.at, since: r.since, epoch: r.epoch, data: r.data });
}
