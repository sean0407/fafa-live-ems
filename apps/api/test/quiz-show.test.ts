import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyCommand, closeFlow, newFlow, tickFlow, type GroupPlayer, type QuizFlow } from '@fafa/core';
import { queryOnce } from '../src/db.js';
import type { RoomQuiz } from '../src/quiz-room.js';
import { EventRoom } from '../src/room.js';
import type { Env } from '../src/env.js';

// 房間物件換舞台的排行（AC-QUZ-09）：資料庫的回應由測試決定什麼時候到。不需要資料庫，也不需要 Workers 環境。
vi.mock('cloudflare:workers', () => ({ DurableObject: class { constructor(readonly ctx: unknown, readonly env: unknown) {} } }));
vi.mock('../src/db.js', () => ({ queryOnce: vi.fn() }));
vi.mock('../src/errors.js', () => ({ recordError: vi.fn(async () => undefined) }));
vi.stubGlobal('WebSocketRequestResponsePair', class {});

const EVENT = '11111111-1111-4111-8111-111111111111';
const questions: RoomQuiz['questions'] = [0, 1].map(() => ({ kind: 'truefalse', text: '尾牙在晚上', options: ['對', '錯'], answer: 0, limit: 10, points: 'standard' }));
const step = (f: QuizFlow, cmd: 'next' | 'end') => applyCommand(f, cmd, f.step, 0, [1]) as QuizFlow;
/** 第 1 題之後的排行榜 */
const boardFlow = () => step(step(closeFlow(tickFlow(tickFlow(step(newFlow(2), 'next'), 3000, () => 10)!, 99_999, () => 10)!), 'next'), 'next');

type Sent = { t: string; s?: string; v?: { phase: string; step: number; by?: string; groups?: { n: string }[]; groupsMore?: unknown; board?: unknown[] } | null };
function socket(role: 'console' | 'stage') {
  const sent: Sent[] = [];
  const att = { role, eventId: EVENT, openedAt: 0, exp: Math.floor(Date.now() / 1000) + 600 };
  return { sent, readyState: 1, send: (d: string) => { sent.push(JSON.parse(d) as Sent); }, close: () => undefined, deserializeAttachment: () => att, serializeAttachment: () => undefined };
}
/** 還沒回的查詢：groups 是平均分的資料，gate 是「主控有沒有換人、有沒有切到離線」 */
let waiting: { kind: 'groups' | 'gate' | 'other'; params: unknown[]; ok: (v: unknown) => void; no: (code: string) => void }[] = [];
const settle = () => new Promise((r) => setTimeout(r, 0));
async function answer(kind: 'groups' | 'gate' | 'other', v: unknown, refuse = false): Promise<void> {
  await settle();
  const i = waiting.findIndex((w) => w.kind === kind);
  expect(i, `沒有等著的 ${kind}`).toBeGreaterThanOrEqual(0);
  const w = waiting.splice(i, 1)[0]!;
  if (refuse) w.no(String(v)); else w.ok(v);
  await settle();
}
const players = (g: string, s = 500, n = 3): GroupPlayer[] => Array.from({ length: n }, () => ({ g, s, n: 1 }));

function makeRoom(over: object = {}, flow = boardFlow()) {
  const quiz: RoomQuiz = { game: 'g1', name: '暖身', questions, flow, board: [{ r: 1, n: '王○明', s: 900 }], podium: [{ r: 1, n: '王○明', s: 900 }] };
  const store = new Map<string, unknown>([['state', { eventId: EVENT, seq: 5, scene: 'quiz', quiz, ...over }]]);
  const stage = socket('stage');
  const consoleWs = socket('console');
  const ctx = {
    storage: { get: async (k: string) => store.get(k), put: async (k: string, v: unknown) => { store.set(k, v); }, getAlarm: async () => null, setAlarm: async () => undefined },
    getWebSockets: () => [stage, consoleWs], setWebSocketAutoResponse: () => undefined, waitUntil: () => undefined,
  };
  const room = new EventRoom(ctx as never, {} as Env);
  const state = () => store.get('state') as { scene: string; quiz: RoomQuiz };
  /** 舞台依序看到的排行（沒有特別選是 undefined） */
  const seen = () => stage.sent.filter((m) => m.t === 'quiz').map((m) => m.v?.by);
  return { room, stage, consoleWs, state, seen, show: (by: 'person' | 'table' | 'dept' | null, epoch = 1) => room.quizShow(EVENT, 'g1', by, epoch) };
}

