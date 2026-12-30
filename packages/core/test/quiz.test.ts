import { describe, expect, it } from 'vitest';
import {
  answerTime, acceptsAnswer, applyCommand, checkQuestion, closeFlow, flowDueAt, newFlow, OPTION_PALETTES, parseQuizTable,
  groupBoard, podiumTiers, primaryAction, rankStandings, scorePoints, tickFlow, COLLECT_MARGIN_MS, GRACE_MS, OPEN_DELAY_MS, READY_MS,
  type QuizFlow, type Standing,
} from '../src/quiz';
import { luminance } from '../src/color';

/** 固定種子的亂數（每次跑結果一樣，失敗時重跑得出來）。 */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('計分對照表（AC-QUZ-03）', () => {
  // [時限秒, 作答毫秒, 分數模式, 答對, 預期分數]
  const table: [number, number, 'standard' | 'double' | 'none', boolean, number][] = [
    [20, 0, 'standard', true, 1000],
    [20, 500, 'standard', true, 1000],
    [20, 501, 'standard', true, 987],
    [20, 1000, 'standard', true, 975],
    [20, 5000, 'standard', true, 875],
    [20, 10000, 'standard', true, 750],
    [20, 20000, 'standard', true, 500],
    [20, 26000, 'standard', true, 500], // 時間最多算到時限
    [20, 10000, 'double', true, 1500],
    [20, 400, 'double', true, 2000],
    [20, 10000, 'none', true, 0],
    [20, 300, 'standard', false, 0],
    [5, 1000, 'standard', true, 900],
    [5, 2500, 'standard', true, 750],
    [120, 60000, 'standard', true, 750],
    [120, 119999, 'standard', true, 500],
    [10, 510, 'standard', true, 975], // 974.5 → 四捨五入 975
    [10, 1490, 'standard', true, 926], // 925.5 → 926
  ];
  for (const [limit, ms, mode, ok, want] of table) {
    it(`時限 ${limit} 秒、${ms} 毫秒、${mode}${ok ? '' : '、答錯'} → ${want} 分`, () => {
      expect(scorePoints(ok, ms, limit * 1000, mode)).toBe(want);
    });
  }
});

describe('計分的性質', () => {
  it('答對的分數一定在滿分的一半到滿分之間，時間越短分數不會越少', () => {
    const r = rng(1);
    for (let i = 0; i < 5000; i++) {
      const limit = (5 + Math.floor(r() * 116)) * 1000;
      const mode = (['standard', 'double'] as const)[Math.floor(r() * 2)]!;
      const base = mode === 'double' ? 2000 : 1000;
      const a = Math.floor(r() * (limit + 3000));
      const b = Math.floor(r() * (limit + 3000));
      const pa = scorePoints(true, a, limit, mode);
      const pb = scorePoints(true, b, limit, mode);
      expect(pa).toBeGreaterThanOrEqual(base / 2);
      expect(pa).toBeLessThanOrEqual(base);
      expect(Number.isInteger(pa)).toBe(true);
      if (a <= b) expect(pa).toBeGreaterThanOrEqual(pb);
      // 答錯、不計分一律 0
      expect(scorePoints(false, a, limit, mode)).toBe(0);
      expect(scorePoints(true, a, limit, 'none')).toBe(0);
    }
  });
});

describe('作答時間（AC-QUZ-04）', () => {
  it('手機說的時間夾在「伺服器看到的 − 1.5 秒」與「伺服器看到的」之間，再夾在 0 與時限之間', () => {
    expect(answerTime(2000, 2300, 20000)).toBe(2000); // 網路慢一點：用手機的
    expect(answerTime(100, 5000, 20000)).toBe(5000 - GRACE_MS); // 謊報太短：最多只少算 1.5 秒
    expect(answerTime(9000, 5000, 20000)).toBe(5000); // 比伺服器看到的還長：用伺服器的
    expect(answerTime(-50, 200, 20000)).toBe(0);
    expect(answerTime(20500, 21000, 20000)).toBe(20000); // 寬限內才到：算到時限，至少一半分數
    expect(answerTime(Number.NaN, 4000, 20000)).toBe(4000);
  });

  it('性質：不管手機回報什麼，結果都在範圍內，而且最多只比伺服器看到的少 1.5 秒', () => {
    const r = rng(7);
    for (let i = 0; i < 5000; i++) {
      const limit = (5 + Math.floor(r() * 116)) * 1000;
      const observed = Math.floor(r() * (limit + GRACE_MS));
      const reported = Math.floor((r() - 0.3) * 3 * limit);
      const t = answerTime(reported, observed, limit);
      expect(t).toBeGreaterThanOrEqual(0);
      expect(t).toBeLessThanOrEqual(limit);
      expect(t).toBeGreaterThanOrEqual(Math.min(limit, observed) - GRACE_MS);
      expect(t).toBeLessThanOrEqual(Math.max(0, observed));
    }
  });

  it('截止加 1.5 秒寬限後到的答案不收', () => {
    expect(acceptsAnswer(10_000 + GRACE_MS, 10_000)).toBe(true);
    expect(acceptsAnswer(10_000 + GRACE_MS + 1, 10_000)).toBe(false);
  });
});

