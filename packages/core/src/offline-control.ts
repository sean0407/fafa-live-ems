/**
 * 控台離線時的抽獎、領獎與舞台模式問答（design.md 6.2、7.5；AC-OFF-05、08、10）。
 *
 * 全部是純函式：畫面與儲存在 apps/live。做法是「離線資料包（切離線前伺服器最後的狀態）＋這台的離線紀錄」
 * 重算出現在的樣子，所以瀏覽器當掉重開，只要紀錄還在就接得回來。
 *
 * 規則和資料庫的那一份相同（app.prize_pool、app.prize_view、app.draw_start…）：
 *   - 抽選用同一個 pickFromPool（先排序、不偏的整數）。
 *   - 「中過獎的不再抽」「在這個獎項被作廢過的不再抽到」「缺額只能用重抽補」都照資料庫的寫法。
 * 離線紀錄一筆接一筆（裝置、序號、世代、前一筆雜湊、自己的雜湊），和報到站的紀錄鏈同一個做法。
 * 「開始抽獎」那一筆就含得獎者：結果是這台電腦算的，所以每一筆都標示「離線產生」；畫面在揭曉前不顯示。
 */
import { isEligible, parseRules, pickFromPool, CANCEL_REASONS, type PrizeAnimation, type PrizeRules, type RandomBytes } from './draw.js';
import { normalizeEmployeeNo } from './roster.js';
import { sha256Hex } from './sha256.js';
import { lastThree } from './winner.js';
import { drawRulesLines } from './rules.js';
import { autoRevealOf, autoRevealSeconds, type AutoReveal } from './auto-reveal.js';
import { normalizeForMatch } from './text.js';
import { applyTeamCommand, checkTeams, newTeamFlow, teamTotals, TEAM_POINTS, type TeamCommand, type TeamFlow, type TeamPhase } from './team-quiz.js';
import { teamGameOf, type AnyKind, type PointMode, type TeamGame } from './quiz.js';

// ------------------------------------------------------------------ 紀錄鏈

export const CONTROL_KINDS = ['draw', 'reveal', 'cancel', 'void', 'bonus', 'claim', 'unclaim', 'team_start', 'team'] as const;
export type ControlKind = (typeof CONTROL_KINDS)[number];

export interface ControlRecordBody {
  seq: number;
  /** 這一筆的編號（補傳時伺服器只會記一次） */
  id: string;
  kind: ControlKind;
  /** 發生的時間（這台電腦的時鐘） */
  at: string;
  /** 距離這台最後一次下載離線資料包幾秒（不是對時；時鐘可不可信要另外判斷） */
  since: number;
  /** 主控世代編號：之後主控被別台接手過，這些紀錄要人工確認才入帳（T17） */
  epoch: number;
  /** 內容：JSON 文字。存成文字是為了雜湊不受欄位順序影響 */
  data: string;
}
export interface ControlRecord extends ControlRecordBody { device: string; prev: string; hash: string }

export const CONTROL_CHAIN_START = '0'.repeat(64);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;
/** 這串紀錄的裝置代號：由裝置編號和活動算出來的雜湊，不是裝置編號本身（那是認主控用的通行碼，不能寫進會被匯出的紀錄）。 */
export const CONTROL_DEVICE = /^[A-Za-z0-9-]{16,64}$/;
/** 一筆紀錄的內容最長多少字（一輪最多 300 位得獎者，遠小於這個數）。 */
export const CONTROL_DATA_MAX = 200_000;
const isInt = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

export function controlHash(device: string, prev: string, b: ControlRecordBody): string {
  return sha256Hex(JSON.stringify([device, prev, b.seq, b.id, b.kind, b.at, b.since, b.epoch, b.data]));
}
export function chainControl(device: string, prev: string, body: ControlRecordBody): ControlRecord {
  return { seq: body.seq, id: body.id, kind: body.kind, at: body.at, since: body.since, epoch: body.epoch, data: body.data, device, prev, hash: controlHash(device, prev, body) };
}
/** 紀錄與備份檔裡用的裝置代號（單向，不能反推回裝置編號）。 */
export const controlDeviceTag = (eventId: string, deviceId: string): string => `c-${sha256Hex(`fafa-control-device\n${eventId}\n${deviceId}`).slice(0, 40)}`;
export const controlIntact = (r: ControlRecord) => controlHash(r.device, r.prev, r) === r.hash;

/** 照序號排好的一串紀錄連不連續（從序號 1 開始、每筆完整、接在前一筆後面）。回傳第一筆有問題的位置；沒問題是 -1。 */
export function controlChainBreak(records: readonly ControlRecord[], after: { seq: number; hash: string } = { seq: 0, hash: CONTROL_CHAIN_START }): number {
  let prev = after.hash;
  for (let i = 0; i < records.length; i += 1) {
    const r = records[i]!;
    if (r.seq !== after.seq + i + 1 || r.prev !== prev || !controlIntact(r)) return i;
    prev = r.hash;
  }
  return -1;
}

/** 外面來的資料（同步檔、IndexedDB）是不是一筆格式正確的紀錄。內容對不對由 replayControl 判斷。 */
export function parseControlRecord(raw: unknown): ControlRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!isInt(r.seq, 1, 1_000_000) || typeof r.id !== 'string' || !UUID.test(r.id)) return null;
  if (typeof r.kind !== 'string' || !(CONTROL_KINDS as readonly string[]).includes(r.kind)) return null;
  if (typeof r.at !== 'string' || r.at.length > 40 || Number.isNaN(Date.parse(r.at))) return null;
  if (!isInt(r.since, -1, 100_000_000) || !isInt(r.epoch, 0, 2_147_483_647)) return null;
  if (typeof r.data !== 'string' || r.data.length > CONTROL_DATA_MAX) return null;
  if (typeof r.device !== 'string' || !CONTROL_DEVICE.test(r.device)) return null;
  if (typeof r.prev !== 'string' || !HASH.test(r.prev) || typeof r.hash !== 'string' || !HASH.test(r.hash)) return null;
  try { if (typeof JSON.parse(r.data) !== 'object' || JSON.parse(r.data) === null) return null; } catch { return null; }
  return { seq: r.seq, id: r.id, kind: r.kind as ControlKind, at: r.at, since: r.since, epoch: r.epoch, data: r.data, device: r.device, prev: r.prev, hash: r.hash };
}

// ------------------------------------------------------------------ 離線資料包裡和抽獎有關的部分

export interface BasePerson { id: string; n: string; e: string | null; d: string | null; c: string | null; l: boolean; h: string | null; g: readonly string[] }
export interface BasePrize {
  id: string; name: string; quantity: number; perDraw: number; kind: string; animation: string; rules: unknown; version: number;
  image: string | null; provider?: string | null; round?: number;
  /** 開始後幾秒自動揭曉；null 或沒有（舊版的資料包）是手動 */
  autoReveal?: number | null;
}
export interface BaseWinner { id: string; a: string; n: string | null; d: string | null; e: string | null; v: { r: string; ret: boolean } | null; c: string | null; /** 對不出是哪一位時：可能的那幾位（都先不進獎池） */ m?: readonly string[] }
export interface BaseDraw {
  id: string; p: string; seq: number; round: number; count: number; kind: string;
  pz: { name: string | null; animation: string | null; kind: string | null; provider: string | null };
  w: BaseWinner[];
}
export interface BasePending { id: string; p: string; seq: number; round: number; count: number; kind: string; name?: string | null }

