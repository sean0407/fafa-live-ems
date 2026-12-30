/**
 * 房間物件裡問答的計算（不依賴 Cloudflare，方便測試；room.ts 是外殼）：
 * 每個角色看得到什麼、截止時怎麼把收到的答案算成分數、排行榜與每個人的結果。
 */
import { teamGameOf, type AnyKind, acceptsAnswer, answerTime, MAX_QUESTIONS, maskName, OPEN_DELAY_MS, rankStandings, scorePoints, teamTotals, type PointMode, type Question, type QuizCommand, type QuizFlow, type RankView, type TeamFlow } from '@fafa/core';
import type { QuizBoardRow, QuizGroupRow, QuizResult, QuizTook, QuizView, TeamView } from '@fafa/protocol';
import type { AnswerRow, QuizWindow } from './shard-core.js';

/** 開始時抄下來的一題（含正解）。 */
export interface GameQuestion {
  id?: string;
  kind: AnyKind;
  text: string;
  options: string[];
  answer: number;
  limit: number;
  points: PointMode;
  image?: string | null;
}

export interface RoomQuiz {
  game: string;
  /** 開始這一場的控台請求編號（控台重送同一個請求時回同一場） */
  request?: string;
  name: string;
  questions: GameQuestion[];
  edit?: PendingEdit;
  flow: QuizFlow;
  /** 這一題各選項幾人選（截止後才有） */
  dist?: number[];
  /** 排行榜前幾名（截止後才有） */
  board?: QuizBoardRow[];
  /** 頒獎台：完整排名裡第 1 到 3 名的人（不受排行榜人數限制），最多 PODIUM_MAX 位 */
  podium?: QuizBoardRow[];
  podiumMore?: number;
  /** 結束的消息已經寫進資料庫 */
  endSynced?: boolean;
  /** 截止時有幾片沒收到答案（那幾片的人這題沒有分數，控台要看得到） */
  missing?: number;
  /** 這一題截止到排行榜算好，各段花多久 */
  took?: QuizTook;
  /** 排行榜列前幾名（5 或 10，開始時控台選的） */
  top?: number;
  /** 控台選的舞台排行（個人、各桌平均、各部門平均）與平均分；問答往下走或作廢題目就清掉，回到原本的畫面 */
  by?: RankView;
  groups?: QuizGroupRow[];
  groupsMore?: { n: number; tied: number };
}

/** 正在改、還不確定資料庫有沒有存到的題目（見 room.ts 的 saveEdit） */
export interface PendingEdit { questions: GameQuestion[]; fixed: number; user: string; epoch: number }