describe('排名（AC-QUZ-03）', () => {
  it('同分比答對題數，再比總作答時間，還是一樣就並列（1、1、3）', () => {
    const rows: Standing[] = [
      { a: 'e', s: 900, c: 1, t: 3000 },
      { a: 'a', s: 1500, c: 2, t: 9000 },
      { a: 'b', s: 1500, c: 2, t: 8000 },
      { a: 'c', s: 1500, c: 3, t: 20000 },
      { a: 'd', s: 1500, c: 2, t: 8000 },
      { a: 'f', s: 0, c: 0, t: 0 },
    ];
    const ranked = rankStandings(rows).map((x) => [x.a, x.r]);
    expect(ranked).toEqual([['c', 1], ['b', 2], ['d', 2], ['a', 4], ['e', 5], ['f', 6]]);
  });

  it('性質：名次不會比前一個人好；排在前面的人不會比後面的人差；並列的人三項都相同', () => {
    const r = rng(3);
    for (let round = 0; round < 200; round++) {
      const n = 1 + Math.floor(r() * 60);
      const rows: Standing[] = Array.from({ length: n }, (_, i) => ({
        a: `p${i}`, s: Math.floor(r() * 4) * 500, c: Math.floor(r() * 3), t: Math.floor(r() * 3) * 1000,
      }));
      const out = rankStandings(rows);
      expect(out).toHaveLength(n);
      expect(new Set(out.map((x) => x.a)).size).toBe(n);
      out.forEach((x, i) => {
        if (i === 0) { expect(x.r).toBe(1); return; }
        const p = out[i - 1]!;
        expect(p.s > x.s || (p.s === x.s && (p.c > x.c || (p.c === x.c && p.t <= x.t)))).toBe(true);
        if (p.s === x.s && p.c === x.c && p.t === x.t) expect(x.r).toBe(p.r);
        else expect(x.r).toBe(i + 1);
      });
    }
  });
});

describe('題目檢查（AC-QUZ-01）', () => {
  it('支援前線的一項：只有一句話，沒有選項與正解；太長、空白、秒數不對都擋', () => {
    expect(checkQuestion({ kind: 'task', text: ' 一支口紅 ', limit: 60, points: 'standard', options: ['多的'], answer: 3 })).toEqual({ ok: true, q: { kind: 'task', text: '一支口紅', options: [], answer: 0, limit: 60, points: 'standard' } });
    for (const bad of [{ text: '' }, { text: '字'.repeat(25) }, { limit: 1 }, { limit: 999 }]) expect(checkQuestion({ kind: 'task', text: '一支口紅', limit: 60, points: 'standard', ...bad }).ok).toBe(false);
  });

  it('單選 2 到 4 個選項、是非題固定對錯、時限 5 到 120 秒、分數三種', () => {
    expect(checkQuestion({ kind: 'single', text: ' 今年 幾歲？ ', options: ['1', ' 2 '], answer: 1, limit: 5, points: 'standard' }))
      .toEqual({ ok: true, q: { kind: 'single', text: '今年 幾歲？', options: ['1', '2'], answer: 1, limit: 5, points: 'standard' } });
    expect(checkQuestion({ kind: 'truefalse', text: '天空是藍的', options: ['x'], answer: 0, limit: 120, points: 'double' }))
      .toMatchObject({ ok: true, q: { options: ['對', '錯'] } });
    const bad = (patch: object) => checkQuestion({ kind: 'single', text: '題', options: ['a', 'b'], answer: 0, limit: 10, points: 'none', ...patch }).ok;
    expect(bad({})).toBe(true);
    expect(bad({ options: ['a'] })).toBe(false);
    expect(bad({ options: ['a', 'b', 'c', 'd', 'e'] })).toBe(false);
    expect(bad({ options: ['a', 'a'] })).toBe(false);
    expect(bad({ options: ['a', ''] })).toBe(false);
    expect(bad({ answer: 2 })).toBe(false);
    expect(bad({ limit: 4 })).toBe(false);
    expect(bad({ limit: 121 })).toBe(false);
    expect(bad({ limit: 10.5 })).toBe(false);
    expect(bad({ points: 'triple' })).toBe(false);
    expect(bad({ text: '' })).toBe(false);
    expect(bad({ text: 'x'.repeat(121) })).toBe(false);
    expect(bad({ kind: 'multi' })).toBe(false);
  });
});

