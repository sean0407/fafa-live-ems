import { describe, expect, it } from 'vitest';
import { applyCommand, applyTeamCommand, closeFlow, newFlow, newTeamFlow, tickFlow, type QuizFlow, type TeamCommand, type TeamFlow } from '@fafa/core';
import { boardOf, currentGame, decideStart, editRest, fixedCount, resizeTeam, isTeamFlow, noteWaiting, phonesTotal, podiumOf, quizView, quizWindow, resultsOf, sendsResults, scoreAnswers, teamView, waitingFrom, type RoomQuiz, type RoomTeam, type Standings } from '../src/quiz-room';

const questions: RoomQuiz['questions'] = [
  { id: '11111111-1111-4111-8111-111111111111', kind: 'single', text: '公司幾歲？', options: ['10', '15', '20'], answer: 1, limit: 10, points: 'standard', image: 'abcdef0123456789' },
  { kind: 'truefalse', text: '尾牙在晚上', options: ['對', '錯'], answer: 0, limit: 20, points: 'double', image: null },
];
const go = (f: QuizFlow, ...cmds: ('next' | 'void')[]) => cmds.reduce((x, c) => applyCommand(x, c, x.step, 0) as QuizFlow, f);
function at(phase: 'ready' | 'open' | 'closed' | 'reveal' | 'board'): RoomQuiz {
  let f = go(newFlow(2), 'next');
  if (phase !== 'ready') f = tickFlow(f, 3000, (i) => questions[i]!.limit)!;
  if (phase !== 'ready' && phase !== 'open') f = closeFlow(tickFlow(f, 99_999, () => 10)!);
  if (phase === 'reveal') f = go(f, 'next');
  if (phase === 'board') f = go(f, 'next', 'next');
  return { game: 'g1', name: '暖身', questions, flow: f, dist: [1, 2, 0], board: [{ r: 1, n: '王○明', s: 900 }] };
}

describe('各角色看到的問答（design.md 5.3）', () => {
  it('正解：控台一直看得到，舞台與手機要到公布答案', () => {
    for (const phase of ['ready', 'open', 'closed'] as const) {
      expect(quizView(at(phase), 'e', 'console').answer).toBe(1);
      expect(quizView(at(phase), 'e', 'stage').answer).toBeUndefined();
      expect(quizView(at(phase), 'e', 'attendee').answer).toBeUndefined();
    }
    expect(quizView(at('reveal'), 'e', 'stage').answer).toBe(1);
    expect(quizView(at('reveal'), 'e', 'attendee').answer).toBe(1);
  });

  it('手機沒有題目文字與圖片，也沒有作答人數、各選項人數、排行榜；預備時還沒有選項', () => {
    expect(quizView(at('ready'), 'e', 'attendee').q).toBeUndefined();
    const v = quizView(at('open'), 'e', 'attendee', 50);
    expect(v.q).toEqual({ kind: 'single', options: ['10', '15', '20'], limit: 10, points: 'standard' });
    expect(v.count).toBeUndefined();
    const b = quizView(at('board'), 'e', 'attendee');
    expect(b.dist).toBeUndefined();
    expect(b.board).toBeUndefined();
  });

  it('舞台：題目文字、圖片網址、已作答人數；公布後有各選項人數；排行榜時有名單', () => {
    const v = quizView(at('open'), 'e1', 'stage', 7);
    expect(v.q).toMatchObject({ text: '公司幾歲？', image: '/api/look/e1/question-11111111-1111-4111-8111-111111111111-abcdef0123456789' });
    expect(v.count).toBe(7);
    expect(v.dist).toBeUndefined();
    expect(quizView(at('reveal'), 'e', 'stage').dist).toEqual([1, 2, 0]);
    expect(quizView(at('board'), 'e', 'stage').board).toEqual([{ r: 1, n: '王○明', s: 900 }]);
  });

  it('連著的手機數只給控台與舞台，和已作答人數一起；不知道就不帶', () => {
    for (const who of ['console', 'stage'] as const) {
      expect(quizView(at('open'), 'e', who, 7, 40)).toMatchObject({ count: 7, phones: 40 });
      expect(quizView(at('closed'), 'e', who, 7, 40)).toMatchObject({ phones: 40 });
      for (const none of [undefined, 0]) expect(quizView(at('open'), 'e', who, 7, none)).not.toHaveProperty('phones');
      expect(quizView(at('ready'), 'e', who, 0, 40)).not.toHaveProperty('phones');
    }
    expect(quizView(at('open'), 'e', 'attendee', 7, 40)).not.toHaveProperty('phones');
  });

  it('預備倒數時就告訴大家出題的時間（倒數結束再加 1 秒），舞台與手機倒數到那一刻才顯示選項', () => {
    const r = at('ready');
    for (const who of ['console', 'stage', 'attendee'] as const) {
      const v = quizView(r, 'e', who);
      expect(v.at).toBe(v.readyUntil! + 1000);
    }
    // 準時進入作答時，出題時間和預備時告訴大家的一樣（晚了的話以進入作答時再往後 1 秒為準，手機跟著新的時間）
    const ready = quizView(r, 'e', 'attendee');
    const open = tickFlow(r.flow, ready.readyUntil!, (i) => questions[i]!.limit)!;
    expect(open.at).toBe(ready.at);
  });

  it('分片只在作答中與時間到（還在收）時拿得到作答時段', () => {
    expect(quizWindow(at('ready'))).toBeNull();
    expect(quizWindow(at('open'))).toEqual({ round: 1, at: 4000, end: 14_000, n: 3 });
    expect(quizWindow(at('closed'))).toBeNull();
    expect(quizWindow(null)).toBeNull();
  });
});