export interface OfflineBase {
  /** 活動的狀態（draft／live／ended／readonly…） */
  status: string;
  roster: readonly BasePerson[];
  prizes: readonly BasePrize[];
  draws: readonly BaseDraw[];
  lastSeq: number;
  pendingDraw: BasePending | null;
  /** 已報到的人（呼叫的人算好：伺服器最後的狀態加各站同步碼；選「全部名單都算已到」時是 null） */
  here: ReadonlySet<string> | null;
}

// ------------------------------------------------------------------ 重算出來的狀態

export type DrawKind = 'draw' | 'redraw' | 'assigned';
export interface OffWinner {
  id: string; attendee: string; n: string; d: string; e: string | null;
  /** 對不出是哪一位時：可能的那幾位（都先不進獎池） */
  maybe?: readonly string[];
  voided: { reason: string; returnToPool: boolean; offline: boolean } | null;
  /** 現在這一筆領取的編號（沒領是 null） */
  claim: string | null;
  claimOffline: boolean;
}
export interface OffDraw {
  id: string; prize: string; seq: number; round: number; count: number; kind: DrawKind;
  state: 'spinning' | 'revealed' | 'cancelled';
  /** 這台離線時抽的（清冊與畫面要標示「離線產生」） */
  offline: boolean;
  /** 離線前在線上開始、還沒揭曉的那一輪：得獎者只有伺服器知道（winners 是空的） */
  remote: boolean;
  request?: string;
  snap: { name: string; animation: PrizeAnimation; kind: PrizeKindName; provider: string | null; image: string | null; autoReveal?: number | null };
  /** 離線抽的那一輪：開始的時間（這台電腦的時鐘，毫秒） */
  at?: number;
  winners: OffWinner[];
  pool?: number;
  /** 離線抽的那一輪：當時的主控世代（主控換過手之後，舊世代還沒揭曉的不能再揭曉） */
  epoch?: number;
  /** 產生它的那一筆離線紀錄的序號 */
  rec?: number;
}
export type PrizeKindName = 'normal' | 'bonus' | 'assigned' | 'contest';
export interface OffPrize {
  id: string; name: string; quantity: number; perDraw: number; kind: PrizeKindName; animation: PrizeAnimation; rules: PrizeRules;
  version: number; image: string | null; provider: string | null; round: number; offline: boolean; request?: string; requestBody?: string; rec?: number;
  /** 開始後幾秒自動揭曉；null 是手動（現場加碼一律手動） */
  autoReveal: number | null;
  /** 資格設定讀不懂：這個獎項離線時不能抽（不拿放寬的規則代替） */
  noRules?: boolean;
}
export interface OffTeam { game: string; quiz: string; name: string; flow: TeamFlow; questions: TeamQuestion[]; ended: boolean; epoch: number }
export interface OfflineState {
  prizes: OffPrize[];
  draws: OffDraw[];
  team: OffTeam | null;
  /** 看不懂或接不上的紀錄有幾筆（正常是 0；不是 0 表示紀錄被動過或版本不合） */
  skipped: number;
}

/** 姓名、部門留完整的（資料庫的上限）；畫面要顯示時才截短 */
const NAME_MAX = 100;
const DEPT_MAX = 60;
const ANIMATIONS: readonly string[] = ['slot', 'cards', 'balls'];
const asAnimation = (v: unknown): PrizeAnimation => (ANIMATIONS.includes(v as string) ? v as PrizeAnimation : 'slot');
const KINDS: readonly string[] = ['normal', 'bonus', 'assigned', 'contest'];
const asKind = (v: unknown): PrizeKindName => (KINDS.includes(v as string) ? v as PrizeKindName : 'normal');
const asDrawKind = (v: unknown): DrawKind => (v === 'redraw' || v === 'assigned' ? v : 'draw');
const BONUS_RULES = (repeat: boolean): PrizeRules => ({ requireEligible: true, categories: [], departments: [], tags: [], hiredOnOrBefore: null, requireCheckedIn: true, excludeWinners: !repeat });

function initialState(base: OfflineBase): OfflineState {
  const prizes: OffPrize[] = base.prizes.map((p) => {
    const rules = parseRules(p.rules);
    return {
      id: p.id, name: p.name, quantity: p.quantity, perDraw: p.perDraw, kind: asKind(p.kind), animation: asAnimation(p.animation),
      rules: rules ?? BONUS_RULES(false), version: p.version, image: p.image, provider: p.provider ?? null, round: p.round ?? 0, offline: false,
      autoReveal: asKind(p.kind) === 'normal' ? autoRevealSeconds(p.autoReveal) : null,
      ...(rules ? {} : { noRules: true }),
    };
  });
  const image = (id: string) => prizes.find((p) => p.id === id)?.image ?? null;
  const draws: OffDraw[] = base.draws.map((d) => ({
    id: d.id, prize: d.p, seq: d.seq, round: d.round, count: d.count, kind: asDrawKind(d.kind), state: 'revealed', offline: false, remote: false,
    snap: { name: d.pz.name ?? '', animation: asAnimation(d.pz.animation), kind: asKind(d.pz.kind), provider: d.pz.provider ?? null, image: image(d.p) },
    winners: d.w.map((w) => ({
      id: w.id, attendee: w.a, n: (w.n ?? '').slice(0, NAME_MAX), d: (w.d ?? '').slice(0, DEPT_MAX), e: w.e,
      voided: w.v ? { reason: w.v.r, returnToPool: w.v.ret === true, offline: false } : null, claim: w.c ?? null, claimOffline: false, ...(w.m && w.m.length > 0 ? { maybe: w.m } : {}),
    })),
  }));
  const pd = base.pendingDraw;
  // 資料包下載到一半剛好揭曉：同一輪可能同時在「已揭曉」和「還沒揭曉」裡，以已揭曉為準
  if (pd && !draws.some((d) => d.id === pd.id)) {
    const p = prizes.find((x) => x.id === pd.p);
    draws.push({
      id: pd.id, prize: pd.p, seq: pd.seq, round: pd.round, count: pd.count, kind: asDrawKind(pd.kind), state: 'spinning', offline: false, remote: true,
      snap: { name: pd.name ?? p?.name ?? '', animation: p?.animation ?? 'slot', kind: p?.kind ?? 'normal', provider: p?.provider ?? null, image: p?.image ?? null },
      winners: [],
    });
  }
  return { prizes, draws, team: null, skipped: 0 };
}

const str = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
const uuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