describe('題庫範本匯入', () => {
  const header = ['題目', '題型', '選項A', '選項B', '選項C', '選項D', '正確答案', '秒數', '分數'];
  it('讀得出單選與是非題，空白列略過', () => {
    const { questions, problems } = parseQuizTable([
      header,
      ['公司幾歲？', '單選', '10', '15', '', '', 'b', '20', '標準'],
      ['', '', '', '', '', '', '', '', ''],
      ['尾牙在晚上', '是非', '', '', '', '', '對', '', '雙倍'],
    ]);
    expect(problems).toEqual([]);
    expect(questions).toEqual([
      { kind: 'single', text: '公司幾歲？', options: ['10', '15'], answer: 1, limit: 20, points: 'standard' },
      { kind: 'truefalse', text: '尾牙在晚上', options: ['對', '錯'], answer: 0, limit: 20, points: 'double' },
    ]);
  });

  it('選項中間留白：整列回報，不會讓正解對到別的選項（審查回歸）', () => {
    const { questions, problems } = parseQuizTable([
      ['題目', '題型', '選項A', '選項B', '選項C', '選項D', '正確答案', '作答秒數', '分數'],
      ['哪個是水果？', '單選', '石頭', '', '香蕉', '鐵', 'C', '20', '標準'],
      ['尾端留白可以', '單選', '甲', '乙', '', '', 'B', '20', '標準'],
    ]);
    expect(problems).toEqual([{ row: 2, message: '選項要從 A 開始連續填，中間不能空白。' }]);
    expect(questions.map((q) => [q.options, q.answer])).toEqual([[['甲', '乙'], 1]]);
  });

  it('每一列的問題都列出來（列號是試算表上的列號）', () => {
    const { problems } = parseQuizTable([
      header,
      ['a', '多選', '1', '2', '', '', 'A', '10', '標準'],
      ['b', '單選', '1', '2', '', '', 'C', '10', '標準'],
      ['c', '是非', '', '', '', '', 'A', '10', '標準'],
      ['d', '單選', '1', '2', '', '', 'A', '3', '標準'],
      ['e', '單選', '1', '2', '', '', 'A', '10', '三倍'],
    ]);
    expect(problems.map((p) => p.row)).toEqual([2, 3, 4, 5, 6]);
  });

  it('標題不對就整份不收', () => {
    expect(parseQuizTable([['姓名', '部門']]).problems[0]?.row).toBe(1);
  });
});