describe('舞台換一種排行（AC-QUZ-09）', () => {
  const groups = [{ r: 1, n: '第 1 桌', s: 812.5, c: 4 }];
  const ended = (): RoomQuiz => { const rq = at('board'); return { ...rq, flow: { ...rq.flow, phase: 'ended' } }; };
  it('只有控台與舞台看得到，手機完全不變；原本的排行榜照樣帶著（舊版舞台照舊顯示）', () => {
    const rq = { ...at('board'), by: 'table' as const, groups };
    for (const who of ['console', 'stage'] as const) expect(quizView(rq, 'e', who)).toMatchObject({ phase: 'board', by: 'table', groups, board: [{ n: '王○明' }] });
    expect(quizView(rq, 'e', 'attendee')).toEqual(quizView(at('board'), 'e', 'attendee'));
    expect(quizView({ ...ended(), by: 'dept', groups }, 'e', 'stage')).toMatchObject({ phase: 'ended', by: 'dept', groups });
  });
  it('列不完的平均分：帶著還有幾個沒列出；都列得完就不帶', () => {
    const rq = { ...at('board'), by: 'table' as const, groups };
    expect(quizView({ ...rq, groupsMore: { n: 5, tied: 5 } }, 'e', 'stage').groupsMore).toEqual({ n: 5, tied: 5 });
    expect(quizView({ ...rq, groupsMore: { n: 0, tied: 0 } }, 'e', 'stage')).not.toHaveProperty('groupsMore');
  });
  it('個人排行不帶平均分；沒有選就和以前一模一樣', () => {
    const v = quizView({ ...ended(), by: 'person', groups }, 'e', 'stage');
    expect(v.by).toBe('person');
    expect(v.groups).toBeUndefined();
    expect(Object.keys(quizView(at('board'), 'e', 'stage'))).not.toContain('by');
  });
  it('其他階段不帶（頒獎台還沒揭曉的名次不會先露出來）', () => {
    const rq = at('board');
    for (const phase of ['ready', 'open', 'closed', 'reveal', 'podium'] as const) {
      const v = quizView({ ...rq, by: 'table', groups, flow: { ...rq.flow, phase } }, 'e', 'stage');
      expect(v.by, phase).toBeUndefined();
      expect(v.groups, phase).toBeUndefined();
    }
  });
});

