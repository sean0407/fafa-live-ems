import { describe, expect, it } from 'vitest';
import {
  CONTROL_CHAIN_START, CONTROL_DEVICE, CONTROL_FILE_MAX_CHARS, boardPrize, controlDeviceTag, stageSample, chainControl, controlChainBreak, makeControlFile, offlinePool, offlineTeamView, parseControlRecord, pendingDraw,
  planBonus, planCancel, planClaim, planReveal, planSelect, planStart, planTeamCommand, planTeamStart, planUnclaim, planVoid, prizeNumbers, readControlFile,
  offlineStageBoard, reconcileHref, reconcileTarget, replayControl, replayTeamRows, resumeView, revealedView, searchWinners, tableTeams,
  type BaseDraw, type BasePerson, type BasePrize, type BaseQuiz, type ControlKind, type ControlRecord, type OfflineBase, type RandomBytes,
} from '../src/index.js';

const DEVICE = 'console-device-0001';
const uid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
let counter = 1000;
const fresh = () => uid(counter += 1);
/** 測試用的亂數：固定種子，結果可重現（正式程式用 crypto） */
const seeded = (seed: number): RandomBytes => (n) => {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; out[i] = (seed >> 16) & 0xff; }
  return out;
};
const person = (i: number, more: Partial<BasePerson> = {}): BasePerson => ({ id: uid(i), n: `來賓${i}`, e: `E${String(i).padStart(3, '0')}`, d: '業務部', c: 'employee', l: true, h: '2020-01-01', g: [], ...more });
const RULES = { requireEligible: true, categories: [], departments: [], tags: [], hiredOnOrBefore: null, requireCheckedIn: true, excludeWinners: true };
const prize = (i: number, more: Partial<BasePrize> = {}): BasePrize => ({ id: uid(500 + i), name: `獎項${i}`, quantity: 3, perDraw: 2, kind: 'normal', animation: 'slot', rules: RULES, version: 1, image: null, round: 0, ...more });
const base = (more: Partial<OfflineBase> = {}): OfflineBase => ({
  status: 'live', roster: Array.from({ length: 10 }, (_, i) => person(i + 1)), prizes: [prize(1), prize(2)], draws: [], lastSeq: 0, pendingDraw: null, here: null, ...more,
});

/** 像控台那樣：把一個動作寫成一筆紀錄接在後面 */
class Log {
  records: ControlRecord[] = [];
  /** 主控世代（測試裡可以中途換） */
  epoch = 3;
  constructor(readonly b: OfflineBase, readonly quizzes: BaseQuiz[] = []) {}
  get state() { return replayControl(this.b, this.records, this.quizzes); }
  add(kind: ControlKind, data: Record<string, unknown>) {
    const prev = this.records.at(-1)?.hash ?? CONTROL_CHAIN_START;
    this.records.push(chainControl(DEVICE, prev, { seq: this.records.length + 1, id: fresh(), kind, at: '2026-12-20T10:00:00.000Z', since: 30, epoch: this.epoch, data: JSON.stringify(data) }));
  }
  run<T>(p: { ok: true; kind: ControlKind | null; data?: Record<string, unknown>; result: T } | { ok: false; error: string }): T {
    if (!p.ok) throw new Error(p.error);
    if (p.kind) this.add(p.kind, p.data!);
    return p.result;
  }
  start(prizeId: string, redraw = false, seed = 7) {
    const sel = planSelect(this.b, this.state, prizeId, redraw);
    if (!sel.ok) throw new Error(sel.error);
    const count = sel.view.phase === 'ready' ? sel.view.count : 0;
    return this.run(planStart(this.b, this.state, { prize: prizeId, request: fresh(), version: sel.version, count, redraw, drawId: fresh(), winnerId: fresh, source: 'all' }, seeded(seed)));
  }
}
const errorOf = (p: { ok: boolean; error?: string }) => (p.ok ? null : p.error);

describe('控台的離線紀錄鏈', () => {
  it('一筆接一筆；改了內容、少一筆、順序不對都對得出來', () => {
    const log = new Log(base());
    log.start(uid(501));
    log.run(planReveal(log.state, log.state.draws[0]!.id));
    log.start(uid(502));
    expect(controlChainBreak(log.records)).toBe(-1);
    const changed = log.records.map((r, i) => (i === 0 ? { ...r, data: r.data.replace('來賓', '路人') } : r));
    expect(controlChainBreak(changed)).toBe(0);
    expect(controlChainBreak([log.records[0]!, log.records[2]!])).toBe(1);
    expect(controlChainBreak(log.records.slice(1))).toBe(0);
  });

  it('回線補傳之後接著記：從伺服器已入帳的最後一筆接下去也對得出來（T17）', () => {
    const log = new Log(base());
    log.start(uid(501));
    log.run(planReveal(log.state, log.state.draws[0]!.id));
    log.start(uid(502));
    const [first, ...rest] = log.records;
    expect(controlChainBreak(rest, { seq: first!.seq, hash: first!.hash })).toBe(-1);
    expect(controlChainBreak(rest, { seq: first!.seq, hash: 'f'.repeat(64) })).toBe(0);
    expect(controlChainBreak(rest.slice(1), { seq: first!.seq, hash: first!.hash })).toBe(0);
  });

  it('外面來的紀錄要格式正確才收', () => {
    const log = new Log(base());
    log.start(uid(501));
    const r = log.records[0]!;
    expect(parseControlRecord(JSON.parse(JSON.stringify(r)))).toEqual(r);
    expect(parseControlRecord({ ...r, kind: 'assign' })).toBeNull();
    expect(parseControlRecord({ ...r, seq: 0 })).toBeNull();
    expect(parseControlRecord({ ...r, data: 'not json' })).toBeNull();
    expect(parseControlRecord({ ...r, hash: 'xyz' })).toBeNull();
    expect(parseControlRecord({ ...r, device: 'a b' })).toBeNull();
    expect(parseControlRecord(null)).toBeNull();
  });
});

