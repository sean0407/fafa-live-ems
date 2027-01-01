import {
  OFFLINE_ERRORS, boardPrize, chainControl, controlChainBreak, controlDeviceTag, stageSample, lastSeq, makeControlFile, mergeStationHere, offlineTeamView, pendingDraw, planBonus, planCancel,
  planClaim, planReveal, planSelect, planStart, planTeamCommand, planTeamStart, planUnclaim, planVoid, prizeNumbers, replayControl, resumeView, revealedView,
  searchWinners, secureRandom, spinningView, syncKeyBytes, tableTeams, teamQuestions,
  type BaseQuiz, type ClaimRow, type ControlKind, type ControlRecord, type OffDraw, type OfflineBase, type OfflineRefusal, type OfflineState, type TeamCommand,
  type TeamGame,
} from '@fafa/core';
import type { DrawView, OfflineSource, TeamView } from '@fafa/protocol';
import { appendControl, controlStart, loadControl, markBackedUp, ControlStaleError, type ControlMeta } from './control-store';
import type { LocalEvent, ShownDraw } from './offline-store';
import { byOrder } from '@fafa/ui/reorder';

/**
 * 控台離線時的「伺服器」（AC-OFF-05、08、10）：抽獎面板送出的請求改由這裡在這台電腦上處理，
 * 回應的形狀和伺服器一樣，所以面板是同一份。規則在 @fafa/core（和資料庫同一套），這裡只管讀寫紀錄。
 */
export interface EngineSnapshot {
  records: ControlRecord[];
  meta: ControlMeta | null;
  state: OfflineState;
  base: OfflineBase;
  /** 紀錄連不連續（-1 是沒問題） */
  broken: number;
  damaged: number;
  /** 紀錄的尾端少了 */
  cut: boolean;
  /** 現在的主控世代 */
  epoch: number;
  /** 先前別的主控世代留下的紀錄有幾筆（還沒補傳；那些結果仍算在名額與獎池裡） */
  stale: number;
  /** 離線資料比這台的紀錄舊：伺服器入帳到的筆數，比這台已經清掉的還少（補傳後還沒重新下載離線資料） */
  packBehind?: boolean;
}
/** 這台的紀錄有問題（不連續、讀不進來、尾端少了、有接不上的）：不能再往下寫，只能匯出。 */
export const PACK_BEHIND = '這台電腦的離線資料比補傳過的紀錄舊（補傳之後還沒重新下載）。請連上網路按「立即更新離線資料」再離線操作。';
export const blocked = (s: EngineSnapshot): boolean => !!s.packBehind || s.broken !== -1 || s.damaged > 0 || s.cut || s.state.skipped > 0;
/** 紀錄本身壞了（匯出時要整份原樣匯出，不是一般的備份）。 */
const corrupt = (s: EngineSnapshot): boolean => s.broken !== -1 || s.damaged > 0 || s.cut;
export type Failure = Error & { status?: number; code?: string };
const fail = (code: OfflineRefusal | 'offline_only' | 'no_pack', message?: string): Failure =>
  Object.assign(new Error(message ?? (code === 'offline_only' ? '離線時不能指定頒獎。請回到線上後再操作。'
    : code === 'no_pack' ? '這台電腦上的離線資料是舊版，沒有抽獎要用的資料。請連上網路按「立即更新離線資料」。' : OFFLINE_ERRORS[code])), { status: 409, code });

/**
 * 線上剛公布、資料包還沒更新到的一輪。控台畫面只有姓名、部門和員工編號末幾碼，要對回名單上的人；
 * 對到不只一位（同名同部門）就不指定是誰：名額照算一位，可能的那幾位都先不進獎池（寧可少一個人抽，也不要同一個人中兩次）。
 */