describe('截止時計分（AC-QUZ-03、04）', () => {
  const q = questions[0]!;
  it('用伺服器看到的時間夾住手機回報的時間；同一人只算第一個；選項超出範圍不算', () => {
    const rows = [
      { a: 'p1', q: 1, c: 1, id: 'x', at: 4000 + 2000, ms: 1900 }, // 正常：用手機的 1.9 秒
      { a: 'p2', q: 1, c: 1, id: 'y', at: 4000 + 5000, ms: 100 }, // 謊報：最多少算 1.5 秒 → 3.5 秒
      { a: 'p3', q: 1, c: 0, id: 'z', at: 4000 + 300, ms: 300 }, // 答錯
      { a: 'p1', q: 1, c: 0, id: 'w', at: 4000 + 2500, ms: 2400 }, // 第二個答案不算
      { a: 'p4', q: 1, c: 7, id: 'v', at: 4000 + 1000 },
      { a: 'p5', q: 1, c: 1, id: 'u', at: 4000 + 11_000 }, // 寬限內才到：算到時限，一半分數
    ];
    const out = scoreAnswers(rows, q, 4000, 14_000);
    expect(out.map((x) => [x.a, x.t, x.ok, x.p])).toEqual([
      ['p3', 300, false, 0],
      ['p1', 1900, true, 905],
      ['p2', 3500, true, 825],
      ['p5', 10_000, true, 500],
    ]);
  });
});

describe('有分片的答案沒收到（審查回歸）', () => {
  it('只有控台看得到少了幾片，舞台與手機看不到', () => {
    const rq = { ...at('closed'), missing: 2 };
    expect(quizView(rq, 'ev', 'console').missing).toBe(2);
    expect(quizView(rq, 'ev', 'stage').missing).toBeUndefined();
    expect(quizView(rq, 'ev', 'attendee').missing).toBeUndefined();
  });
});

describe('截止到排行榜的計時', () => {
  it('只有控台、只在截止那一刻看得到；舞台與手機、公布答案之後都沒有', () => {
    const took = { late: 5, collect: 80, slowest: 70, tries: 1, record: 300, standings: 200, total: 585 };
    expect(quizView({ ...at('closed'), took }, 'ev', 'console').took).toEqual(took);
    expect(quizView({ ...at('reveal'), took }, 'ev', 'console').took).toBeUndefined();
    for (const who of ['stage', 'attendee'] as const) expect(quizView({ ...at('closed'), took }, 'ev', who).took).toBeUndefined();
  });
});

describe('提前結束（審查回歸）', () => {
  it('房間最後的截止時間比分片知道的早：超過新截止加寬限的答案不算', () => {
    const q = questions[0]!;
    // 第 5 秒提前結束（end = 9000），沒收到消息的分片照原本 10 秒的時限收了第 7、8 秒的答案
    const rows = [
      { a: 'p1', q: 1, c: 1, id: 'a', at: 4000 + 4000, ms: 4000 },
      { a: 'p2', q: 1, c: 1, id: 'b', at: 4000 + 6000, ms: 6000 }, // 9000 + 1500 寬限內
      { a: 'p3', q: 1, c: 1, id: 'c', at: 4000 + 7000, ms: 7000 }, // 超過
    ];
    expect(scoreAnswers(rows, q, 4000, 9000).map((x) => x.a)).toEqual(['p1', 'p2']);
  });
});

describe('開始一場問答的決定（審查回歸）', () => {
  const g = { game: 'g1', name: '暖身', questions, repeat: false, status: 'running' as const, mode: 'solo' as const, teams: null, top: 5 };
  const req = { user: 'u', quiz: 'z', epoch: 0, request: 'r1', mode: 'solo' as const, top: 5 };
  it('有一場在跑：同一個請求回同一場，別的請求拒絕，都不動資料庫', async () => {
    let calls = 0;
    const db = async () => { calls += 1; return g; };
    const running = currentGame({ ...at('open'), request: 'r1' }, null)!;
    expect(await decideStart(running, req, db)).toEqual({ ok: true, game: running.game });
    expect(await decideStart(running, { ...req, request: 'r2' }, db)).toEqual({ ok: false, code: 'quiz_running' });
    expect(calls).toBe(0);
  });
  it('沒有在跑：資料庫建場次；資料庫說已經結束、或房間剛跑完的就是它：不重開；資料庫的規則錯誤照實回', async () => {
    expect(await decideStart(null, req, async () => g)).toMatchObject({ ok: true, game: 'g1', begin: g });
    expect(await decideStart(null, req, async () => ({ ...g, repeat: true, status: 'ended' }))).toEqual({ ok: false, code: 'quiz_state' });
    const ended = currentGame({ ...at('open'), game: 'g1', flow: { ...at('open').flow, phase: 'ended' as const } }, null);
    expect(await decideStart(ended, req, async () => ({ ...g, repeat: true }))).toEqual({ ok: false, code: 'quiz_state' });
    expect(await decideStart(null, req, async () => { throw new Error('fafa:control_lost'); })).toEqual({ ok: false, code: 'control_lost' });
    await expect(decideStart(null, req, async () => { throw new Error('連不上'); })).rejects.toThrow('連不上');
  });
});