describe('離線抽獎', () => {
  it('開始時結果就定了，但回傳的畫面沒有得獎者；揭曉後才有', () => {
    const log = new Log(base());
    const r = log.start(uid(501));
    expect(r.view.phase).toBe('spinning');
    expect(JSON.stringify(r)).not.toContain('來賓');
    const d = pendingDraw(log.state)!;
    expect(d.winners).toHaveLength(2);
    expect(d.offline).toBe(true);
    // 控台重開後接回的畫面：還在轉，沒有名單也沒有動畫用的名字；舞台的那一份才有動畫用的名字
    expect(JSON.stringify(resumeView(log.state))).not.toContain('來賓');
    log.run(planReveal(log.state, d.id));
    const view = revealedView(log.state, log.state.draws[0]!);
    expect(view.winners.map((w) => w.n).sort()).toEqual(d.winners.map((w) => w.n).sort());
    expect(resumeView(log.state)?.phase).toBe('revealed');
    // 再揭曉一次不會多一筆紀錄
    const before = log.records.length;
    log.run(planReveal(log.state, d.id));
    expect(log.records.length).toBe(before);
  });

  it('同一份紀錄重算幾次都一樣（瀏覽器重開後接得回來）', () => {
    const log = new Log(base());
    log.start(uid(501));
    const copy = JSON.parse(JSON.stringify(log.records)) as ControlRecord[];
    expect(replayControl(log.b, copy)).toEqual(log.state);
    expect(log.state.skipped).toBe(0);
  });

  it('上一輪還沒揭曉不能再抽；同一個請求重送不會抽第二次', () => {
    const log = new Log(base());
    const sel = planSelect(log.b, log.state, uid(501), false);
    if (!sel.ok || sel.view.phase !== 'ready') throw new Error('select');
    const args = { prize: uid(501), request: fresh(), version: sel.version, count: sel.view.count, redraw: false, drawId: fresh(), winnerId: fresh, source: 'all' as const };
    log.run(planStart(log.b, log.state, args, seeded(1)));
    const again = planStart(log.b, log.state, { ...args, drawId: fresh() }, seeded(2));
    expect(again.ok && again.kind).toBe(null);
    expect(again.ok && again.result.repeat).toBe(true);
    expect(log.state.draws).toHaveLength(1);
    expect(errorOf(planStart(log.b, log.state, { ...args, request: fresh(), drawId: fresh() }, seeded(3)))).toBe('draw_pending');
    expect(errorOf(planSelect(log.b, log.state, uid(502), false))).toBe('draw_pending');
    // 同一個編號拿去抽別的獎項
    expect(errorOf(planStart(log.b, log.state, { ...args, prize: uid(502) }, seeded(3)))).toBe('request_conflict');
  });

  it('確認框看到的人數或設定和現在不一樣就不抽', () => {
    const log = new Log(base());
    const args = { prize: uid(501), request: fresh(), version: 1, count: 1, redraw: false, drawId: fresh(), winnerId: fresh, source: 'all' as const };
    expect(errorOf(planStart(log.b, log.state, args, seeded(1)))).toBe('draw_changed');
    expect(errorOf(planStart(log.b, log.state, { ...args, count: 2, version: 9 }, seeded(1)))).toBe('draw_changed');
    expect(log.records).toHaveLength(0);
  });

  it('中過獎的不再抽：同一個人、或同一個員工編號的另一筆名單都不會再中', () => {
    const roster = [person(1), person(2), person(3, { e: 'e001 ' }), person(4, { e: null })];
    const won: BaseDraw = { id: uid(900), p: uid(502), seq: 1, round: 1, count: 1, kind: 'draw', pz: { name: '獎項2', animation: 'slot', kind: 'normal', provider: null },
      w: [{ id: uid(901), a: uid(1), n: '來賓1', d: '業務部', e: 'E001', v: null, c: null }] };
    const b = base({ roster, draws: [won], lastSeq: 1 });
    const s = replayControl(b, []);
    // 來賓 1 中過；來賓 3 的員編正規化後和他一樣
    expect(offlinePool(b, s, s.prizes[0]!).sort()).toEqual([uid(2), uid(4)]);
    // 可以重複中獎的獎項不受影響
    const open = { ...b, prizes: [prize(1, { rules: { ...RULES, excludeWinners: false } })] };
    expect(offlinePool(open, replayControl(open, []), replayControl(open, []).prizes[0]!)).toHaveLength(4);
  });

  it('對不出是哪一位的得獎者作廢並放回：可能的那幾位都不再進同一個獎項，別的獎項可以', () => {
    const lost = (reason: string): BaseDraw => ({
      id: uid(701), p: uid(501), seq: 1, round: 1, count: 1, kind: 'draw', pz: { name: '獎項1', animation: 'slot', kind: 'normal', provider: null },
      w: [{ id: uid(711), a: '', n: '來賓1', d: '業務部', e: null, m: [uid(1), uid(2)], v: { r: reason, ret: true }, c: null }],
    } as BaseDraw);
    const pool = (reason: string, n: number) => {
      const b = base({ prizes: [prize(1), prize(2)], draws: [lost(reason)], lastSeq: 1 });
      const s = replayControl(b, []);
      return offlinePool(b, s, s.prizes[n]!);
    };
    expect(pool('absent', 0)).toHaveLength(8);
    expect(pool('absent', 0)).not.toContain(uid(1));
    expect(pool('absent', 1)).toHaveLength(10);
    // 操作錯誤：線上規則允許同獎再抽
    expect(pool('mistake', 0)).toHaveLength(10);
  });

  it('報到資料來源：只算已報到的，或全部名單都算已到', () => {
    const here = new Set([uid(1), uid(2), uid(3)]);
    const b = base({ here });
    const s = replayControl(b, []);
    expect(offlinePool(b, s, s.prizes[0]!).sort()).toEqual([uid(1), uid(2), uid(3)]);
    const all = base({ here: null });
    expect(offlinePool(all, replayControl(all, []), replayControl(all, []).prizes[0]!)).toHaveLength(10);
    // 不要求報到的獎項不看報到
    const loose = base({ here, prizes: [prize(1, { rules: { ...RULES, requireCheckedIn: false } })] });
    expect(offlinePool(loose, replayControl(loose, []), replayControl(loose, []).prizes[0]!)).toHaveLength(10);
  });

  it('資格規則：不可抽獎、類別、部門、標籤、到職日', () => {
    const roster = [person(1), person(2, { l: false }), person(3, { c: 'guest' }), person(4, { d: '財務部' }), person(5, { g: ['vip'] }), person(6, { h: '2025-06-01' }), person(7, { h: null })];
    const pools = (rules: Record<string, unknown>) => {
      const b = base({ roster, prizes: [prize(1, { rules: { ...RULES, ...rules } })] });
      const s = replayControl(b, []);
      return offlinePool(b, s, s.prizes[0]!).map((id) => Number.parseInt(id.slice(-4), 16)).sort((x, y) => x - y);
    };
    expect(pools({})).toEqual([1, 3, 4, 5, 6, 7]);
    expect(pools({ requireEligible: false })).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(pools({ categories: ['guest'] })).toEqual([3]);
    expect(pools({ departments: ['財務部'] })).toEqual([4]);
    expect(pools({ tags: ['vip'] })).toEqual([5]);
    expect(pools({ hiredOnOrBefore: '2024-12-31' })).toEqual([1, 3, 4, 5]);
  });

  it('整輪取消：還沒揭曉才能取消，取消後名額與獎池都還回去', () => {
    const log = new Log(base());
    log.start(uid(501));
    const d = pendingDraw(log.state)!;
    expect(prizeNumbers(log.state, log.state.prizes[0]!).left).toBe(1);
    expect(errorOf(planCancel(log.state, d.id, 'nope'))).toBe('bad_option');
    log.run(planCancel(log.state, d.id, 'mistake'));
    expect(prizeNumbers(log.state, log.state.prizes[0]!).left).toBe(3);
    expect(offlinePool(log.b, log.state, log.state.prizes[0]!)).toHaveLength(10);
    expect(resumeView(log.state)).toBeNull();
    expect(errorOf(planReveal(log.state, d.id))).toBe('draw_cancelled');
    // 重送的取消不再寫紀錄
    const before = log.records.length;
    expect(log.run(planCancel(log.state, d.id, 'mistake')).repeat).toBe(true);
    expect(log.records.length).toBe(before);
    // 下一輪的輪次接著編（取消的那一輪也佔一個號碼）
    log.start(uid(501));
    expect(pendingDraw(log.state)!.round).toBe(2);
    log.run(planReveal(log.state, pendingDraw(log.state)!.id));
    expect(errorOf(planCancel(log.state, log.state.draws[1]!.id, 'mistake'))).toBe('draw_revealed');
  });

  it('作廢與重抽：缺額只能用重抽補，被作廢的人不會被這個獎項再抽到', () => {
    const b = base({ roster: [person(1), person(2), person(3)], prizes: [prize(1, { quantity: 2, perDraw: 2 })] });
    const log = new Log(b);
    log.start(uid(501));
    const d = pendingDraw(log.state)!;
    // 還沒揭曉不能挑人作廢
    expect(errorOf(planVoid(b, log.state, d.winners[0]!.id, 'absent', false))).toBe('winner_not_found');
    log.run(planReveal(log.state, d.id));
    const gone = d.winners[0]!;
    expect(errorOf(planVoid(b, log.state, gone.id, 'because', false))).toBe('bad_option');
    log.run(planVoid(b, log.state, gone.id, 'absent', false));
    expect(revealedView(log.state, log.state.draws[0]!).winners.find((w) => w.id === gone.id)?.v).toBe(true);
    const n = prizeNumbers(log.state, log.state.prizes[0]!);
    expect(n).toMatchObject({ left: 1, vacant: 1 });
    expect(boardPrize(log.state, log.state.prizes[0]!)).toMatchObject({ next: 0, nextRedraw: 1 });
    // 一般的一輪不能用掉缺額
    expect(errorOf(planStart(b, log.state, { prize: uid(501), request: fresh(), version: 1, count: 1, redraw: false, drawId: fresh(), winnerId: fresh, source: 'all' }, seeded(1)))).toBe('redraw_needed');
    // 重抽：獎池只剩第三個人（另一位還佔著名額，被作廢的不能再被這個獎項抽到）
    expect(offlinePool(b, log.state, log.state.prizes[0]!)).toHaveLength(1);
    log.start(uid(501), true);
    const re = pendingDraw(log.state)!;
    expect(re.kind).toBe('redraw');
    expect(re.winners[0]!.attendee).not.toBe(gone.attendee);
    log.run(planReveal(log.state, re.id));
    expect(prizeNumbers(log.state, log.state.prizes[0]!)).toMatchObject({ left: 0, vacant: 0 });
    expect(errorOf(planSelect(b, log.state, uid(501), true))).toBe('no_vacancy');
    // 作廢過的再作廢一次不再寫紀錄
    const before = log.records.length;
    log.run(planVoid(b, log.state, gone.id, 'absent', false));
    expect(log.records.length).toBe(before);
  });

  it('作廢時放回獎池：別的獎項可以再抽到；原因是操作錯誤時這個獎項也可以', () => {
    const b = base({ roster: [person(1)], prizes: [prize(1, { quantity: 5, perDraw: 1 }), prize(2, { quantity: 5, perDraw: 1 })] });
    const log = new Log(b);
    log.start(uid(501));
    log.run(planReveal(log.state, pendingDraw(log.state)!.id));
    const w = log.state.draws[0]!.winners[0]!;
    log.run(planVoid(b, log.state, w.id, 'absent', true));
    expect(offlinePool(b, log.state, log.state.prizes[0]!)).toHaveLength(0);
    expect(offlinePool(b, log.state, log.state.prizes[1]!)).toHaveLength(1);
    const again = new Log(b);
    again.start(uid(501));
    again.run(planReveal(again.state, pendingDraw(again.state)!.id));
    again.run(planVoid(b, again.state, again.state.draws[0]!.winners[0]!.id, 'mistake', true));
    expect(offlinePool(b, again.state, again.state.prizes[0]!)).toHaveLength(1);
    // 沒放回獎池：別的獎項也不能再抽到他
    const kept = new Log(b);
    kept.start(uid(501));
    kept.run(planReveal(kept.state, pendingDraw(kept.state)!.id));
    kept.run(planVoid(b, kept.state, kept.state.draws[0]!.winners[0]!.id, 'absent', false));
    expect(offlinePool(b, kept.state, kept.state.prizes[1]!)).toHaveLength(0);
  });

  it('獎項抽完、沒有人可抽、活動沒開放或已結束都不抽', () => {
    const b = base({ roster: [person(1), person(2)], prizes: [prize(1, { quantity: 1, perDraw: 1 })] });
    const log = new Log(b);
    log.start(uid(501));
    log.run(planReveal(log.state, pendingDraw(log.state)!.id));
    const args = { prize: uid(501), request: fresh(), version: 1, count: 1, redraw: false, drawId: fresh(), winnerId: fresh, source: 'all' as const };
    expect(errorOf(planStart(b, log.state, args, seeded(1)))).toBe('prize_exhausted');
    const empty = base({ here: new Set() });
    expect(errorOf(planStart(empty, replayControl(empty, []), { ...args, count: 2 }, seeded(1)))).toBe('pool_empty');
    for (const [status, code] of [['draft', 'draw_not_open'], ['ended', 'event_closed'], ['readonly', 'event_closed']] as const) {
      const closed = base({ status });
      expect(errorOf(planStart(closed, replayControl(closed, []), { ...args, count: 2 }, seeded(1)))).toBe(code);
    }
    expect(errorOf(planStart(b, log.state, { ...args, prize: uid(599) }, seeded(1)))).toBe('prize_not_found');
  });

  it('切離線前在線上開始、還沒揭曉的那一輪：不能揭曉，只能整輪取消；取消前不能抽', () => {
    const b = base({ lastSeq: 4, pendingDraw: { id: uid(950), p: uid(501), seq: 4, round: 1, count: 2, kind: 'draw', name: '獎項1' }, prizes: [prize(1, { round: 1 }), prize(2)] });
    const log = new Log(b);
    expect(prizeNumbers(log.state, log.state.prizes[0]!).left).toBe(1);
    expect(errorOf(planSelect(b, log.state, uid(502), false))).toBe('draw_pending');
    expect(errorOf(planReveal(log.state, uid(950)))).toBe('offline_pending');
    expect(resumeView(log.state)?.phase).toBe('spinning');
    log.run(planCancel(log.state, uid(950), 'other'));
    expect(JSON.parse(log.records[0]!.data)).toMatchObject({ draw: uid(950), remote: true });
    expect(prizeNumbers(log.state, log.state.prizes[0]!).left).toBe(3);
    log.start(uid(501));
    // 序號與輪次接著伺服器的往下編
    expect(pendingDraw(log.state)).toMatchObject({ seq: 5, round: 2 });
  });

  it('現場加碼：新增獎項後照一般流程抽；重送不會多建一個', () => {
    const b = base();
    const log = new Log(b);
    const args = { request: fresh(), prizeId: fresh(), name: ' 董事長加碼 ', quantity: 2, provider: '董事長', repeat: false };
    const made = log.run(planBonus(b, log.state, args));
    expect(log.state.prizes.at(-1)).toMatchObject({ name: '董事長加碼', kind: 'bonus', quantity: 2, perDraw: 2, offline: true });
    const again = planBonus(b, log.state, { ...args, prizeId: fresh() });
    expect(again.ok && again.kind).toBe(null);
    expect(again.ok && again.result).toMatchObject({ prize: made.prize, stale: false });
    expect(errorOf(planBonus(b, log.state, { ...args, quantity: 3 }))).toBe('request_conflict');
    expect(errorOf(planBonus(b, log.state, { ...args, request: fresh(), name: '' }))).toBe('bad_prize');
    expect(errorOf(planBonus(b, log.state, { ...args, request: fresh(), quantity: 0 }))).toBe('bad_prize');
    log.start(made.prize);
    expect(pendingDraw(log.state)!.snap).toMatchObject({ name: '董事長加碼', kind: 'bonus', provider: '董事長' });
    // 之後才到的重送：獎項已經建好了，不動舞台
    const late = planBonus(b, log.state, args);
    expect(late.ok && late.result.stale).toBe(true);
    expect(errorOf(planBonus(b, log.state, { ...args, request: fresh() }))).toBe('draw_pending');
  });

  it('看不懂或接不上的紀錄不會被當真（算進 skipped）', () => {
    const log = new Log(base());
    log.start(uid(501));
    const d = pendingDraw(log.state)!;
    log.add('reveal', { draw: uid(777) });
    log.add('draw', { draw: d.id, prize: uid(501), seq: 9, round: 9, count: 1, winners: [{ id: fresh(), a: uid(1), n: 'x', d: '' }] });
    log.add('void', { winner: d.winners[0]!.id, reason: 'absent', returnToPool: false });
    const s = log.state;
    expect(s.skipped).toBe(3);
    expect(s.draws).toHaveLength(1);
    expect(s.draws[0]!.state).toBe('spinning');
  });
});