const cut = (s: string, max: number) => [...s].slice(0, max).join('');
function shownDraw(v: ShownDraw, pack: LocalEvent['pack']): OfflineBase['draws'][number] {
  return {
    id: v.id, p: v.prize.id, seq: v.seq, round: v.round, count: v.count, kind: v.prize.kind === 'assigned' || v.prize.kind === 'contest' ? 'assigned' : v.redraw ? 'redraw' : 'draw',
    pz: { name: v.prize.name, animation: v.prize.animation, kind: v.prize.kind, provider: v.prize.provider },
    w: v.winners.map((w) => {
      // 畫面上的姓名最多 40 字、部門最多 30 字（app.draw_revealed_rows）
      const hits = pack.roster.filter((a) => cut(a.n, 40) === w.n && cut(a.d ?? '', 30) === (w.d ?? '') && (!w.e || (a.e ?? '').trim().endsWith(w.e)));
      return { id: w.id, a: hits.length === 1 ? hits[0]!.id : '', n: w.n, d: w.d || null, e: hits.length === 1 ? hits[0]!.e : null, v: w.v ? { r: 'mistake', ret: false } : null, c: null, ...(hits.length > 1 ? { m: hits.map((a) => a.id) } : {}) };
    }),
  };
}

/** 離線資料包裡和抽獎有關的部分；已報到的人照「報到資料來源」算（design.md 7.6）。 */
export function baseFromLocal(local: LocalEvent, source: OfflineSource): OfflineBase {
  const pack = local.pack;
  let here: Set<string> | null = null;
  if (source === 'synced') {
    const byShort = new Map<number, string>(pack.roster.map((a) => [Number(a.s), a.id]));
    here = mergeStationHere(pack.here.map((h) => h.a), byShort, Object.values(local.stations ?? {})).here;
  }
  const known = new Set((pack.draws ?? []).map((d) => d.id));
  const shown = (local.shown ?? []).filter((v) => !known.has(v.id)).map((v) => shownDraw(v, pack));
  // 還沒公布的那一輪：這台自己記的比資料包新；公布過的不算。線上剛取消、資料包還沒更新時會多一輪要再取消一次
  const settled = (id: string) => known.has(id) || shown.some((d) => d.id === id);
  const pending = [local.spin, pack.pendingDraw].find((d) => d && !settled(d.id)) ?? null;
  return {
    status: pack.event.status, roster: pack.roster, prizes: pack.prizes, draws: [...(pack.draws ?? []), ...shown],
    lastSeq: Math.max(Number(pack.lastSeq ?? 0), ...shown.map((d) => d.seq), pending?.seq ?? 0),
    pendingDraw: pending, here,
  };
}

const uuid = () => crypto.randomUUID();
const asDrawView = (v: unknown) => v as DrawView;

export interface OfflineEngine {
  /** 抽獎面板、領獎、問答的請求。path 和線上的一樣（draw/board、draw/start…）。 */
  call<T>(path: string, body?: unknown): Promise<T>;
  snapshot(): Promise<EngineSnapshot>;
  /** 舞台視窗要顯示的抽獎畫面：控台現在的畫面，轉動中的補上動畫用的名字 */
  stageDraw(view: DrawView | null): Promise<DrawView | null>;
  /**
   * 匯出備份檔的內容。這一步不算備份好了：檔案存好之後再叫 confirmBackup（下載可能被擋、被取消）。
   * 紀錄壞掉時（rescue）匯出的是資料庫裡原本的每一列，不是一般的備份檔，也不算備份。
   */
  backup(): Promise<{ text: string; name: string; count: number; seq: number; rescue: boolean }>;
  /** 操作者確認檔案存好了：記下已經備份到哪一筆 */
  confirmBackup(seq: number): Promise<void>;
  /** 每寫一筆紀錄叫一次 */
  onChange(fn: () => void): () => void;
}

