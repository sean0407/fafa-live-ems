// 團康遊戲的規則（AC-GAM-01～04）。伺服器（房間物件）、控台、舞台、手機都用這一份。
// 猜拳、終極密碼一輪一輪淘汰；手機抖抖樂只有一輪，比各桌搖幾下（規則在 shake.ts）；賓果一次開一個號碼（規則在 bingo.ts）；
// 前奏搶答一次放一首，搶到的人用說的、主持人判對錯（規則在 song.ts）。
//
// 公平：系統的拳（號碼）在大家的答案都收完、主持人按下一步之後才產生，由伺服器產生，任何指令都不能帶結果進來。

import { BINGO_LINES, BINGO_MAX } from './bingo.js';
import { isSongList, SONG_LIMITS } from './song.js';

export const PARTY_KINDS = ['rps', 'number', 'shake', 'bingo', 'song'] as const;
export type PartyKind = (typeof PARTY_KINDS)[number];
export const isPartyKind = (v: unknown): v is PartyKind => (PARTY_KINDS as readonly unknown[]).includes(v);
export const PARTY_NAMES: Record<PartyKind, string> = { rps: '全員猜拳大會', number: '終極密碼', shake: '手機抖抖樂', bingo: '賓果連線', song: '前奏搶答' };
/** 分桌比分數，沒有淘汰 */
export const byTable = (kind: PartyKind): boolean => kind === 'shake';

/** 猜拳：0 剪刀、1 石頭、2 布。後一個贏前一個（石頭贏剪刀、布贏石頭、剪刀贏布）。 */
export const HANDS = ['剪刀', '石頭', '布'] as const;
/** 三個手勢的圖（100×100）：bars 伸出去的手指、palm 手掌、cuts 指縫。舞台、控台、手機共用。 */
export const HAND_ART = [
  { bars: 'M42 56L30 15M55 54L74 17', palm: 'M27 58Q27 48 37 48H66Q79 48 79 60V68Q79 91 54 91Q27 91 27 70Z', cuts: 'M27 63H50Q59 63 59 71Q59 78 50 78H42M63 53V66' },
  { bars: '', palm: 'M20 42Q20 26 34 26H68Q82 26 82 42V62Q82 86 52 86Q20 86 20 62Z', cuts: 'M36 27V48M51 27V48M66 27V48M21 56H50Q58 56 58 64' },
  { bars: 'M31 52V25M45 48V15M59 48V17M73 54V28M27 70L13 53', palm: 'M24.5 50H79.5V66Q79.5 91 53 91Q35 91 27 76Z', cuts: '' },
] as const;
/** 我出 mine、系統出 sys：1 贏、0 平手、-1 輸 */
export const rpsResult = (mine: number, sys: number): 1 | 0 | -1 => (mine === sys ? 0 : (sys + 1) % 3 === mine ? 1 : -1);

/** 每輪作答秒數 */
export const PARTY_LIMITS = [5, 10, 15, 20] as const;
/** 抖抖樂搖幾秒 */
export const SHAKE_LIMITS = [15, 20, 30] as const;
/** 剩到幾個人就結束 */
export const PARTY_KEEPS = [1, 2, 3] as const;
/** 賓果：幾個人連線就結束 */
export const BINGO_KEEPS = [1, 2, 3, 5, 10] as const;
/** 終極密碼的範圍：1 到幾（0 是依剩下的人數自動） */
export const NUMBER_RANGES = [0, 2, 3, 5, 6, 8, 10] as const;
export const PARTY_READY_MS = 3_000;

export interface PartyOptions {
  limit: number;
  keep: number;
  /** 猜拳：平手留下（預設平手也坐下） */
  tie: boolean;
  /** 終極密碼：1 到幾；0 是自動 */
  range: number;
  /** 抖抖樂：除以那一桌已報到的人數（預設加總） */
  avg: boolean;
  /** 賓果：連幾條線才算 */
  lines: number;
  /** 前奏搶答：放哪幾首（舞台電腦上自己的音樂）、用手機搶還是舉手搶、主辦確認過有播放授權 */
  songs: string[];
  buzz: boolean;
  licensed: boolean;
}
export const PARTY_DEFAULTS: PartyOptions = { limit: 10, keep: 1, tie: false, range: 0, avg: false, lines: 1, songs: [], buzz: true, licensed: false };

