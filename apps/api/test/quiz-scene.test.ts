import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyCommand, applyTeamCommand, closeFlow, newFlow, newTeamFlow, tickFlow, type QuizFlow, type TeamCommand, type TeamFlow } from '@fafa/core';
import { queryOnce } from '../src/db.js';
import type { DbGame, RoomQuiz, RoomTeam, StartRequest } from '../src/quiz-room.js';
import { EventRoom } from '../src/room.js';
import type { Env } from '../src/env.js';

// 問答往下走的時候舞台停在別的畫面（例如剛頒完獎）：要切回問答，台下才看得到題目。不需要資料庫，也不需要 Workers 環境。
vi.mock('cloudflare:workers', () => ({ DurableObject: class { constructor(readonly ctx: unknown, readonly env: unknown) {} } }));
vi.mock('../src/db.js', () => ({ queryOnce: vi.fn() }));
vi.mock('../src/errors.js', () => ({ recordError: vi.fn(async () => undefined) }));
vi.stubGlobal('WebSocketRequestResponsePair', class {});

const EVENT = '11111111-1111-4111-8111-111111111111';
const questions: RoomQuiz['questions'] = [0, 1].map(() => ({ kind: 'truefalse', text: '尾牙在晚上', options: ['對', '錯'], answer: 0, limit: 10, points: 'standard' }));
const run = (f: TeamFlow, ...cmds: TeamCommand[]) => cmds.reduce((x, c) => applyTeamCommand(x, c, x.step, () => 10) as TeamFlow, f);
const NEXT: TeamCommand = { cmd: 'next' };
const SCORE: TeamCommand = { cmd: 'score', correct: [0] };

type Sent = { t: string; s?: string };
function makeRoom(state: object) {
  const store = new Map<string, unknown>([['state', { eventId: EVENT, seq: 5, scene: 'draw', ...state }]]);
  const sent: Sent[] = [];
  const att = { role: 'stage', eventId: EVENT, openedAt: 0, exp: Math.floor(Date.now() / 1000) + 600 };
  const stage = { readyState: 1, send: (d: string) => { sent.push(JSON.parse(d) as Sent); }, close: () => undefined, deserializeAttachment: () => att, serializeAttachment: () => undefined };
  const ctx = {
    storage: { get: async (k: string) => store.get(k), put: async (k: string, v: unknown) => { store.set(k, v); }, getAlarm: async () => null, setAlarm: async () => undefined },
    getWebSockets: () => [stage], setWebSocketAutoResponse: () => undefined, waitUntil: () => undefined,
  };
  return { room: new EventRoom(ctx as never, {} as Env), sent, scene: () => (store.get('state') as { scene: string }).scene };
}
const team = (flow: TeamFlow): { team: RoomTeam } => ({ team: { game: 'g1', name: '分隊賽', questions, flow } as RoomTeam });
const act = async (flow: TeamFlow, cmd: TeamCommand, over: object = {}) => {
  const r = makeRoom({ ...team(flow), ...over });
  expect(await r.room.teamCommand(EVENT, 'g1', cmd, flow.step, 'u1', 1)).toMatchObject({ ok: true });
  return r;
};

beforeEach(() => { vi.mocked(queryOnce).mockImplementation((async () => [{ v: null }]) as never); });

describe('分隊問答：舞台停在別的畫面', () => {
  const lobby = newTeamFlow(2, ['甲隊', '乙隊']);
  it('出題、公布答案、計分、提早結束看總成績：舞台切回問答，先送內容再換畫面', async () => {
    for (const [flow, cmd] of [[lobby, NEXT], [run(lobby, NEXT), NEXT], [run(lobby, NEXT, NEXT), SCORE], [run(lobby, NEXT, NEXT, SCORE), NEXT], [run(lobby, NEXT, NEXT, SCORE), { cmd: 'end' }]] as [TeamFlow, TeamCommand][]) {
      const r = await act(flow, cmd);
      expect(r.scene(), `${flow.phase} → ${cmd.cmd}`).toBe('quiz');
      expect(r.sent.map((m) => (m.t === 'scene' ? `scene:${m.s}` : m.t)).filter((t) => t === 'team' || t.startsWith('scene'))).toEqual(['team', 'scene:quiz']);
    }
  });

  it('本來就在問答：不重送換畫面', async () => {
    expect((await act(lobby, NEXT, { scene: 'quiz' })).sent.some((m) => m.t === 'scene')).toBe(false);
  });

  it('加減分、按到結束：不換；有抽獎正在轉動：不把它切走', async () => {
    const scores = run(lobby, NEXT, NEXT, SCORE);
    expect((await act(scores, { cmd: 'adjust', team: 0, delta: 5 })).scene()).toBe('draw');
    expect((await act(run(scores, { cmd: 'end' }), NEXT)).scene()).toBe('draw');
    expect((await act(lobby, NEXT, { draw: { phase: 'spinning' } })).scene()).toBe('draw');
  });

  it('指令沒有成立（按的是舊的步驟）：不換', async () => {
    const r = makeRoom(team(lobby));
    expect(await r.room.teamCommand(EVENT, 'g1', NEXT, 99, 'u1', 1)).toMatchObject({ ok: false, error: 'stale' });
    expect(r.scene()).toBe('draw');
  });

  it('救場與全黑：是操作的人自己蓋上的，問答往下走不掀開', async () => {
    for (const scene of ['hold', 'blackout']) {
      for (const [flow, cmd] of [[lobby, NEXT], [run(lobby, NEXT), NEXT], [run(lobby, NEXT, NEXT), SCORE], [run(lobby, NEXT, NEXT, SCORE), { cmd: 'end' }]] as [TeamFlow, TeamCommand][]) {
        const r = await act(flow, cmd, { scene });
        expect(r.scene(), `${scene} ${flow.phase} → ${cmd.cmd}`).toBe(scene);
        expect(r.sent.some((m) => m.t === 'team')).toBe(true);
        expect(r.sent.some((m) => m.t === 'scene')).toBe(false);
      }
    }
  });
});