describe('個人模式的流程（AC-QUZ-06）', () => {
  const limits = [10, 20];
  const limitOf = (i: number) => limits[i]!;
  const run = (f: QuizFlow, cmd: Parameters<typeof applyCommand>[1], now: number) => {
    const next = applyCommand(f, cmd, f.step, now);
    if (typeof next === 'string') throw new Error(`${cmd} 被拒絕：${next}`);
    return next;
  };

  it('不會自己往下走：除了預備倒數結束與作答時間到，其他階段放再久都不動（AC-QUZ-06）', () => {
    const forever = Date.now() * 10;
    for (const phase of ['lobby', 'closing', 'closed', 'reveal', 'board', 'podium', 'ended'] as const) {
      const f: QuizFlow = { ...newFlow(3), phase, idx: 0, round: 1, at: 0, end: 1, readyUntil: 1, step: 4 };
      expect(tickFlow(f, forever, () => 5), phase).toBeNull();
      // 收答案（closing）會醒來計分，計完停在截止；其他階段連醒來的時間都不排
      if (phase !== 'closing') expect(flowDueAt(f), phase).toBeNull();
      else expect(closeFlow(f).phase).toBe('closed');
    }
  });

  it('整場：大廳 → 預備 → 作答 → 時間到 → 截止 → 公布 → 排行榜 → 下一題 … → 頒獎台 → 結束', () => {
    let f = newFlow(2, 5);
    expect(primaryAction(f)?.label).toBe('出第 1 題');
    f = run(f, 'next', 1000);
    expect(f).toMatchObject({ phase: 'ready', idx: 0, readyUntil: 1000 + READY_MS });
    expect(tickFlow(f, 1000 + READY_MS - 1, limitOf)).toBeNull();
    f = tickFlow(f, 4000, limitOf)!;
    expect(f).toMatchObject({ phase: 'open', round: 6, at: 4000 + OPEN_DELAY_MS, end: 5000 + 10_000 });
    expect(flowDueAt(f)).toBe(15_000);
    f = tickFlow(f, 15_000, limitOf)!;
    expect(f.phase).toBe('closing');
    expect(flowDueAt(f)).toBe(15_000 + GRACE_MS + COLLECT_MARGIN_MS);
    f = closeFlow(f);
    expect(f).toMatchObject({ phase: 'closed', done: [0] });
    f = run(f, 'next', 20_000);
    expect(f.phase).toBe('reveal');
    f = run(f, 'next', 21_000);
    expect(f.phase).toBe('board');
    expect(primaryAction(f)?.label).toBe('出第 2 題');
    f = run(f, 'next', 22_000);
    expect(f).toMatchObject({ phase: 'ready', idx: 1 });
    f = tickFlow(f, 25_000, limitOf)!;
    expect(f).toMatchObject({ round: 7, end: 26_000 + 20_000 });
    f = closeFlow(tickFlow(f, 46_000, limitOf)!);
    f = run(run(f, 'next', 50_000), 'next', 51_000);
    expect(primaryAction(f)?.label).toBe('頒獎台');
    f = run(f, 'next', 52_000);
    expect(f.phase).toBe('podium');
    f = run(f, 'next', 53_000);
    expect(f.phase).toBe('ended');
  });

  it('頒獎台依第 3、2、1 名一個一個揭曉，都揭曉了才結束（AC-QUZ-07）', () => {
    let f: QuizFlow = { ...newFlow(1), phase: 'board', idx: 0, done: [0], step: 9 };
    f = applyCommand(f, 'next', f.step, 0, [3, 2, 1]) as QuizFlow;
    expect(f).toMatchObject({ phase: 'podium', podium: { tiers: [3, 2, 1], shown: 0 } });
    const labels: string[] = [];
    while (f.phase === 'podium') {
      labels.push(primaryAction(f)!.label);
      f = applyCommand(f, 'next', f.step, 0) as QuizFlow;
    }
    expect(labels).toEqual(['揭曉第 3 名', '揭曉第 2 名', '揭曉第 1 名', '結束問答']);
    expect(f.phase).toBe('ended');
    expect(f.podium).toBeUndefined();
  });

  it('提前結束也進頒獎台，一樣依序揭曉', () => {
    const f: QuizFlow = { ...newFlow(3), phase: 'board', idx: 0, done: [0], step: 4 };
    const p = applyCommand(f, 'end', 4, 0, [2, 1]) as QuizFlow;
    expect(p).toMatchObject({ phase: 'podium', podium: { tiers: [2, 1], shown: 0 } });
  });

  it('頒獎台的名次：只揭曉排行榜上有的前 3 名，由後往前', () => {
    expect(podiumTiers([1, 2, 3, 4, 5])).toEqual([3, 2, 1]);
    expect(podiumTiers([1, 1, 3, 4])).toEqual([3, 1]);
    expect(podiumTiers([1, 1, 1])).toEqual([1]);
    expect(podiumTiers([])).toEqual([]);
  });

  it('連點兩下只算一次：第二下帶的是舊的編號', () => {
    const f = newFlow(3);
    const once = applyCommand(f, 'next', f.step, 0) as QuizFlow;
    expect(applyCommand(once, 'next', f.step, 1)).toBe('stale');
  });

  it('預備倒數可以取消，回到上一步（大廳或上一題的排行榜）', () => {
    let f = run(newFlow(2), 'next', 0);
    f = run(f, 'cancel', 100);
    expect(f).toMatchObject({ phase: 'lobby', idx: -1 });
    expect(f.readyUntil).toBeUndefined();
    f = run(f, 'next', 200);
    f = closeFlow(tickFlow(tickFlow(f, 5000, limitOf)!, 20_000, limitOf)!);
    f = run(run(f, 'next', 0), 'next', 0);
    f = run(f, 'next', 30_000);
    expect(f.idx).toBe(1);
    f = run(f, 'cancel', 30_500);
    expect(f).toMatchObject({ phase: 'board', idx: 0 });
  });

  it('提前結束本題：截止改成現在，寬限從現在算', () => {
    let f = tickFlow(run(newFlow(1), 'next', 0), READY_MS, limitOf)!;
    f = run(f, 'close', 6000);
    expect(f).toMatchObject({ phase: 'closing', end: 6000 });
    // 還沒開始作答就按：截止是開始的那一刻
    let g = tickFlow(run(newFlow(1), 'next', 0), READY_MS, limitOf)!;
    g = run(g, 'close', READY_MS + 10);
    expect(g.end).toBe(READY_MS + OPEN_DELAY_MS);
  });

  it('作廢本題只在公布答案或排行榜時可以，同一題只能作廢一次', () => {
    let f = closeFlow(tickFlow(tickFlow(run(newFlow(2), 'next', 0), 3000, limitOf)!, 20_000, limitOf)!);
    expect(applyCommand(f, 'void', f.step, 0)).toBe('bad_state');
    f = run(f, 'next', 0);
    f = run(f, 'void', 0);
    expect(f.voided).toEqual([0]);
    expect(applyCommand(f, 'void', f.step, 0)).toBe('bad_state');
  });

  it('結束：有計過分的題目就到頒獎台，沒有就直接結束；作答中不能結束', () => {
    expect(run(newFlow(2), 'end', 0).phase).toBe('ended');
    const open = tickFlow(run(newFlow(2), 'next', 0), 3000, limitOf)!;
    expect(applyCommand(open, 'end', open.step, 0)).toBe('bad_state');
    let f = closeFlow(tickFlow(open, 20_000, limitOf)!);
    expect(run(f, 'end', 0).phase).toBe('podium');
    // 唯一計過分的那題被作廢了：沒有名次可以頒
    f = run(run(f, 'next', 0), 'void', 0);
    expect(run(f, 'end', 0).phase).toBe('ended');
  });

  it('性質：亂按一通，編號一直往上加，題號不超出範圍，被拒絕的指令不改變任何東西', () => {
    const r = rng(11);
    const cmds = ['next', 'cancel', 'close', 'void', 'end'] as const;
    for (let game = 0; game < 300; game++) {
      const total = 1 + Math.floor(r() * 4);
      let f = newFlow(total);
      let now = 0;
      for (let i = 0; i < 60 && f.phase !== 'ended'; i++) {
        now += Math.floor(r() * 8000);
        const t = tickFlow(f, now, () => 5);
        if (t) { expect(t.step).toBe(f.step + 1); f = t; continue; }
        if (f.phase === 'closing' && now >= flowDueAt(f)!) { f = closeFlow(f); continue; }
        const cmd = cmds[Math.floor(r() * cmds.length)]!;
        const step = r() < 0.2 ? f.step - 1 : f.step;
        const before = JSON.stringify(f);
        const next = applyCommand(f, cmd, step, now);
        if (typeof next === 'string') { expect(JSON.stringify(f)).toBe(before); continue; }
        expect(next.step).toBe(f.step + 1);
        expect(next.idx).toBeGreaterThanOrEqual(-1);
        expect(next.idx).toBeLessThan(total);
        f = next;
      }
    }
  });
});