describe('排行榜與每個人的結果', () => {
  const st: Standings = {
    mode: 'masked',
    voided: [],
    rows: [
      { a: 'p1', s: 900, c: 1, t: 2000, ok: true, p: 900, n: '王小明' },
      { a: 'p2', s: 900, c: 1, t: 2000, ok: true, p: 900, n: '陳大文' },
      { a: 'p3', s: 0, c: 0, t: 0, ok: false, p: 0, n: '林美' },
      { a: 'p4', s: 500, c: 1, t: 9000, ok: null, p: null, n: '張三' },
    ],
  };
  it('並列的人同名次；沒得分的人不上榜；沒選顯示全名就遮名', () => {
    expect(boardOf(st)).toEqual([{ r: 1, n: '王○明', s: 900 }, { r: 1, n: '陳○文', s: 900 }, { r: 3, n: '張○', s: 500 }]);
    expect(boardOf({ ...st, mode: 'full' })[0]!.n).toBe('王小明');
  });

  it('名單上已經移除的人：大螢幕寫「已移除」，不會遮成看不懂的名字', () => {
    const gone = { ...st, rows: st.rows.map((r) => (r.a === 'p1' ? { ...r, n: '來賓', gone: true } : r)) };
    expect(boardOf(gone)[0]!.n).toBe('已移除');
    expect(podiumOf(gone).rows[0]!.n).toBe('已移除');
  });

  it('結果什麼時候送到手機：公布答案、作廢，以及截止後沒公布就直接結束', () => {
    expect(sendsResults('next', 'closed', 'reveal')).toBe(true);
    expect(sendsResults('void', 'board', 'board')).toBe(true);
    expect(sendsResults('end', 'closed', 'podium')).toBe(true);
    // 已經公布過的不用再送
    expect(sendsResults('end', 'board', 'podium')).toBe(false);
    expect(sendsResults('next', 'reveal', 'board')).toBe(false);
  });

  it('每個人：這題對錯與得分、累計、名次；沒作答是 null；作廢的題目這題 0 分', () => {
    const r = resultsOf(st, 'g', 0);
    expect(r.find((x) => x.a === 'p4')).toMatchObject({ ok: null, p: 0, s: 500, r: 3 });
    expect(r.find((x) => x.a === 'p3')).toMatchObject({ ok: false, p: 0, s: 0, r: null });
    const v = resultsOf({ ...st, voided: [0] }, 'g', 0);
    expect(v.find((x) => x.a === 'p1')).toMatchObject({ p: 0, voided: true });
  });

  it('排行榜預設前 5 位、可選前 10 位；最後一名並列的人一起列', () => {
    const rows = Array.from({ length: 14 }, (_, i) => ({ a: `p${String(i).padStart(2, '0')}`, s: i < 8 ? 1000 - i : 100, c: 1, t: 1000, ok: true, p: 1, n: `人${i}` }));
    const st10 = { mode: 'full' as const, voided: [], rows };
    expect(boardOf(st10)).toHaveLength(5);
    const b = boardOf(st10, 10);
    expect(b).toHaveLength(14);
    expect(b.slice(8).every((x) => x.r === 9)).toBe(true);
  });
});