/** 控台送來的設定：不認得的一律不收（不默默改成預設）。 */
export function toPartyOptions(raw: unknown): PartyOptions | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = { ...PARTY_DEFAULTS, ...(raw as Record<string, unknown>) } as Record<string, unknown>;
  const has = (list: readonly number[], v: unknown) => list.includes(v as number);
  if (!has([...PARTY_LIMITS, ...SHAKE_LIMITS, ...SONG_LIMITS], r.limit) || !isSongList(r.songs) || typeof r.buzz !== 'boolean' || typeof r.licensed !== 'boolean' || !has(BINGO_KEEPS, r.keep) || !has(BINGO_LINES, r.lines) || !has(NUMBER_RANGES, r.range) || typeof r.tie !== 'boolean' || typeof r.avg !== 'boolean') return null;
  return { limit: r.limit as number, keep: r.keep as number, tie: r.tie, range: r.range as number, avg: r.avg, lines: r.lines as number, songs: r.songs, buzz: r.buzz, licensed: r.licensed };
}

/** 自動的號碼範圍：人少時縮小，不會連續好幾輪沒人猜中。 */
export const autoRange = (people: number): number => (people >= 200 ? 10 : people >= 100 ? 8 : people >= 40 ? 6 : people >= 20 ? 5 : people >= 6 ? 3 : 2);
/** 這一輪有幾個選項 */
export const choicesOf = (kind: PartyKind, opts: PartyOptions, people: number): number => (byTable(kind) || kind === 'song' ? 0 : kind === 'bingo' ? BINGO_MAX : kind === 'rps' ? HANDS.length : opts.range || autoRange(people));

/** 大廳 → 預備 → 作答中 → 收答案 → 截止 → 公布 →（下一輪）… → 贏家 → 結束。計時的那幾步自己走，其他都要主持人按。 */
export type PartyPhase = 'lobby' | 'ready' | 'open' | 'closing' | 'closed' | 'reveal' | 'final' | 'ended';
export const PARTY_COMMANDS = ['next', 'cancel', 'close', 'end', 'right', 'wrong'] as const;
export type PartyCommand = (typeof PARTY_COMMANDS)[number];

export interface PartyFlow {
  phase: PartyPhase;
  /** 每變一次加一；控台的指令要帶著它看到的編號，連點兩下只算一次 */
  step: number;
  /** 這個房間第幾次出題（和問答共用，答案靠它對應） */
  round: number;
  /** 第幾輪（給人看的）；全部淘汰、那一輪不算時不加 */
  no: number;
  /** 這一輪有幾個選項 */
  n: number;
  /** 還有幾個人；第一輪收完之前不知道 */
  left: number | null;
  readyUntil?: number;
  at?: number;
  end?: number;
  back?: 'lobby' | 'reveal';
  /** 賓果：開過的號碼（照順序，最後一個是剛開的）、幾個人賓果了 */
  called?: number[];
  won?: number;
  /** 上一次公布的結果 */
  last?: PartyRound;
}
/** 一輪的結果：sys 系統出的、dist 各選項幾個人、kept 留下幾個、void 全部淘汰所以不算 */
export interface PartyRound { sys: number; dist: number[]; kept: number; void: boolean }

export const newPartyFlow = (round: number, n: number): PartyFlow => ({ phase: 'lobby', step: 1, round, no: 0, n, left: null });

const bump = (f: PartyFlow, patch: Partial<PartyFlow>): PartyFlow => {
  const next: PartyFlow = { ...f, ...patch, step: f.step + 1 };
  if (next.phase !== 'ready') { delete next.readyUntil; delete next.back; }
  if (!['open', 'closing', 'closed'].includes(next.phase)) { delete next.at; delete next.end; }
  return next;
};

type Standing = { left: number | null; won?: number | undefined; called?: readonly number[] | undefined };
/** 這一場有結果了：剩下的人不超過設定的人數；賓果是賓果的人夠了（或號碼開完了） */
export const partyDone = (f: Standing, opts: Pick<PartyOptions, 'keep'>): boolean =>
  f.called ? (f.won ?? 0) >= opts.keep || f.called.length >= BINGO_MAX : f.left !== null && f.left > 0 && f.left <= opts.keep;

