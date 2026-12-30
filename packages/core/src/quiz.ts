// 現場問答的規則：題目格式、計分、排名、個人模式的流程（AC-QUZ-01、03、04、06）。
// 伺服器（房間物件）、控台、舞台、手機都用這一份，所以規則只寫在這裡。

export const QUESTION_KINDS = ['single', 'truefalse'] as const;
export type QuestionKind = (typeof QUESTION_KINDS)[number];
/** 不用手機的團康遊戲：清單和題庫放在一起，用舞台模式問答計分 */
export const TEAM_GAMES = ['supply'] as const;
export type TeamGame = (typeof TEAM_GAMES)[number];
export const TEAM_GAME_NAMES: Record<TeamGame, string> = { supply: '支援前線' };
/** 題目的種類：task 是支援前線的一句話任務，沒有選項也沒有正解 */
export type AnyKind = QuestionKind | 'task';
/** 這一題是哪個遊戲的；一般題目是 undefined */
export const teamGameOf = (kind: AnyKind | undefined): TeamGame | undefined => (kind === 'task' ? 'supply' : undefined);
/** 一份清單裡的一件怎麼數 */
export const TEAM_GAME_UNIT: Record<TeamGame, string> = { supply: '項' };
export const TASK_TEXT_MAX = 24;
export const POINT_MODES = ['standard', 'double', 'none'] as const;
export type PointMode = (typeof POINT_MODES)[number];
export const POINT_BASE: Record<PointMode, number> = { standard: 1000, double: 2000, none: 0 };
export const POINT_LABELS: Record<PointMode, string> = { standard: '標準', double: '雙倍', none: '不計分' };
export const KIND_LABELS: Record<QuestionKind, string> = { single: '單選', truefalse: '是非' };

export const LIMIT_MIN = 5;
export const LIMIT_MAX = 120;
export const QUESTION_TEXT_MAX = 120;
export const OPTION_TEXT_MAX = 40;
export const QUIZ_NAME_MAX = 40;
export const MAX_QUESTIONS = 100;
export const MAX_QUIZZES = 30;
/** 是非題的兩個選項（固定）。 */
export const TRUE_FALSE: readonly string[] = ['對', '錯'];
export { OPTION_LETTERS, OPTION_SHAPES, OPTION_THEMES, OPTION_PALETTES, DEFAULT_OPTION_THEME, optionLook, type OptionShape, type OptionTheme } from './quiz-look.js';

/** 0.5 秒內答對拿滿分。 */
export const FULL_MARKS_MS = 500;
/** 截止後還收的時間；也是「手機說的作答時間」最多能比伺服器看到的少多少（AC-QUZ-04）。 */
export const GRACE_MS = 1_500;
/** 預備倒數。 */
export const READY_MS = 3_000;
/** 出題時給手機的提前量：所有手機在同一個伺服器時間一起開始倒數。 */
export const OPEN_DELAY_MS = 1_000;
/** 寬限時間過了之後再多等這麼久才收答案（分片每 250 毫秒寫一次）。 */
export const COLLECT_MARGIN_MS = 400;

export interface Question {
  id?: string;
  kind: AnyKind;
  text: string;
  options: string[];
  /** 正解是第幾個選項（從 0 起算） */
  answer: number;
  /** 作答時限（秒） */
  limit: number;
  points: PointMode;
  /** 題目圖片的指紋（沒有圖是 null） */
  image?: string | null;
}

const clean = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

/**
 * 檢查並整理一題：回傳整理好的題目，或白話的錯誤說明。
 * 是非題的選項固定是「對、錯」。
 */