/** 把一筆紀錄套到狀態上。內容不合（看不懂、接不上）回傳 false，狀態不變。 */
function applyRecord(s: OfflineState, r: ControlRecord, quizzes: readonly BaseQuiz[]): boolean {
  try { return applyChecked(s, r, quizzes); } catch { return false; }
}
function applyChecked(s: OfflineState, r: ControlRecord, quizzes: readonly BaseQuiz[]): boolean {
  let d: Record<string, unknown>;
  try { d = JSON.parse(r.data) as Record<string, unknown>; } catch { return false; }
  if (!d || typeof d !== 'object') return false;
  switch (r.kind) {
    case 'bonus': {
      if (!uuid(d.prize) || !str(d.name, 60) || !isInt(d.quantity, 1, 5000) || s.prizes.some((p) => p.id === d.prize)) return false;
      const provider = str(d.provider, 60) && d.provider !== '' ? d.provider : null;
      s.prizes.push({
        id: d.prize, name: d.name, quantity: d.quantity, perDraw: Math.min(d.quantity, 300), kind: 'bonus', animation: 'slot',
        rules: BONUS_RULES(d.repeat === true), version: 1, image: null, provider, round: 0, offline: true, rec: r.seq, autoReveal: null,
        ...(uuid(d.request) ? { request: d.request, requestBody: bonusBody(d.name, d.quantity, provider, d.repeat === true) } : {}),
      });
      return true;
    }
    case 'draw': {
      const prize = s.prizes.find((p) => p.id === d.prize);
      if (!prize || !uuid(d.draw) || s.draws.some((x) => x.id === d.draw) || !Array.isArray(d.winners)) return false;
      if (!isInt(d.round, 1, 100_000) || !isInt(d.seq, 1, Number.MAX_SAFE_INTEGER) || !isInt(d.count, 1, 300) || d.winners.length !== d.count) return false;
      // 和開始抽獎時同樣的最低條件：上一輪還沒揭曉、同一個請求抽過、名額不夠的都不收
      if (pendingDraw(s) || (uuid(d.request) && (s.draws.some((x) => x.request === d.request) || s.prizes.some((x) => x.request === d.request)))) return false;
      if (prizeNumbers(s, prize).left < d.count) return false;
      const seen = new Set<string>();
      const winners: OffWinner[] = [];
      for (const raw of d.winners as unknown[]) {
        const w = raw as Record<string, unknown>;
        if (!w || !uuid(w.id) || !uuid(w.a) || !str(w.n, 200) || !str(w.d, 200) || seen.has(w.a)) return false;
        seen.add(w.a);
        winners.push({ id: w.id, attendee: w.a, n: w.n.slice(0, NAME_MAX), d: w.d.slice(0, DEPT_MAX), e: typeof w.e === 'string' ? w.e : null, voided: null, claim: null, claimOffline: false });
      }
      const snap = (d.snap ?? {}) as Record<string, unknown>;
      s.draws.push({
        id: d.draw, prize: prize.id, seq: d.seq, round: d.round, count: d.count, kind: d.redraw === true ? 'redraw' : 'draw', state: 'spinning', offline: true, remote: false, rec: r.seq,
        ...(uuid(d.request) ? { request: d.request } : {}),
        snap: { name: str(snap.name, 60) ? snap.name : prize.name, animation: asAnimation(snap.animation ?? prize.animation), kind: prize.kind, provider: prize.provider, image: prize.image, autoReveal: autoRevealSeconds(snap.autoReveal) },
        winners, epoch: r.epoch, at: Date.parse(r.at),
        ...(isInt(d.pool, 1, 10_000_000) ? { pool: d.pool } : {}),
      });
      prize.round = Math.max(prize.round, d.round);
      return true;
    }
    case 'reveal': {
      const x = s.draws.find((v) => v.id === d.draw);
      if (!x || x.state !== 'spinning' || x.remote) return false;
      x.state = 'revealed';
      return true;
    }
    case 'cancel': {
      const x = s.draws.find((v) => v.id === d.draw);
      if (!x || x.state !== 'spinning') return false;
      x.state = 'cancelled';
      return true;
    }
    case 'void': {
      const w = findWinner(s, d.winner);
      if (!w || w.draw.state !== 'revealed' || w.winner.voided || w.winner.claim || !str(d.reason, 20) || typeof d.returnToPool !== 'boolean') return false;
      w.winner.voided = { reason: d.reason, returnToPool: d.returnToPool, offline: true };
      return true;
    }
    case 'claim': {
      const w = findWinner(s, d.winner);
      if (!w || w.draw.state !== 'revealed' || w.winner.voided || w.winner.claim || !uuid(d.claim)) return false;
      w.winner.claim = d.claim;
      w.winner.claimOffline = true;
      return true;
    }
    case 'unclaim': {
      const w = findWinner(s, d.winner);
      if (!w || !w.winner.claim || w.winner.claim !== d.claim) return false;
      w.winner.claim = null;
      w.winner.claimOffline = true;
      return true;
    }
    case 'team_start': {
      const quiz = quizzes.find((z) => z.id === d.quiz);
      const teams = checkTeams(d.teams);
      // 同一個主控世代裡一次只有一場；上一個世代沒結束的那一場不能再接著玩，所以不擋新的一場
      if (!uuid(d.quiz) || !uuid(d.game) || !teams.ok || (s.team && !s.team.ended && s.team.epoch === r.epoch)) return false;
      // 題目用開始當下記下來的那一份：之後題庫改了（配分、順序、刪題），已經算好的分數不會跟著變
      const questions = Array.isArray(d.questions) ? teamQuestions({ id: d.quiz, name: '', version: 0, questions: d.questions }) : quiz ? teamQuestions(quiz) : [];
      if (questions.length < 1) return false;
      s.team = { game: d.game, quiz: d.quiz, name: str(d.name, 200) ? d.name : quiz?.name ?? '', flow: newTeamFlow(questions.length, teams.teams, isDirect(questions)), questions, ended: false, epoch: r.epoch };
      return true;
    }
    case 'team': {
      const t = s.team;
      if (!t || t.game !== d.game || !isInt(d.step, 1, 1_000_000)) return false;
      if (t.epoch !== r.epoch || !d.cmd || typeof d.cmd !== 'object') return false;
      const next = applyTeamCommand(t.flow, d.cmd as TeamCommand, d.step, (i) => TEAM_POINTS[t.questions[i]!.points], Date.parse(r.at) || undefined);
      if (!next || typeof next === 'string') return false;
      t.flow = next;
      t.ended = next.phase === 'ended';
      return true;
    }
  }
}

function findWinner(s: OfflineState, id: unknown): { draw: OffDraw; winner: OffWinner } | null {
  if (typeof id !== 'string') return null;
  for (const draw of s.draws) {
    const winner = draw.winners.find((w) => w.id === id);
    if (winner) return { draw, winner };
  }
  return null;
}

/** 離線資料包加上這台的離線紀錄，算出現在的樣子。 */
export function replayControl(base: OfflineBase, records: readonly ControlRecord[], quizzes: readonly BaseQuiz[] = []): OfflineState {
  const s = initialState(base);
  for (const r of records) if (!applyRecord(s, r, quizzes)) s.skipped += 1;
  return s;
}

// ------------------------------------------------------------------ 獎項的數字與獎池

const counted = (d: OffDraw) => d.state !== 'cancelled';

export interface PrizeNumbers { left: number; vacant: number; rounds: number }

/** 獎項還剩幾個、作廢空出來還沒重抽補上的缺額有幾個（app.prize_view、app.prize_vacancies）。 */
export function prizeNumbers(s: OfflineState, prize: OffPrize): PrizeNumbers {
  let valid = 0;
  let voided = 0;
  let redrawn = 0;
  for (const d of s.draws) {
    if (d.prize !== prize.id || !counted(d)) continue;
    if (d.remote) valid += d.count;
    for (const w of d.winners) { if (w.voided) voided += 1; else valid += 1; }
    if (d.kind === 'redraw') redrawn += d.count;
  }
  const left = prize.quantity - valid;
  return { left, vacant: Math.max(0, Math.min(voided - redrawn, left)), rounds: prize.round };
}

