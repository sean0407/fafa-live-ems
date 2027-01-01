import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { controlDeviceTag, readControlFile, syncKeyBytes, type ControlRecord } from '@fafa/core';
import type { DrawView } from '@fafa/protocol';
import { appendControl, clearControl, loadControl, sweepControl, ControlStaleError } from '../src/control-store';
import { backupDue, baseFromLocal, blocked, consoleResume, createEngine, stageTeam, type Failure } from '../src/offline-engine';
import { drawStep, noteDraw, type LocalEvent } from '../src/offline-store';
import { syncBatches, syncControl } from '../src/control-sync';

// T16：控台離線時的引擎（AC-OFF-05、08、10）：請求在這台處理、紀錄存在 IndexedDB、重開後接回、備份檔和本機紀錄一致。

const uid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(9))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const RULES = { requireEligible: true, categories: [], departments: [], tags: [], hiredOnOrBefore: null, requireCheckedIn: true, excludeWinners: true };
let serial = 0;

function makeLocal(more: Partial<LocalEvent['pack']> = {}): LocalEvent {
  serial += 1;
  const eventId = uid(90_000 + serial);
  return {
    eventId, savedAt: Date.now() - 45_000, epoch: 4, media: true, offline: { since: new Date().toISOString(), source: 'synced', reported: true },
    pack: {
      v: 2, at: new Date().toISOString(),
      event: { id: eventId, code: 'ABC123', name: '尾牙', date: '2027-01-22', status: 'live', epoch: 4, rosterVersion: 1, walkInLottery: false, offline: null },
      look: {} as LocalEvent['pack']['look'],
      roster: Array.from({ length: 8 }, (_, i) => ({ id: uid(i + 1), s: String(i + 1), n: `來賓${i + 1}`, e: `E${i + 1}`, d: '業務部', t: `${(i % 2) + 1}`, c: 'employee', l: true, h: null, g: [], w: false })),
      here: [1, 2, 3, 4, 5, 6].map((i) => ({ a: uid(i), at: '2027-01-22T10:00:00Z' })),
      prizes: [{ id: uid(501), name: '頭獎', quantity: 3, perDraw: 2, kind: 'normal', animation: 'slot', rules: RULES, version: 1, image: null, round: 0 }],
      won: [], pending: false, draws: [], lastSeq: 0, pendingDraw: null, syncKey: KEY, controlKey: KEY,
      quizzes: [{ id: uid(700), name: '問答', version: 1, questions: [
        { id: uid(701), kind: 'single', text: '第一題', options: ['甲', '乙'], answer: 0, limit: 20, points: 'standard', image: null },
      ] as unknown as { id: string; image: string | null }[] }],
      ...more,
    },
  } as LocalEvent;
}
const engineFor = (local: LocalEvent, o: { source?: 'synced' | 'all'; epoch?: number; device?: string } = {}) =>
  createEngine({ eventId: local.eventId, device: o.device ?? 'console-device-0001', local: () => local, source: () => o.source ?? 'synced', epoch: () => o.epoch ?? 4 });
const codeOf = async (p: Promise<unknown>) => p.then(() => null, (e: Failure) => e.code ?? e.message);
type Reply = { view: DrawView | null; version?: number; stage: boolean; pool?: number };

async function startRound(e: ReturnType<typeof createEngine>, prize = uid(501), redraw = false) {
  const sel = await e.call<Reply>('draw/select', { prize, redraw });
  const count = sel.view?.phase === 'ready' ? sel.view.count : 0;
  return e.call<Reply>('draw/start', { prize, epoch: 4, request: crypto.randomUUID(), version: sel.version, count, redraw });
}

