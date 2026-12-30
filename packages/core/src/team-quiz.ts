/**
 * 舞台模式問答（AC-QUZ-08）：題目只出在大螢幕，各桌或各隊舉牌作答，操作者在控台勾選答對的隊伍、加減分。
 * 不需要參加者手機。流程全部是純函式：線上由房間物件執行，離線時同一份程式在控台本機執行（design.md 6.3）。
 *
 * 狀態：大廳 → 顯示題目 → 公布答案 → 計分（分數板）→ 下一題 … → 總成績 → 結束。
 */
import type { PointMode } from './quiz.js';

export type TeamPhase = 'lobby' | 'question' | 'answer' | 'scores' | 'final' | 'ended';

/** 答對一題得幾分（隊伍計分不看作答時間）。 */
export const TEAM_POINTS: Record<PointMode, number> = { standard: 10, double: 20, none: 0 };
/** 控台的加減分按鈕一次幾分。 */
export const TEAM_ADJUST_STEP = 5;
/** 一次加減分的上限（打錯字不會加出一萬分）。 */
export const TEAM_ADJUST_MAX = 100;
export const TEAM_MIN = 2;
export const TEAM_MAX = 60;
export const TEAM_NAME_MAX = 20;

export interface TeamFlow {
  phase: TeamPhase;
  /** 第幾題（從 0 起算）；大廳是 -1 */
  idx: number;
  total: number;
  /** 每變一次加一；控台的指令帶著它看到的編號，對不上就不做（連點兩下只算一次） */
  step: number;
  teams: string[];
  /** 每題每隊的得分；還沒計分的題目是 null */
  points: (number[] | null)[];
  /** 每題勾了哪些隊伍答對（匯出用） */
  correct: (number[] | null)[];
  /** 手動加減分（每隊累計） */
  adjust: number[];
  /** 不用公布答案的遊戲（支援前線）：題目出來之後直接計分 */
  direct?: true;
  /** 這一題什麼時候出的（倒數用，不影響分數） */
  at?: number;
}

export type TeamCommand =
  | { cmd: 'next' }
  | { cmd: 'score'; correct: number[] }
  | { cmd: 'adjust'; team: number; delta: number }
  | { cmd: 'end' };

export type TeamRefusal = 'stale' | 'bad_state' | 'bad_option';

export function newTeamFlow(total: number, teams: string[], direct = false): TeamFlow {
  return { ...(direct ? { direct: true as const } : {}), phase: 'lobby', idx: -1, total, step: 1, teams: [...teams], points: Array(total).fill(null), correct: Array(total).fill(null), adjust: teams.map(() => 0) };
}

/** 隊名清單：去掉前後空白與空行，檢查數量、長度、有沒有重複。 */
export function checkTeams(raw: unknown): { ok: true; teams: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: '請輸入隊名，一行一隊。' };
  const teams = raw.map((t) => (typeof t === 'string' ? t.replace(/\s+/g, ' ').trim() : '')).filter((t) => t !== '');
  if (teams.length < TEAM_MIN) return { ok: false, error: `至少要 ${TEAM_MIN} 隊。` };
  if (teams.length > TEAM_MAX) return { ok: false, error: `最多 ${TEAM_MAX} 隊。` };
  const long = teams.find((t) => [...t].length > TEAM_NAME_MAX);
  if (long) return { ok: false, error: `隊名最多 ${TEAM_NAME_MAX} 個字：「${long}」` };
  const seen = new Set<string>();
  for (const t of teams) {
    if (seen.has(t)) return { ok: false, error: `隊名重複：「${t}」` };
    seen.add(t);
  }
  return { ok: true, teams };
}

const bump = (f: TeamFlow, patch: Partial<TeamFlow>): TeamFlow => {
  const next = { ...f, ...patch, step: f.step + 1 };
  if (next.phase !== 'question') delete next.at;
  return next;
};

const scored = (f: TeamFlow) => f.points.some((p) => p !== null) || f.adjust.some((a) => a !== 0);

/**
 * 控台的指令。pointsOf 是某一題答對得幾分（看那一題的分數設定）。
 * 回傳新的流程，或不做的原因。
 */