export function checkQuestion(raw: unknown): { ok: true; q: Question } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: '題目格式不對。' };
  const r = raw as Record<string, unknown>;
  const kind = r.kind;
  if (kind !== 'single' && kind !== 'truefalse' && kind !== 'task') return { ok: false, error: '題型只能是單選或是非。' };
  const text = clean(r.text);
  if (text.length < 1) return { ok: false, error: '題目不能空白。' };
  if (text.length > QUESTION_TEXT_MAX) return { ok: false, error: `題目最多 ${QUESTION_TEXT_MAX} 個字。` };
  let options: string[];
  if (kind === 'task') {
    if ([...text].length > TASK_TEXT_MAX) return { ok: false, error: `每一項最多 ${TASK_TEXT_MAX} 個字。` };
    options = [];
  } else if (kind === 'truefalse') {
    options = [...TRUE_FALSE];
  } else {
    if (!Array.isArray(r.options)) return { ok: false, error: '請填選項。' };
    options = r.options.map(clean);
    if (options.length < 2 || options.length > 4) return { ok: false, error: '單選題要有 2 到 4 個選項。' };
    if (options.some((o) => o.length < 1)) return { ok: false, error: '選項不能空白。' };
    if (options.some((o) => o.length > OPTION_TEXT_MAX)) return { ok: false, error: `每個選項最多 ${OPTION_TEXT_MAX} 個字。` };
    if (new Set(options).size !== options.length) return { ok: false, error: '選項不能重複。' };
  }
  const answer = kind === 'task' ? 0 : r.answer;
  if (kind !== 'task' && (!Number.isInteger(answer) || (answer as number) < 0 || (answer as number) >= options.length)) return { ok: false, error: '請選正確答案。' };
  const limit = r.limit;
  if (!Number.isInteger(limit) || (limit as number) < LIMIT_MIN || (limit as number) > LIMIT_MAX) return { ok: false, error: `作答時間要在 ${LIMIT_MIN} 到 ${LIMIT_MAX} 秒之間。` };
  const points = r.points;
  if (!(POINT_MODES as readonly unknown[]).includes(points)) return { ok: false, error: '分數只能是標準、雙倍或不計分。' };
  const q: Question = { kind, text, options, answer: answer as number, limit: limit as number, points: points as PointMode };
  if (typeof r.id === 'string') q.id = r.id;
  return { ok: true, q };
}

/**
 * 一題的得分（AC-QUZ-03）：四捨五入((1 − (作答時間 ÷ 題目時限) ÷ 2) × 滿分)。
 * 0.5 秒內答對拿滿分；作答時間最多算到時限，所以答對最少拿一半；答錯或沒答 0 分；沒有連勝加分。
 */
export function scorePoints(correct: boolean, timeMs: number, limitMs: number, mode: PointMode): number {
  const base = POINT_BASE[mode];
  if (!correct || base === 0) return 0;
  const t = Math.round(Math.min(Math.max(Number.isFinite(timeMs) ? timeMs : limitMs, 0), limitMs));
  if (t <= FULL_MARKS_MS) return base;
  // 用整數算：base × (2L − t) ÷ 2L，四捨五入。不用小數，剛好 .5 的時候不會因為浮點誤差少 1 分。
  const num = base * (2 * limitMs - t);
  const den = 2 * limitMs;
  return Math.floor((2 * num + den) / (2 * den));
}

/**
 * 計分用的作答時間（design.md 5.4）：手機回報的時間，夾在「伺服器看到的 − 1.5 秒」與「伺服器看到的」之間，
 * 再夾在 0 與時限之間。網路慢的人最多被補 1.5 秒；改手機時間的人最多也只能少算 1.5 秒（AC-QUZ-04）。
 */
export function answerTime(reportedMs: number, observedMs: number, limitMs: number): number {
  const observed = Math.max(0, observedMs);
  const reported = Number.isFinite(reportedMs) ? reportedMs : observed;
  const t = Math.min(Math.max(reported, observed - GRACE_MS), observed);
  return Math.round(Math.min(Math.max(t, 0), limitMs));
}

/** 這個答案還收不收：截止加寬限之後到的不收（AC-QUZ-04）。 */
export function acceptsAnswer(receivedAt: number, end: number): boolean {
  return receivedAt <= end + GRACE_MS;
}
/** 兩邊的時鐘差一點點時，提早這麼多還算數 */
export const EARLY_MS = 500;
/**
 * 團康遊戲可以改的選擇還收不收：還沒開始的不收；截止之後的寬限和問答一樣（給網路慢的手機）。
 * 寬限期內改也佔不到便宜：系統出的要等寬限過了、答案收完、主持人按下公布才產生。
 */