describe('各桌、各部門平均分（AC-QUZ-09）', () => {
  const table = (g: string | null, ...scores: number[]) => scores.map((s) => ({ g, s, n: 1 }));
  it('有作答的人總分平均，四捨五入到小數一位；答錯的人也算進人數', () => {
    expect(groupBoard([...table('第 1 桌', 1000, 500, 0), ...table('第 2 桌', 900, 900, 901)]).rows).toEqual([
      { r: 1, n: '第 2 桌', s: 900.3, c: 3 }, { r: 2, n: '第 1 桌', s: 500, c: 3 },
    ]);
  });
  it('不到 3 人作答的不上榜；沒有桌次（空白也算）的人不列入；整桌 0 分的不上榜', () => {
    expect(groupBoard([...table('第 1 桌', 2000, 2000), ...table('第 2 桌', 10, 10, 10), ...table(null, 900, 900, 900), ...table('', 900, 900, 900), ...table('  ', 900, 900, 900), ...table('第 3 桌', 0, 0, 0)]).rows)
      .toEqual([{ r: 1, n: '第 2 桌', s: 10, c: 3 }]);
    expect(groupBoard([])).toEqual({ rows: [], more: { n: 0, tied: 0 } });
  });
  it('只答過作廢題目的人（有效的題目一題都沒答）不算作答：不拉低平均，也不湊人數', () => {
    const nobody = { g: '第 1 桌', s: 0, n: 0 };
    expect(groupBoard([...table('第 1 桌', 600, 600, 600), nobody]).rows).toEqual([{ r: 1, n: '第 1 桌', s: 600, c: 3 }]);
    expect(groupBoard([...table('第 1 桌', 600, 600), nobody]).rows).toEqual([]);
  });
  it('看起來一樣的平均分就並列（1、1、3）；同名次照桌號排；最多列到第 10 名，第 10 名並列的一起列', () => {
    const same = groupBoard([...table('第 10 桌', 100, 100, 101), ...table('第 2 桌', 100, 100, 101, 100, 100, 101), ...table('第 3 桌', 50, 50, 50)]).rows;
    expect(same.map((x) => [x.r, x.n, x.s])).toEqual([[1, '第 2 桌', 100.3], [1, '第 10 桌', 100.3], [3, '第 3 桌', 50]]);
    const many = groupBoard(Array.from({ length: 14 }, (_, i) => table(`第 ${i + 1} 桌`, ...Array(3).fill(i < 9 ? 1000 - i : 100))).flat());
    expect(many.rows.map((x) => x.r)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 10, 10, 10, 10]);
    expect(many.more).toEqual({ n: 0, tied: 0 });
    expect(groupBoard(Array.from({ length: 14 }, (_, i) => table(`第 ${i + 1} 桌`, ...Array(3).fill(1000 - i))).flat())).toMatchObject({ rows: { length: 10 }, more: { n: 4, tied: 0 } });
  });
  it('審查回歸：同分太多列不下時，回報還有幾個沒列出、其中幾個同分', () => {
    const board = (scores: number[]) => groupBoard(scores.flatMap((s, i) => table(`第 ${i + 1} 桌`, s, s, s)));
    // 20 桌全部同分：列 15 桌，另外 5 桌也是並列第 1
    const all = board(Array(20).fill(500));
    expect([all.rows.length, all.rows.at(-1)!.r, all.more]).toEqual([15, 1, { n: 5, tied: 5 }]);
    // 前 9 名不同分、8 桌並列第 10、再低的 2 桌
    const mix = board([...Array.from({ length: 9 }, (_, i) => 1000 - i), ...Array(8).fill(100), 50, 40]);
    expect([mix.rows.length, mix.more]).toEqual([15, { n: 4, tied: 2 }]);
  });
});

