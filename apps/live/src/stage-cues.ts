import type { DrawView, PartyView, QuizView, TeamView } from '@fafa/protocol';
import type { SoundKind } from './sound';

/**
 * 舞台什麼時候出聲（AC-LIV-05）。每一刻把畫面算成一個「狀態字」，和上一刻比，變了才決定要不要響。
 * 上一刻是 null（剛打開、重新整理、從別的畫面切回來）一律不響：重新連上不會把上一次的揭曉或倒數再響一次。
 */
export interface Cue { id: string; token: string }

const left = (until: number | undefined, now: number) => (until ? Math.max(0, Math.ceil((until - now) / 1000)) : 0);
/** 倒數最後幾秒每秒響一聲。 */
export const COUNT_FROM = 5;

/** 抽獎：滾動中、揭曉（換一輪、換獎項 id 就不同）。 */
export function drawCue(d: DrawView | null): Cue | null {
  if (!d) return null;
  return d.phase === 'ready' ? { id: `p:${d.prize.id}`, token: 'ready' } : { id: d.id, token: d.phase };
}

/** 個人問答：預備倒數、作答中（最後 5 秒逐秒）、時間到、公布答案。now 是伺服器時間。 */
export function quizCue(v: QuizView | null, now: number): Cue | null {
  if (!v) return null;
  const id = `${v.game}:${v.round}:${v.idx}`;
  if (v.phase === 'ready' || (v.phase === 'open' && v.at !== undefined && now < v.at)) return { id, token: `ready:${left(v.at ?? v.readyUntil, now)}` };
  if (v.phase === 'open') {
    const t = left(v.end, now);
    return { id, token: t === 0 ? 'end' : t <= COUNT_FROM ? `open:${t}` : 'open' };
  }
  if (v.phase === 'closing' || v.phase === 'closed') return { id, token: 'end' };
  if (v.phase === 'reveal') return { id, token: v.answer !== undefined ? 'answer' : 'end' };
  return { id: v.game, token: v.phase };
}

/** 舞台模式問答：公布答案。 */
export function teamCue(v: TeamView | null, now = 0): Cue | null {
  if (!v) return null;
  // 有倒數的遊戲：最後幾秒逐秒、時間到
  if (v.kind && v.phase === 'question' && v.at !== undefined && v.q) {
    const t = left(v.at + v.q.limit * 1000, now);
    return { id: `${v.game}:${v.idx}`, token: t === 0 ? 'end' : t <= COUNT_FROM ? `open:${t}` : 'open' };
  }
  return { id: `${v.game}:${v.idx}`, token: v.phase === 'answer' && v.answer !== undefined ? 'answer' : v.phase };
}

/** 團康遊戲：倒數、時間到、公布、贏家。 */
export function partyCue(v: PartyView | null, now: number): Cue | null {
  if (!v) return null;
  const id = v.game;
  if (v.phase === 'ready' || (v.phase === 'open' && v.at !== undefined && now < v.at)) return { id, token: `ready:${left(v.at ?? v.readyUntil, now)}` };
  // 前奏搶答：開始放歌之後不出倒數的聲音，不蓋過前奏；有人搶到時一聲
  if (v.kind === 'song' && ['open', 'closing', 'closed'].includes(v.phase)) return { id, token: v.phase === 'closed' && v.song?.who ? `buzz:${v.round}:${v.song.who.n}` : 'play' };
  if (v.phase === 'open') { const t = left(v.end, now); return { id, token: t === 0 ? 'end' : t <= COUNT_FROM ? `open:${t}` : 'open' }; }
  if (v.kind === 'bingo' && v.phase === 'reveal') return { id, token: `draw:${v.no}:${v.won ?? 0}` };
  return { id, token: v.phase === 'closing' || v.phase === 'closed' ? 'end' : v.phase === 'reveal' ? 'answer' : v.phase };
}

/** 從上一刻到這一刻要響什麼（不響是 null）。 */
export function cueSound(prev: Cue | null, next: Cue | null): SoundKind | null {
  if (!prev || !next || (prev.id === next.id && prev.token === next.token)) return null;
  const same = prev.id === next.id;
  const t = next.token;
  // 揭曉：看著它滾動（或從準備直接揭曉，例如指定頒獎）才響
  if (t === 'revealed') return prev.token === 'spinning' || prev.token === 'ready' ? 'reveal' : null;
  // 預備倒數：最後 5 秒每秒一聲（換到下一題的第一秒也算）
  if (t.startsWith('ready:')) {
    const n = Number(t.slice(6));
    return n >= 1 && n <= COUNT_FROM ? 'count' : null;
  }
  if (!same) return null;
  const wasReady = prev.token.startsWith('ready:');
  if (t === 'open' || t.startsWith('open:')) return wasReady ? 'go' : t.startsWith('open:') ? 'count' : null;
  if (t === 'end') return prev.token === 'open' || prev.token.startsWith('open:') || wasReady ? 'end' : null;
  if (t === 'answer') return 'answer';
  if (t.startsWith('buzz:')) return 'go';
  // 賓果開號：每個號碼一聲，有人賓果時換一種
  if (t.startsWith('draw:')) return Number(t.split(':')[2]) > Number(prev.token.split(':')[2] ?? 0) ? 'answer' : 'count';
  if (t === 'final') return 'reveal';
  return null;
}
