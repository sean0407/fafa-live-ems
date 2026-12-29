import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyTeamCommand, newFlow, newTeamFlow, type QuizFlow, type TeamCommand, type TeamFlow } from '@fafa/core';
import { queryOnce } from '../src/db.js';
import { questionsRev, type RoomQuiz } from '../src/quiz-room.js';
import { EventRoom } from '../src/room.js';
import type { Env } from '../src/env.js';

// 問答進行中改題目：房間和資料庫的題目不能不一樣；舊的清單、舊的按鈕不算數。不需要資料庫。
vi.mock('cloudflare:workers', () => ({ DurableObject: class { constructor(readonly ctx: unknown, readonly env: unknown) {} } }));
vi.mock('../src/db.js', () => ({ queryOnce: vi.fn() }));
vi.mock('../src/errors.js', () => ({ recordError: vi.fn(async () => undefined) }));
vi.stubGlobal('WebSocketRequestResponsePair', class {});

const EVENT = '11111111-1111-4111-8111-111111111111';
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const list: RoomQuiz['questions'] = [1, 2, 3].map((n) => ({ id: id(n), kind: 'single', text: `第${n}題`, options: ['A', 'B'], answer: 0, limit: 10, points: 'standard', image: null }));
const body = (n: number, over: object = {}) => { const { image: _, ...q } = list[n - 1]!; return { ...q, ...over }; };

function makeRoom(state: object, store = new Map<string, unknown>([['state', { eventId: EVENT, seq: 5, scene: 'quiz', ...state }]])) {
  const copy = <T,>(v: T) => structuredClone(v);
  const ctx = {
    storage: { get: async (k: string) => copy(store.get(k)), put: async (k: string, v: unknown) => { store.set(k, copy(v)); }, getAlarm: async () => null, setAlarm: async () => undefined },
    getWebSockets: () => [], setWebSocketAutoResponse: () => undefined, waitUntil: () => undefined,
  };
  return { room: new EventRoom(ctx as never, {} as Env), store, saved: () => store.get('state') as { quiz: RoomQuiz; team: { questions: RoomQuiz['questions']; flow: TeamFlow } } };
}
const solo = (flow: QuizFlow = { ...newFlow(3), phase: 'board', idx: 0, step: 7 }) => ({ quiz: { game: 'g1', name: '暖身', questions: list, flow } });
const REV = questionsRev(list);
/** 替身資料庫：記得這一場的題目，規則和 quiz_game_edit 一樣 */
let db: { questions: unknown; lose: number; down: boolean; gate: string | null; wait?: Promise<void> };
beforeEach(() => {
  db = { questions: list, lose: 0, down: false, gate: null };
  vi.mocked(queryOnce).mockImplementation((async (_e: unknown, sql: string, p: unknown[]) => {
    if (db.wait) await db.wait;
    if (db.down) throw new Error('連不上');
    const edit = sql.includes('quiz_game_edit');
    if (db.gate && !(edit && p[8] && JSON.stringify(db.questions) === p[6])) throw new Error(`fafa:${db.gate}`);
    if (!edit) return [{ v: null }];
    if (JSON.stringify(db.questions) !== p[6]) {
      if (JSON.stringify(db.questions) !== p[5]) throw new Error('fafa:quiz_state');
      db.questions = JSON.parse(p[6] as string);
    }
    if (db.lose > 0) { db.lose -= 1; throw new Error('資料庫沒有回應'); }
    return [{ v: true }];
  }) as never);
});