export const acceptsPick = (receivedAt: number, start: number, end: number): boolean => receivedAt >= start - EARLY_MS && acceptsAnswer(receivedAt, end);

export interface Standing {
  /** 參加者編號 */
  a: string;
  /** 總分 */
  s: number;
  /** 答對題數 */
  c: number;
  /** 答對的題目的作答時間合計（毫秒） */
  t: number;
}

/**
 * 排名（AC-QUZ-03）：分數高的在前；同分比答對題數；再比總作答時間（短的在前）；還是一樣就並列同一名次。
 * 名次用「1、1、3」的算法：並列之後跳過被佔掉的名次。同一名次裡依編號排，順序固定。
 */
export function rankStandings<T extends Standing>(rows: readonly T[]): (T & { r: number })[] {
  const sorted = [...rows].sort((x, y) => y.s - x.s || y.c - x.c || x.t - y.t || (x.a < y.a ? -1 : x.a > y.a ? 1 : 0));
  const out: (T & { r: number })[] = [];
  sorted.forEach((row, i) => {
    const prev = out[i - 1];
    const tied = prev && prev.s === row.s && prev.c === row.c && prev.t === row.t;
    out.push({ ...row, r: tied ? prev.r : i + 1 });
  });
  return out;
}

// 各桌、各部門的平均分（AC-QUZ-09）------------------------------------------------
/** 作答不到這麼多人的桌（部門）不上榜：避免一個人代表整桌。 */
export const GROUP_MIN = 3;
/** 平均分排行最多列到第幾名（第 10 名並列的一起列，最多再多 5 個，和個人排行榜一樣）。 */
export const GROUP_TOP = 10;
/** 控台可以讓舞台顯示哪一種排行：個人、各桌平均、各部門平均。 */
export const RANK_VIEWS = ['person', 'table', 'dept'] as const;
export type RankView = (typeof RANK_VIEWS)[number];

/** 一個作答的人：g 是桌名或部門（沒有是 null），s 是總分，n 是答了幾題。作廢的題目兩個都不算。 */
export interface GroupPlayer { g: string | null; s: number; n: number }
/** 平均分排行的一列：名次、桌名或部門、平均分（到小數一位）、作答人數。 */
export interface GroupRow { r: number; n: string; s: number; c: number }
/** 平均分排行：列出來的，與夠資格但沒有列出的（more.n 是總共幾個，more.tied 是其中和最後一列同分的）。 */
export interface GroupBoard { rows: GroupRow[]; more: { n: number; tied: number } }

/**
 * 各桌（部門）平均分：有作答過至少一題的人的總分平均。只答過作廢題目的人不算作答；沒有桌次（部門）的人不列入。
 * 平均分四捨五入到小數一位，舞台上看到的一樣就是並列（「1、1、3」的算法）；平均 0 分的不上榜，和個人排行榜一樣。
 * 第 10 名同分的太多時列不完：沒列出的有幾個一起回報，畫面要說清楚。
 */
export function groupBoard(players: readonly GroupPlayer[]): GroupBoard {
  const groups = new Map<string, { sum: number; c: number }>();
  for (const p of players) {
    const name = p.g?.trim();
    if (!name || p.n < 1) continue;
    const g = groups.get(name) ?? { sum: 0, c: 0 };
    g.sum += p.s;
    g.c += 1;
    groups.set(name, g);
  }
  const rows = [...groups].filter(([, g]) => g.c >= GROUP_MIN && g.sum > 0)
    .map(([n, g]) => ({ n, s: Math.round((g.sum * 10) / g.c) / 10, c: g.c }))
    .sort((a, b) => b.s - a.s || a.n.localeCompare(b.n, 'zh-TW', { numeric: true }));
  const out: GroupRow[] = [];
  rows.forEach((row, i) => { const prev = out[i - 1]; out.push({ r: prev && prev.s === row.s ? prev.r : i + 1, ...row }); });
  const shown = out.filter((row, i) => i < GROUP_TOP || (row.r <= GROUP_TOP && i < GROUP_TOP + 5));
  const last = shown[shown.length - 1];
  return { rows: shown, more: { n: out.length - shown.length, tied: out.slice(shown.length).filter((x) => x.r === last?.r).length } };
}