describe('舞台模式的畫面資料（AC-QUZ-08）', () => {
  const team = (...cmds: TeamCommand[]): RoomTeam => {
    let f: TeamFlow = newTeamFlow(questions.length, ['甲', '乙']);
    for (const c of cmds) {
      const n = applyTeamCommand(f, c, f.step, () => 10);
      if (typeof n === 'string') throw new Error(n);
      f = n;
    }
    return { game: 't1', request: 'r9', name: '桌次賽', questions, flow: f };
  };
  it('顯示題目時：控台看得到正解，舞台看不到；公布答案後兩邊都看得到', () => {
    const q = team({ cmd: 'next' });
    expect(teamView(q, 'e', 'console').answer).toBe(questions[0]!.answer);
    expect(teamView(q, 'e', 'stage').answer).toBeUndefined();
    expect(teamView(q, 'e', 'stage').q?.text).toBe(questions[0]!.text);
    expect(teamView(team({ cmd: 'next' }, { cmd: 'next' }), 'e', 'stage').answer).toBe(questions[0]!.answer);
  });
  it('AC-GAM-07 支援前線：帶著是哪個遊戲與出題時間，沒有正解', () => {
    const first = newTeamFlow(1, ['甲', '乙'], true);
    const f = applyTeamCommand(first, { cmd: 'next' }, first.step, () => 10, 5000) as TeamFlow;
    const v = teamView({ game: 't1', request: 'r9', name: '支援前線', questions: [{ ...questions[0]!, kind: 'task', text: '一支口紅', options: [], answer: 0 }], flow: f }, 'e', 'console');
    expect(v).toMatchObject({ kind: 'supply', at: 5000, phase: 'question', q: { kind: 'task', text: '一支口紅', options: [] } });
    expect(v.answer).toBeUndefined();
    expect(teamView(team({ cmd: 'next' }), 'e', 'stage').kind).toBeUndefined();
  });
  it('計分後：這題各隊得分、答對的隊伍與總分', () => {
    const v = teamView(team({ cmd: 'next' }, { cmd: 'next' }, { cmd: 'score', correct: [1] }), 'e', 'stage');
    expect(v).toMatchObject({ phase: 'scores', gained: [0, 10], correct: [1], totals: [0, 10] });
  });
  it('個人與舞台模式只會有一場在跑：開始新的一場時兩種都算', () => {
    const solo = { ...at('open'), request: 'r1' };
    const stage = team({ cmd: 'next' });
    expect(currentGame(null, stage)).toEqual({ game: 't1', request: 'r9', ended: false });
    expect(currentGame({ ...solo, flow: { ...solo.flow, phase: 'ended' } }, stage)?.game).toBe('t1');
    expect(currentGame(solo, null)?.game).toBe('g1');
    expect(currentGame(null, null)).toBeNull();
  });
});

describe('審查回歸：頒獎台與舞台模式的進度', () => {
  it('頒獎台用完整排名的前 3 名：排行榜只列前 5 名時，12 位並列第 1 也全部上頒獎台；太多時只報人數', () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ a: `p${i}`, s: i < 12 ? 2000 : i < 25 ? 1000 - i : 0, c: 1, t: 1000, ok: true, p: 1, n: `人${i}` }));
    const st = { mode: 'full' as const, voided: [], rows };
    expect(boardOf(st, 5)).toHaveLength(10);
    const p = podiumOf(st);
    expect(p.rows).toHaveLength(12);
    expect(p.rows.every((r) => r.r === 1)).toBe(true);
    expect(p.more).toBe(0);
    const many = { mode: 'full' as const, voided: [], rows: Array.from({ length: 26 }, (_, i) => ({ a: `q${i}`, s: 500, c: 1, t: 1, ok: true, p: 1, n: `人${i}` })) };
    expect(podiumOf(many)).toMatchObject({ more: 6 });
    expect(podiumOf(many).rows).toHaveLength(20);
  });
  it('資料庫的舞台模式進度要是這一場的完整一份，房間才接上', () => {
    const f = newTeamFlow(2, ['甲', '乙', '丙']);
    expect(isTeamFlow(f, 3, 2)).toBe(true);
    expect(isTeamFlow(f, 2, 2)).toBe(false);
    expect(isTeamFlow({ step: 9, points: [], correct: [], adjust: [] }, 3, 2)).toBe(false);
    expect(isTeamFlow(null, 3, 2)).toBe(false);
  });
});