describe('離線抽獎引擎', () => {
  it('選獎項、開始、揭曉：回應和線上一樣的形狀；開始的回應沒有得獎者，揭曉才有', async () => {
    const local = makeLocal();
    const e = engineFor(local);
    const board = await e.call<{ epoch: number; pending: string | null; prizes: { id: string; left: number; next: number }[] }>('draw/board');
    expect(board).toMatchObject({ epoch: 4, pending: null, prizes: [{ id: uid(501), left: 3, next: 2 }] });
    const sel = await e.call<Reply>('draw/select', { prize: uid(501), redraw: false });
    // 只算已報到的 6 位
    expect(sel.view).toMatchObject({ phase: 'ready', count: 2, eligible: 6 });
    const started = await startRound(e);
    expect(started).toMatchObject({ view: { phase: 'spinning', count: 2, seq: 1, round: 1, sample: [] }, pool: 6, stage: true });
    expect(JSON.stringify(started)).not.toContain('來賓');
    const id = (started.view as { id: string }).id;
    expect((await e.call<{ pending: string | null }>('draw/board')).pending).toBe(id);
    // 舞台視窗的那一份才有動畫用的名字
    const stage = await e.stageDraw(started.view);
    expect(stage?.phase === 'spinning' && stage.sample.length).toBeGreaterThan(0);
    const revealed = await e.call<Reply>('draw/reveal', { draw: id, epoch: 4 });
    expect(revealed.view?.phase === 'revealed' && revealed.view.winners).toHaveLength(2);
    // 得獎者都是已報到的人
    const here = new Set(local.pack.here.map((h) => h.a));
    const snap = await e.snapshot();
    expect(snap.state.draws[0]!.winners.every((w) => here.has(w.attendee))).toBe(true);
    expect(snap.records.map((r) => r.kind)).toEqual(['draw', 'reveal']);
    expect(snap.records.every((r) => r.device === controlDeviceTag(local.eventId, 'console-device-0001') && r.epoch === 4 && r.since >= 44)).toBe(true);
    expect(snap.broken).toBe(-1);
  });

  it('線上剛公布就斷線、資料包還沒更新到：那一輪算數，得獎者不再進獎池、名額照扣', async () => {
    const round = (winners: { n: string; d: string; e: string; v?: boolean }[]) => ({
      phase: 'revealed' as const, id: uid(801), seq: 7, round: 1, count: winners.length, redraw: false,
      prize: { id: uid(501), name: '頭獎', kind: 'normal' as const, animation: 'slot' as const, provider: null, image: null, quantity: 3 },
      winners: winners.map((w, i) => ({ id: uid(810 + i), t: '', v: false, ...w })),
    });
    // 資料包裡這一輪還停在「還沒揭曉」
    const local = makeLocal({ lastSeq: 7, pendingDraw: { id: uid(801), p: uid(501), kind: 'draw', count: 2, round: 1, seq: 7 } });
    local.shown = [round([{ n: '來賓1', d: '業務部', e: '1' }, { n: '來賓2', d: '業務部', e: '2' }])] as never;
    const e = engineFor(local);
    const board = await e.call<{ pending: string | null; prizes: { left: number }[] }>('draw/board');
    expect(board).toMatchObject({ pending: null, prizes: [{ left: 1 }] });
    // 已報到 6 位，扣掉剛得獎的 2 位
    const started = await startRound(e);
    expect(started).toMatchObject({ pool: 4 });
    await e.call('draw/reveal', { draw: (started.view as { id: string }).id, epoch: 4 });
    const mine = (await e.snapshot()).state.draws.at(-1)!;
    expect(mine.winners.map((w) => w.attendee)).not.toContain(uid(1));
    expect(mine.winners.map((w) => w.attendee)).not.toContain(uid(2));
    // 資料包更新到這一輪之後，不會算兩次
    const pack = baseFromLocal({ ...local, pack: { ...local.pack, pendingDraw: null, draws: [{ id: uid(801) }] as never } }, 'synced');
    expect(pack.draws.filter((d) => d.id === uid(801))).toHaveLength(1);
    // 剛開始、還沒公布就斷線：知道有一輪還在線上，先取消才能再抽
    const spinning = makeLocal();
    spinning.spin = { id: uid(802), p: uid(501), seq: 8, round: 1, count: 2, kind: 'draw', name: '頭獎' };
    expect((await engineFor(spinning).call<{ pending: string | null }>('draw/board')).pending).toBe(uid(802));
    expect(baseFromLocal({ ...spinning, shown: [{ ...round([]), id: uid(802) }] as never }, 'synced').pendingDraw).toBeNull();
    // 對不出是哪一位（同名同部門）：名額只扣一位，不亂指定；兩位都先不進獎池
    const twins = makeLocal();
    twins.pack.roster.push({ ...twins.pack.roster[0]!, id: uid(99), s: '99', e: null });
    twins.pack.roster[0]!.e = null;
    twins.shown = [round([{ n: '來賓1', d: '業務部', e: '' }])] as never;
    expect((await engineFor(twins).call<{ prizes: { left: number }[] }>('draw/board')).prizes[0]!.left).toBe(2);
    expect(baseFromLocal(twins, 'synced').draws[0]!.w[0]!.a).toBe('');
    twins.pack.here.push({ a: uid(99), at: '2027-01-22T10:00:00Z' });
    // 已報到 7 位，扣掉同名的兩位
    expect((await engineFor(twins).call<Reply>('draw/select', { prize: uid(501), redraw: false })).view).toMatchObject({ eligible: 5 });
  });

  it('線上剛公布的那一輪：姓名、部門比畫面顯示的長也認得出來；指定頒獎不佔中獎資格', async () => {
    const view = (kind: 'normal' | 'assigned', n: string, d: string) => ({
      phase: 'revealed' as const, id: uid(801), seq: 7, round: 1, count: 1, winners: [{ id: uid(810), n, d, v: false }],
      prize: { id: uid(501), name: '頭獎', kind, animation: 'slot' as const, provider: null, image: null, quantity: 3, left: 2 },
    });
    const long = makeLocal();
    long.pack.roster[0]!.n = '長'.repeat(60);
    long.pack.roster[0]!.d = '部門'.repeat(25);
    long.shown = [view('normal', '長'.repeat(40), '部門'.repeat(15))];
    expect(baseFromLocal(long, 'synced').draws[0]!.w[0]!.a).toBe(uid(1));
    const given = makeLocal();
    given.shown = [view('assigned', '來賓1', '業務部')];
    expect((await engineFor(given).call<Reply>('draw/select', { prize: uid(501), redraw: false })).view).toMatchObject({ eligible: 6 });
  });

  it('線上一輪一輪公布、離線資料一直沒更新到：每一輪都記著', () => {
    const local = makeLocal();
    const view = (i: number): Extract<DrawView, { phase: 'revealed' }> => ({ phase: 'revealed', id: uid(900 + i), seq: i, round: i, count: 1, winners: [],
      prize: { id: uid(501), name: '頭獎', kind: 'normal', animation: 'slot', provider: null, image: null, quantity: 9, left: 1 } });
    for (let i = 1; i <= 8; i += 1) Object.assign(local, noteDraw(local, view(i)));
    expect(baseFromLocal(local, 'synced').draws.map((d) => d.id)).toEqual(Array.from({ length: 8 }, (_, i) => uid(901 + i)));
    // 還沒收到畫面（undefined）和現在沒有抽獎（null）分得開
    expect([drawStep(undefined), drawStep(null)]).toEqual(['', 'idle']);
  });

  it('瀏覽器當掉重開（新的引擎）：紀錄都還在，接回還沒揭曉的那一輪，揭曉的結果就是當初抽的', async () => {
    const local = makeLocal();
    const first = engineFor(local);
    const started = await startRound(first);
    const id = (started.view as { id: string }).id;
    const drawn = (await first.snapshot()).state.draws[0]!.winners.map((w) => w.n).sort();
    // 重開：裝置編號換了（瀏覽器資料被清掉一部分）也接同一串紀錄
    const again = engineFor(local, { device: 'console-device-9999' });
    const snap = await again.snapshot();
    expect(consoleResume(snap)).toMatchObject({ phase: 'spinning', id, sample: [] });
    expect(JSON.stringify(consoleResume(snap))).not.toContain('來賓');
    expect(await codeOf(startRound(again))).toBe('draw_pending');
    const revealed = await again.call<Reply>('draw/reveal', { draw: id, epoch: 4 });
    expect((revealed.view as { winners: { n: string }[] }).winners.map((w) => w.n).sort()).toEqual(drawn);
    const after = await again.snapshot();
    const tag = controlDeviceTag(local.eventId, 'console-device-0001');
    expect(after.records.map((r) => r.device)).toEqual([tag, tag]);
    expect(after.broken).toBe(-1);
    expect(consoleResume(after)?.phase).toBe('revealed');
  });

  it('設了自動揭曉的獎項：揭曉的時刻由紀錄的開始時間算，重開瀏覽器還是同一個時刻；手動的、線上開始的那一輪沒有', async () => {
    const local = makeLocal();
    local.pack.prizes[0]!.autoReveal = 8;
    const e = engineFor(local);
    const started = await startRound(e);
    const view = started.view as Extract<DrawView, { phase: 'spinning' }>;
    const at = Date.parse((await e.snapshot()).records[0]!.at);
    expect(view.auto).toEqual({ s: 8, at: at + 8000, epoch: 4 });
    expect(JSON.stringify(started)).not.toContain('來賓');
    // 之後離線資料裡的秒數變了，已經開始的那一輪照開始時記下來的
    local.pack.prizes[0]!.autoReveal = 30;
    expect(consoleResume(await engineFor(local).snapshot())).toMatchObject({ id: view.id, auto: { s: 8, at: at + 8000, epoch: 4 } });
    // 倒數到了自己送的揭曉：紀錄上看得出來；自己按的不帶
    await e.call('draw/reveal', { draw: view.id, epoch: 4, auto: true });
    expect(JSON.parse((await e.snapshot()).records[1]!.data)).toMatchObject({ draw: view.id, auto: true });
    // 手動的（舊版資料包沒有這個欄位也是）
    const manual = (await startRound(engineFor(makeLocal()))).view;
    expect(manual).toMatchObject({ phase: 'spinning' });
    expect(manual).not.toHaveProperty('auto');
    // 線上開始、還沒揭曉的那一輪：離線時揭曉不了，也不倒數
    const remote = makeLocal({ pending: true, pendingDraw: { id: uid(800), p: uid(501), seq: 1, round: 1, count: 1, kind: 'draw', name: '頭獎' } });
    remote.pack.prizes[0]!.autoReveal = 8;
    const resumed = consoleResume(await engineFor(remote).snapshot());
    expect(resumed).toMatchObject({ phase: 'spinning', id: uid(800) });
    expect(resumed).not.toHaveProperty('auto');
  });

  it('報到資料來源選「全部名單都算已到」：沒報到的人也在獎池；寫進那一輪的紀錄', async () => {
    const local = makeLocal();
    const e = engineFor(local, { source: 'all' });
    expect((await e.call<Reply>('draw/select', { prize: uid(501) })).view).toMatchObject({ eligible: 8 });
    await startRound(e);
    expect(JSON.parse((await e.snapshot()).records[0]!.data)).toMatchObject({ source: 'all', pool: 8, rng: 'crypto.getRandomValues' });
    expect(baseFromLocal(local, 'all').here).toBeNull();
    expect(baseFromLocal(local, 'synced').here?.size).toBe(6);
  });

  it('各報到站的同步碼算進獎池：新報到的加入、在站上取消的拿掉', async () => {
    const local = makeLocal();
    local.stations = { s1: { device: 's1', name: '一號站', n: 1, at: '', ids: [7], gone: [1], walkIns: [] } as unknown as NonNullable<LocalEvent['stations']>[string] };
    const here = baseFromLocal(local, 'synced').here!;
    expect(here.has(uid(7))).toBe(true);
    expect(here.has(uid(1))).toBe(false);
    expect((await engineFor(local).call<Reply>('draw/select', { prize: uid(501) })).view).toMatchObject({ eligible: 6 });
  });

  it('整輪取消、作廢、重抽、加碼都寫成紀錄；指定頒獎離線時不提供', async () => {
    const local = makeLocal();
    const e = engineFor(local);
    const a = await startRound(e);
    const cancelled = await e.call<Reply>('draw/cancel', { draw: (a.view as { id: string }).id, epoch: 4, reason: 'mistake' });
    expect(cancelled.view).toMatchObject({ phase: 'ready', count: 2 });
    expect(await e.call<Reply & { stale?: boolean }>('draw/cancel', { draw: (a.view as { id: string }).id, epoch: 4, reason: 'mistake' })).toMatchObject({ view: null, stale: true });
    const b = await startRound(e);
    const shown = await e.call<Reply>('draw/reveal', { draw: (b.view as { id: string }).id, epoch: 4 });
    const winner = (shown.view as { winners: { id: string }[] }).winners[0]!.id;
    const voided = await e.call<Reply & { vacant: number }>('draw/void', { winner, epoch: 4, reason: 'absent', returnToPool: false });
    expect(voided.vacant).toBe(1);
    expect((voided.view as { winners: { id: string; v?: boolean }[] }).winners.find((w) => w.id === winner)?.v).toBe(true);
    expect(await codeOf(e.call('draw/void', { winner, epoch: 4, reason: 'absent' }))).toBe('bad_option');
    const rounds = await e.call<{ rounds: { round: number; winners: unknown[] }[] }>('draw/winners', { prize: uid(501) });
    expect(rounds.rounds).toHaveLength(1);
    expect(rounds.rounds[0]).toMatchObject({ round: 2 });
    const re = await startRound(e, uid(501), true);
    expect(re.view).toMatchObject({ phase: 'spinning', redraw: true, count: 1 });
    await e.call('draw/reveal', { draw: (re.view as { id: string }).id, epoch: 4 });
    const bonus = await e.call<Reply>('draw/bonus', { epoch: 4, request: crypto.randomUUID(), name: '加碼', quantity: 1, provider: '', repeat: true });
    expect(bonus.view).toMatchObject({ phase: 'ready', prize: { kind: 'bonus', name: '加碼' }, count: 1 });
    expect(await codeOf(e.call('award/assign', { epoch: 4 }))).toBe('offline_only');
    // 問答頒獎也不提供，而且說的是問答的獎，不是指定頒獎
    for (const path of ['award/ranks', 'award/quiz']) {
      const failed = await e.call(path, { epoch: 4 }).then(() => null, (x: unknown) => x as Error & { code?: string });
      expect([path, failed?.code, failed?.message]).toEqual([path, 'offline_only', '離線時不能把獎頒給問答的前幾名。請回到線上後，再到「問答」面板頒獎。']);
    }
    expect((await e.snapshot()).records.map((r) => r.kind)).toEqual(['draw', 'cancel', 'draw', 'reveal', 'void', 'draw', 'reveal', 'bonus']);
    expect(await e.call<Reply>('draw/select', { prize: null })).toMatchObject({ view: null, stage: true });
  });

  it('活動退回過：這台還沒傳上去的舊一輪抽獎，不算進新一輪的資料包（AC-ONE-13）', async () => {
    const local = makeLocal();
    const e = engineFor(local);
    const started = await startRound(e);
    await e.call('draw/reveal', { draw: (started.view as { id: string }).id, epoch: 4 });
    expect((await e.snapshot()).state.draws).toHaveLength(1);
    const next = { ...local, pack: { ...local.pack, floor: 5, event: { ...local.pack.event, epoch: 6 } } } as LocalEvent;
    const snap = await engineFor(next, { epoch: 6 }).snapshot();
    expect(snap.state.draws).toHaveLength(0);
    expect(snap.records.length).toBeGreaterThan(0);
  });

  it('主控世代對不上、離線資料是舊版：不寫紀錄', async () => {
    const local = makeLocal();
    const e = engineFor(local);
    const sel = await e.call<Reply>('draw/select', { prize: uid(501) });
    expect(await codeOf(e.call('draw/start', { prize: uid(501), epoch: 3, request: crypto.randomUUID(), version: sel.version, count: 2 }))).toBe('control_lost');
    expect((await e.snapshot()).records).toHaveLength(0);
    const old = makeLocal();
    delete (old.pack as { draws?: unknown }).draws;
    expect(await codeOf(engineFor(old).call('draw/board'))).toBe('no_pack');
  });

  it('兩個視窗同時寫：後寫的那個不會接出第二條', async () => {
    const local = makeLocal();
    const e = engineFor(local);
    await startRound(e);
    const { records } = await loadControl(local.eventId);
    const info = { device: 'x'.repeat(16), code: 'ABC123', date: null };
    await expect(appendControl(local.eventId, 0, info, () => records[0]!)).rejects.toBeInstanceOf(ControlStaleError);
    expect((await loadControl(local.eventId)).records).toHaveLength(1);
  });

  it('紀錄被改過：畫面知道不連續，而且不能再寫入', async () => {
    const local = makeLocal();
    const e = engineFor(local);
    const started = await startRound(e);
    // 直接改資料庫裡的那一筆
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open('fafa-control', 1);
      req.onsuccess = () => {
        const tx = req.result.transaction('records', 'readwrite');
        const store = tx.objectStore('records');
        const get = store.get([local.eventId, 1]);
        get.onsuccess = () => store.put({ ...(get.result as ControlRecord), data: (get.result as ControlRecord).data.replace('來賓', '路人') });
        tx.oncomplete = () => { req.result.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
    });
    expect((await e.snapshot()).broken).toBe(0);
    expect(await codeOf(e.call('draw/reveal', { draw: (started.view as { id: string }).id, epoch: 4 }))).toBe('bad_state');
  });
});