export function createEngine(o: { eventId: string; device: string; local: () => LocalEvent | null; source: () => OfflineSource; epoch: () => number; now?: () => number }): OfflineEngine {
  const listeners = new Set<() => void>();
  const now = o.now ?? (() => Date.now());
  let chain: Promise<unknown> = Promise.resolve();
  /** 一次只處理一個請求：連點兩下不會同時算兩次 */
  const queue = <T,>(work: () => Promise<T>): Promise<T> => {
    const next = chain.then(work, work);
    chain = next.catch(() => undefined);
    return next;
  };
  // 題目照這台離線時改過的順序（進行中的那一場用開始時記下來的，不受影響）
  const quizzesOf = (local: LocalEvent) => (local.pack.quizzes as unknown as BaseQuiz[]).map((z) => { const ids = local.orders?.quizzes?.[z.id]?.ids; return ids ? { ...z, questions: byOrder(z.questions as { id: string }[], ids) as typeof z.questions } : z; });
  const banksOf = (local: LocalEvent) => (local.pack.party ? local.pack.banks ?? [] : []) as unknown as (BaseQuiz & { game: TeamGame })[];
  /** 寫進紀錄與備份檔的裝置代號：不是裝置編號本身（那是認主控用的通行碼） */
  const tag = controlDeviceTag(o.eventId, o.device);
  /** 舞台動畫用的名字：每一輪取一次，不寫進紀錄 */
  const samples = new Map<string, string[]>();

  type Read = EngineSnapshot & { local: LocalEvent; raw: unknown[] };
  /** 伺服器已經入帳的（資料包裡已經有了）不再算一次：只重算這台第 synced 筆之後的。活動退回過：主控世代比 floor 小的是之前那一輪的，也不算 */
  const fresh = (local: LocalEvent, records: ControlRecord[]) => { const k = local.pack.synced ?? 0, floor = local.pack.floor ?? 0; return records.filter((r) => r.seq > k && r.epoch >= floor); };
  async function read(): Promise<Read> {
    const local = o.local();
    if (!local || !Array.isArray(local.pack.draws)) throw fail('no_pack');
    const { records, meta, damaged, cut, raw } = await loadControl(o.eventId);
    const base = baseFromLocal(local, o.source());
    const epoch = o.epoch();
    return {
      local, records, meta, damaged, cut, raw, base, epoch, stale: records.filter((r) => r.epoch !== epoch).length,
      packBehind: (local.pack.synced ?? 0) < controlStart(meta).seq,
      state: replayControl(base, fresh(local, records), quizzesOf(local)), broken: controlChainBreak(records, controlStart(meta)),
    };
  }

  async function commit(snap: Read, kind: ControlKind, data: Record<string, unknown>): Promise<Read> {
    // 有接不上的紀錄時（例如資料包更新後舊紀錄對不上）現在的狀態少算了東西，往下寫只會錯上加錯
    if (snap.packBehind) throw fail('bad_state', PACK_BEHIND);
    if (blocked(snap)) throw fail('bad_state', '這台電腦上的離線紀錄不連續（可能被改過或沒存完整）。為了不讓結果接錯，先不能再寫入：請匯出備份，並回到線上處理。');
    const local = snap.local;
    const at = now();
    const record = await appendControl(o.eventId, snap.records.at(-1)?.seq ?? controlStart(snap.meta).seq, { device: tag, code: local.pack.event.code, date: local.pack.event.date || null },
      (seq, prev, device) => chainControl(device, prev, {
        seq, id: uuid(), kind, at: new Date(at).toISOString(), since: Math.max(0, Math.round((at - local.savedAt) / 1000)), epoch: o.epoch(), data: JSON.stringify(data),
      })).catch((e) => { if (e instanceof ControlStaleError) throw Object.assign(e, { status: 409, code: 'stale' }); throw e; });
    const records = [...snap.records, record];
    for (const fn of listeners) fn();
    return { ...snap, records, state: replayControl(snap.base, fresh(local, records), quizzesOf(local)) };
  }

  /** 選好一個獎項的回應（準備抽）。 */
  const ready = (snap: EngineSnapshot, prize: string, redraw: boolean, baseSeq?: number) => {
    const sel = planSelect(snap.base, snap.state, prize, redraw);
    if (!sel.ok) throw fail(sel.error);
    return { view: asDrawView(sel.view), base: baseSeq ?? sel.base, version: sel.version, stage: true };
  };
  const B = (body: unknown) => (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const sameEpoch = (b: Record<string, unknown>) => { if (b.epoch !== o.epoch()) throw fail('control_lost'); };
  /** 進行中的問答：主控換過手之後，舊世代沒結束的那一場不算（不能再接著玩） */
  const teamReply = (s: OfflineState) => ({
    view: s.team && !s.team.ended && s.team.epoch === o.epoch() ? offlineTeamView(s.team, 'console') as TeamView : null,
    last: s.team ? offlineTeamView(s.team, 'console') as TeamView : null,
  });

  async function handle(path: string, body: unknown): Promise<unknown> {
    const b = B(body);
    let snap = await read();
    const { base } = snap;
    const s = snap.state;
    switch (path) {
      case 'draw/board':
        return {
          epoch: o.epoch(), status: base.status, pending: pendingDraw(s)?.id ?? null,
          prizes: byOrder(s.prizes.filter((p) => p.kind === 'normal' || p.kind === 'bonus'), snap.local.orders?.prizes?.ids).map((p) => boardPrize(s, p)),
        };
      case 'draw/select': {
        if (b.prize === null) {
          if (pendingDraw(s)) throw fail('draw_pending');
          return { view: null, base: lastSeq(base, s), stage: true };
        }
        return ready(snap, String(b.prize), b.redraw === true);
      }
      case 'draw/start': {
        sameEpoch(b);
        const plan = planStart(base, s, {
          prize: String(b.prize), request: String(b.request), version: Number(b.version), count: Number(b.count), redraw: b.redraw === true,
          drawId: uuid(), winnerId: uuid, source: o.source(),
        }, secureRandom);
        if (!plan.ok) throw fail(plan.error);
        if (plan.kind) snap = await commit(snap, plan.kind, plan.data);
        // 寫進紀錄之後才有開始時間：設了自動揭曉的那一輪，揭曉的時刻由紀錄算出來（重開瀏覽器也是同一個時刻）
        const made = plan.kind ? snap.state.draws.find((x) => x.id === plan.result.draw) : undefined;
        return { view: asDrawView(made ? spinningView(snap.state, made) : plan.result.view), pool: plan.result.pool, repeat: plan.result.repeat, revealed: plan.result.revealed, stage: true };
      }
      case 'draw/reveal': {
        const plan = planReveal(s, String(b.draw), o.epoch());
        if (!plan.ok) throw fail(plan.error);
        // auto：倒數到了自己送的（只記著給人看，和線上的操作紀錄一樣）
        if (plan.kind) { sameEpoch(b); snap = await commit(snap, plan.kind, b.auto === true ? { ...plan.data, auto: true } : plan.data); }
        const d = snap.state.draws.find((x) => x.id === b.draw) as OffDraw;
        return { view: asDrawView(revealedView(snap.state, d)), stage: true };
      }
      case 'draw/cancel': {
        const plan = planCancel(s, String(b.draw), String(b.reason));
        if (!plan.ok) throw fail(plan.error);
        if (plan.result.repeat || !plan.kind) return { view: null, stale: true, stage: true };
        sameEpoch(b);
        const d = s.draws.find((x) => x.id === b.draw) as OffDraw;
        snap = await commit(snap, plan.kind, plan.data);
        const prize = snap.state.prizes.find((p) => p.id === d.prize && (p.kind === 'normal' || p.kind === 'bonus'));
        if (!prize) return { view: null, base: d.seq, stage: true };
        return ready(snap, prize.id, d.kind === 'redraw' && prizeNumbers(snap.state, prize).vacant > 0, d.seq);
      }
      case 'draw/void': {
        if (typeof b.returnToPool !== 'boolean') throw fail('bad_option');
        const plan = planVoid(base, s, String(b.winner), String(b.reason), b.returnToPool);
        if (!plan.ok) throw fail(plan.error);
        if (plan.kind) { sameEpoch(b); snap = await commit(snap, plan.kind, plan.data); }
        const d = snap.state.draws.find((x) => x.id === plan.result.draw) as OffDraw;
        const prize = snap.state.prizes.find((p) => p.id === d.prize);
        return { view: asDrawView(revealedView(snap.state, d)), vacant: prize ? prizeNumbers(snap.state, prize).vacant : 0, stage: true };
      }
      case 'draw/winners': {
        if (!s.prizes.some((p) => p.id === b.prize)) throw fail('prize_not_found');
        return { rounds: s.draws.filter((d) => d.prize === b.prize && d.state === 'revealed').sort((x, y) => x.seq - y.seq).map((d) => revealedView(s, d)) };
      }
      case 'draw/bonus': {
        sameEpoch(b);
        const plan = planBonus(base, s, {
          request: String(b.request), prizeId: uuid(), name: typeof b.name === 'string' ? b.name : '', quantity: Number(b.quantity),
          provider: typeof b.provider === 'string' ? b.provider : null, repeat: b.repeat === true,
        });
        if (!plan.ok) throw fail(plan.error);
        if (plan.result.stale) return { view: null, stage: true, stale: true };
        if (plan.kind) snap = await commit(snap, plan.kind, plan.data);
        if (b.stage === false) return { view: null, stage: true, stale: true };
        return ready(snap, plan.result.prize, false);
      }
      case 'award/assign':
      case 'award/search':
        throw fail('offline_only');
      case 'award/ranks':
      case 'award/quiz':
        throw fail('offline_only', '離線時不能把獎頒給問答的前幾名。請回到線上後，再到「問答」面板頒獎。');
      case 'claim/search':
        return searchWinners(s, typeof b.q === 'string' ? b.q : '');
      case 'claim/mark': {
        const plan = planClaim(s, String(b.winner), uuid());
        if (!plan.ok) throw fail(plan.error);
        if (plan.kind) { sameEpoch(b); await commit(snap, plan.kind, plan.data); }
        return { ok: true };
      }
      case 'claim/cancel': {
        const plan = planUnclaim(s, String(b.winner), String(b.claim), uuid());
        if (!plan.ok) throw fail(plan.error);
        sameEpoch(b);
        await commit(snap, plan.kind, plan.data);
        return { ok: true };
      }
      case 'team/board': {
        const quizzes = quizzesOf(snap.local).map((z) => ({ id: z.id, name: z.name, questions: teamQuestions(z).length })).filter((z) => z.questions > 0);
        const games = banksOf(snap.local).map((z) => ({ id: z.id, name: z.name, game: z.game, questions: teamQuestions(z).length })).filter((z) => z.questions > 0);
        return { quizzes, games, tables: tableTeams(snap.local.pack.roster), ...teamReply(s) };
      }
      case 'team/start': {
        sameEpoch(b);
        const teams = b.teams === undefined ? tableTeams(snap.local.pack.roster) : b.teams;
        const plan = planTeamStart(s, [...quizzesOf(snap.local), ...banksOf(snap.local)], { game: uuid(), quiz: String(b.quiz), teams, status: snap.local.pack.event?.status ?? '' }, o.epoch());
        if (!plan.ok) throw fail(plan.error, plan.message);
        snap = await commit(snap, plan.kind, plan.data);
        return teamReply(snap.state);
      }
      case 'team/command': {
        const { game, step, epoch: _epoch, ...cmd } = b;
        const plan = planTeamCommand(s, String(game), cmd as unknown as TeamCommand, Number(step), o.epoch());
        // 連點兩下的第二下：畫面已經是新的，不當成錯誤
        if (!plan.ok) { if (plan.error === 'stale') return teamReply(s); throw fail(plan.error); }
        sameEpoch(b);
        snap = await commit(snap, plan.kind, plan.data);
        return teamReply(snap.state);
      }
      default:
        throw fail('bad_option');
    }
  }

  return {
    call: <T,>(path: string, body?: unknown) => queue(() => handle(path, body)) as Promise<T>,
    snapshot: () => queue(async () => { const { local: _local, raw: _raw, ...rest } = await read(); return rest; }),
    stageDraw: (view) => queue(async () => {
      if (!view || view.phase !== 'spinning') return view;
      const snap = await read();
      const d = snap.state.draws.find((x) => x.id === view.id);
      if (!d || d.state !== 'spinning') return view;
      let sample = samples.get(d.id);
      if (!sample) { sample = stageSample(snap.base, secureRandom); samples.clear(); samples.set(d.id, sample); }
      return asDrawView(spinningView(snap.state, d, sample));
    }),
    backup: () => queue(async () => {
      const snap = await read();
      const key = snap.local.pack.controlKey;
      if (!key) throw fail('no_pack');
      const made = new Date(now());
      const device = snap.meta?.device ?? tag;
      const code = snap.local.pack.event.code;
      const stamp = `${made.getFullYear()}${String(made.getMonth() + 1).padStart(2, '0')}${String(made.getDate()).padStart(2, '0')}-${String(made.getHours()).padStart(2, '0')}${String(made.getMinutes()).padStart(2, '0')}${String(made.getSeconds()).padStart(2, '0')}`;
      // 紀錄壞了：一般的備份檔會少掉讀不進來的那幾筆，所以把資料庫裡原本的每一列整份匯出，交給人處理
      if (corrupt(snap)) {
        const text = JSON.stringify({ v: 1, kind: 'fafa-control-rescue', event: o.eventId, code, made: made.toISOString(), meta: snap.meta, rows: snap.raw });
        return { text, name: `fafa-control-rescue-${code}-${stamp}.json`, count: snap.raw.length, seq: 0, rescue: true };
      }
      let text: string;
      try { text = makeControlFile(syncKeyBytes(key), { event: o.eventId, code, device, made: made.toISOString(), records: snap.records }); }
      catch { throw fail('bad_state', '離線紀錄太多，一個檔案放不下。請回到線上處理。'); }
      return { text, name: `fafa-control-${code}-${stamp}.json`, count: snap.records.length, seq: snap.records.at(-1)?.seq ?? 0, rescue: false };
    }),
    confirmBackup: (seq) => queue(async () => {
      if (seq < 1) return;
      await markBackedUp(o.eventId, seq, new Date(now()).toISOString());
      for (const fn of listeners) fn();
    }),
    onChange: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
  };
}

/** 重開瀏覽器之後控台要接回的抽獎畫面。 */
export const consoleResume = (snap: EngineSnapshot): DrawView | null => asDrawView(resumeView(snap.state));
/** 舞台視窗要顯示的問答畫面。 */
export const stageTeam = (snap: EngineSnapshot): TeamView | null =>
  (snap.state.team && !snap.state.team.ended && snap.state.team.epoch === snap.epoch ? offlineTeamView(snap.state.team, 'stage') as TeamView : null);
/** 還沒備份的紀錄有幾筆；round：其中有沒有一輪已經完成（揭曉或取消）的抽獎，有就要提醒。 */
export function backupDue(snap: EngineSnapshot): { count: number; round: boolean } {
  const from = snap.meta?.backedUp ?? 0;
  const fresh = snap.records.filter((r) => r.seq > from);
  return { count: fresh.length, round: fresh.some((r) => r.kind === 'reveal' || r.kind === 'cancel') };
}
export type { ClaimRow };

/** 這台已經沒有活動資料（主控換到別台時會清掉），離線紀錄還在：把每一列原樣匯出，交給人處理 */
export async function rawBackup(eventId: string): Promise<{ text: string; name: string; count: number; seq: number; rescue: boolean }> {
  const { raw, meta } = await loadControl(eventId);
  if (raw.length === 0) throw new Error('這台電腦上沒有離線紀錄。');
  const made = new Date().toISOString();
  return { text: JSON.stringify({ v: 1, kind: 'fafa-control-rescue', event: eventId, code: null, made, meta, rows: raw }), name: `fafa-control-rescue-${made.slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}.json`, count: raw.length, seq: 0, rescue: true };
}