// 個人模式的流程 ---------------------------------------------------------------
// 大廳 → 預備（3 秒）→ 作答中 → 時間到（收答案）→ 截止 → 公布答案 → 排行榜 →（下一題）… → 頒獎台 → 結束（design.md 6.3）。
// 每一步都由操作者按了才前進；預備倒數中可以取消回到上一步（AC-QUZ-06）。
// 「預備 → 作答中 → 時間到 → 截止」是計時與收答案，不必按。

export type QuizPhase = 'lobby' | 'ready' | 'open' | 'closing' | 'closed' | 'reveal' | 'board' | 'podium' | 'ended';
export const QUIZ_COMMANDS = ['next', 'cancel', 'close', 'void', 'end'] as const;
export type QuizCommand = (typeof QUIZ_COMMANDS)[number];

export interface QuizFlow {
  phase: QuizPhase;
  /** 第幾題（從 0 起算）；大廳是 -1 */
  idx: number;
  total: number;
  /** 每變一次加一。控台的指令帶著它看到的編號，對不上就不做：連點兩下只會算一次（AC-QUZ-06）。 */
  step: number;
  /** 這個房間第幾次出題（答案用它對應到題目；跨場次也不重複） */
  round: number;
  readyUntil?: number;
  /** 作答開始與截止（伺服器時間，毫秒） */
  at?: number;
  end?: number;
  /** 預備倒數取消時回到哪裡 */
  back?: { phase: 'lobby' | 'board'; idx: number };
  /** 已經收完答案、計過分的題目 */
  done: number[];
  /** 作廢的題目 */
  voided: number[];
  /** 頒獎台：要揭曉的名次（由後往前，例如 [3, 2, 1]；並列第 1 時沒有第 2 名）與已經揭曉了幾個 */
  podium?: { tiers: number[]; shown: number };
}

/** 頒獎台要揭曉哪些名次：排行榜上前 3 名有出現的名次，由第 3 名往第 1 名。 */
export function podiumTiers(ranks: readonly number[]): number[] {
  return [...new Set(ranks.filter((r) => r >= 1 && r <= 3))].sort((a, b) => b - a);
}

export type QuizRefusal = 'stale' | 'bad_state';

export function newFlow(total: number, round = 0): QuizFlow {
  return { phase: 'lobby', idx: -1, total, step: 1, round, done: [], voided: [] };
}

const bump = (f: QuizFlow, patch: Partial<QuizFlow>): QuizFlow => {
  const next: QuizFlow = { ...f, ...patch, step: f.step + 1 };
  // 換到別的階段就清掉不再用的計時
  if (next.phase !== 'ready') { delete next.readyUntil; delete next.back; }
  if (next.phase !== 'podium') delete next.podium;
  if (next.phase === 'lobby' || next.phase === 'ready') { delete next.at; delete next.end; }
  return next;
};

/**
 * 控台按下的指令。step 是控台送出指令時看到的編號；對不上（別台或自己剛按過）就不做。
 * tiers：進頒獎台時要揭曉的名次（podiumTiers 算的）。回傳新的流程，或不做的原因。
 */