describe('離線領獎（控台核銷）', () => {
  const setup = () => {
    const b = base();
    const log = new Log(b);
    log.start(uid(501));
    log.run(planReveal(log.state, pendingDraw(log.state)!.id));
    return { b, log, w: log.state.draws[0]!.winners[0]! };
  };

  it('用姓名或員工編號找得獎者，標示已領取；已領的不能作廢，取消領取後才能', () => {
    const { b, log, w } = setup();
    expect(searchWinners(log.state, w.n).rows[0]).toMatchObject({ winner: w.id, state: 'won', prize: '獎項1', offline: true });
    expect(searchWinners(log.state, w.e!.toLowerCase()).rows).toHaveLength(1);
    expect(searchWinners(log.state, '沒有這個人').rows).toHaveLength(0);
    expect(searchWinners(log.state, '').rows).toHaveLength(2);
    const claim = fresh();
    log.run(planClaim(log.state, w.id, claim));
    expect(searchWinners(log.state, w.n).rows[0]).toMatchObject({ state: 'claimed', claim });
    expect(searchWinners(log.state, '').rows).toHaveLength(1);
    // 重複標示不再寫紀錄
    const before = log.records.length;
    log.run(planClaim(log.state, w.id, fresh()));
    expect(log.records.length).toBe(before);
    expect(errorOf(planVoid(b, log.state, w.id, 'absent', false))).toBe('winner_claimed');
    expect(errorOf(planUnclaim(log.state, w.id, fresh(), fresh()))).toBe('claim_changed');
    log.run(planUnclaim(log.state, w.id, claim, fresh()));
    expect(errorOf(planUnclaim(log.state, w.id, claim, fresh()))).toBe('not_claimed');
    log.run(planVoid(b, log.state, w.id, 'absent', false));
    expect(errorOf(planClaim(log.state, w.id, fresh()))).toBe('winner_void');
    expect(searchWinners(log.state, w.n).rows[0]!.state).toBe('void');
  });

  it('還沒揭曉的那一輪找不到人、也不能領', () => {
    const log = new Log(base());
    log.start(uid(501));
    const d = pendingDraw(log.state)!;
    expect(searchWinners(log.state, '來賓').rows).toHaveLength(0);
    expect(errorOf(planClaim(log.state, d.winners[0]!.id, fresh()))).toBe('winner_not_found');
  });

  it('切離線前在線上中的獎也能在控台核銷', () => {
    const won: BaseDraw = { id: uid(900), p: uid(501), seq: 1, round: 1, count: 1, kind: 'draw', pz: { name: '頭獎', animation: 'slot', kind: 'normal', provider: null },
      w: [{ id: uid(901), a: uid(1), n: '來賓1', d: '業務部', e: 'E001', v: null, c: null }] };
    const b = base({ draws: [won], lastSeq: 1 });
    const log = new Log(b);
    expect(searchWinners(log.state, 'E001').rows[0]).toMatchObject({ prize: '頭獎', offline: false, state: 'won' });
    log.run(planClaim(log.state, uid(901), fresh()));
    expect(searchWinners(log.state, 'E001').rows[0]!.state).toBe('claimed');
  });
});