describe('備份、領獎、舞台模式問答', () => {
  it('匯出的備份檔和這台的紀錄一模一樣；每完成一輪還沒備份就提醒，備份後不再提醒', async () => {
    const local = makeLocal();
    const e = engineFor(local);
    expect(backupDue(await e.snapshot())).toEqual({ count: 0, round: false });
    const started = await startRound(e);
    // 還在轉：有紀錄沒備份，但這一輪還沒完成
    expect(backupDue(await e.snapshot())).toEqual({ count: 1, round: false });
    await e.call('draw/reveal', { draw: (started.view as { id: string }).id, epoch: 4 });
    expect(backupDue(await e.snapshot())).toEqual({ count: 2, round: true });
    let changed = 0;
    e.onChange(() => { changed += 1; });
    const file = await e.backup();
    expect(file.name).toMatch(/^fafa-control-ABC123-\d{8}-\d{6}\.json$/);
    expect(file).toMatchObject({ rescue: false, seq: 2, count: 2 });
    // 審查回歸：匯出不等於存好了（下載可能被擋）；操作者確認之後才不再提醒
    expect(changed).toBe(0);
    expect(backupDue(await e.snapshot())).toEqual({ count: 2, round: true });
    await e.confirmBackup(file.seq);
    expect(changed).toBe(1);
    const back = readControlFile(syncKeyBytes(KEY), local.eventId, file.text);
    if ('error' in back) throw new Error(back.error);
    const snap = await e.snapshot();
    expect(back.records).toEqual(snap.records);
    expect(back.device).toBe(controlDeviceTag(local.eventId, 'console-device-0001'));
    // 審查回歸：裝置編號本身（認主控用的通行碼）不在檔案裡
    expect(file.text).not.toContain('console-device-0001');
    expect(backupDue(snap)).toEqual({ count: 0, round: false });
    // 備份之後又抽一輪：再提醒
    const next = await startRound(e);
    await e.call('draw/cancel', { draw: (next.view as { id: string }).id, epoch: 4, reason: 'host' });
    expect(backupDue(await e.snapshot())).toEqual({ count: 2, round: true });
  });

  it('領獎核銷：找得獎者、標示已領取、取消領取', async () => {
    const local = makeLocal();
    const e = engineFor(local);
    const started = await startRound(e);
    type Rows = { rows: { winner: string; name: string; state: string; claim: string | null; offline: boolean }[] };
    expect((await e.call<Rows>('claim/search', { q: '來賓' })).rows).toHaveLength(0);
    await e.call('draw/reveal', { draw: (started.view as { id: string }).id, epoch: 4 });
    const rows = (await e.call<Rows>('claim/search', { q: '' })).rows;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ state: 'won', offline: true });
    // 審查回歸：領獎也要對主控世代
    expect(await codeOf(e.call('claim/mark', { winner: rows[0]!.winner, epoch: 3 }))).toBe('control_lost');
    expect(await codeOf(e.call('claim/mark', { winner: rows[0]!.winner }))).toBe('control_lost');
    await e.call('claim/mark', { winner: rows[0]!.winner, epoch: 4 });
    const after = (await e.call<Rows>('claim/search', { q: rows[0]!.name })).rows.find((r) => r.winner === rows[0]!.winner)!;
    expect(after.state).toBe('claimed');
    expect(await codeOf(e.call('draw/void', { winner: after.winner, epoch: 4, reason: 'absent', returnToPool: false }))).toBe('winner_claimed');
    expect(await codeOf(e.call('claim/cancel', { winner: after.winner, claim: uid(1), epoch: 4 }))).toBe('claim_changed');
    expect(await codeOf(e.call('claim/cancel', { winner: after.winner, claim: after.claim, epoch: 9 }))).toBe('control_lost');
    await e.call('claim/cancel', { winner: after.winner, claim: after.claim, epoch: 4 });
    expect((await e.snapshot()).records.map((r) => r.kind)).toEqual(['draw', 'reveal', 'claim', 'unclaim']);
  });

  it('舞台模式問答全程在這台：依桌次分隊、出題、計分到結束；舞台的畫面在公布答案前沒有正解', async () => {
    const local = makeLocal();
    const e = engineFor(local);
    type Team = { view: { game: string; step: number; phase: string; teams: string[]; totals: number[]; answer?: number } | null; last: { phase: string } | null };
    const board = await e.call<Team & { quizzes: { id: string; questions: number }[]; tables: string[] }>('team/board');
    expect(board).toMatchObject({ quizzes: [{ id: uid(700), questions: 1 }], tables: ['1', '2'], view: null });
    expect(await codeOf(e.call('team/start', { quiz: uid(700), epoch: 4, teams: ['只有一隊'] }))).toBe('bad_teams');
    let t = await e.call<Team>('team/start', { quiz: uid(700), epoch: 4 });
    expect(t.view).toMatchObject({ phase: 'lobby', teams: ['1', '2'] });
    const send = async (cmd: Record<string, unknown>) => { t = await e.call<Team>('team/command', { game: t.view!.game, step: t.view!.step, epoch: 4, ...cmd }); return t; };
    await send({ cmd: 'next' });
    expect(t.view?.answer).toBe(0);
    expect(stageTeam(await e.snapshot())?.answer).toBeUndefined();
    // 連點兩下：第二下帶舊的步數，畫面不變也不報錯
    const stale = await e.call<Team>('team/command', { game: t.view!.game, step: t.view!.step - 1, epoch: 4, cmd: 'next' });
    expect(stale.view?.step).toBe(t.view!.step);
    await send({ cmd: 'next' });
    expect(stageTeam(await e.snapshot())?.answer).toBe(0);
    await send({ cmd: 'score', correct: [1] });
    expect(t.view).toMatchObject({ phase: 'scores', totals: [0, 10] });
    await send({ cmd: 'next' });
    await send({ cmd: 'next' });
    expect(t).toMatchObject({ view: null, last: { phase: 'ended' } });
    expect(stageTeam(await e.snapshot())).toBeNull();
    // 重開後分數還在
    const again = await engineFor(local).snapshot();
    expect(again.state.team).toMatchObject({ ended: true });
    expect(again.state.team!.flow.points[0]).toEqual([0, 10]);
  });

  it('過了保存期限（活動日後 30 天）才清掉這台的紀錄', async () => {
    const local = makeLocal();
    await startRound(engineFor(local));
    const day = Date.parse('2027-01-22T23:59:59');
    expect(await sweepControl(day + 29 * 86_400_000)).not.toContain(local.eventId);
    expect((await loadControl(local.eventId)).records).toHaveLength(1);
    expect(await sweepControl(day + 31 * 86_400_000)).toContain(local.eventId);
    expect(await loadControl(local.eventId)).toMatchObject({ records: [], meta: null });
  });
});

