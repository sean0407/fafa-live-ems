import { describe, expect, it } from 'vitest';
import type { DrawView, QuizView, TeamView } from '@fafa/protocol';
import { cueSound, drawCue, quizCue, teamCue } from '../src/stage-cues';
import { DEFAULT_SOUND, readSoundPrefs, SOUND_NOTES } from '../src/sound';

const prize = { id: 'p1', name: '頭獎', kind: 'normal', animation: 'slot' } as unknown as DrawView['prize'];
const ready: DrawView = { phase: 'ready', prize, count: 1, eligible: 10 };
const spin: DrawView = { phase: 'spinning', prize, count: 1, id: 'd1', seq: 1, round: 1, sample: [] };
const shown: DrawView = { phase: 'revealed', prize, count: 1, id: 'd1', seq: 1, round: 1, winners: [] };

const q = (over: Partial<QuizView>): QuizView => ({ game: 'g', name: '問答', total: 3, step: 0, phase: 'open', idx: 0, round: 1, ...over });

/** 依時間順序跑一串畫面，收集響了什麼。 */
function run<T>(cues: (T)[], f: (x: T) => ReturnType<typeof drawCue>) {
  const out: string[] = [];
  let prev: ReturnType<typeof drawCue> = null;
  for (const x of cues) {
    const next = f(x);
    const kind = cueSound(prev, next);
    if (kind) out.push(kind);
    prev = next;
  }
  return out;
}

describe('舞台音效什麼時候響（AC-LIV-05）', () => {
  it('抽獎：看著滾動到揭曉才響揭曉；重新整理後直接看到結果不響', () => {
    expect(run([null, ready, spin, shown], drawCue)).toEqual(['reveal']);
    expect(run([null, shown], drawCue)).toEqual([]);
    // 切到別的畫面再切回來，不再響一次
    expect(run([null, ready, spin, shown, null, shown], drawCue)).toEqual(['reveal']);
  });

  it('問答：預備倒數每秒一聲、開始一聲、最後 5 秒逐秒、時間到、公布答案', () => {
    const at = 10_000;
    const end = at + 20_000;
    const frames: [QuizView, number][] = [
      [q({ phase: 'ready', readyUntil: at, at }), at - 3000],
      [q({ phase: 'ready', readyUntil: at, at }), at - 2000],
      [q({ phase: 'ready', readyUntil: at, at }), at - 1000],
      [q({ phase: 'open', at, end }), at],
      [q({ phase: 'open', at, end }), at + 10_000],
      ...[5, 4, 3, 2, 1].map((s): [QuizView, number] => [q({ phase: 'open', at, end }), end - s * 1000]),
      [q({ phase: 'open', at, end }), end],
      [q({ phase: 'closed', at, end }), end + 500],
      [q({ phase: 'reveal', at, end, answer: 1 }), end + 3000],
    ];
    // 第一刻（剛打開）不響
    expect(run(frames, ([v, now]) => quizCue(v, now))).toEqual(['count', 'count', 'go', 'count', 'count', 'count', 'count', 'count', 'end', 'answer']);
  });

  it('問答：重新整理時正在倒數，接下去的秒數照響，不補響已經過去的', () => {
    const end = 20_000;
    const frames: [QuizView, number][] = [[q({ end }), end - 3000], [q({ end }), end - 2000]];
    expect(run(frames, ([v, now]) => quizCue(v, now))).toEqual(['count']);
  });

  it('舞台模式問答：公布答案響一聲，重新整理看到答案不響', () => {
    const t = (over: Partial<TeamView>): TeamView => ({ game: 'g', name: '問答', total: 3, step: 0, phase: 'question', idx: 0, teams: ['A'], totals: [0], ...over });
    expect(run([null, t({}), t({ phase: 'answer', answer: 0 })], teamCue)).toEqual(['answer']);
    expect(run([null, t({ phase: 'answer', answer: 0 })], teamCue)).toEqual([]);
  });
});

describe('音效設定', () => {
  it('壞掉的設定用預設，音量限制在 0～1', () => {
    expect(readSoundPrefs(null)).toEqual(DEFAULT_SOUND);
    expect(readSoundPrefs('{oops')).toEqual(DEFAULT_SOUND);
    expect(readSoundPrefs('{"on":false,"volume":3}')).toEqual({ on: false, volume: 1 });
    expect(readSoundPrefs('{"on":"yes","volume":-1}')).toEqual({ on: true, volume: 0 });
  });

  it('每種音都在聽得到、不刺耳的範圍，而且很短', () => {
    for (const notes of Object.values(SOUND_NOTES)) {
      expect(notes.length).toBeGreaterThan(0);
      for (const n of notes) {
        expect(n.f).toBeGreaterThanOrEqual(200);
        expect(n.f).toBeLessThanOrEqual(2000);
        expect(n.at + n.len).toBeLessThanOrEqual(1.2);
      }
    }
  });
});