/** 現在能不能提早結束（這一場就沒有贏家） */
export const partyCanEnd = (f: Standing & { phase: PartyPhase }, opts: Pick<PartyOptions, 'keep'>): boolean =>
  // 賓果有人連線、搶答有人答對就有贏家：不能當作沒有，要收在這裡就先公布
  (['lobby', 'ready', 'closed'].includes(f.phase) && !f.won) || (f.phase === 'reveal' && !partyDone(f, opts) && !f.won);
/** 賓果還沒湊滿人數（歌還沒放完），但已經有贏家：可以就收在這裡，直接公布 */
export const partyCanWrap = (f: Standing & { phase: PartyPhase }, opts: Pick<PartyOptions, 'keep'>): boolean => f.phase === 'reveal' && !!f.won && !partyDone(f, opts);

/** 賓果開了一個號碼。還沒到開號的時候、開過的號碼都不收。 */
export function callNumber(f: PartyFlow, n: number, won: number, opts: PartyOptions): PartyFlow | 'bad_state' {
  const called = f.called ?? [];
  if ((f.phase !== 'lobby' && f.phase !== 'reveal') || called.includes(n) || (f.called && partyDone(f, opts))) return 'bad_state';
  return bump(f, { phase: 'reveal', round: f.round + 1, no: called.length + 1, called: [...called, n], won });
}

/**
 * 控台按下的指令。settled：按「系統出拳」時伺服器剛產生的結果；分桌比分數的是 'final'（只有截止之後用得到，由房間物件算好帶進來）。
 * 回傳新的流程，或不做的原因。
 */
export function applyParty(f: PartyFlow, cmd: PartyCommand, step: number, now: number, opts: PartyOptions, settled?: PartyRound | 'final'): PartyFlow | 'stale' | 'bad_state' {
  if (step !== f.step) return 'stale';
  switch (cmd) {
    case 'next':
      if (f.phase === 'lobby') return bump(f, { phase: 'ready', readyUntil: now + PARTY_READY_MS, back: 'lobby' });
      if (f.phase === 'closed') {
        if (!settled) return 'bad_state';
        // 比分數的遊戲：成績截止時就算好了，直接公布名次
        if (settled === 'final') return bump(f, { phase: 'final' });
        // 全部淘汰：這一輪不算，同一批人重來，人數維持原本的
        return bump(f, { phase: 'reveal', last: settled, ...(settled.void ? {} : { left: settled.kept }) });
      }
      if (f.phase === 'reveal') return partyDone(f, opts) ? bump(f, { phase: 'final' }) : bump(f, { phase: 'ready', readyUntil: now + PARTY_READY_MS, back: 'reveal' });
      if (f.phase === 'final') return bump(f, { phase: 'ended' });
      return 'bad_state';
    case 'cancel':
      return f.phase === 'ready' && f.back ? bump(f, { phase: f.back }) : 'bad_state';
    case 'close':
      if (partyCanWrap(f, opts)) return bump(f, { phase: 'final' });
      return f.phase === 'open' ? bump(f, { phase: 'closing', end: Math.min(f.end ?? now, now) }) : 'bad_state';
    case 'end':
      // 已經有贏家了（只差公布）：不能當作沒有這一場，先公布再結束
      return partyCanEnd(f, opts) || f.phase === 'final' ? bump(f, { phase: 'ended' }) : 'bad_state';
    default:
      return 'bad_state';
  }
}

/**
 * 前奏搶答的指令。total：一共幾首；who：現在有沒有人搶到、等著判；next：答錯之後，後面還有沒有人搶。
 * 答錯又沒有下一位時接著放，已經答過的人這一首不能再搶（名單在房間物件裡）。
 */
export function applySong(f: PartyFlow, cmd: PartyCommand, step: number, now: number, opts: PartyOptions, at: { total: number; who: boolean; next: boolean; won: number; delay: number }): PartyFlow | 'stale' | 'bad_state' {
  if (step !== f.step) return 'stale';
  const last = f.no >= at.total;
  if (cmd === 'next' && f.phase === 'closed') return at.who ? 'bad_state' : bump(f, { phase: 'reveal' });
  if (cmd === 'next' && f.phase === 'reveal' && last) return bump(f, { phase: f.won ? 'final' : 'ended' });
  if (cmd === 'close' && f.phase === 'open') return bump(f, { phase: 'closed' });
  if (cmd === 'right') return f.phase === 'closed' && at.who ? bump(f, { phase: 'reveal', won: at.won }) : 'bad_state';
  if (cmd === 'wrong') {
    if (f.phase !== 'closed') return 'bad_state';
    if (at.next) return bump(f, { phase: 'closed' });
    const start = now + at.delay;
    return bump(f, { phase: 'open', round: f.round + 1, at: start, end: start + opts.limit * 1000 });
  }
  return applyParty(f, cmd, step, now, opts);
}