describe('審查回歸（T16）', () => {
  const editRow = (eventId: string, seq: number, change: (row: Record<string, unknown>) => Record<string, unknown> | null) => new Promise<void>((resolve, reject) => {
    const req = indexedDB.open('fafa-control', 1);
    req.onsuccess = () => {
      const tx = req.result.transaction('records', 'readwrite');
      const store = tx.objectStore('records');
      const get = store.get([eventId, seq]);
      get.onsuccess = () => { const next = change(get.result as Record<string, unknown>); if (next) store.put(next); else store.delete([eventId, seq]); };
      tx.oncomplete = () => { req.result.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
  });

  it('主控換過手再拿回來：舊世代還沒揭曉的那一輪不能揭曉，只能取消；畫面知道有舊世代的紀錄', async () => {
    const local = makeLocal();
    const started = await startRound(engineFor(local));
    const id = (started.view as { id: string }).id;
    const later = engineFor(local, { epoch: 6 });
    const snap = await later.snapshot();
    expect(snap).toMatchObject({ epoch: 6, stale: 1 });
    expect(blocked(snap)).toBe(false);
    expect(await codeOf(later.call('draw/reveal', { draw: id, epoch: 6 }))).toBe('offline_stale');
    expect((await later.snapshot()).records).toHaveLength(1);
    await later.call('draw/cancel', { draw: id, epoch: 6, reason: 'other' });
    const sel = await later.call<Reply>('draw/select', { prize: uid(501) });
    const again = await later.call<Reply>('draw/start', { prize: uid(501), epoch: 6, request: crypto.randomUUID(), version: sel.version, count: 2 });
    expect((await later.call<Reply>('draw/reveal', { draw: (again.view as { id: string }).id, epoch: 6 })).view?.phase).toBe('revealed');
  });

  it('主控換過手：舊世代沒結束的問答不在舞台上、不能再計分，可以另開一場', async () => {
    const local = makeLocal();
    type Team = { view: { game: string; step: number } | null };
    const first = await engineFor(local).call<Team>('team/start', { quiz: uid(700), epoch: 4 });
    const later = engineFor(local, { epoch: 5 });
    expect(stageTeam(await later.snapshot())).toBeNull();
    expect((await later.call<Team>('team/board')).view).toBeNull();
    expect(await codeOf(later.call('team/command', { game: first.view!.game, step: first.view!.step, epoch: 5, cmd: 'next' }))).toBe('offline_stale');
    const next = await later.call<Team>('team/start', { quiz: uid(700), epoch: 5 });
    expect(next.view!.game).not.toBe(first.view!.game);
  });

  it('有接不上的紀錄（離線資料更新後舊紀錄對不上）：畫面說不能寫，引擎也真的不寫', async () => {
    const local = makeLocal();
    const e = engineFor(local);
    const started = await startRound(e);
    await e.call('draw/reveal', { draw: (started.view as { id: string }).id, epoch: 4 });
    // 離線資料更新了：那個獎項不見了
    local.pack = { ...local.pack, prizes: [{ ...local.pack.prizes[0]!, id: uid(502), name: '二獎' }] };
    const snap = await e.snapshot();
    expect(snap.state.skipped).toBe(2);
    expect(snap.broken).toBe(-1);
    expect(blocked(snap)).toBe(true);
    const sel = await e.call<Reply>('draw/select', { prize: uid(502) });
    expect(await codeOf(e.call('draw/start', { prize: uid(502), epoch: 4, request: crypto.randomUUID(), version: sel.version, count: 2 }))).toBe('bad_state');
    expect(await codeOf(e.call('team/start', { quiz: uid(700), epoch: 4 }))).toBe('bad_state');
    expect((await e.snapshot()).records).toHaveLength(2);
    // 一般的備份還是可以匯出（紀錄本身是完整的）
    expect(await e.backup()).toMatchObject({ rescue: false, count: 2 });
  });

  it('紀錄的尾端不見了（剩下的還是一條完整的鏈）：對得出來，不能再寫，匯出的是原樣的每一列', async () => {
    const local = makeLocal();
    const e = engineFor(local);
    const started = await startRound(e);
    await e.call('draw/reveal', { draw: (started.view as { id: string }).id, epoch: 4 });
    await editRow(local.eventId, 2, () => null);
    const snap = await e.snapshot();
    expect(snap).toMatchObject({ broken: -1, damaged: 0, cut: true });
    expect(blocked(snap)).toBe(true);
    expect(await codeOf(e.call('draw/reveal', { draw: (started.view as { id: string }).id, epoch: 4 }))).toBe('bad_state');
    const file = await e.backup();
    expect(file).toMatchObject({ rescue: true, seq: 0, count: 1 });
    expect(file.name).toMatch(/^fafa-control-rescue-ABC123-/);
  });

  it('有一筆讀不進來：匯出的檔案裡那一筆還在（原樣），而且不會被記成「已備份」', async () => {
    const local = makeLocal();
    const e = engineFor(local);
    const started = await startRound(e);
    await e.call('draw/reveal', { draw: (started.view as { id: string }).id, epoch: 4 });
    await editRow(local.eventId, 2, (row) => ({ ...row, kind: 'mystery' }));
    const snap = await e.snapshot();
    expect(snap).toMatchObject({ damaged: 1 });
    expect(snap.records).toHaveLength(1);
    const file = await e.backup();
    expect(file.rescue).toBe(true);
    const rows = (JSON.parse(file.text) as { kind: string; rows: { seq: number; kind: string }[] });
    expect(rows.kind).toBe('fafa-control-rescue');
    expect(rows.rows.map((r) => [r.seq, r.kind])).toEqual([[1, 'draw'], [2, 'mystery']]);
    await e.confirmBackup(file.seq);
    expect((await e.snapshot()).meta?.backedUp).toBe(0);
  });

  it('動畫用的名字不存進紀錄與備份；舞台同一輪拿到的是同一份', async () => {
    const local = makeLocal();
    const e = engineFor(local);
    const started = await startRound(e);
    expect(JSON.parse((await e.snapshot()).records[0]!.data)).not.toHaveProperty('sample');
    const a = await e.stageDraw(started.view);
    const b = await e.stageDraw(started.view);
    expect(a?.phase === 'spinning' && a.sample.length).toBe(6);
    expect(b).toEqual(a);
  });

  it('問答開始後題庫改了配分：重開後分數不變', async () => {
    const local = makeLocal();
    const e = engineFor(local);
    type Team = { view: { game: string; step: number; totals: number[] } | null };
    let t = await e.call<Team>('team/start', { quiz: uid(700), epoch: 4, teams: ['紅', '藍'] });
    for (const cmd of [{ cmd: 'next' }, { cmd: 'next' }, { cmd: 'score', correct: [0] }]) t = await e.call<Team>('team/command', { game: t.view!.game, step: t.view!.step, epoch: 4, ...cmd });
    expect(t.view!.totals).toEqual([10, 0]);
    const q = local.pack.quizzes[0]!;
    local.pack = { ...local.pack, quizzes: [{ ...q, version: 2, questions: q.questions.map((x) => ({ ...x, points: 'double' })) }] };
    const again = await engineFor(local).snapshot();
    expect(again.state.skipped).toBe(0);
    expect(stageTeam(again)?.totals).toEqual([10, 0]);
  });
});

describe('回線補傳（T17，AC-OFF-06）', () => {
  /** 假的伺服器：照序號收，記住最後一筆 */
  function server(failAfter = Number.POSITIVE_INFINITY) {
    const got: ControlRecord[] = [];
    const calls: string[] = [];
    const post = async <T,>(path: string, body: unknown): Promise<T> => {
      calls.push(path);
      if (path === 'offline/upload') {
        if (calls.filter((c) => c === 'offline/upload').length > failAfter) throw new Error('連線中斷');
        for (const r of (body as { records: ControlRecord[] }).records) if (!got.some((x) => x.seq === r.seq)) got.push(r);
      }
      return { seq: got.at(-1)?.seq ?? 0, hash: got.at(-1)?.hash ?? null, open: 0, added: 0 } as T;
    };
    return { got, calls, post, fail: (n: number) => { failAfter = n; } };
  }
  /** 伺服器入帳之後重新下載的資料包：那幾輪已經在裡面，並帶著「這台已經入帳到第幾筆」 */
  function refreshed(local: LocalEvent, snap: Awaited<ReturnType<ReturnType<typeof createEngine>['snapshot']>>, synced: number): LocalEvent {
    const draws = snap.state.draws.filter((d) => d.state === 'revealed').map((d) => ({
      id: d.id, p: d.prize, seq: d.seq, round: d.round, count: d.winners.length, kind: 'draw', pz: { name: '頭獎', animation: 'slot', kind: 'normal', provider: null },
      w: d.winners.map((w) => ({ id: w.id, a: w.attendee, n: w.n, d: w.d, e: w.e, v: null, c: null })),
    }));
    return { ...local, pack: { ...local.pack, draws, lastSeq: draws.length, synced, prizes: local.pack.prizes.map((p) => ({ ...p, round: draws.filter((d) => d.p === p.id).length })) } } as LocalEvent;
  }

  it('都送到之後才清掉這台的紀錄；之後再離線的紀錄接著編號、接著前一筆的雜湊，只送新的', async () => {
    const local = makeLocal();
    const e = engineFor(local);
    const first = await startRound(e);
    await e.call('draw/reveal', { draw: (first.view as { id: string }).id, epoch: 4 });
    const before = await e.snapshot();
    const srv = server();
    const done = await syncControl(local.eventId, srv.post);
    expect(done).toMatchObject({ state: 'done', sent: 2, records: 2 });
    expect(srv.got.map((r) => r.seq)).toEqual([1, 2]);
    expect((await loadControl(local.eventId)).records).toEqual([]);
    // 沒有東西要送了
    expect(await syncControl(local.eventId, srv.post)).toMatchObject({ state: 'none' });

    // 重新下載資料包之後再離線：新的紀錄是第 3 筆，接在伺服器收到的最後一筆後面
    const next = refreshed(local, before, 2);
    const e2 = engineFor(next);
    const snap = await e2.snapshot();
    expect(blocked(snap)).toBe(false);
    expect(snap.state.draws).toHaveLength(1);
    const second = await startRound(e2);
    expect(second.view).toMatchObject({ phase: 'spinning', count: 1, round: 2 });
    const after = await e2.snapshot();
    expect(after.records.map((r) => [r.seq, r.prev])).toEqual([[3, srv.got[1]!.hash]]);
    expect(after.broken).toBe(-1);
    expect(blocked(after)).toBe(false);
    // 備份檔可以從中間的序號開始
    const file = await e2.backup();
    const back = readControlFile(syncKeyBytes(KEY), local.eventId, file.text);
    expect('error' in back ? back.error : back.records.map((r) => r.seq)).toEqual([3]);
    expect(await syncControl(local.eventId, srv.post)).toMatchObject({ state: 'done', sent: 1 });
    expect(srv.got.map((r) => r.seq)).toEqual([1, 2, 3]);
  });

  it('審查回歸：清掉紀錄之前先更新資料包；資料包比清掉的紀錄舊時擋住離線操作', async () => {
    const local = makeLocal();
    const e = engineFor(local);
    const first = await startRound(e);
    await e.call('draw/reveal', { draw: (first.view as { id: string }).id, epoch: 4 });
    const srv = server();
    const order: string[] = [];
    const done = await syncControl(local.eventId, async <T,>(path: string, body: unknown) => { order.push(path); return srv.post<T>(path, body); }, undefined,
      async () => { order.push('pack'); expect((await loadControl(local.eventId)).records).toHaveLength(2); });
    expect(done.state).toBe('done');
    expect(order).toEqual(['offline/synced', 'offline/upload', 'pack']);
    // 資料包沒更新到（還是舊的、沒有 synced）：這台的紀錄已經清掉，再離線會少算那一輪 → 擋住
    const stale = await e.snapshot();
    expect(stale.packBehind).toBe(true);
    expect(blocked(stale)).toBe(true);
    expect(await codeOf(startRound(e))).toBe('bad_state');
  });

  it('審查回歸：伺服器那一筆和這台同序號的對不上：整份送、不清；沒有要送的也送一次空的', async () => {
    const local = makeLocal();
    const e = engineFor(local);
    const first = await startRound(e);
    await e.call('draw/reveal', { draw: (first.view as { id: string }).id, epoch: 4 });
    const sent: number[][] = [];
    const post = async <T,>(path: string, body: unknown): Promise<T> => {
      if (path === 'offline/upload') sent.push((body as { records: ControlRecord[] }).records.map((r) => r.seq));
      return { seq: 1, hash: 'f'.repeat(64), open: 1, added: 0 } as T;
    };
    expect(await syncControl(local.eventId, post)).toMatchObject({ state: 'kept', sent: 2 });
    expect(sent).toEqual([[1, 2]]);
    expect((await loadControl(local.eventId)).records).toHaveLength(2);
    // 伺服器都有了（序號、雜湊都對得上）：沒有要送的，也送一次空的讓伺服器補做重算與通知
    const recs = (await loadControl(local.eventId)).records;
    sent.length = 0;
    const ok = async <T,>(path: string, body: unknown): Promise<T> => {
      if (path === 'offline/upload') sent.push((body as { records: ControlRecord[] }).records.map((r) => r.seq));
      return { seq: 2, hash: recs[1]!.hash, open: 0, added: 0 } as T;
    };
    expect(await syncControl(local.eventId, ok)).toMatchObject({ state: 'done', sent: 0 });
    expect(sent).toEqual([[]]);
  });

  it('審查回歸：分批同時看筆數與大小', () => {
    const rec = (seq: number, size: number) => ({ seq, data: 'x'.repeat(size) }) as unknown as ControlRecord;
    expect(syncBatches([rec(1, 10), rec(2, 10), rec(3, 10)], 2).map((p) => p.length)).toEqual([2, 1]);
    expect(syncBatches([rec(1, 600), rec(2, 600), rec(3, 10)], 200, 1000).map((p) => p.map((r) => r.seq))).toEqual([[1], [2, 3]]);
    // 單筆就超過上限的照樣自己一批（伺服器會擋，不會卡住迴圈）
    expect(syncBatches([rec(1, 5000)], 200, 1000)).toHaveLength(1);
  });

  it('審查回歸：這台沒有基本資料（記不住伺服器收到第幾筆）時不清紀錄', async () => {
    const local = makeLocal();
    const e = engineFor(local);
    const first = await startRound(e);
    await e.call('draw/reveal', { draw: (first.view as { id: string }).id, epoch: 4 });
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open('fafa-control', 1);
      req.onsuccess = () => {
        const tx = req.result.transaction('meta', 'readwrite');
        tx.objectStore('meta').delete(local.eventId);
        tx.oncomplete = () => { req.result.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
    });
    expect(await clearControl(local.eventId, (await loadControl(local.eventId)).records.at(-1)!)).toBe(false);
    expect((await loadControl(local.eventId)).records).toHaveLength(2);
  });

  it('傳到一半斷線：這台的紀錄留著；再傳從伺服器收到的地方接著，不重送', async () => {
    const local = makeLocal({ prizes: [{ id: uid(501), name: '參加獎', quantity: 6, perDraw: 1, kind: 'normal', animation: 'slot', rules: RULES, version: 1, image: null, round: 0 }] } as Partial<LocalEvent['pack']>);
    const e = engineFor(local);
    for (let i = 0; i < 3; i += 1) { const r = await startRound(e); await e.call('draw/reveal', { draw: (r.view as { id: string }).id, epoch: 4 }); }
    const srv = server(0);
    await expect(syncControl(local.eventId, srv.post)).rejects.toThrow('連線中斷');
    expect((await loadControl(local.eventId)).records).toHaveLength(6);
    // 伺服器其實收到了前 4 筆（回應沒回來）
    srv.got.push(...(await loadControl(local.eventId)).records.slice(0, 4));
    srv.fail(Number.POSITIVE_INFINITY);
    srv.calls.length = 0;
    const sent: ControlRecord[][] = [];
    const done = await syncControl(local.eventId, async <T,>(path: string, body: unknown) => {
      if (path === 'offline/upload') sent.push((body as { records: ControlRecord[] }).records);
      return srv.post<T>(path, body);
    });
    expect(done).toMatchObject({ state: 'done', sent: 2, records: 6 });
    expect(sent.map((p) => p.map((r) => r.seq))).toEqual([[5, 6]]);
  });

  it('伺服器已經入帳、這台還沒清掉（清之前就又斷線）：重新下載的資料包說入帳到第幾筆，這台重算時跳過，不會算兩次', async () => {
    const local = makeLocal();
    const e = engineFor(local);
    const first = await startRound(e);
    await e.call('draw/reveal', { draw: (first.view as { id: string }).id, epoch: 4 });
    const before = await e.snapshot();
    // 沒帶 synced 的話：資料包裡已經有那一輪，這台的紀錄又算一次 → 接不上
    const dup = await engineFor(refreshed(local, before, 0)).snapshot();
    expect(dup.state.skipped).toBeGreaterThan(0);
    const good = await engineFor(refreshed(local, before, 2)).snapshot();
    expect(good.state.skipped).toBe(0);
    expect(blocked(good)).toBe(false);
    expect(good.state.draws).toHaveLength(1);
    expect(good.records).toHaveLength(2);
  });

  it('這台有讀不進來的紀錄：讀得到的照送，但不清（伺服器拿到的不完整）', async () => {
    const local = makeLocal();
    const e = engineFor(local);
    const first = await startRound(e);
    await e.call('draw/reveal', { draw: (first.view as { id: string }).id, epoch: 4 });
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open('fafa-control', 1);
      req.onsuccess = () => {
        const tx = req.result.transaction('records', 'readwrite');
        const store = tx.objectStore('records');
        const get = store.get([local.eventId, 2]);
        get.onsuccess = () => store.put({ ...(get.result as object), kind: 'mystery' });
        tx.oncomplete = () => { req.result.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
    });
    const srv = server();
    expect(await syncControl(local.eventId, srv.post)).toMatchObject({ state: 'kept', sent: 1 });
    expect(srv.got.map((r) => r.seq)).toEqual([1]);
    expect((await loadControl(local.eventId)).raw).toHaveLength(2);
  });
});