describe('離線的舞台模式問答', () => {
  const quiz: BaseQuiz = { id: uid(700), name: '尾牙問答', version: 2, questions: [
    { id: uid(701), kind: 'single', text: '第一題', options: ['甲', '乙', '丙'], answer: 1, limit: 20, points: 'standard', image: null },
    { id: uid(702), kind: 'truefalse', text: '第二題', options: ['對', '錯'], answer: 0, limit: 10, points: 'double', image: null },
    { id: uid(703), kind: 'essay' },
  ] };

  it('開始、出題、公布答案、計分、加減分到結束，全部在這台算；重算結果一樣', () => {
    const log = new Log(base(), [quiz]);
    const game = fresh();
    expect(errorOf(planTeamStart(log.state, [quiz], { game, quiz: uid(799), teams: ['紅', '藍'], status: 'live' }))).toBe('quiz_not_found');
    expect(errorOf(planTeamStart(log.state, [quiz], { game, quiz: quiz.id, teams: ['紅'], status: 'live' }))).toBe('bad_teams');
    // 沒開放報到、已結束：不能開始（審查回歸）
    expect(errorOf(planTeamStart(log.state, [quiz], { game, quiz: quiz.id, teams: ['紅隊', '藍隊'], status: 'draft' }))).toBe('quiz_not_open');
    expect(errorOf(planTeamStart(log.state, [quiz], { game, quiz: quiz.id, teams: ['紅隊', '藍隊'], status: 'ended' }))).toBe('event_closed');
    expect(errorOf(planTeamStart(log.state, [quiz], { game, quiz: quiz.id, teams: ['紅隊', '藍隊'], status: '' }))).toBe('quiz_not_open');
    log.run(planTeamStart(log.state, [quiz], { game, quiz: quiz.id, teams: ['紅隊', '藍隊'], status: 'checkin_open' }));
    expect(errorOf(planTeamStart(log.state, [quiz], { game: fresh(), quiz: quiz.id, teams: ['紅', '藍'], status: 'live' }))).toBe('quiz_running');
    const step = () => log.state.team!.flow.step;
    log.run(planTeamCommand(log.state, game, { cmd: 'next' }, step()));
    // 舞台在公布答案之前看不到正解；控台看得到
    expect(offlineTeamView(log.state.team!, 'stage').answer).toBeUndefined();
    expect(offlineTeamView(log.state.team!, 'console').answer).toBe(1);
    // 連點兩下：第二下帶的是舊的步數，不算
    const old = step();
    log.run(planTeamCommand(log.state, game, { cmd: 'next' }, old));
    expect(errorOf(planTeamCommand(log.state, game, { cmd: 'next' }, old))).toBe('stale');
    expect(offlineTeamView(log.state.team!, 'stage').answer).toBe(1);
    log.run(planTeamCommand(log.state, game, { cmd: 'score', correct: [0] }, step()));
    log.run(planTeamCommand(log.state, game, { cmd: 'next' }, step()));
    log.run(planTeamCommand(log.state, game, { cmd: 'next' }, step()));
    log.run(planTeamCommand(log.state, game, { cmd: 'score', correct: [1] }, step()));
    log.run(planTeamCommand(log.state, game, { cmd: 'adjust', team: 0, delta: 5 }, step()));
    // 只有兩題能用（第三題格式不對）：第一題 10 分、第二題加倍 20 分
    expect(offlineTeamView(log.state.team!, 'stage')).toMatchObject({ total: 2, totals: [15, 20], phase: 'scores' });
    log.run(planTeamCommand(log.state, game, { cmd: 'next' }, step()));
    log.run(planTeamCommand(log.state, game, { cmd: 'next' }, step()));
    expect(log.state.team).toMatchObject({ ended: true });
    expect(errorOf(planTeamCommand(log.state, game, { cmd: 'next' }, step()))).toBe('no_game');
    expect(log.state.skipped).toBe(0);
    // 每一步的紀錄帶著當下的總分（回線後補傳用）
    expect(JSON.parse(log.records.at(-1)!.data)).toMatchObject({ game, totals: [15, 20], phase: 'ended' });
    // 伺服器補傳時照紀錄重算分數（T17）：和這台算的一樣；不同主控世代、還沒開始就送來的指令、重複的開始都略過
    const rows = log.records.filter((r) => r.kind === 'team_start' || r.kind === 'team')
      .map((r) => ({ kind: r.kind, epoch: r.epoch, data: { questions: quiz.questions, ...(JSON.parse(r.data) as object) } }));
    const again = replayTeamRows(rows);
    expect(again).toMatchObject({ applied: rows.length, skipped: 0 });
    expect(again!.flow).toEqual(log.state.team!.flow);
    const noisy = replayTeamRows([rows[1]!, ...rows, rows[0]!, { ...rows[1]!, epoch: rows[1]!.epoch + 1 }, { kind: 'team', epoch: rows[1]!.epoch, data: null }]);
    expect(noisy).toMatchObject({ applied: rows.length, skipped: 4 });
    expect(noisy!.flow).toEqual(log.state.team!.flow);
    expect(replayTeamRows(rows.slice(1))).toBeNull();
    expect(replayTeamRows([{ ...rows[0]!, data: { ...rows[0]!.data, teams: ['只有一隊'] } }])).toBeNull();
    // 結束後可以再開一場
    log.run(planTeamStart(log.state, [quiz], { game: fresh(), quiz: quiz.id, teams: ['一', '二'], status: 'live' }));
    expect(log.state.team).toMatchObject({ ended: false });
  });

  it('AC-GAM-07、12 支援前線離線玩：出題直接計分，倒數從那一筆的時間算；補傳重算的分數一樣', () => {
    const tasks: BaseQuiz = { id: uid(790), name: '支援前線', version: 1, questions: ['一支口紅', '兩副眼鏡'].map((text, i) => ({ id: uid(791 + i), kind: 'task' as const, text, options: [], answer: 0, limit: 60, points: 'standard' as const, image: null })) };
    const log = new Log(base(), [tasks]);
    const game = fresh();
    log.run(planTeamStart(log.state, [tasks], { game, quiz: tasks.id, teams: ['1', '2'], status: 'live' }));
    const step = () => log.state.team!.flow.step;
    log.run(planTeamCommand(log.state, game, { cmd: 'next' }, step()));
    expect(offlineTeamView(log.state.team!, 'stage')).toMatchObject({ kind: 'supply', phase: 'question', at: Date.parse('2026-12-20T10:00:00.000Z'), q: { kind: 'task', text: '一支口紅', limit: 60 } });
    expect(offlineTeamView(log.state.team!, 'console').answer).toBeUndefined();
    log.run(planTeamCommand(log.state, game, { cmd: 'score', correct: [1] }, step()));
    log.run(planTeamCommand(log.state, game, { cmd: 'next' }, step()));
    log.run(planTeamCommand(log.state, game, { cmd: 'score', correct: [1] }, step()));
    log.run(planTeamCommand(log.state, game, { cmd: 'end' }, step()));
    log.run(planTeamCommand(log.state, game, { cmd: 'next' }, step()));
    expect(log.state).toMatchObject({ skipped: 0, team: { ended: true } });
    const rows = log.records.map((r) => ({ kind: r.kind, epoch: r.epoch, data: { questions: tasks.questions, ...(JSON.parse(r.data) as object) } }));
    expect(replayTeamRows(rows)).toMatchObject({ skipped: 0, flow: { points: [[0, 10], [0, 10]] } });
  });

  it('依桌次分隊：名單上的桌次照數字排', () => {
    expect(tableTeams([{ t: '10' }, { t: '2' }, { t: ' 2 ' }, { t: null }, { t: '主桌' }])).toEqual(['2', '10', '主桌']);
  });
});