export function applyTeamCommand(f: TeamFlow, c: TeamCommand, step: number, pointsOf: (idx: number) => number, now?: number): TeamFlow | TeamRefusal {
  const ask = (idx: number) => bump(f, { phase: 'question', idx, ...(f.direct && now !== undefined ? { at: now } : {}) });
  if (step !== f.step) return 'stale';
  switch (c.cmd) {
    case 'next':
      if (f.phase === 'lobby') return f.total > 0 ? ask(0) : 'bad_state';
      if (f.phase === 'question') return f.direct ? 'bad_state' : bump(f, { phase: 'answer' });
      if (f.phase === 'scores') return f.idx + 1 < f.total ? ask(f.idx + 1) : bump(f, { phase: 'final' });
      if (f.phase === 'final') return bump(f, { phase: 'ended' });
      // 公布答案之後要先計分（沒有隊伍答對也要按一次「計分」）
      return 'bad_state';
    case 'score': {
      // 公布答案後計分；分數板上還可以改這一題的勾選（重新計分）
      if (f.phase !== 'answer' && f.phase !== 'scores' && !(f.direct && f.phase === 'question')) return 'bad_state';
      if (!Array.isArray(c.correct) || c.correct.some((i) => !Number.isInteger(i) || i < 0 || i >= f.teams.length)) return 'bad_option';
      const ok = [...new Set(c.correct)].sort((a, b) => a - b);
      const pts = pointsOf(f.idx);
      const points = [...f.points];
      points[f.idx] = f.teams.map((_, i) => (ok.includes(i) ? pts : 0));
      const correct = [...f.correct];
      correct[f.idx] = ok;
      return bump(f, { phase: 'scores', points, correct });
    }
    case 'adjust': {
      if (f.phase === 'lobby' || f.phase === 'ended') return 'bad_state';
      if (!Number.isInteger(c.team) || c.team < 0 || c.team >= f.teams.length) return 'bad_option';
      if (!Number.isInteger(c.delta) || c.delta === 0 || Math.abs(c.delta) > TEAM_ADJUST_MAX) return 'bad_option';
      const adjust = [...f.adjust];
      adjust[c.team] = adjust[c.team]! + c.delta;
      return bump(f, { adjust });
    }
    case 'end':
      if (f.phase === 'final') return bump(f, { phase: 'ended' });
      if (f.phase === 'ended') return 'bad_state';
      return bump(f, { phase: scored(f) ? 'final' : 'ended' });
  }
}

/** 每隊總分（各題得分加上手動加減分）。 */
export function teamTotals(f: Pick<TeamFlow, 'teams' | 'points' | 'adjust'>): number[] {
  return f.teams.map((_, i) => f.points.reduce((s, p) => s + (p?.[i] ?? 0), 0) + (f.adjust[i] ?? 0));
}

export interface TeamRank { i: number; name: string; s: number; r: number }

/** 隊伍排名：總分高的在前；同分並列同一名次（1、1、3）。同分時照原本隊伍的順序列。 */
export function rankTeams(f: Pick<TeamFlow, 'teams' | 'points' | 'adjust'>): TeamRank[] {
  return rankTotals(f.teams, teamTotals(f));
}

/** 已經算好總分時的排名（畫面上用，TeamView 只帶總分）。 */
export function rankTotals(teams: readonly string[], totals: readonly number[]): TeamRank[] {
  const list = teams.map((name, i) => ({ i, name, s: totals[i] ?? 0 })).sort((a, b) => b.s - a.s || a.i - b.i);
  let r = 0;
  return list.map((t, k) => {
    if (k === 0 || t.s !== list[k - 1]!.s) r = k + 1;
    return { ...t, r };
  });
}

/** 控台下一步的主要按鈕。公布答案之後是「計分」（帶勾選的隊伍），由畫面處理。 */
export function teamPrimaryAction(f: Pick<TeamFlow, 'phase' | 'idx' | 'total'>, direct = false, unit = '題'): { cmd: 'next' | 'score'; label: string } | null {
  switch (f.phase) {
    case 'lobby': return { cmd: 'next', label: `出第 1 ${unit}` };
    case 'question': return direct ? { cmd: 'score', label: '計分' } : { cmd: 'next', label: '公布答案' };
    case 'answer': return { cmd: 'score', label: '計分' };
    case 'scores': return { cmd: 'next', label: f.idx + 1 < f.total ? `出第 ${f.idx + 2} ${unit}` : '看總成績' };
    case 'final': return { cmd: 'next', label: direct ? '結束這一場' : '結束問答' };
    default: return null;
  }
}