/** 計時到了自己走的下一步；還沒到是 null。people：這一輪開始時有幾個人（算號碼範圍）。 */
export function tickParty(f: PartyFlow, now: number, kind: PartyKind, opts: PartyOptions, people: number, delay: number): PartyFlow | null {
  if (f.phase === 'ready' && now >= f.readyUntil!) {
    const at = Math.max(now, f.readyUntil!) + delay;
    // 上一輪不算（全部淘汰）時輪數不加
    return bump(f, { phase: 'open', round: f.round + 1, no: f.last?.void ? f.no : f.no + 1, n: choicesOf(kind, opts, f.left ?? people), at, end: at + opts.limit * 1000 });
  }
  if (f.phase === 'open' && now >= f.end!) return bump(f, { phase: 'closing' });
  return null;
}
/** 答案收完了 */
export const closeParty = (f: PartyFlow): PartyFlow => bump(f, { phase: 'closed' });

/** 一個人這一輪的選擇 */
export type PartyPick = readonly [attendee: string, choice: number];
/** 這個選擇留不留得下來 */
export const survives = (kind: PartyKind, choice: number, sys: number, opts: PartyOptions): boolean => {
  if (kind === 'number') return choice === sys;
  const r = rpsResult(choice, sys);
  return r === 1 || (r === 0 && opts.tie);
};
/** 系統出了 sys：這一輪的結果與留下來的人。沒有作答的人不在 picks 裡，等於淘汰。 */
export function settleRound(kind: PartyKind, opts: PartyOptions, n: number, picks: readonly PartyPick[], sys: number): { round: PartyRound; kept: string[] } {
  const dist = Array.from({ length: n }, () => 0);
  for (const [, c] of picks) dist[c] = (dist[c] ?? 0) + 1;
  const kept = picks.filter(([, c]) => survives(kind, c, sys, opts)).map(([a]) => a);
  return { round: { sys, dist, kept: kept.length, void: kept.length === 0 }, kept };
}
/** 選項在畫面上的字 */
export const choiceText = (kind: PartyKind, c: number): string => (kind === 'rps' ? HANDS[c] ?? '' : String(c + 1));

/** 控台那一顆大按鈕現在是什麼；null 是等計時，按不了。 */
export function partyMain(f: MainState, opts: PartyOptions, kind: PartyKind): { cmd: PartyCommand; label: string } | null {
  switch (f.phase) {
    case 'lobby': return { cmd: 'next', label: kind === 'bingo' ? '開第 1 個號碼' : kind === 'song' ? '放第 1 首' : byTable(kind) ? '開始倒數' : '開始第 1 輪' };
    case 'ready': return { cmd: 'cancel', label: '取消倒數' };
    case 'open': return { cmd: 'close', label: kind === 'song' ? '停' : '提前截止' };
    case 'closed': if (kind === 'song') return f.song?.who ? { cmd: 'right', label: '答對' } : { cmd: 'next', label: '公布歌名' }; return { cmd: 'next', label: byTable(kind) ? '公布名次' : kind === 'rps' ? '系統出拳' : '公布號碼' };
    case 'reveal': if (kind === 'song') return { cmd: 'next', label: f.no < (f.song?.total ?? 0) ? `放第 ${f.no + 1} 首` : f.won ? '公布名次' : '結束這一場' };
      return partyDone(f, opts) ? { cmd: 'next', label: '公布贏家' } : { cmd: 'next', label: kind === 'bingo' ? `開第 ${f.no + 1} 個號碼` : f.void ? '同一批人再來一次' : `開始第 ${f.no + 1} 輪` };
    case 'final': return { cmd: 'next', label: '結束這一場' };
    default: return null;
  }
}
type MainState = Standing & { phase: PartyPhase; no: number; void?: boolean | undefined; song?: { total: number; who?: unknown } | undefined };