beforeEach(() => {
  waiting = [];
  vi.mocked(queryOnce).mockImplementation((async (_env: unknown, sql: string, params: unknown[]) => new Promise((resolve, reject) => {
    waiting.push({ kind: sql.includes('quiz_groups') ? 'groups' : sql.includes('room_gate') ? 'gate' : 'other', params, ok: (v) => resolve([{ v }]), no: (c) => reject(new Error(`fafa:${c}`)) });
  })) as never);
});

describe('房間：換舞台的排行（AC-QUZ-09）', () => {
  it('各桌平均：讀到資料、再確認過主控才換；控台與舞台都收到，步驟編號不動；切回個人不必讀資料', async () => {
    const r = makeRoom();
    const before = r.state().quiz.flow.step;
    const work = r.show('table');
    await answer('groups', [...players('第 1 桌', 800), ...players('第 2 桌'), ...players('第 3 桌', 900, 2)]);
    expect(r.seen(), '還沒確認主控之前不換').toEqual([]);
    await answer('gate', 1);
    expect(await work).toMatchObject({ ok: true, view: { by: 'table' } });
    expect(r.stage.sent.at(-1)).toMatchObject({ t: 'quiz', v: { phase: 'board', by: 'table', groups: [{ n: '第 1 桌', s: 800, c: 3 }, { n: '第 2 桌' }], board: [{ n: '王○明' }] } });
    expect(r.consoleWs.sent.at(-1)!.v?.by).toBe('table');
    expect(r.state().quiz.flow.step).toBe(before);
    const back = r.show('person');
    await answer('gate', 1);
    expect(await back).toMatchObject({ ok: true });
    expect(waiting).toEqual([]);
    expect(r.stage.sent.at(-1)!.v).not.toHaveProperty('groups');
    expect(r.state().quiz).not.toHaveProperty('groups');
  });

  it('先按各桌、馬上又按個人：慢回來的各桌不會蓋掉個人', async () => {
    const r = makeRoom();
    const slow = r.show('table');
    await settle();
    const last = r.show('person');
    await answer('gate', 1);
    expect(await last).toMatchObject({ ok: true, view: { by: 'person' } });
    await answer('groups', players('第 1 桌'));
    expect(await slow).toMatchObject({ ok: true, view: { by: 'person' } });
    expect(r.seen()).toEqual(['person']);
    expect(r.state().quiz.by).toBe('person');
    expect(waiting, '丟掉的那一次不必再問主控').toEqual([]);
  });

  it('先後按各桌、各部門，部門的先回來：停在部門；確認主控的時候又按了別的也一樣', async () => {
    const r = makeRoom();
    const table = r.show('table');
    await settle();
    const dept = r.show('dept');
    await settle();
    waiting.find((w) => w.params[2] === 'dept')!.ok(players('業務部'));
    waiting = waiting.filter((w) => w.params[2] !== 'dept');
    await answer('gate', 1);
    await dept;
    await answer('groups', players('第 1 桌'));
    await table;
    expect(r.seen()).toEqual(['dept']);
    // 第一次停在「確認主控」時按了第二次
    const one = r.show('person');
    await settle();
    const two = r.show(null);
    await answer('gate', 1);
    await answer('gate', 1);
    await Promise.all([one, two]);
    expect(r.seen()).toEqual(['dept', undefined]);
  });

  it('讀資料的期間主控換人或切到離線：不換', async () => {
    for (const code of ['control_lost', 'event_offline'] as const) {
      const r = makeRoom();
      const work = r.show('table');
      await answer('groups', players('第 1 桌'));
      expect(waiting[0]!.params).toEqual([EVENT, 1]);
      await answer('gate', code, true);
      expect(await work).toEqual({ ok: false, error: code });
      expect(r.seen()).toEqual([]);
      expect(r.state().quiz.by).toBeUndefined();
    }
  });

  it('讀資料的期間問答往下走了：不換，舊的平均分不會出現在下一題', async () => {
    const r = makeRoom();
    const work = r.show('table');
    await settle();
    const next = r.room.quizCommand(EVENT, 'g1', 'next', r.state().quiz.flow.step, 1);
    await answer('gate', 1);
    expect(await next).toMatchObject({ ok: true, view: { phase: 'ready' } });
    await answer('groups', players('第 1 桌'));
    await answer('gate', 1);
    expect(await work).toEqual({ ok: false, error: 'bad_state' });
    expect(r.state().quiz.by).toBeUndefined();
    expect(r.seen()).toEqual([undefined]);
  });

  it('問答指令會清掉排行的切換：出下一題、頒獎台都回到原本的畫面', async () => {
    const r = makeRoom({ quiz: { game: 'g1', name: '暖身', questions, flow: boardFlow(), by: 'table', groups: [{ r: 1, n: '第 1 桌', s: 500, c: 3 }], groupsMore: { n: 1, tied: 1 }, board: [], podium: [] } });
    const end = r.room.quizCommand(EVENT, 'g1', 'end', r.state().quiz.flow.step, 1);
    await answer('gate', 1);
    expect(await end).toMatchObject({ ok: true, view: { phase: 'podium' } });
    for (const key of ['by', 'groups', 'groupsMore']) expect(r.state().quiz).not.toHaveProperty(key);
    // 頒獎台不能換（還沒揭曉的名次會先露出來）；連資料都不讀
    expect(await r.show('table')).toEqual({ ok: false, error: 'bad_state' });
    expect(waiting).toEqual([]);
  });

  it('舞台停在別的場景：換了就切回問答；已經在問答就不重切', async () => {
    const r = makeRoom({ scene: 'draw' }, { ...boardFlow(), phase: 'ended' });
    const work = r.show('person');
    await answer('gate', 1);
    await work;
    expect(r.state().scene).toBe('quiz');
    expect(r.stage.sent.map((m) => m.t)).toEqual(['quiz', 'scene']);
    const off = r.show(null);
    await answer('gate', 1);
    await off;
    expect(r.stage.sent.map((m) => m.t)).toEqual(['quiz', 'scene', 'quiz']);
    expect(r.stage.sent.at(-1)!.v?.by).toBeUndefined();
  });

  it('有抽獎還沒揭曉：不換，轉動中的抽獎不會被切走（讀資料的期間才開始抽也一樣）', async () => {
    const spinning = { phase: 'spinning', id: 'd1', seq: 1, round: 1, count: 1, sample: [], prize: { id: 'p1', name: '頭獎' } };
    const r = makeRoom({ scene: 'draw', draw: spinning });
    expect(await r.show('person')).toEqual({ ok: false, error: 'draw_pending' });
    expect(waiting).toEqual([]);
    const later = makeRoom();
    const work = later.show('table');
    await settle();
    Object.assign(later.state(), { scene: 'draw', draw: spinning });
    await answer('groups', players('第 1 桌'));
    await answer('gate', 1);
    expect(await work).toEqual({ ok: false, error: 'draw_pending' });
    expect(later.state().scene).toBe('draw');
    expect(later.seen()).toEqual([]);
  });

  it('桌名會撞名：回報原因、不換；不是這一場、不是這場活動的不做；同分太多時帶著還有幾桌', async () => {
    const r = makeRoom();
    const clash = r.show('table');
    await answer('groups', 'table_clash', true);
    expect(await clash).toEqual({ ok: false, error: 'table_clash' });
    expect(r.seen()).toEqual([]);
    expect(await r.room.quizShow(EVENT, 'g2', 'person', 1)).toEqual({ ok: false, error: 'no_game' });
    expect(await r.room.quizShow('22222222-2222-4222-8222-222222222222', 'g1', 'person', 1)).toEqual({ ok: false, error: 'no_game' });
    const many = r.show('table');
    await answer('groups', Array.from({ length: 18 }, (_, i) => players(`第 ${i + 1} 桌`)).flat());
    await answer('gate', 1);
    await many;
    expect(r.stage.sent.at(-1)!.v).toMatchObject({ groups: { length: 15 }, groupsMore: { n: 3, tied: 3 } });
  });
});