describe('問答進行中改題目：房間和資料庫一致', () => {
  it('資料庫存好了但沒等到回應：下一步之前先補做，出的是新的題目', async () => {
    const r = makeRoom(solo());
    db.lose = 1;
    await expect(r.room.quizEdit(EVENT, 'g1', 1, [body(2, { answer: 1 }), body(3)], 'u', 1, REV)).rejects.toThrow('沒有回應');
    expect(r.saved().quiz.questions[1]!.answer).toBe(0);
    expect(await r.room.quizCommand(EVENT, 'g1', 'next', 7, 1, 3)).toMatchObject({ ok: true, view: { idx: 1 } });
    expect(r.saved().quiz.questions).toEqual(db.questions);
    expect(r.saved().quiz.questions[1]!.answer).toBe(1);
    expect(r.saved().quiz.edit).toBeUndefined();
  });

  it('資料庫還是連不上：不往下出題；房間重啟後再問；其實早就存好了，主控換了人也要接上', async () => {
    const r = makeRoom(solo());
    db.lose = 1;
    await expect(r.room.quizEdit(EVENT, 'g1', 1, [body(3)], 'u', 1, REV)).rejects.toThrow();
    db.down = true;
    await expect(r.room.quizCommand(EVENT, 'g1', 'next', 7, 1)).rejects.toThrow('連不上');
    expect(r.saved().quiz.flow.idx).toBe(0);
    Object.assign(db, { down: false, gate: 'control_lost' });
    const again = makeRoom({}, r.store);
    // 舊的主控來讀：房間接上資料庫的題目，但正解不給他
    expect(await again.room.quizQuestions(EVENT, 'g1', 1)).toBe('control_lost');
    expect(again.saved().quiz.questions).toEqual(db.questions);
    expect(again.saved().quiz.questions.map((q) => q.text)).toEqual(['第1題', '第3題']);
    expect(again.saved().quiz.flow.total).toBe(2);
    db.gate = null;
    expect(await again.room.quizQuestions(EVENT, 'g1', 2)).toMatchObject({ fixed: 1, questions: db.questions });
  });

  it('第一次根本沒送到資料庫，主控就換了人：那一次作廢，不能用補做的名義寫進去', async () => {
    const r = makeRoom(solo());
    db.down = true;
    await expect(r.room.quizEdit(EVENT, 'g1', 1, [body(3)], 'u', 1, REV)).rejects.toThrow('連不上');
    Object.assign(db, { down: false, gate: 'control_lost' });
    const again = makeRoom({}, r.store);
    expect(await again.room.quizQuestions(EVENT, 'g1', 1)).toBe('control_lost');
    expect(db.questions).toBe(list);
    expect(again.saved().quiz).toEqual(solo().quiz);
  });

  it('讀題目排隊的時候主控換了人：不給正解', async () => {
    const r = makeRoom(solo());
    let go = () => {};
    db.wait = new Promise<void>((done) => { go = done; });
    const asked = r.room.quizQuestions(EVENT, 'g1', 1);
    db.gate = 'control_lost';
    go();
    expect(await asked).toBe('control_lost');
  });

  it('資料庫明白拒絕：題目不變，之後照常進行', async () => {
    const r = makeRoom(solo());
    db.gate = 'event_offline';
    expect(await r.room.quizEdit(EVENT, 'g1', 1, [body(3)], 'u', 1, REV)).toEqual({ ok: false, error: 'event_offline' });
    db.gate = null;
    expect(r.saved().quiz).toEqual({ ...solo().quiz });
    expect(await r.room.quizCommand(EVENT, 'g1', 'next', 7, 1)).toMatchObject({ ok: true });
  });

  it('拿舊的清單來改：不收，剛存好的不會被蓋掉', async () => {
    const r = makeRoom(solo());
    const first = await r.room.quizEdit(EVENT, 'g1', 1, [body(3), body(2)], 'u', 1, REV);
    expect(first).toMatchObject({ ok: true, fixed: 1 });
    expect(await r.room.quizEdit(EVENT, 'g1', 1, [body(2, { text: '改過' }), body(3)], 'u', 1, REV)).toEqual({ ok: false, error: 'changed' });
    expect(r.saved().quiz.questions.map((q) => q.text)).toEqual(['第1題', '第3題', '第2題']);
    expect(await r.room.quizEdit(EVENT, 'g1', 1, [body(3), body(2, { text: '改過' })], 'u', 1, (first as { rev: string }).rev)).toMatchObject({ ok: true });
  });

  it('最後一題之後加了題：畫面上舊的「頒獎台」按下去不算，不會直接出新的那一題（個人、舞台模式）', async () => {
    const last: QuizFlow = { ...newFlow(3), phase: 'board', idx: 2, step: 9, done: [0, 1, 2] };
    const r = makeRoom(solo(last));
    const more = { kind: 'single' as const, text: '加的', options: ['A', 'B'], answer: 0, limit: 10, points: 'standard' as const };
    expect(await r.room.quizEdit(EVENT, 'g1', 3, [more], 'u', 1, REV)).toMatchObject({ ok: true });
    expect(await r.room.quizCommand(EVENT, 'g1', 'next', 9, 1, 3)).toMatchObject({ ok: false, error: 'stale', view: { total: 4, phase: 'board' } });
    expect(await r.room.quizCommand(EVENT, 'g1', 'next', 9, 1, 4)).toMatchObject({ ok: true, view: { idx: 3 } });

    const cmds: TeamCommand[] = [{ cmd: 'next' }, { cmd: 'next' }, { cmd: 'score', correct: [0] }];
    const flow = cmds.reduce((f, c) => applyTeamCommand(f, c, f.step, () => 10) as TeamFlow, newTeamFlow(1, ['甲', '乙']));
    db.questions = [list[0]];
    const t = makeRoom({ team: { game: 'g2', name: '分隊', questions: [list[0]], flow } });
    expect(await t.room.quizEdit(EVENT, 'g2', 1, [more], 'u', 1, questionsRev([list[0]!]))).toMatchObject({ ok: true });
    expect(await t.room.teamCommand(EVENT, 'g2', { cmd: 'next' }, flow.step, 'u', 1, 1)).toMatchObject({ ok: false, error: 'stale' });
    expect(t.saved().team.flow.points[0]).toEqual(flow.points[0]);
    expect(await t.room.teamCommand(EVENT, 'g2', { cmd: 'next' }, flow.step, 'u', 1, 2)).toMatchObject({ ok: true, view: { idx: 1 } });
  });
});