describe('選項顏色（AC-UXD-04）', () => {
  // 色盲模擬（Machado 2009，嚴重度 1.0），在線性 RGB 上做
  const M = {
    deuteranopia: [[0.367, 0.861, -0.228], [0.280, 0.673, 0.047], [-0.012, 0.043, 0.969]],
    protanopia: [[0.152, 1.053, -0.205], [0.115, 0.786, 0.099], [-0.004, -0.048, 1.052]],
    tritanopia: [[1.256, -0.077, -0.179], [-0.078, 0.931, 0.148], [0.005, 0.691, 0.304]],
  };
  const lin = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const rgb = (h: string) => { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(lin) as [number, number, number]; };
  const lum = ([r, g, b]: number[]) => 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  const ratio = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

  for (const [theme, palette] of Object.entries(OPTION_PALETTES)) {
    it(`${theme}：灰階與三種色盲模擬下，四個顏色的亮度兩兩至少差 1.25 倍`, () => {
      expect(new Set(palette).size).toBe(4);
      const views: Record<string, number[]> = { grayscale: palette.map((h) => luminance(h)) };
      for (const [name, m] of Object.entries(M)) {
        views[name] = palette.map((h) => { const c = rgb(h); return lum(m.map((row) => Math.min(1, Math.max(0, row[0]! * c[0] + row[1]! * c[1] + row[2]! * c[2])))); });
      }
      for (const [name, ls] of Object.entries(views)) {
        for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) {
          expect(ratio(ls[i]!, ls[j]!), `${name} ${i}-${j}`).toBeGreaterThanOrEqual(1.25);
        }
      }
    });
  }
});