/** 這個獎項現在的獎池（app.prize_pool）。回傳參加者編號（沒有排序）。 */
export function offlinePool(base: OfflineBase, s: OfflineState, prize: OffPrize): string[] {
  const takenIds = new Set<string>();
  const takenNos = new Set<string>();
  const barredIds = new Set<string>();
  const barredNos = new Set<string>();
  for (const d of s.draws) {
    if (!counted(d) || d.kind === 'assigned') continue;
    for (const w of d.winners) {
      const no = normalizeEmployeeNo(w.e);
      const returned = w.voided?.returnToPool === true;
      if (!returned) { takenIds.add(w.attendee); if (no) takenNos.add(no); for (const id of w.maybe ?? []) takenIds.add(id); }
      if (d.prize === prize.id && w.voided && !(returned && w.voided.reason === 'mistake')) { barredIds.add(w.attendee); if (no) barredNos.add(no); for (const id of w.maybe ?? []) barredIds.add(id); }
    }
  }
  const out: string[] = [];
  if (prize.noRules) return out;
  for (const a of base.roster) {
    const no = normalizeEmployeeNo(a.e);
    if (barredIds.has(a.id) || (no && barredNos.has(no))) continue;
    const ok = isEligible({
      lotteryEligible: a.l, category: a.c ?? '', department: a.d, tags: a.g, hireDate: a.h,
      checkedIn: base.here === null || base.here.has(a.id),
      alreadyWon: takenIds.has(a.id) || (no !== null && takenNos.has(no)),
    }, prize.rules);
    if (ok) out.push(a.id);
  }
  return out;
}

// ------------------------------------------------------------------ 畫面（形狀和 @fafa/protocol 的 DrawView 一樣）

export interface ViewPrize { id: string; name: string; animation: PrizeAnimation; image: string | null; quantity: number; left: number; kind: PrizeKindName; provider: string | null }
export interface ViewWinner { id: string; n: string; d: string; e?: string; v?: boolean }
export type OfflineDrawView =
  | { phase: 'ready'; prize: ViewPrize; count: number; eligible: number; redraw?: boolean }
  | { phase: 'spinning'; prize: ViewPrize; count: number; id: string; seq: number; round: number; sample: string[]; redraw?: boolean; auto?: AutoReveal }
  | { phase: 'revealed'; prize: ViewPrize; count: number; id: string; seq: number; round: number; winners: ViewWinner[]; redraw?: boolean };
export interface BoardPrizeView extends ViewPrize { perDraw: number; rounds: number; next: number; version: number; vacant: number; autoReveal: number | null }

const viewPrize = (s: OfflineState, p: OffPrize): ViewPrize =>
  ({ id: p.id, name: p.name, animation: p.animation, image: p.image, quantity: p.quantity, left: prizeNumbers(s, p).left, kind: p.kind, provider: p.provider });

/** 一輪抽獎要顯示的獎項：名稱、動畫用開始當下記下來的那一份。 */
function drawPrizeView(s: OfflineState, d: OffDraw): ViewPrize {
  const p = s.prizes.find((x) => x.id === d.prize);
  const left = p ? prizeNumbers(s, p).left : 0;
  return { id: d.prize, name: d.snap.name, animation: d.snap.animation, image: d.snap.image, quantity: p?.quantity ?? d.count, left, kind: d.snap.kind, provider: d.snap.provider };
}

export function boardPrize(s: OfflineState, p: OffPrize, eligible?: number): BoardPrizeView & { nextRedraw: number; eligible?: number } {
  const n = prizeNumbers(s, p);
  const cap = eligible ?? Number.MAX_SAFE_INTEGER;
  return {
    ...viewPrize(s, p), perDraw: p.perDraw, rounds: n.rounds, version: p.version, vacant: n.vacant, autoReveal: p.autoReveal,
    next: Math.max(0, Math.min(p.perDraw, n.left - n.vacant, cap)),
    nextRedraw: Math.max(0, Math.min(n.vacant, n.left, 300, cap)),
    ...(eligible === undefined ? {} : { eligible }),
  };
}

export const pendingDraw = (s: OfflineState): OffDraw | null => s.draws.find((d) => d.state === 'spinning') ?? null;
/** 最後一輪的序號（離線產生的接著往下編）。 */
export const lastSeq = (base: OfflineBase, s: OfflineState): number => s.draws.reduce((m, d) => Math.max(m, d.seq), base.lastSeq);

/** 轉動中的畫面。sample 是動畫用的名字：只有舞台視窗要（控台的是空的），不寫進紀錄。 */
export function spinningView(s: OfflineState, d: OffDraw, sample: string[] = []): OfflineDrawView {
  // 自動揭曉只有這台離線抽的那一輪才有：線上開始的那一輪離線時揭曉不了
  const auto = d.offline ? autoRevealOf(d.snap.autoReveal, d.epoch, d.at) : null;
  return { phase: 'spinning', prize: drawPrizeView(s, d), count: d.count, id: d.id, seq: d.seq, round: d.round, sample, ...(d.kind === 'redraw' ? { redraw: true } : {}), ...(auto ? { auto } : {}) };
}
/** 舞台動畫用的名字：從名單（已報到的）隨機取最多 60 個，和抽出的結果無關。 */
export function stageSample(base: OfflineBase, random: RandomBytes): string[] {
  const people = base.roster.filter((p) => base.here === null || base.here.has(p.id));
  const names = new Map(people.map((p) => [p.id, p.n]));
  return pickFromPool([...names.keys()], Math.min(60, names.size), random).map((id) => (names.get(id) ?? '').slice(0, 20));
}
export function revealedView(s: OfflineState, d: OffDraw): Extract<OfflineDrawView, { phase: 'revealed' }> {
  return {
    phase: 'revealed', prize: drawPrizeView(s, d), count: d.count, id: d.id, seq: d.seq, round: d.round,
    winners: d.winners.map((w) => { const e = lastThree(w.e); return { id: w.id, n: w.n.slice(0, 40), d: w.d.slice(0, 30), ...(e ? { e } : {}), v: w.voided !== null }; }), ...(d.kind === 'redraw' ? { redraw: true } : {}),
  };
}

/**
 * 重開瀏覽器之後舞台與控台要接回的畫面：最後一輪還在轉就是轉動中（控台看不到得獎者），已揭曉就是那一輪的名單，
 * 被取消或還沒抽過就沒有。離線前在線上開始、還沒揭曉的那一輪也算（只能整輪取消）。
 */
export function resumeView(s: OfflineState): OfflineDrawView | null {
  const last = [...s.draws].filter((d) => d.offline || d.remote).sort((a, b) => b.seq - a.seq)[0];
  if (!last || last.state === 'cancelled') return null;
  return last.state === 'spinning' ? spinningView(s, last) : revealedView(s, last);
}

// ------------------------------------------------------------------ 動作