describe('控台的備份檔', () => {
  const key = new Uint8Array(32).fill(7);
  it('匯出的檔案和這台的紀錄一模一樣；被改過、別場活動、金鑰不對都讀不進來', () => {
    const log = new Log(base());
    log.start(uid(501));
    log.run(planReveal(log.state, pendingDraw(log.state)!.id));
    const text = makeControlFile(key, { event: uid(1), code: 'ABC123', device: DEVICE, made: '2026-12-20T10:05:00.000Z', records: log.records });
    const back = readControlFile(key, uid(1), text);
    if ('error' in back) throw new Error(back.error);
    expect(back.records).toEqual(log.records);
    expect(replayControl(log.b, back.records)).toEqual(log.state);
    expect(readControlFile(key, uid(2), text)).toEqual({ error: 'event' });
    expect(readControlFile(new Uint8Array(32).fill(8), uid(1), text)).toEqual({ error: 'mac' });
    expect(readControlFile(key, uid(1), text.replace('來賓', '路人'))).toEqual({ error: 'chain' });
    const cut = JSON.parse(text) as { records: unknown[] };
    cut.records.pop();
    expect(readControlFile(key, uid(1), JSON.stringify(cut))).toEqual({ error: 'mac' });
    expect(readControlFile(key, uid(1), 'x')).toEqual({ error: 'format' });
    // 回線補傳過一部分之後再匯出：從中間的序號開始也讀得進來（T17）
    const tail = readControlFile(key, uid(1), makeControlFile(key, { event: uid(1), code: 'ABC123', device: DEVICE, made: 'x', records: log.records.slice(1) }));
    if ('error' in tail) throw new Error(tail.error);
    expect(tail.records).toEqual(log.records.slice(1));
    // 沒有紀錄也能匯出
    const none = readControlFile(key, uid(1), makeControlFile(key, { event: uid(1), code: 'ABC123', device: DEVICE, made: 'x', records: [] }));
    expect('error' in none ? none.error : none.records).toEqual([]);
  });
});