/** 題目現在這一版的記號：控台改題時帶回來，對不上就是拿舊的清單來改，不收。 */
export function questionsRev(questions: readonly GameQuestion[]): string {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (const ch of JSON.stringify(questions)) {
    const n = ch.codePointAt(0)!;
    a = Math.imul(a ^ n, 2654435761);
    b = Math.imul(b ^ n, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

/** 已經出過（含正在出）的有幾題：這幾題不能再改。做完最後一題、結束後整場都不能改，回 null。 */
export function fixedCount(f: Pick<QuizFlow, 'phase' | 'idx'> | Pick<TeamFlow, 'phase' | 'idx'>): number | null {
  return f.phase === 'podium' || f.phase === 'final' || f.phase === 'ended' ? null : f.idx + 1;
}

/**
 * 問答進行中換掉還沒出的題目：出過的照原樣，後面整段換成 rest（順序就是出題順序）。
 * 有編號的一定要是這一場原本就有、而且還沒出的題目，圖片沿用原本那張；沒有編號的是新加的。
 * fixed 是控台看到的「出過幾題」：和現在對不上（剛好出了下一題）就不改。
 */
export function editRest(questions: readonly GameQuestion[], flow: Parameters<typeof fixedCount>[0], fixed: number, rest: readonly Question[], newId: () => string): GameQuestion[] | 'stale' | 'bad_state' | 'bad_question' {
  const now = fixedCount(flow);
  if (now === null) return 'bad_state';
  if (now !== fixed) return 'stale';
  const left = new Map(questions.slice(now).flatMap((q) => (q.id ? [[q.id, q] as const] : [])));
  const out: GameQuestion[] = questions.slice(0, now);
  for (const { id, ...q } of rest) {
    const old = id === undefined ? null : left.get(id);
    if (old === undefined) return 'bad_question';
    if (id !== undefined) left.delete(id);
    out.push({ id: id ?? newId(), kind: q.kind, text: q.text, options: q.options, answer: q.answer, limit: q.limit, points: q.points, image: old?.image ?? null });
  }
  return out.length < 1 || out.length > MAX_QUESTIONS ? 'bad_question' : out;
}

/** 舞台模式：總題數變了，還沒出的題目的得分欄位跟著增減 */
export function resizeTeam(f: TeamFlow, total: number): TeamFlow {
  const fit = <T,>(list: (T | null)[]) => Array.from({ length: total }, (_, i) => list[i] ?? null);
  return { ...f, total, points: fit(f.points), correct: fit(f.correct) };
}

/** 進行中（或剛結束）的舞台模式問答。 */
export interface RoomTeam {
  game: string;
  request?: string;
  name: string;
  questions: GameQuestion[];
  edit?: PendingEdit;
  flow: TeamFlow;
}

/** 控台按「開始」帶來的內容。teams：舞台模式自訂的隊名；沒有就是依桌次分隊。 */
export interface StartRequest { user: string; quiz: string; epoch: number; request: string; mode: 'solo' | 'stage'; top: number; teams?: string[] }
/** 資料庫 app.quiz_game_start 回來的場次。 */
export interface DbGame { game: string; name: string; questions: GameQuestion[]; repeat: boolean; status: 'running' | 'ended'; mode: 'solo' | 'stage'; teams: string[] | null; top: number }
export type StartOutcome = { ok: true; game: string; begin?: DbGame } | { ok: false; code: string };
/** 房間裡最近的一場（個人或舞台模式）：開始新的一場之前看它結束了沒。 */
export interface CurrentGame { game: string; request?: string; ended: boolean }

/** 房間裡最近的一場：沒結束的那一場優先，不然是剛結束的那一場。 */
export function currentGame(quiz: RoomQuiz | null | undefined, team: RoomTeam | null | undefined): CurrentGame | null {
  const list: CurrentGame[] = [];
  if (quiz) list.push({ game: quiz.game, request: quiz.request, ended: quiz.flow.phase === 'ended' });
  if (team) list.push({ game: team.game, request: team.request, ended: team.flow.phase === 'ended' });
  return list.find((g) => !g.ended) ?? list[0] ?? null;
}

/**
 * 開始一場問答怎麼決定（房間物件在問答佇列裡呼叫，一次只處理一個）：
 * 還有一場沒結束（個人或舞台模式都算）：同一個請求重送就回那一場，不然拒絕，資料庫完全不動。
 * 沒有在跑：才請資料庫建場次；資料庫說這個請求的場次已經結束（舊請求晚到）或房間剛跑完的就是它，不重開。
 */
export async function decideStart(current: CurrentGame | null, req: StartRequest, dbStart: () => Promise<DbGame>): Promise<StartOutcome> {
  if (current && !current.ended) {
    return current.request === req.request ? { ok: true, game: current.game } : { ok: false, code: 'quiz_running' };
  }
  let g: DbGame;
  try {
    g = await dbStart();
  } catch (e) {
    const m = /fafa:([a-z_]+)/.exec(String((e as Error)?.message ?? e));
    if (m) return { ok: false, code: m[1]! };
    throw e;
  }
  if (g.status !== 'running' || current?.game === g.game) return { ok: false, code: 'quiz_state' };
  return { ok: true, game: g.game, begin: g };
}

/** 排行榜預設列幾位（控台開始時可以改成 10）。 */
export const BOARD_SIZE = 5;

const SHOW_ANSWER: QuizView['phase'][] = ['reveal', 'board'];
const SHOW_BOARD: QuizView['phase'][] = ['board', 'podium', 'ended'];
/** 什麼時候可以換舞台的排行：排行榜階段與結束後。頒獎台不行（還沒揭曉的名次會先露出來）。 */
export const RANK_PHASES: QuizView['phase'][] = ['board', 'ended'];
/** 舞台的排行回到原本的畫面。 */
export function clearRank(rq: RoomQuiz): void {
  delete rq.by;
  delete rq.groups;
  delete rq.groupsMore;
}
const ATTENDEE_QUESTION: QuizView['phase'][] = ['open', 'closing', 'closed', 'reveal', 'board'];

export type QuizAudience = 'console' | 'stage' | 'attendee';

/** 每個角色看到的問答。正解：控台一直看得到，其他人要到公布答案；已作答人數、各選項人數、排行榜不給手機。 */
export function quizView(rq: RoomQuiz, eventId: string, who: QuizAudience, count = 0, phones?: number): QuizView {
  const f = rq.flow;
  const v: QuizView = { game: rq.game, name: rq.name, total: f.total, step: f.step, phase: f.phase, idx: f.idx, round: f.round };
  if (f.readyUntil !== undefined) v.readyUntil = f.readyUntil;
  if (f.at !== undefined) v.at = f.at;
  // 預備倒數時先告訴大家題目幾點出現：舞台與手機都倒數到這一刻才顯示題目與選項，作答時間從這裡起算
  else if (f.phase === 'ready' && f.readyUntil !== undefined) v.at = f.readyUntil + OPEN_DELAY_MS;
  if (f.end !== undefined) v.end = f.end;
  if (f.podium) v.podium = f.podium;
  if (who === 'console' && rq.missing && f.phase !== 'ended') v.missing = rq.missing;
  if (who === 'console' && rq.took && f.phase === 'closed') v.took = rq.took;
  const q = f.idx >= 0 ? rq.questions[f.idx] : undefined;
  if (q && f.phase !== 'podium' && f.phase !== 'ended') {
    if (who === 'attendee') {
      if (ATTENDEE_QUESTION.includes(f.phase)) v.q = { kind: q.kind, options: q.options, limit: q.limit, points: q.points };
    } else {
      v.q = { kind: q.kind, text: q.text, options: q.options, limit: q.limit, points: q.points,
        image: q.image && q.id ? `/api/look/${eventId}/question-${q.id}-${q.image}` : null };
    }
    if (who === 'console' || SHOW_ANSWER.includes(f.phase)) v.answer = q.answer;
    if (f.voided.includes(f.idx)) v.voided = true;
    if (who !== 'attendee') {
      if (f.phase !== 'ready') v.count = count;
      if (f.phase !== 'ready' && phones) v.phones = phones;
      if (rq.dist && SHOW_ANSWER.includes(f.phase)) v.dist = rq.dist;
    }
  }
  if (who !== 'attendee' && f.phase === 'podium' && rq.podium) {
    v.board = rq.podium;
    if (rq.podiumMore) v.podiumMore = rq.podiumMore;
  } else if (who !== 'attendee' && rq.board && SHOW_BOARD.includes(f.phase)) v.board = rq.board;
  if (who !== 'attendee' && rq.by && RANK_PHASES.includes(f.phase)) {
    v.by = rq.by;
    if (rq.by !== 'person') {
      v.groups = rq.groups ?? [];
      if (rq.groupsMore?.n) v.groupsMore = rq.groupsMore;
    }
  }
  return v;
}

/**
 * 各分片這一題連著、還沒作答的人數（分片編號 → [人數, 回報的時間]）。作答進度條的分母＝已作答的人＋這些人：
 * 作答後離線的人算在已作答，還沒作答就離線的人不算，剩下的人全部答完就是滿格。
 * 不另外問：出題的廣播本來就會送到每一片，分片順便回報；之後每寫一批答案、作答中有人連上或離線時分片自己回報。
 */
export interface QuizWaiting { round: number; by: Record<string, [number, number]> }

/** 出題的廣播送完（got：每一片回報的人數，送不到的是 null）：每一片都回報了才算數；有一片不知道就整題不顯示進度條（回 null）。 */
export function waitingFrom(round: number, got: ReadonlyMap<number, number | null>): QuizWaiting | null {
  const by: QuizWaiting['by'] = {};
  for (const [i, n] of got) {
    if (n === null) return null;
    by[i] = [n, 0];
  }
  return { round, by };
}

/** 分片之後的回報：照分片回報的時間，晚到的舊回報不收。這一題還不知道其他分片的（或不是這一題的）就不記。回傳有沒有變。 */
export function noteWaiting(waiting: QuizWaiting | null | undefined, round: number, shard: number, n: number | undefined, at: number): boolean {
  if (!waiting || waiting.round !== round || n === undefined) return false;
  const old = waiting.by[shard];
  if (old && at < old[1]) return false;
  waiting.by[shard] = [n, at];
  return old?.[0] !== n;
}

/** 這一題現在可以作答的人數；不知道是 undefined。 */
export const phonesTotal = (waiting: QuizWaiting | null | undefined, round: number, answered: number): number | undefined =>
  (waiting && waiting.round === round ? Object.values(waiting.by).reduce((sum, [n]) => sum + n, answered) : undefined);

/** 分片用來檢查答案的作答時段（只有作答中與時間到、還在收答案的時候）。 */
export function quizWindow(rq: RoomQuiz | null | undefined): QuizWindow | null {
  const f = rq?.flow;
  if (!rq || !f || (f.phase !== 'open' && f.phase !== 'closing') || f.at === undefined || f.end === undefined) return null;
  return { round: f.round, at: f.at, end: f.end, n: rq.questions[f.idx]!.options.length };
}

export interface ScoredAnswer { a: string; c: number; t: number; r: number | null; o: number; ok: boolean; p: number }

/**
 * 截止時把收到的答案算分（AC-QUZ-03、04）。同一人只算第一個（分片已經擋過，這裡再保險一次）。
 * end 是房間最後的截止時間：提前結束時，沒收到消息的分片可能照原本的時限多收了，這裡再擋一次。
 */
export function scoreAnswers(rows: AnswerRow[], q: GameQuestion, at: number, end: number): ScoredAnswer[] {
  const limitMs = q.limit * 1000;
  const seen = new Set<string>();
  const out: ScoredAnswer[] = [];
  for (const row of [...rows].sort((x, y) => x.at - y.at)) {
    if (seen.has(row.a) || row.c < 0 || row.c >= q.options.length || !acceptsAnswer(row.at, end)) continue;
    seen.add(row.a);
    const observed = Math.max(0, Math.round(row.at - at));
    const t = answerTime(row.ms ?? observed, observed, limitMs);
    const ok = row.c === q.answer;
    out.push({ a: row.a, c: row.c, t, r: row.ms === undefined ? null : Math.round(row.ms), o: observed, ok, p: scorePoints(ok, t, limitMs, q.points) });
  }
  return out;
}

/** 資料庫回來的累計（app.quiz_standings）。 */
export interface StandingsRow { a: string; s: number; c: number; t: number; ok: boolean | null; p: number | null; n: string; /** 名單上已經移除的人 */ gone?: boolean }
export interface Standings { mode: 'off' | 'masked' | 'nick' | 'full'; voided: number[]; rows: StandingsRow[] }

const displayName = (mode: Standings['mode'], r: Pick<StandingsRow, 'n' | 'gone'>) => (r.gone ? '已移除' : mode === 'full' ? r.n : maskName(r.n));

/** 排行榜：前 top 名（並列的人一起列，最多再多列 5 位）。名字照主辦的設定，沒有選顯示全名就遮名。 */
/** 頒獎台最多列幾位（兩欄各 10 位，1920 舞台放得下）。 */
export const PODIUM_MAX = 20;

/** 頒獎台：完整排名裡第 1 到 3 名的人（並列的全部算，超過 PODIUM_MAX 的只報人數）。 */
export function podiumOf(st: Standings): { rows: QuizBoardRow[]; more: number } {
  const top3 = rankStandings(st.rows.filter((r) => r.s > 0 || r.c > 0)).filter((r) => r.r <= 3);
  return { rows: top3.slice(0, PODIUM_MAX).map((r) => ({ r: r.r, n: displayName(st.mode, r), s: r.s })), more: Math.max(0, top3.length - PODIUM_MAX) };
}

export function boardOf(st: Standings, top = BOARD_SIZE): QuizBoardRow[] {
  const ranked = rankStandings(st.rows.filter((r) => r.s > 0 || r.c > 0));
  const cut = ranked[top - 1]?.r ?? Infinity;
  return ranked.filter((r, i) => i < top || (r.r === cut && i < top + 5)).map((r) => ({ r: r.r, n: displayName(st.mode, r), s: r.s }));
}

/**
 * 這個指令做完要不要把每個人自己的結果送到手機。
 * 公布答案要送；作廢時已經看到結果的手機也要更新；截止之後沒公布就直接結束，最後一題的結果也要送，手機的名次才和頒獎台一致。
 */
export function sendsResults(cmd: QuizCommand, was: QuizFlow['phase'], next: QuizFlow['phase']): boolean {
  return cmd === 'void' || (cmd === 'next' && next === 'reveal') || (cmd === 'end' && was === 'closed');
}

/** 每個人這一題的結果與目前名次（只給本人的手機）。 */
export function resultsOf(st: Standings, game: string, idx: number): (QuizResult & { a: string })[] {
  const voided = st.voided.includes(idx);
  return rankStandings(st.rows).map((r) => ({ a: r.a, game, idx, ok: r.ok, p: voided ? 0 : r.p ?? 0, s: r.s, r: r.s > 0 || r.c > 0 ? r.r : null, voided }));
}

/** 資料庫存的舞台模式進度看起來是完整的一份，而且是這一場的（房間接上資料庫的進度時用）。 */
export function isTeamFlow(v: unknown, teams: number, total: number): v is TeamFlow {
  const f = v as TeamFlow | null;
  return !!f && typeof f === 'object' && typeof f.phase === 'string' && Number.isInteger(f.step) && Number.isInteger(f.idx) && f.total === total &&
    Array.isArray(f.teams) && f.teams.length === teams && Array.isArray(f.points) && f.points.length === total &&
    Array.isArray(f.correct) && f.correct.length === total && Array.isArray(f.adjust) && f.adjust.length === teams;
}

/** 舞台模式問答給控台或舞台看的樣子。正解：控台一直看得到，舞台要到公布答案之後。 */
export function teamView(rt: RoomTeam, eventId: string, who: 'console' | 'stage'): TeamView {
  const f = rt.flow;
  const v: TeamView = { game: rt.game, name: rt.name, total: f.total, step: f.step, phase: f.phase, idx: f.idx, teams: f.teams, totals: teamTotals(f) };
  const kind = teamGameOf(rt.questions[0]?.kind);
  if (kind) v.kind = kind;
  if (f.at !== undefined) v.at = f.at;
  const q = f.idx >= 0 ? rt.questions[f.idx] : undefined;
  if (q && (f.phase === 'question' || f.phase === 'answer' || f.phase === 'scores')) {
    v.q = { kind: q.kind, text: q.text, options: q.options, limit: q.limit, points: q.points,
      image: q.image && q.id ? `/api/look/${eventId}/question-${q.id}-${q.image}` : null };
    if (!kind && (who === 'console' || f.phase !== 'question')) v.answer = q.answer;
    const gained = f.points[f.idx];
    if (gained) { v.gained = gained; v.correct = f.correct[f.idx] ?? []; }
  }
  return v;
}