/** 不能做的原因（代碼和伺服器的一樣，畫面用同一套文字）。 */
export type OfflineRefusal =
  | 'draw_not_open' | 'event_closed' | 'control_lost' | 'draw_pending' | 'prize_not_found' | 'no_vacancy' | 'prize_exhausted' | 'redraw_needed'
  | 'pool_empty' | 'draw_changed' | 'request_conflict' | 'draw_not_found' | 'draw_cancelled' | 'draw_revealed' | 'winner_not_found' | 'winner_claimed'
  | 'bad_option' | 'bad_prize' | 'too_many_prizes' | 'offline_pending' | 'not_claimed' | 'claim_changed' | 'winner_void' | 'bad_teams' | 'quiz_not_found'
  | 'quiz_not_open' | 'quiz_empty' | 'quiz_running' | 'stale' | 'bad_state' | 'no_game' | 'offline_stale';

export const OFFLINE_ERRORS: Record<OfflineRefusal, string> = {
  draw_not_open: '活動還沒開放，不能抽獎。請先開放報到。',
  event_closed: '活動已經結束，不能再操作。要看紀錄請到後台。',
  control_lost: '主控權和這台記的不一樣，請重新整理。',
  draw_pending: '上一輪抽獎還沒揭曉，請先揭曉。',
  prize_not_found: '找不到這個獎項，請重新整理。',
  no_vacancy: '這個獎項現在沒有作廢空出來的缺額可以重抽，請選別的獎項。',
  prize_exhausted: '這個獎項已經抽完了，請選別的獎項。',
  redraw_needed: '這個獎項剩下的名額是作廢空出來的，請用「重抽」來補。',
  pool_empty: '現在沒有符合資格的人可以抽。請確認報到人數與這個獎項的資格設定。',
  draw_changed: '獎項設定或符合資格的人數剛剛變了，請看過新的內容再確認一次。',
  request_conflict: '這個動作剛剛已經送出過，但內容不一樣。請重新整理後再操作一次。',
  draw_not_found: '找不到這一輪抽獎，請重新整理。',
  draw_cancelled: '這一輪抽獎已經取消，請重新開始一輪。',
  draw_revealed: '這一輪已經揭曉，不能整輪取消。要更正請作廢得獎者。',
  winner_not_found: '找不到這位得獎者，請重新整理。',
  winner_claimed: '這位得獎者已經領獎了。要作廢請先取消領取。',
  bad_option: '送出的內容不正確，請重新操作一次。',
  bad_prize: '獎項的內容不正確，請檢查名稱與數量。',
  too_many_prizes: '獎項數量已經到上限，不能再加碼。請用現有的獎項。',
  offline_pending: '這一輪是切換離線之前在線上開始的，結果只有伺服器知道。離線時不能揭曉：請整輪取消後重抽，或回到線上再揭曉。',
  not_claimed: '這個獎目前沒有標示為已領取，請重新搜尋看最新的狀態。',
  claim_changed: '這一筆領取已經被取消或重新標示過了，請重新搜尋後再確認。',
  winner_void: '這筆得獎已經作廢，不能領取。請重新搜尋看最新的狀態。',
  bad_teams: '隊名不正確。請填 2 隊以上，每隊一行，不要重複。',
  quiz_not_found: '找不到這份題庫，請重新整理。',
  quiz_not_open: '活動還沒開放，不能開始問答。請先開放報到。',
  quiz_empty: '這份題庫沒有題目，請選別的題庫。',
  quiz_running: '已經有一場問答在進行，請先結束。',
  stale: '畫面不是最新的，請再按一次。',
  bad_state: '現在不能做這個動作，請看畫面上目前的步驟。',
  no_game: '沒有進行中的問答，請先開始一場。',
  offline_stale: '這是這台先前當主控時開始的，之後主控換過手：不能再接著做。抽獎請整輪取消後重抽。',
};

export type Planned<T> = { ok: true; kind: ControlKind; data: Record<string, unknown>; result: T } | { ok: false; error: OfflineRefusal; message?: string };
/** 不必寫紀錄的結果（重送、只是查詢）。 */
export type Answered<T> = { ok: true; kind: null; result: T };
const refuse = (error: OfflineRefusal, message?: string) => ({ ok: false as const, error, ...(message ? { message } : {}) });

const openForDraw = (base: OfflineBase): OfflineRefusal | null =>
  base.status === 'draft' ? 'draw_not_open' : base.status === 'ended' || base.status === 'readonly' ? 'event_closed' : null;

/** 選一個獎項：回傳「準備抽」的畫面與這一輪會抽幾位。 */
export function planSelect(base: OfflineBase, s: OfflineState, prizeId: string, redraw: boolean):
  { ok: true; view: OfflineDrawView; version: number; base: number } | { ok: false; error: OfflineRefusal } {
  if (pendingDraw(s)) return refuse('draw_pending');
  const prize = s.prizes.find((p) => p.id === prizeId && (p.kind === 'normal' || p.kind === 'bonus'));
  if (!prize) return refuse('prize_not_found');
  const v = boardPrize(s, prize, offlinePool(base, s, prize).length);
  if (redraw && v.vacant < 1) return refuse('no_vacancy');
  return {
    ok: true, version: prize.version, base: lastSeq(base, s),
    view: { phase: 'ready', prize: viewPrize(s, prize), count: redraw ? v.nextRedraw : v.next, eligible: v.eligible ?? 0, ...(redraw ? { redraw: true } : {}) },
  };
}

export interface StartArgs {
  prize: string; request: string; version: number; count: number; redraw: boolean;
  /** 新的編號（呼叫的人產生）：這一輪的、每位得獎者的 */
  drawId: string; winnerId: () => string;
  /** 報到資料的來源：寫進這一輪的規則快照 */
  source: 'synced' | 'all';
}
export interface StartResult { view: OfflineDrawView; pool: number; repeat: boolean; revealed: boolean; draw: string }

/** 開始抽獎：結果在這一步就定了（寫進紀錄），回傳的畫面不含得獎者。 */
export function planStart(base: OfflineBase, s: OfflineState, a: StartArgs, random: RandomBytes): Planned<StartResult> | Answered<StartResult> {
  const wantKind: DrawKind = a.redraw ? 'redraw' : 'draw';
  const same = s.draws.find((d) => d.request === a.request);
  if (same) {
    if (same.prize !== a.prize || same.kind !== wantKind) return refuse('request_conflict');
    if (same.state === 'cancelled') return refuse('draw_cancelled');
    return { ok: true, kind: null, result: { view: spinningView(s, same), pool: same.pool ?? 0, repeat: true, revealed: same.state === 'revealed', draw: same.id } };
  }
  if (s.prizes.some((p) => p.request === a.request)) return refuse('request_conflict');
  const closed = openForDraw(base);
  if (closed) return refuse(closed);
  if (pendingDraw(s)) return refuse('draw_pending');
  const prize = s.prizes.find((p) => p.id === a.prize && (p.kind === 'normal' || p.kind === 'bonus'));
  if (!prize) return refuse('prize_not_found');
  const n = prizeNumbers(s, prize);
  if (a.redraw && n.vacant < 1) return refuse('no_vacancy');
  if (n.left <= 0) return refuse('prize_exhausted');
  if (!a.redraw && n.left - n.vacant <= 0) return refuse('redraw_needed');
  const pool = offlinePool(base, s, prize);
  if (pool.length === 0) return refuse('pool_empty');
  const count = Math.min(a.redraw ? Math.min(n.vacant, n.left, 300) : Math.min(prize.perDraw, n.left - n.vacant), pool.length);
  if (prize.version !== a.version || count !== a.count) return refuse('draw_changed');

  const picked = pickFromPool(pool, count, random);
  if (picked.length !== count) return refuse('pool_empty');
  const people = new Map(base.roster.map((p) => [p.id, p]));
  const winners = picked.map((id) => { const p = people.get(id)!; return { id: a.winnerId(), a: id, n: p.n, d: p.d ?? '', e: p.e }; });
  const seq = lastSeq(base, s) + 1;
  const round = prize.round + 1;
  const data = {
    draw: a.drawId, prize: prize.id, request: a.request, seq, round, count, redraw: a.redraw, pool: pool.length,
    poolHash: sha256Hex([...pool].sort().join('\n')),
    snap: { name: prize.name, quantity: prize.quantity, perDraw: prize.perDraw, kind: prize.kind, provider: prize.provider, animation: prize.animation, version: prize.version, autoReveal: prize.autoReveal },
    rules: prize.rules, source: a.source, rng: 'crypto.getRandomValues', winners,
  };
  const view: OfflineDrawView = {
    phase: 'spinning', prize: { ...viewPrize(s, prize), left: n.left - count }, count, id: a.drawId, seq, round, sample: [], ...(a.redraw ? { redraw: true } : {}),
  };
  return { ok: true, kind: 'draw', data, result: { view, pool: pool.length, repeat: false, revealed: false, draw: a.drawId } };
}