export function applyCommand(f: QuizFlow, cmd: QuizCommand, step: number, now: number, tiers: readonly number[] = []): QuizFlow | QuizRefusal {
  if (step !== f.step) return 'stale';
  const podium = () => bump(f, { phase: 'podium', podium: { tiers: [...tiers], shown: 0 } });
  const ready = (idx: number, back: QuizFlow['back']) => bump(f, { phase: 'ready', idx, readyUntil: now + READY_MS, back });
  switch (cmd) {
    case 'next':
      if (f.phase === 'lobby') return f.total > 0 ? ready(0, { phase: 'lobby', idx: -1 }) : 'bad_state';
      if (f.phase === 'closed') return bump(f, { phase: 'reveal' });
      if (f.phase === 'reveal') return bump(f, { phase: 'board' });
      if (f.phase === 'board') return f.idx + 1 < f.total ? ready(f.idx + 1, { phase: 'board', idx: f.idx }) : podium();
      // 頒獎台：每按一次揭曉一個名次（第 3、2、1 名），都揭曉了才結束
      if (f.phase === 'podium') {
        const p = f.podium;
        if (p && p.shown < p.tiers.length) return bump(f, { podium: { ...p, shown: p.shown + 1 } });
        return bump(f, { phase: 'ended' });
      }
      return 'bad_state';
    case 'cancel':
      if (f.phase !== 'ready' || !f.back) return 'bad_state';
      return bump(f, { phase: f.back.phase, idx: f.back.idx });
    case 'close':
      // 提前結束本題：從現在起算寬限
      if (f.phase !== 'open') return 'bad_state';
      return bump(f, { phase: 'closing', end: Math.min(f.end ?? now, Math.max(now, f.at ?? now)) });
    case 'void':
      if ((f.phase !== 'reveal' && f.phase !== 'board') || !f.done.includes(f.idx) || f.voided.includes(f.idx)) return 'bad_state';
      return bump(f, { voided: [...f.voided, f.idx] });
    case 'end':
      if (f.phase === 'open' || f.phase === 'closing' || f.phase === 'podium' || f.phase === 'ended') return 'bad_state';
      return f.done.some((i) => !f.voided.includes(i)) ? podium() : bump(f, { phase: 'ended' });
  }
}

/** 時間到了自己前進的部分：預備 → 作答中、作答中 → 時間到。沒有要變就回傳 null。 */
export function tickFlow(f: QuizFlow, now: number, limitOf: (idx: number) => number): QuizFlow | null {
  if (f.phase === 'ready' && f.readyUntil !== undefined && now >= f.readyUntil) {
    const at = now + OPEN_DELAY_MS;
    return bump(f, { phase: 'open', round: f.round + 1, at, end: at + limitOf(f.idx) * 1000 });
  }
  if (f.phase === 'open' && f.end !== undefined && now >= f.end) return bump(f, { phase: 'closing' });
  return null;
}

/** 收完答案、計完分：時間到 → 截止。 */
export function closeFlow(f: QuizFlow): QuizFlow {
  if (f.phase !== 'closing') return f;
  return bump(f, { phase: 'closed', done: f.done.includes(f.idx) ? f.done : [...f.done, f.idx] });
}

/** 下一次要醒來處理的時間（沒有就是 null）。 */
export function flowDueAt(f: QuizFlow): number | null {
  if (f.phase === 'ready') return f.readyUntil ?? null;
  if (f.phase === 'open') return f.end ?? null;
  if (f.phase === 'closing') return (f.end ?? 0) + GRACE_MS + COLLECT_MARGIN_MS;
  return null;
}

/** 控台下一步的主要按鈕（一次只有一個最醒目的按鈕，design.md 9.4）。 */
export function primaryAction(f: Pick<QuizFlow, 'phase' | 'idx' | 'total' | 'podium'>): { cmd: QuizCommand; label: string } | null {
  switch (f.phase) {
    case 'lobby': return { cmd: 'next', label: '出第 1 題' };
    case 'ready': return { cmd: 'cancel', label: '取消倒數' };
    case 'open': return { cmd: 'close', label: '提前結束本題' };
    case 'closed': return { cmd: 'next', label: '公布答案' };
    case 'reveal': return { cmd: 'next', label: '看排行榜' };
    case 'board': return { cmd: 'next', label: f.idx + 1 < f.total ? `出第 ${f.idx + 2} 題` : '頒獎台' };
    case 'podium': {
      const p = f.podium;
      return p && p.shown < p.tiers.length ? { cmd: 'next', label: `揭曉第 ${p.tiers[p.shown]} 名` } : { cmd: 'next', label: '結束問答' };
    }
    default: return null;
  }
}

// 題庫匯入（Excel 範本）----------------------------------------------------------