describe('審查回歸（T16）', () => {
  const quiz: BaseQuiz = { id: uid(700), name: '尾牙問答', version: 2, questions: [
    { id: uid(701), kind: 'single', text: '第一題', options: ['甲', '乙'], answer: 1, limit: 20, points: 'standard', image: null },
    { id: uid(702), kind: 'truefalse', text: '第二題', options: ['對', '錯'], answer: 0, limit: 10, points: 'double', image: null },
  ] };

  it('紀錄與備份用的裝置代號不是裝置編號本身（那是認主控用的通行碼）', () => {
    const raw = 'my-secret-device-passcode-0001';
    const tag = controlDeviceTag(uid(1), raw);
    expect(tag).toMatch(CONTROL_DEVICE);
    expect(tag).not.toContain(raw);
    expect(controlDeviceTag(uid(1), raw)).toBe(tag);
    // 換一場活動代號就不一樣：不能拿來跨活動認同一台
    expect(controlDeviceTag(uid(2), raw)).not.toBe(tag);
  });

  it('主控換過手之後：舊世代還沒揭曉的那一輪不能揭曉，只能整輪取消；舊世代已揭曉的人仍然不會再被抽到', () => {
    const b = base({ roster: [person(1), person(2), person(3)], prizes: [prize(1, { quantity: 2, perDraw: 1 }), prize(2, { perDraw: 1 })] });
    const log = new Log(b);
    log.start(uid(501));
    const first = pendingDraw(log.state)!;
    log.run(planReveal(log.state, first.id, 3));
    log.start(uid(502));
    const old = pendingDraw(log.state)!;
    expect(old.epoch).toBe(3);
    // 主控被接手再拿回來：世代變了
    log.epoch = 5;
    expect(errorOf(planReveal(log.state, old.id, 5))).toBe('offline_stale');
    expect(log.records).toHaveLength(3);
    log.run(planCancel(log.state, old.id, 'other'));
    // 舊世代已經揭曉的那一位還是算中過獎
    const pool = offlinePool(b, log.state, log.state.prizes[1]!);
    expect(pool).not.toContain(first.winners[0]!.attendee);
    expect(pool).toHaveLength(2);
    // 新世代照常抽、照常揭曉
    log.start(uid(502));
    log.run(planReveal(log.state, pendingDraw(log.state)!.id, 5));
    expect(log.state.skipped).toBe(0);
  });

  it('主控換過手之後：舊世代沒結束的問答不能再計分，可以另開一場', () => {
    const log = new Log(base(), [quiz]);
    log.run(planTeamStart(log.state, [quiz], { game: fresh(), quiz: uid(700), teams: ['紅', '藍'], status: 'live' }, 3));
    const game = log.state.team!.game;
    log.run(planTeamCommand(log.state, game, { cmd: 'next' }, log.state.team!.flow.step, 3));
    log.epoch = 4;
    expect(errorOf(planTeamCommand(log.state, game, { cmd: 'next' }, log.state.team!.flow.step, 4))).toBe('offline_stale');
    expect(errorOf(planTeamStart(log.state, [quiz], { game: fresh(), quiz: uid(700), teams: ['紅', '藍'], status: 'live' }, 3))).toBe('quiz_running');
    log.run(planTeamStart(log.state, [quiz], { game: fresh(), quiz: uid(700), teams: ['綠', '黃'], status: 'live' }, 4));
    expect(log.state.team).toMatchObject({ epoch: 4, ended: false });
    expect(log.state.team!.game).not.toBe(game);
    expect(log.state.skipped).toBe(0);
  });

  it('資料包裡同一輪同時在「已揭曉」和「還沒揭曉」：以已揭曉為準，不會卡住', () => {
    const draw: BaseDraw = { id: uid(950), p: uid(501), seq: 4, round: 1, count: 1, kind: 'draw', pz: { name: '獎項1', animation: 'slot', kind: 'normal', provider: null },
      w: [{ id: uid(960), a: uid(1), n: '來賓1', d: '業務部', e: 'E001', v: null, c: null }] };
    const b = base({ lastSeq: 4, draws: [draw], pendingDraw: { id: uid(950), p: uid(501), seq: 4, round: 1, count: 1, kind: 'draw', name: '獎項1' }, prizes: [prize(1, { round: 1 }), prize(2)] });
    const log = new Log(b);
    expect(log.state.draws).toHaveLength(1);
    expect(pendingDraw(log.state)).toBeNull();
    expect(prizeNumbers(log.state, log.state.prizes[0]!).left).toBe(2);
    log.start(uid(501));
    expect(pendingDraw(log.state)).toMatchObject({ seq: 5, round: 2 });
  });

  it('重算時「開始抽獎」那一筆也要過最低條件：上一輪沒揭曉、同一個請求、超過名額、同一輪同一人兩次的都不收', () => {
    const b = base({ prizes: [prize(1, { quantity: 2, perDraw: 2 }), prize(2)] });
    const log = new Log(b);
    log.start(uid(501));
    const first = JSON.parse(log.records[0]!.data) as Record<string, unknown> & { winners: { id: string; a: string }[] };
    // 上一輪還沒揭曉就又來一筆開始
    log.add('draw', { ...first, draw: fresh(), request: fresh(), prize: uid(502), winners: first.winners.map((w) => ({ ...w, id: fresh() })) });
    expect(log.state.skipped).toBe(1);
    log.records.pop();
    log.run(planReveal(log.state, pendingDraw(log.state)!.id));
    // 同一個請求
    log.add('draw', { ...first, draw: fresh(), prize: uid(502), winners: first.winners.map((w) => ({ ...w, id: fresh() })) });
    expect(log.state.skipped).toBe(1);
    log.records.pop();
    // 名額已經用完
    log.add('draw', { ...first, draw: fresh(), request: fresh(), round: 2, seq: 2, winners: first.winners.map((w) => ({ ...w, id: fresh() })) });
    expect(log.state.skipped).toBe(1);
    expect(prizeNumbers(log.state, log.state.prizes[0]!).left).toBe(0);
    log.records.pop();
    // 同一輪同一個人出現兩次
    log.add('draw', { ...first, draw: fresh(), request: fresh(), prize: uid(502), winners: [{ ...first.winners[0]!, id: fresh() }, { ...first.winners[0]!, id: fresh() }] });
    expect(log.state.skipped).toBe(1);
  });

  it('壞掉的問答紀錄不會讓整串重算丟例外', () => {
    const log = new Log(base(), [quiz]);
    log.run(planTeamStart(log.state, [quiz], { game: fresh(), quiz: uid(700), teams: ['紅', '藍'], status: 'live' }));
    const game = log.state.team!.game;
    log.add('team', { game, step: 1 });
    log.add('team', { game, step: 1, cmd: null });
    log.add('team', { game, step: 1, cmd: { cmd: 'fly' } });
    expect(() => log.state).not.toThrow();
    expect(log.state.skipped).toBe(3);
    expect(errorOf(planTeamCommand(log.state, game, { cmd: 'fly' } as never, 1))).toBe('bad_option');
    expect(errorOf(planTeamCommand(log.state, game, null as never, 1))).toBe('bad_option');
  });

  it('問答的題目用開始當下記下來的那一份：之後題庫改配分、刪題、整份刪掉，重算的分數都不變', () => {
    const log = new Log(base(), [quiz]);
    log.run(planTeamStart(log.state, [quiz], { game: fresh(), quiz: uid(700), teams: ['紅', '藍'], status: 'live' }));
    const game = log.state.team!.game;
    const send = (cmd: Parameters<typeof planTeamCommand>[2]) => log.run(planTeamCommand(log.state, game, cmd, log.state.team!.flow.step));
    send({ cmd: 'next' });
    send({ cmd: 'next' });
    send({ cmd: 'score', correct: [0] });
    const totals = offlineTeamView(log.state.team!, 'console').totals;
    expect(totals).toEqual([10, 0]);
    const doubled: BaseQuiz = { ...quiz, version: 3, questions: [{ ...(quiz.questions[0] as object), points: 'double' }] };
    for (const now of [[doubled], []]) {
      const again = replayControl(log.b, log.records, now);
      expect(again.skipped).toBe(0);
      expect(offlineTeamView(again.team!, 'console').totals).toEqual(totals);
      expect(again.team!.questions).toHaveLength(2);
      expect(again.team!.name).toBe('尾牙問答');
    }
  });

  it('領獎搜尋：員工編號完全相同的排最前面（就算有 20 筆以上只是包含這串字）；姓名很長也用完整的找', () => {
    const tail = '很長的名字'.repeat(11);
    const roster = [person(1, { e: '123', n: `甲${tail}尾巴一` }), ...Array.from({ length: 24 }, (_, i) => person(i + 2, { e: `123${i}`, n: `A來賓${i}` })), person(30, { e: 'Z9', n: `甲${tail}尾巴二` })];
    const b = base({ roster, prizes: [prize(1, { quantity: 30, perDraw: 30 })] });
    const log = new Log(b);
    log.start(uid(501));
    log.run(planReveal(log.state, pendingDraw(log.state)!.id));
    const one = log.state.draws[0]!.winners.find((w) => w.e === '123')!;
    // 已領取的本來排後面
    log.run(planClaim(log.state, one.id, fresh()));
    const found = searchWinners(log.state, '123');
    expect(found.more).toBe(true);
    expect(found.rows[0]).toMatchObject({ winner: one.id, state: 'claimed', claimOffline: true });
    // 兩個人的姓名前 40 個字一樣：用後面的字找得到對的那一位
    expect(searchWinners(log.state, '尾巴二').rows.map((r) => r.employeeNo)).toEqual(['Z9']);
    // 畫面上的名字還是截短的
    expect(revealedView(log.state, log.state.draws[0]!).winners.every((w) => w.n.length <= 40)).toBe(true);
  });

  it('資格設定讀不懂的獎項離線時抽不到人（不拿放寬的規則代替）', () => {
    const b = base({ prizes: [prize(1, { rules: { ...RULES, departments: '業務部' } }), prize(2)] });
    const log = new Log(b);
    expect(offlinePool(b, log.state, log.state.prizes[0]!)).toEqual([]);
    expect(errorOf(planStart(b, log.state, { prize: uid(501), request: fresh(), version: 1, count: 2, redraw: false, drawId: fresh(), winnerId: fresh, source: 'all' }, seeded(1)))).toBe('pool_empty');
    expect(offlinePool(b, log.state, log.state.prizes[1]!)).toHaveLength(10);
  });

  it('動畫用的名字不寫進紀錄；舞台要用時另外從已報到的人取', () => {
    const b = base({ here: new Set([uid(1), uid(2), uid(3)]) });
    const log = new Log(b);
    log.start(uid(501));
    expect(JSON.parse(log.records[0]!.data)).not.toHaveProperty('sample');
    const names = stageSample(b, seeded(3));
    expect(names.sort()).toEqual(['來賓1', '來賓2', '來賓3']);
  });

  it('備份檔的活動代碼與製作時間也算進檢查碼；大到讀不回來的不產生', () => {
    const key = new Uint8Array(32).fill(7);
    const log = new Log(base());
    log.start(uid(501));
    const text = makeControlFile(key, { event: uid(1), code: 'ABC123', device: DEVICE, made: '2026-12-20T10:05:00.000Z', records: log.records });
    expect(readControlFile(key, uid(1), text.replace('ABC123', 'ABC124'))).toEqual({ error: 'mac' });
    expect(readControlFile(key, uid(1), text.replace('10:05:00', '10:06:00'))).toEqual({ error: 'mac' });
    const big = { ...log.records[0]!, data: JSON.stringify({ x: 'y'.repeat(190_000) }) };
    expect(() => makeControlFile(key, { event: uid(1), code: 'ABC123', device: DEVICE, made: 'x', records: Array.from({ length: Math.ceil(CONTROL_FILE_MAX_CHARS / 190_000) + 1 }, () => big) })).toThrow('too_large');
  });
});