/** 揭曉：這時畫面才拿得到得獎者。已經揭曉過的再按一次，回同一份名單（不再寫紀錄）。 */
export function planReveal(s: OfflineState, drawId: string, epoch?: number): Planned<null> | Answered<null> {
  const d = s.draws.find((x) => x.id === drawId);
  if (!d) return refuse('draw_not_found');
  if (d.state === 'cancelled') return refuse('draw_cancelled');
  if (d.state === 'revealed') return { ok: true, kind: null, result: null };
  if (d.remote) return refuse('offline_pending');
  // 主控換過手之後，舊世代抽的那一輪不能再揭曉（這段時間別台可能已經抽過同一個獎項）：只能整輪取消
  if (epoch !== undefined && d.epoch !== undefined && d.epoch !== epoch) return refuse('offline_stale');
  return { ok: true, kind: 'reveal', data: { draw: d.id, prize: d.prize, round: d.round }, result: null };
}

/** 整輪取消：只有還沒揭曉的能取消。 */
export function planCancel(s: OfflineState, drawId: string, reason: string): Planned<{ repeat: boolean }> | Answered<{ repeat: boolean }> {
  if (!(CANCEL_REASONS as readonly string[]).includes(reason)) return refuse('bad_option');
  const d = s.draws.find((x) => x.id === drawId);
  if (!d) return refuse('draw_not_found');
  if (d.state === 'revealed') return refuse('draw_revealed');
  if (d.state === 'cancelled') return { ok: true, kind: null, result: { repeat: true } };
  return { ok: true, kind: 'cancel', data: { draw: d.id, prize: d.prize, round: d.round, count: d.count, reason, remote: d.remote }, result: { repeat: false } };
}

export const VOID_REASON_CODES = ['absent', 'declined', 'ineligible', 'mistake'] as const;

/** 作廢一位已經揭曉的得獎者。已經作廢的再按一次不再寫紀錄。 */
export function planVoid(base: OfflineBase, s: OfflineState, winnerId: string, reason: string, returnToPool: boolean): Planned<{ draw: string }> | Answered<{ draw: string }> {
  if (!(VOID_REASON_CODES as readonly string[]).includes(reason)) return refuse('bad_option');
  const w = findWinner(s, winnerId);
  if (!w || w.draw.state !== 'revealed') return refuse('winner_not_found');
  if (w.winner.voided) return { ok: true, kind: null, result: { draw: w.draw.id } };
  if (base.status === 'ended' || base.status === 'readonly') return refuse('event_closed');
  if (w.winner.claim) return refuse('winner_claimed');
  return { ok: true, kind: 'void', data: { winner: winnerId, draw: w.draw.id, prize: w.draw.prize, reason, returnToPool }, result: { draw: w.draw.id } };
}

const bonusBody = (name: string, quantity: number, provider: string | null, repeat: boolean) => JSON.stringify([name, quantity, provider, repeat]);

/** 現場加碼：新增一個加碼獎項。 */
export function planBonus(base: OfflineBase, s: OfflineState, a: { request: string; prizeId: string; name: string; quantity: number; provider: string | null; repeat: boolean }):
  Planned<{ prize: string; stale: boolean }> | Answered<{ prize: string; stale: boolean }> {
  const name = a.name.trim();
  const provider = (a.provider ?? '').trim() || null;
  if ([...name].length < 1 || [...name].length > 60 || !isInt(a.quantity, 1, 5000) || [...(provider ?? '')].length > 60) return refuse('bad_prize');
  const body = bonusBody(name, a.quantity, provider, a.repeat);
  const same = s.prizes.find((p) => p.request === a.request);
  if (same) {
    if (same.requestBody !== body) return refuse('request_conflict');
    // 晚到的重送（已經有抽獎在進行、或之後抽過別的）：獎項已經建好了，不動舞台
    const later = pendingDraw(s) !== null || s.draws.some((d) => d.offline && (d.rec ?? 0) > (same.rec ?? 0));
    return { ok: true, kind: null, result: { prize: same.id, stale: later } };
  }
  if (s.draws.some((d) => d.request === a.request)) return refuse('request_conflict');
  const closed = openForDraw(base);
  if (closed) return refuse(closed);
  if (pendingDraw(s)) return refuse('draw_pending');
  if (s.prizes.filter((p) => p.kind === 'normal' || p.kind === 'bonus').length >= 100) return refuse('too_many_prizes');
  return { ok: true, kind: 'bonus', data: { prize: a.prizeId, request: a.request, name, quantity: a.quantity, provider, repeat: a.repeat }, result: { prize: a.prizeId, stale: false } };
}

// ------------------------------------------------------------------ 領獎（控台核銷）

export interface ClaimRow {
  winner: string; draw: string; name: string; employeeNo: string | null; department: string; prize: string; state: 'won' | 'claimed' | 'void'; claim: string | null;
  /** 這一輪是離線抽的 */
  offline: boolean;
  /** 領取（或取消領取）是離線時在這台做的 */
  claimOffline: boolean;
}

/** 用姓名、員工編號或部門找已揭曉的得獎紀錄（最多 20 筆；員工編號或姓名完全相同的排最前面，再來是還沒領的）。沒有關鍵字時列出還沒領的。 */
export function searchWinners(s: OfflineState, q: string): { rows: ClaimRow[]; more: boolean } {
  const key = normalizeForMatch(q.slice(0, 50));
  const rows: (ClaimRow & { exact: number; seq: number })[] = [];
  for (const d of s.draws) {
    if (d.state !== 'revealed') continue;
    for (const w of d.winners) {
      const hit = key === '' ? !w.voided && !w.claim
        : normalizeForMatch(w.n).includes(key) || normalizeForMatch(w.d).includes(key) || (w.e !== null && normalizeForMatch(w.e).includes(key));
      if (!hit) continue;
      rows.push({ winner: w.id, draw: d.id, name: w.n, employeeNo: w.e, department: w.d, prize: d.snap.name, state: w.voided ? 'void' : w.claim ? 'claimed' : 'won', claim: w.claim, offline: d.offline, claimOffline: w.claimOffline,
        exact: key === '' ? 2 : w.e !== null && normalizeForMatch(w.e) === key ? 0 : normalizeForMatch(w.n) === key ? 1 : 2, seq: d.seq,
      });
    }
  }
  const rank = { won: 0, claimed: 1, void: 2 } as const;
  rows.sort((a, b) => a.exact - b.exact || rank[a.state] - rank[b.state] || a.seq - b.seq || a.name.localeCompare(b.name, 'zh-TW'));
  return { rows: rows.slice(0, 20).map(({ exact: _exact, seq: _seq, ...r }) => r), more: rows.length > 20 };
}