export const QUIZ_TEMPLATE_HEADER = ['題目', '題型', '選項A', '選項B', '選項C', '選項D', '正確答案', '秒數', '分數'] as const;
export const QUIZ_TEMPLATE_EXAMPLE = [
  ['公司今年成立第幾年？', '單選', '10', '15', '20', '25', 'B', '20', '標準'],
  ['尾牙的主菜是佛跳牆', '是非', '', '', '', '', '對', '10', '雙倍'],
];

const KIND_WORDS: Record<string, QuestionKind> = { 單選: 'single', 單選題: 'single', 選擇: 'single', 是非: 'truefalse', 是非題: 'truefalse', 對錯: 'truefalse' };
const POINT_WORDS: Record<string, PointMode> = { 標準: 'standard', '': 'standard', 雙倍: 'double', 不計分: 'none', 不計: 'none' };
const TF_WORDS: Record<string, number> = { 對: 0, 是: 0, o: 0, '○': 0, 'true': 0, 錯: 1, 否: 1, x: 1, '×': 1, 'false': 1 };

export interface QuizImportProblem { row: number; message: string }

/**
 * 讀題庫範本（第一列是標題）。欄位順序照範本；空白列略過。
 * 回傳讀到的題目與每一列的問題（列號是試算表上看到的列號）；有任何問題就整份不匯入，由畫面列出來。
 */
export function parseQuizTable(table: string[][]): { questions: Question[]; problems: QuizImportProblem[] } {
  const questions: Question[] = [];
  const problems: QuizImportProblem[] = [];
  const header = (table[0] ?? []).map(clean);
  if (header[0] !== '題目' || header.length < 7) {
    return { questions, problems: [{ row: 1, message: '第一列要是範本的標題（題目、題型、選項A…）。請用「下載題庫範本」的檔案填寫。' }] };
  }
  for (let i = 1; i < table.length; i++) {
    const row = (table[i] ?? []).map(clean);
    if (row.every((c) => c === '')) continue;
    const at = i + 1;
    const kind = KIND_WORDS[row[1] ?? ''];
    if (!kind) { problems.push({ row: at, message: '題型要填「單選」或「是非」。' }); continue; }
    const cells = row.slice(2, 6);
    while (cells.length > 0 && cells[cells.length - 1] === '') cells.pop();
    // 選項要從 A 連續填：中間留白的話，後面的字母會對不上（正解會指到別的選項）
    if (kind === 'single' && cells.includes('')) { problems.push({ row: at, message: '選項要從 A 開始連續填，中間不能空白。' }); continue; }
    const options = kind === 'truefalse' ? [...TRUE_FALSE] : cells;
    const key = (row[6] ?? '').toLowerCase();
    let answer = -1;
    if (kind === 'truefalse') answer = TF_WORDS[key] ?? -1;
    else if (/^[a-d]$/.test(key)) answer = key.charCodeAt(0) - 97;
    if (answer < 0) { problems.push({ row: at, message: kind === 'truefalse' ? '是非題的正確答案要填「對」或「錯」。' : '正確答案要填 A、B、C 或 D。' }); continue; }
    if (kind === 'single' && answer >= options.length) { problems.push({ row: at, message: '正確答案指到空白的選項。' }); continue; }
    const limitText = row[7] ?? '';
    const limit = limitText === '' ? 20 : Number(limitText);
    const points = POINT_WORDS[row[8] ?? ''];
    if (!points) { problems.push({ row: at, message: '分數要填「標準」「雙倍」或「不計分」。' }); continue; }
    const checked = checkQuestion({ kind, text: row[0], options, answer, limit, points });
    if (!checked.ok) { problems.push({ row: at, message: checked.error }); continue; }
    questions.push(checked.q);
  }
  if (questions.length + problems.length === 0) problems.push({ row: 2, message: '檔案裡沒有題目。' });
  if (questions.length > MAX_QUESTIONS) problems.push({ row: 1, message: `一份題庫最多 ${MAX_QUESTIONS} 題，請分成兩份。` });
  return { questions, problems };
}