describe('對帳連結（T17：控台的連結原本指到後台沒有的網址）', () => {
  it('控台產生的連結，後台讀得回同一場活動', () => {
    const id = '0f8b6c2e-1d3a-4b5c-9e7f-a1b2c3d4e5f6';
    const href = reconcileHref(id);
    expect(href.startsWith('/app/#')).toBe(true);
    expect(reconcileTarget(new URL(href, 'https://x.test').hash)).toBe(id);
  });
  it('其他的 # 不理', () => {
    for (const h of ['', '#reconcile', '#reconcile:abc', '#reconcile:0f8b6c2e-1d3a-4b5c-9e7f-a1b2c3d4e5f6x', '#other:0f8b6c2e-1d3a-4b5c-9e7f-a1b2c3d4e5f6']) expect(reconcileTarget(h)).toBeNull();
  });
});

describe('離線時舞台的規則與得獎者總覽（T11c）', () => {
  it('只列已揭曉、沒作廢的得獎者，依獎項順序分組；編號只留末三碼', () => {
    const log = new Log(base({ prizes: [prize(1), prize(2, { rules: { ...RULES, requireCheckedIn: false } })] }));
    log.start(uid(502));
    const d2 = log.state.draws[0]!;
    log.run(planReveal(log.state, d2.id));
    log.start(uid(501));
    const d1 = log.state.draws.find((d) => d.prize === uid(501))!;
    log.run(planReveal(log.state, d1.id));
    const voided = d1.winners[0]!;
    log.run(planVoid(log.b, log.state, voided.id, 'absent', false));
    // 還沒揭曉的一輪不算
    log.start(uid(502));
    const board = offlineStageBoard(log.state, null);
    expect(board.winners.map((g) => g.prize)).toEqual(['獎項1', '獎項2']);
    expect(board.winners[0]!.list.map((w) => w.id)).toEqual(d1.winners.slice(1).map((w) => w.id));
    expect(board.winners[1]!.list).toHaveLength(d2.winners.length);
    for (const w of board.winners.flatMap((g) => g.list)) expect(w.e).toMatch(/^\d{3}$/);
    expect(board.rules[0]).toBe('「獎項1」要報到、人在現場才抽得到；其他獎項不在現場也可能中獎。');
    expect(offlineStageBoard(log.state, '自己寫的').rules).toEqual(['自己寫的']);
    // 一般抽獎不標；加碼、指定、問答頒獎和線上一樣帶 kind，舞台才標得出來
    expect(board.winners.some((g) => 'kind' in g)).toBe(false);
    const state = { ...log.state, prizes: log.state.prizes.map((p) => (p.id === uid(502) ? { ...p, kind: 'contest' as const } : p)) };
    expect(offlineStageBoard(state, null).winners.map((g) => g.kind)).toEqual([undefined, 'contest']);
    // 主辦寫的領獎說明和線上一樣換掉最後一條；整段自己寫的規則不受影響
    expect(offlineStageBoard(log.state, null, '到服務台領獎').rules).toEqual([...board.rules.slice(0, -1), '到服務台領獎']);
    expect(offlineStageBoard(log.state, '自己寫的', '到服務台領獎').rules).toEqual(['自己寫的']);
  });

  it('自動揭曉只有後台設定的一般獎項才有；秒數記進開始那一筆；加碼與超出範圍的一律手動', () => {
    const log = new Log(base({ prizes: [prize(1, { autoReveal: 5 }), prize(2, { autoReveal: 99 }), prize(3, { kind: 'bonus', autoReveal: 5 })] }));
    expect(log.state.prizes.map((p) => p.autoReveal)).toEqual([5, null, null]);
    log.start(uid(501));
    expect(JSON.parse(log.records[0]!.data)).toMatchObject({ snap: { autoReveal: 5 } });
    expect(resumeView(log.state)).toMatchObject({ phase: 'spinning', auto: { s: 5, at: Date.parse('2026-12-20T10:00:05.000Z'), epoch: 3 } });
    log.run(planReveal(log.state, log.state.draws[0]!.id));
    log.start(uid(502));
    expect(resumeView(log.state)).toMatchObject({ phase: 'spinning' });
    expect(resumeView(log.state)).not.toHaveProperty('auto');
  });

  it('審查回歸：姓名、部門和線上一樣截長度（40、30 字），異常長的名字不會撐破總覽', () => {
    const log = new Log(base({ prizes: [prize(1)] }));
    log.start(uid(501));
    log.run(planReveal(log.state, log.state.draws[0]!.id));
    const state = structuredClone(log.state);
    for (const w of state.draws[0]!.winners) { w.n = '名'.repeat(60); w.d = '部'.repeat(50); }
    for (const w of offlineStageBoard(state, null).winners.flatMap((g) => g.list)) {
      expect(w.n).toBe('名'.repeat(40));
      expect(w.d).toBe('部'.repeat(30));
    }
  });
});