export function planClaim(s: OfflineState, winnerId: string, claimId: string): Planned<null> | Answered<null> {
  const w = findWinner(s, winnerId);
  if (!w || w.draw.state !== 'revealed') return refuse('winner_not_found');
  if (w.winner.voided) return refuse('winner_void');
  if (w.winner.claim) return { ok: true, kind: null, result: null };
  return { ok: true, kind: 'claim', data: { winner: winnerId, draw: w.draw.id, claim: claimId }, result: null };
}

/** 取消領取（按錯時）。claim 是畫面上看到的那一筆領取。 */
export function planUnclaim(s: OfflineState, winnerId: string, claim: string, id: string): Planned<null> {
  const w = findWinner(s, winnerId);
  if (!w || w.draw.state !== 'revealed') return refuse('winner_not_found');
  if (!w.winner.claim) return refuse('not_claimed');
  if (w.winner.claim !== claim) return refuse('claim_changed');
  return { ok: true, kind: 'unclaim', data: { winner: winnerId, draw: w.draw.id, claim, id }, result: null };
}

// ------------------------------------------------------------------ 舞台模式問答

export interface TeamQuestion { id: string; kind: AnyKind; text: string; options: string[]; answer: number; limit: number; points: PointMode; image: string | null }
/** 這一份是不用公布答案的遊戲 */
const isDirect = (questions: readonly { kind: AnyKind }[]): boolean => teamGameOf(questions[0]?.kind) !== undefined;
export interface BaseQuiz { id: string; name: string; version: number; questions: readonly unknown[] }

/** 題庫裡能用的題目（格式不對的略過）。 */
export function teamQuestions(quiz: BaseQuiz): TeamQuestion[] {
  const out: TeamQuestion[] = [];
  for (const raw of quiz.questions) {
    const q = raw as Record<string, unknown>;
    if (!q || typeof q.id !== 'string' || (q.kind !== 'single' && q.kind !== 'truefalse' && q.kind !== 'task') || !Array.isArray(q.options) || !isInt(q.answer, 0, 9)) continue;
    const points: PointMode = q.points === 'double' || q.points === 'none' ? q.points : 'standard';
    out.push({
      id: q.id, kind: q.kind, text: typeof q.text === 'string' ? q.text : '', options: q.options.map((o) => String(o)), answer: q.answer,
      limit: isInt(q.limit, 1, 3600) ? q.limit : 20, points, image: typeof q.image === 'string' ? q.image : null,
    });
  }
  return out;
}

/** 依桌次分隊：名單上有哪些桌次（去掉空白的），照數字與筆畫排。 */
export function tableTeams(roster: readonly { t?: string | null }[]): string[] {
  const seen = new Set<string>();
  for (const a of roster) { const t = (a.t ?? '').replace(/\s+/g, ' ').trim(); if (t) seen.add(t); }
  return [...seen].sort((a, b) => a.localeCompare(b, 'zh-TW', { numeric: true }));
}

export function planTeamStart(s: OfflineState, quizzes: readonly BaseQuiz[], a: { game: string; quiz: string; teams: unknown; status: string }, epoch?: number): Planned<null> {
  // 和線上一樣：開放報到之後才能開始（不然沒開放就辦完一場，付費的活動還能改期再用）
  if (a.status === 'ended' || a.status === 'readonly') return refuse('event_closed');
  if (a.status !== 'checkin_open' && a.status !== 'live') return refuse('quiz_not_open');
  if (s.team && !s.team.ended && (epoch === undefined || s.team.epoch === epoch)) return refuse('quiz_running');
  const quiz = quizzes.find((z) => z.id === a.quiz);
  if (!quiz) return refuse('quiz_not_found');
  const questions = teamQuestions(quiz);
  if (questions.length < 1) return refuse('quiz_empty');
  const teams = checkTeams(a.teams);
  if (!teams.ok) return refuse('bad_teams', teams.error);
  return { ok: true, kind: 'team_start', data: { game: a.game, quiz: quiz.id, version: quiz.version, name: quiz.name, teams: teams.teams, questions }, result: null };
}

export function planTeamCommand(s: OfflineState, game: string, cmd: TeamCommand, step: number, epoch?: number): Planned<null> {
  const t = s.team;
  if (!t || t.game !== game || t.ended) return refuse('no_game');
  if (epoch !== undefined && t.epoch !== epoch) return refuse('offline_stale');
  if (!cmd || typeof cmd !== 'object') return refuse('bad_option');
  let next: ReturnType<typeof applyTeamCommand> | undefined;
  try { next = applyTeamCommand(t.flow, cmd, step, (i) => TEAM_POINTS[t.questions[i]!.points]); } catch { return refuse('bad_option'); }
  if (!next) return refuse('bad_option');
  if (typeof next === 'string') return refuse(next);
  return { ok: true, kind: 'team', data: { game, cmd, step, totals: teamTotals(next), phase: next.phase }, result: null };
}

export interface OfflineTeamView {
  game: string; name: string; total: number; step: number; phase: TeamPhase; idx: number; teams: string[]; totals: number[];
  /** 哪個團康遊戲；沒有就是問答 */
  kind?: TeamGame; /** 這一題什麼時候出的 */ at?: number;
  q?: { kind: AnyKind; text?: string; options: string[]; limit: number; points: PointMode; image?: string | null };
  answer?: number; gained?: number[]; correct?: number[];
}

/** 舞台模式問答給控台或舞台看的樣子（和房間的 teamView 一樣：正解控台一直看得到，舞台要到公布答案之後）。 */
export function offlineTeamView(t: OffTeam, who: 'console' | 'stage'): OfflineTeamView {
  const f = t.flow;
  const v: OfflineTeamView = { game: t.game, name: t.name, total: f.total, step: f.step, phase: f.phase, idx: f.idx, teams: f.teams, totals: teamTotals(f) };
  const kind = teamGameOf(t.questions[0]?.kind);
  if (kind) v.kind = kind;
  if (f.at !== undefined) v.at = f.at;
  const q = f.idx >= 0 ? t.questions[f.idx] : undefined;
  if (q && (f.phase === 'question' || f.phase === 'answer' || f.phase === 'scores')) {
    v.q = { kind: q.kind, text: q.text, options: q.options, limit: q.limit, points: q.points, image: q.image };
    if (!kind && (who === 'console' || f.phase !== 'question')) v.answer = q.answer;
    const gained = f.points[f.idx];
    if (gained) { v.gained = gained; v.correct = f.correct[f.idx] ?? []; }
  }
  return v;
}

// ------------------------------------------------------------------ 備份檔（控台的同步檔）