describe('作答進度的分母：已作答的人加上連著還沒作答的人', () => {
  it('出題的廣播每一片都回報才算數；有一片送不到就不知道', () => {
    expect(phonesTotal(waitingFrom(3, new Map([[0, 12], [1, 0], [2, 30]])), 3, 0)).toBe(42);
    expect(waitingFrom(3, new Map([[0, 12], [1, null]]))).toBeNull();
    expect(phonesTotal(null, 3, 5)).toBeUndefined();
    // 上一題的不拿來用
    expect(phonesTotal(waitingFrom(2, new Map([[0, 12]])), 3, 0)).toBeUndefined();
  });
  it('審查回歸：還沒作答就離線的人不再算進分母，剩下的人全部答完就是滿格', () => {
    const w = waitingFrom(3, new Map([[0, 4]]))!;
    // 3 個人作答，1 個還連著
    noteWaiting(w, 3, 0, 1, 100);
    expect(phonesTotal(w, 3, 3)).toBe(4);
    // 那一個離線了
    expect(noteWaiting(w, 3, 0, 0, 200)).toBe(true);
    expect(phonesTotal(w, 3, 3)).toBe(3);
  });
  it('後來才有人連上的分片也算；晚到的舊回報、不是這一題的、舊版分片沒帶的都不收', () => {
    const w = waitingFrom(3, new Map([[0, 12]]))!;
    expect(noteWaiting(w, 3, 4, 3, 100)).toBe(true);
    expect(noteWaiting(w, 3, 0, 9, 200)).toBe(true);
    expect(noteWaiting(w, 3, 0, 11, 150)).toBe(false);
    expect(noteWaiting(w, 3, 0, 9, 300)).toBe(false);
    expect(noteWaiting(w, 4, 0, 99, 400)).toBe(false);
    expect(noteWaiting(w, 3, 0, undefined, 400)).toBe(false);
    expect(noteWaiting(null, 3, 0, 99, 400)).toBe(false);
    expect(phonesTotal(w, 3, 0)).toBe(12);
  });
});

describe('問答進行中改還沒出的題目（AC-CON-17、18）', () => {
  const id = (n: number) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
  const list: RoomQuiz['questions'] = [1, 2, 3].map((n) => ({ id: id(n), kind: 'single', text: `第${n}題`, options: ['甲', '乙'], answer: 0, limit: 20, points: 'standard', image: `hash${n}` }));
  const body = (n: number, text = `第${n}題`) => ({ id: id(n), kind: 'single' as const, text, options: ['甲', '乙'], answer: 1, limit: 20, points: 'standard' as const });
  const fresh = { kind: 'truefalse' as const, text: '新的', options: ['對', '錯'], answer: 0, limit: 10, points: 'double' as const };
  const newId = () => id(9);

  it('出過的照原樣，後面可以改字、換順序、加題、刪題；原本的圖片留著', () => {
    const flow = { phase: 'reveal' as const, idx: 0 };
    const out = editRest(list, flow, 1, [body(3, '改過'), fresh], newId);
    expect(out).toEqual([list[0], { ...body(3, '改過'), image: 'hash3' }, { ...fresh, id: id(9), image: null }]);
    expect(list[2]!.text).toBe('第3題');
    expect(editRest(list, flow, 1, [], newId)).toEqual([list[0]]);
  });

  it('不能動出過的、正在出的；剛出了下一題就不存；做完之後不能改；不認得或重複的編號擋下', () => {
    const flow = { phase: 'open' as const, idx: 1 };
    expect(editRest(list, flow, 1, [body(2), body(3)], newId)).toBe('stale');
    expect(editRest(list, flow, 2, [body(1)], newId)).toBe('bad_question');
    expect(editRest(list, flow, 2, [body(3), body(3)], newId)).toBe('bad_question');
    expect(editRest(list, { phase: 'lobby', idx: -1 }, 0, [], newId)).toBe('bad_question');
    expect(editRest(list, flow, 2, Array.from({ length: 99 }, () => fresh), newId)).toBe('bad_question');
    for (const phase of ['podium', 'ended', 'final'] as const) expect(editRest(list, { phase, idx: 2 } as QuizFlow, 3, [], newId)).toBe('bad_state');
    expect(fixedCount({ phase: 'ready', idx: 1 })).toBe(2);
  });

  it('舞台模式：總題數跟著變，已經計的分不動；最後一題之後加題，下一步就是出新的那一題', () => {
    let f = newTeamFlow(1, ['A', 'B']);
    const run = (c: TeamCommand) => { f = applyTeamCommand(f, c, f.step, () => 10) as TeamFlow; };
    run({ cmd: 'next' }); run({ cmd: 'next' }); run({ cmd: 'score', correct: [1] });
    const more = resizeTeam(f, 2);
    expect(more).toMatchObject({ total: 2, points: [f.points[0], null], correct: [f.correct[0], null] });
    expect(isTeamFlow(more, 2, 2)).toBe(true);
    expect(applyTeamCommand(more, { cmd: 'next' }, more.step, () => 10)).toMatchObject({ phase: 'question', idx: 1 });
  });
});