describe('個人問答：舞台停在別的畫面', () => {
  const quiz = (flow = newFlow(2)): { quiz: RoomQuiz } => ({ quiz: { game: 'g1', name: '暖身', questions, flow } });
  it('出題、公布答案：舞台切回問答', async () => {
    const closed = closeFlow(tickFlow(tickFlow((applyCommand(newFlow(2), 'next', newFlow(2).step, 0) as QuizFlow), 3000, () => 10)!, 99_999, () => 10)!);
    for (const flow of [newFlow(2), closed]) {
      const r = makeRoom(quiz(flow));
      expect(await r.room.quizCommand(EVENT, 'g1', 'next', flow.step, 1)).toMatchObject({ ok: true });
      expect(r.scene(), flow.phase).toBe('quiz');
    }
  });
  it('有抽獎正在轉動：不把它切走', async () => {
    const r = makeRoom({ ...quiz(), draw: { phase: 'spinning' } });
    expect(await r.room.quizCommand(EVENT, 'g1', 'next', 1, 1)).toMatchObject({ ok: true });
    expect(r.scene()).toBe('draw');
  });

  it('救場與全黑：是操作的人自己蓋上的，問答往下走不掀開', async () => {
    for (const scene of ['hold', 'blackout']) {
      const r = makeRoom({ ...quiz(), scene });
      expect(await r.room.quizCommand(EVENT, 'g1', 'next', 1, 1)).toMatchObject({ ok: true });
      expect(r.scene()).toBe(scene);
    }
  });

  it('換舞台的排行：停在別的畫面或全黑時切回問答（按了就是要給人看），救場時不動', async () => {
    const board: QuizFlow = { ...newFlow(2), phase: 'board', idx: 0 };
    for (const [scene, after] of [['draw', 'quiz'], ['blackout', 'quiz'], ['hold', 'hold']]) {
      const r = makeRoom({ ...quiz(board), scene });
      expect(await r.room.quizShow(EVENT, 'g1', 'person', 1)).toMatchObject({ ok: true });
      expect(r.scene(), scene).toBe(after);
    }
  });
});

describe('開始一場問答', () => {
  it('救場、有抽獎正在轉動：場次照樣開，大螢幕不動；停在別的畫面或全黑：切到問答', async () => {
    for (const mode of ['solo', 'stage'] as const) {
      const game: DbGame = { game: 'g2', name: '暖身', questions, repeat: false, status: 'running', mode, teams: mode === 'stage' ? ['甲隊', '乙隊'] : null, top: 0 };
      vi.mocked(queryOnce).mockImplementation((async () => [{ v: game }]) as never);
      for (const [over, after] of [[{ scene: 'hold' }, 'hold'], [{ scene: 'draw', draw: { phase: 'spinning' } }, 'draw'], [{ scene: 'blackout' }, 'quiz'], [{ scene: 'standby' }, 'quiz']] as [object, string][]) {
        const r = makeRoom(over);
        const req = { user: 'u1', quiz: 'z1', epoch: 1, request: `r-${mode}-${after}`, mode, teams: game.teams, top: 0 } as StartRequest;
        expect(await r.room.quizStart(EVENT, req)).toMatchObject({ ok: true, game: 'g2' });
        expect(r.scene(), `${mode} ${JSON.stringify(over)}`).toBe(after);
        expect(r.sent.some((m) => m.t === 'scene' && m.s === 'quiz'), `${mode} ${JSON.stringify(over)}`).toBe(after === 'quiz');
      }
    }
  });
});