export const CONTROL_FILE_KIND = 'fafa-control-backup';
export const CONTROL_FILE_MAX_CHARS = 20_000_000;
export interface ControlFile { v: 1; kind: typeof CONTROL_FILE_KIND; event: string; code: string; device: string; made: string; records: ControlRecord[]; last: string; mac: string }

/** 檔案的檢查碼：金鑰、活動、活動代碼、裝置、製作時間與最後一筆紀錄的雜湊（紀錄本身一筆接一筆，改了任何一筆最後的雜湊就不一樣）。 */
const fileMac = (key: Uint8Array, f: { event: string; code: string; device: string; made: string }, count: number, last: string) => {
  const k = sha256Hex(key);
  return sha256Hex(`${k}\n${sha256Hex(`${k}\n${JSON.stringify([CONTROL_FILE_KIND, 1, f.event, f.code, f.device, f.made, count, last])}`)}`);
};

/** 匯出這台的離線紀錄（備份；回線後也可以用它補傳，T17）。大到讀不回來的不產生（丟出 too_large）。 */
export function makeControlFile(key: Uint8Array, f: { event: string; code: string; device: string; made: string; records: readonly ControlRecord[] }): string {
  const last = f.records.at(-1)?.hash ?? CONTROL_CHAIN_START;
  const file: ControlFile = { v: 1, kind: CONTROL_FILE_KIND, event: f.event, code: f.code, device: f.device, made: f.made, records: [...f.records], last, mac: fileMac(key, f, f.records.length, last) };
  const text = JSON.stringify(file);
  if (text.length > CONTROL_FILE_MAX_CHARS) throw new Error('too_large');
  return text;
}

export function readControlFile(key: Uint8Array, event: string, text: string): ControlFile | { error: 'format' | 'event' | 'mac' | 'chain' } {
  if (text.length > CONTROL_FILE_MAX_CHARS) return { error: 'format' };
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(text) as Record<string, unknown>; } catch { return { error: 'format' }; }
  if (!raw || raw.v !== 1 || raw.kind !== CONTROL_FILE_KIND || !Array.isArray(raw.records)) return { error: 'format' };
  if (typeof raw.event !== 'string' || typeof raw.code !== 'string' || typeof raw.device !== 'string' || !CONTROL_DEVICE.test(raw.device)) return { error: 'format' };
  if (typeof raw.made !== 'string' || typeof raw.last !== 'string' || typeof raw.mac !== 'string') return { error: 'format' };
  if (raw.event !== event) return { error: 'event' };
  const records: ControlRecord[] = [];
  for (const x of raw.records) {
    const r = parseControlRecord(x);
    if (!r || r.device !== raw.device) return { error: 'format' };
    records.push(r);
  }
  // 補傳過之後這台只留之後的紀錄：檔案可以從中間的序號開始（接不接得上伺服器已經有的，由伺服器判斷）
  const first = records[0];
  if (controlChainBreak(records, first && first.seq > 1 ? { seq: first.seq - 1, hash: first.prev } : undefined) !== -1) return { error: 'chain' };
  const last = records.at(-1)?.hash ?? CONTROL_CHAIN_START;
  if (last !== raw.last || fileMac(key, { event, code: raw.code, device: raw.device, made: raw.made }, records.length, last) !== raw.mac) return { error: 'mac' };
  return { v: 1, kind: CONTROL_FILE_KIND, event, code: raw.code, device: raw.device, made: raw.made, records, last, mac: raw.mac };
}

/**
 * 回線入帳：一場離線舞台問答的每一步（照序號）重算出最後的計分狀態。
 * 規則和這台當時用的是同一套（同一個世代才接續、步數不對的不算）。開場那一筆讀不懂回 null。
 */
export function replayTeamRows(rows: readonly { kind: string; epoch: number; data: unknown }[]): { flow: TeamFlow; applied: number; skipped: number } | null {
  let flow: TeamFlow | null = null;
  let questions: TeamQuestion[] = [];
  let epoch = 0;
  let applied = 0;
  let skipped = 0;
  for (const r of rows) {
    const d = r.data as Record<string, unknown> | null;
    if (!d || typeof d !== 'object') { skipped++; continue; }
    if (r.kind === 'team_start') {
      if (flow) { skipped++; continue; }
      const teams = checkTeams(d.teams);
      questions = Array.isArray(d.questions) ? teamQuestions({ id: '', name: '', version: 0, questions: d.questions }) : [];
      if (!teams.ok || questions.length < 1) return null;
      flow = newTeamFlow(questions.length, teams.teams, isDirect(questions));
      epoch = r.epoch;
      applied++;
    } else if (r.kind === 'team') {
      if (!flow || r.epoch !== epoch || !d.cmd || typeof d.cmd !== 'object' || !isInt(d.step, 1, 1_000_000)) { skipped++; continue; }
      const next = applyTeamCommand(flow, d.cmd as TeamCommand, d.step, (i) => TEAM_POINTS[questions[i]!.points]);
      if (!next || typeof next === 'string') { skipped++; continue; }
      flow = next;
      applied++;
    }
  }
  return flow ? { flow, applied, skipped } : null;
}

/** 控台補傳後「開啟對帳」的連結：後台打開那場活動並捲到對帳區（活動 id 放在 # 後面，不送到伺服器） */
export const reconcileHref = (eventId: string): string => `/app/#reconcile:${eventId}`;
/** 後台開啟時讀 `#reconcile:<活動 id>`；其他的不理 */
export function reconcileTarget(hash: string): string | null {
  return /^#reconcile:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(hash)?.[1] ?? null;
}

/**
 * 離線時舞台的「抽獎規則」與「得獎者總覽」（AC-DRW-13）：這台的紀錄算出來的，和線上給舞台的 StageBoard 同一個樣子。
 * 規則只看後台設定的一般獎項；得獎者是已揭曉、沒作廢的，獎項照後台的順序。末三碼一律帶（舞台照活動設定決定顯示不顯示）。
 */
export interface BoardView { rules: string[]; winners: { prize: string; kind?: string; list: { id: string; n: string; d: string; e?: string }[] }[] }
export function offlineStageBoard(s: OfflineState, custom: string | null, claim: string | null = null): BoardView {
  const normal = s.prizes.filter((p) => p.kind === 'normal');
  const rules = drawRulesLines(normal.map((p) => ({ name: p.name, here: p.rules.requireCheckedIn, once: p.rules.excludeWinners })), custom, claim);
  const lists = new Map<string, BoardView['winners'][number]['list']>();
  for (const d of [...s.draws].filter((x) => x.state === 'revealed').sort((a, b) => a.seq - b.seq)) {
    const list = lists.get(d.prize) ?? [];
    for (const w of d.winners) {
      if (w.voided) continue;
      const e = lastThree(w.e);
      // 和線上一樣截長度（姓名 40、部門 30 字）
      list.push({ id: w.id, n: w.n.slice(0, 40), d: w.d.slice(0, 30), ...(e ? { e } : {}) });
    }
    lists.set(d.prize, list);
  }
  const winners = s.prizes.flatMap((p) => {
    const list = lists.get(p.id);
    return list && list.length > 0 ? [{ prize: p.name, ...(p.kind !== 'normal' ? { kind: p.kind } : {}), list }] : [];
  });
  return { rules, winners };
}
