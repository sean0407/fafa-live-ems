import { describe, expect, it, vi } from 'vitest';
import { ShardCore, type AnswerRow, type ShardDeps } from '../src/shard-core';

/** 第 1 次出題，伺服器時間 0 開始、10 秒截止，4 個選項。 */
const OPEN = { round: 1, at: 0, end: 10_000, n: 4 };
function deps(over: Partial<ShardDeps> = {}) {
  const store = new Map<string, AnswerRow[]>();
  const clock = { now: 1000 };
  const d: ShardDeps & { store: Map<string, AnswerRow[]>; clock: typeof clock; reports: [number, number][] } = {
    store,
    clock,
    reports: [],
    join: async () => ({ seq: 0, scene: 'quiz', quiz: OPEN }),
    putBatch: async (k, rows) => void store.set(k, rows),
    listBatches: async (prefix) => [...store.entries()].filter(([k]) => k.startsWith(prefix)),
    deleteBatches: async (keys) => { for (const k of keys) store.delete(k); },
    report: (round, n) => void d.reports.push([round, n]),
    now: () => clock.now,
    sleep: async () => {},
    ...over,
  };
  return d;
}

describe('分片的目前狀態', () => {
  it('較舊的廣播晚到時不會蓋掉新狀態', () => {
    const core = new ShardCore(deps());
    expect(core.apply({ seq: 2, scene: 'welcome' })).toBe(true);
    expect(core.apply({ seq: 1, scene: 'standby' })).toBe(false);
    expect(core.apply({ seq: 2, scene: 'standby' })).toBe(false);
  });

  it('冷啟動時一律向主房間取目前狀態', async () => {
    const join = vi.fn(async () => ({ seq: 7, scene: 'blackout' }));
    const core = new ShardCore(deps({ join }));
    expect(await core.current()).toEqual({ seq: 7, scene: 'blackout' });
    await core.current();
    expect(join).toHaveBeenCalledTimes(1);
  });

  it('主房間沒回應時不會一直卡住', async () => {
    vi.useFakeTimers();
    const core = new ShardCore(deps({ join: () => new Promise(() => {}) }));
    const p = core.current();
    vi.advanceTimersByTime(5001);
    await expect(p).rejects.toThrow('房間沒有回應');
    vi.useRealTimers();
  });
});

describe('分片收答案', () => {
  it('寫入成功才回覆；同一題重送也回已收到但只存一筆', async () => {
    const d = deps();
    const core = new ShardCore(d);
    const replies: boolean[] = [];
    await core.submit('p1', 1, 2, 'a', 500, (ok) => replies.push(ok));
    await core.submit('p1', 1, 3, 'b', 500, (ok) => replies.push(ok));
    expect(replies).toEqual([]);
    await core.flush();
    expect(replies).toEqual([true, true]);
    expect([...d.store.values()].flat()).toHaveLength(1);
  });

  it('寫入暫時失敗會重試，成功後回覆', async () => {
    let fails = 1;
    const d = deps();
    const core = new ShardCore({ ...d, putBatch: async (k, r) => { if (fails-- > 0) throw new Error('x'); d.store.set(k, r); } });
    const replies: boolean[] = [];
    await core.submit('p1', 1, 2, 'a', 500, (ok) => replies.push(ok));
    await core.flush();
    expect(replies).toEqual([true]);
  });

  it('一直寫不進去時回覆失敗，之後重送的答案仍會被寫入', async () => {
    let broken = true;
    const d = deps();
    const core = new ShardCore({ ...d, putBatch: async (k, r) => { if (broken) throw new Error('x'); d.store.set(k, r); } });
    const replies: boolean[] = [];
    await core.submit('p1', 1, 2, 'a', 500, (ok) => replies.push(ok));
    await core.flush();
    expect(replies).toEqual([false]);
    broken = false;
    expect(await core.submit('p1', 1, 2, 'a', 500, (ok) => replies.push(ok))).toBe('queued');
    await core.flush();
    expect(replies).toEqual([false, true]);
    expect([...d.store.values()].flat()).toHaveLength(1);
  });

  it('物件重啟後重送同一題不會存第二筆', async () => {
    const d = deps();
    const first = new ShardCore(d);
    await first.submit('p1', 1, 2, 'a', 500, () => {});
    await first.flush();
    const restarted = new ShardCore(d);
    const replies: boolean[] = [];
    expect(await restarted.submit('p1', 1, 2, 'a', 500, (ok) => replies.push(ok))).toBe('duplicate');
    expect(replies).toEqual([true]);
    await restarted.flush();
    expect([...d.store.values()].flat()).toHaveLength(1);
  });
});

describe('分片只收正在作答的那一題（AC-QUZ-04）', () => {
  it('不是現在這一題、選項超出範圍：不收', async () => {
    const core = new ShardCore(deps());
    expect(await core.submit('p1', 2, 0, 'a', 0, () => {})).toBe('closed');
    expect(await core.submit('p1', 1, 4, 'b', 0, () => {})).toBe('closed');
    const idle = new ShardCore(deps({ join: async () => ({ seq: 0, scene: 'standby' }) }));
    expect(await idle.submit('p1', 1, 0, 'c', 0, () => {})).toBe('closed');
  });

  it('截止加 1.5 秒寬限之內還收，之後不收', async () => {
    const d = deps();
    const core = new ShardCore(d);
    d.clock.now = 11_500;
    expect(await core.submit('p1', 1, 0, 'a', 9000, () => {})).toBe('queued');
    d.clock.now = 11_501;
    expect(await core.submit('p2', 1, 0, 'b', 9000, () => {})).toBe('late');
  });

  it('記下收到的時間與手機量到的時間；每寫一批就回報這一題收到幾個', async () => {
    const d = deps();
    const core = new ShardCore(d);
    d.clock.now = 3200;
    await core.submit('p1', 1, 2, 'a', 3000, () => {});
    await core.submit('p2', 1, 1, 'b', undefined, () => {});
    await core.flush();
    expect([...d.store.values()].flat()).toEqual([
      { a: 'p1', q: 1, c: 2, id: 'a', at: 3200, ms: 3000 },
      { a: 'p2', q: 1, c: 1, id: 'b', at: 3200 },
    ]);
    expect(d.reports).toEqual([[1, 2]]);
  });

  it('截止時收這一題的答案：還沒寫進去的也會先寫；更早的題目清掉', async () => {
    let window = OPEN;
    const d = deps({ join: async () => ({ seq: 0, scene: 'quiz', quiz: window }) });
    const core = new ShardCore(d);
    await core.submit('p1', 1, 0, 'a', 100, () => {});
    await core.flush();
    // 下一題
    core.apply({ seq: 5, scene: 'quiz', quiz: (window = { round: 2, at: 20_000, end: 30_000, n: 2 }) });
    d.clock.now = 21_000;
    const replies: boolean[] = [];
    await core.submit('p1', 2, 1, 'b', 900, (ok) => replies.push(ok));
    await core.submit('p2', 2, 0, 'c', 950, (ok) => replies.push(ok));
    const rows = await core.collect(2);
    expect(rows.map((r) => [r.a, r.c])).toEqual([['p1', 1], ['p2', 0]]);
    expect(replies).toEqual([true, true]);
    expect([...d.store.keys()].every((k) => k.startsWith('ans:2:'))).toBe(true);
    // 再收一次（房間重試）一樣的結果
    expect((await core.collect(2)).length).toBe(2);
  });

  it('重啟後再收，答案還在', async () => {
    const d = deps();
    const first = new ShardCore(d);
    await first.submit('p1', 1, 3, 'a', 100, () => {});
    await first.flush();
    expect((await new ShardCore(d).collect(1)).map((r) => r.c)).toEqual([3]);
  });
});

describe('審查後補的情境', () => {
  it('冷啟動時同一人同時送兩個答案：只收第一個，兩個都會收到回覆，已作答人數只算一次', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const d = deps({ join: async () => { await gate; return { seq: 0, scene: 'quiz', quiz: OPEN }; } });
    const core = new ShardCore(d);
    const replies: string[] = [];
    const p1 = core.submit('p1', 1, 1, 'a', 500, (ok) => replies.push(`a:${ok}`));
    const p2 = core.submit('p1', 1, 2, 'b', 500, (ok) => replies.push(`b:${ok}`));
    release();
    expect((await Promise.all([p1, p2])).sort()).toEqual(['duplicate', 'queued']);
    await core.flush();
    expect(replies.sort()).toEqual(['a:true', 'b:true']);
    expect([...d.store.values()].flat()).toHaveLength(1);
    expect(d.reports.at(-1)).toEqual([1, 1]);
  });

  it('第一次讀暫存失敗之後，下一次會重新讀，不會一直壞著', async () => {
    let fail = true;
    const d = deps();
    const core = new ShardCore({ ...d, listBatches: async (prefix) => { if (fail) throw new Error('暫時壞了'); return d.listBatches(prefix); } });
    await expect(core.submit('p1', 1, 1, 'a', 500, () => {})).rejects.toThrow('暫時壞了');
    fail = false;
    expect(await core.submit('p1', 1, 1, 'a', 500, () => {})).toBe('queued');
  });

  it('問答結束後清掉暫存的答案（個資不留副本）', async () => {
    const d = deps();
    const core = new ShardCore(d);
    await core.submit('p1', 1, 1, 'a', 500, () => {});
    await core.flush();
    expect(d.store.size).toBe(1);
    await core.purge();
    expect(d.store.size).toBe(0);
  });
});

describe('重連時還原已選的答案（AC-QUZ-05）', () => {
  it('記得每人每題第一次送出的選項；寫不進去的忘掉（手機會再送）；重啟後從暫存讀回', async () => {
    let broken = false;
    const d = deps();
    const core = new ShardCore({ ...d, putBatch: async (k, r) => { if (broken) throw new Error('x'); d.store.set(k, r); } });
    await core.submit('p1', 1, 2, 'a', 500, () => {});
    await core.submit('p1', 1, 3, 'b', 500, () => {});
    // 還在等寫入：先寫完再回答（審查回歸：沒寫進去就說已收到，手機會不再重送）
    expect(await core.choiceOf('p1', 1)).toBe(2);
    expect([...d.store.values()].flat()).toHaveLength(1);
    expect(await core.choiceOf('p2', 1)).toBeNull();
    expect(await new ShardCore(d).choiceOf('p1', 1)).toBe(2);
    broken = true;
    await core.submit('p2', 1, 1, 'c', 500, () => {});
    // 寫不進去：不說已收到
    expect(await core.choiceOf('p2', 1)).toBeNull();
  });

  it('下一題截止收答案時清掉上一題的；問答結束全部清掉', async () => {
    const d = deps();
    const core = new ShardCore(d);
    await core.submit('p1', 1, 2, 'a', 500, () => {});
    await core.flush();
    d.clock.now = 1000;
    await core.collect(2);
    expect(await core.choiceOf('p1', 1)).toBeNull();
    const again = new ShardCore(d);
    await again.submit('p1', 1, 0, 'b', 500, () => {});
    await again.flush();
    await again.purge();
    expect(await again.choiceOf('p1', 1)).toBeNull();
  });
});

describe('連著、還沒作答的人數（舞台的作答進度）', () => {
  it('作答過的不算；同一個人連了兩條只算一次；還沒寫進去的答案先不算作答，和回報的人數對得起來', async () => {
    const d = deps();
    const core = new ShardCore(d);
    await core.current();
    expect(core.waitingOf(1, ['p1', 'p2', 'p2', 'p3'])).toBe(3);
    await core.submit('p1', 1, 2, 'a', 500, () => {});
    expect([core.waitingOf(1, ['p1', 'p2', 'p3']), await core.storedCount(1)]).toEqual([3, 0]);
    await core.flush();
    expect([core.waitingOf(1, ['p1', 'p2', 'p3']), await core.storedCount(1)]).toEqual([2, 1]);
    // 沒作答就離線的人不在名單裡，自然不算；作答後離線的人算在已作答
    expect(core.waitingOf(1, [])).toBe(0);
    // 上一題作答過，這一題還沒
    expect(core.waitingOf(2, ['p1'])).toBe(1);
  });
  it('物件重啟後從暫存讀回誰作答過；過了截止就不是作答中；還不知道狀態時說不知道', async () => {
    const d = deps();
    const before = new ShardCore(d);
    await before.submit('p1', 1, 2, 'a', 500, () => {});
    await before.flush();
    const core = new ShardCore(d);
    expect(core.openQuiz()).toBeUndefined();
    expect(await core.storedCount(1)).toBe(1);
    expect(core.waitingOf(1, ['p1', 'p2'])).toBe(1);
    await core.current();
    expect(core.openQuiz()).toEqual(OPEN);
    d.clock.now = 10_001;
    expect(core.openQuiz()).toBeNull();
  });
});

describe('團康遊戲：倒數內可以改，以最後一次為準（AC-GAM-03）', () => {
  const game = (over: object = {}, alive: string[] | null = null) => deps({ join: async () => ({ seq: 0, scene: 'party', quiz: { ...OPEN, n: 3, edit: true as const, ...over }, alive }) });
  const send = (core: ShardCore, a: string, c: number, got: [number, boolean][] = []) => core.submit(a, 1, c, `${a}${c}`, undefined, (ok) => got.push([c, ok]));

  it('還沒寫就改：只存最後一次，兩次都等寫好才回', async () => {
    const d = game(); const core = new ShardCore(d); const got: [number, boolean][] = [];
    await send(core, 'p1', 0, got); await send(core, 'p1', 2, got);
    expect(got).toEqual([]);
    await core.flush();
    expect(got).toEqual([[0, true], [2, true]]);
    expect((await core.collect(1)).map((r) => [r.a, r.c])).toEqual([['p1', 2]]);
    expect(d.reports).toEqual([[1, 1]]);
  });

  it('寫好之後再改、又改回原本的：以最後一次為準，人數不重複算', async () => {
    const d = game(); const core = new ShardCore(d);
    for (const c of [0, 1, 0]) { d.clock.now += 100; await send(core, 'p1', c); await core.flush(); }
    expect((await core.collect(1)).map((r) => r.c)).toEqual([0]);
    expect(d.reports.at(-1)).toEqual([1, 1]);
    // 重新啟動後讀回來也是最後一次
    const again = new ShardCore(d);
    expect(await again.choiceOf('p1', 1)).toBe(0);
    expect((await again.collect(1)).map((r) => r.c)).toEqual([0]);
  });

  it('改成別的還沒寫好、又改回已經存的那一個：不能先回已收到，最後存的也要是它', async () => {
    const d = game(); const core = new ShardCore(d); const got: [number, boolean][] = [];
    await send(core, 'p1', 0); await core.flush();
    d.clock.now += 100; await send(core, 'p1', 1, got);
    d.clock.now += 100; await send(core, 'p1', 0, got);
    expect(got).toEqual([]);
    await core.flush();
    expect((await core.collect(1)).map((r) => r.c)).toEqual([0]);
  });

  it('正在寫的時候又改：後面那一次另外存，收的時候算後面的', async () => {
    let release = () => {}; let first = true;
    const d = game(); const put = d.putBatch;
    d.putBatch = async (k, rows) => { const copy = structuredClone(rows); if (first) { first = false; await new Promise<void>((r) => { release = r; }); } await put(k, copy); };
    const core = new ShardCore(d);
    await send(core, 'p1', 0);
    const p = core.flush(); await vi.waitFor(() => expect(first).toBe(false));
    d.clock.now += 100; await send(core, 'p1', 1);
    d.clock.now += 100; await send(core, 'p1', 0);
    release(); await p; await core.flush();
    expect((await core.collect(1)).map((r) => r.c)).toEqual([0]);
  });

  it('改的那一次寫不進去：回沒收到，原本存好的還算數', async () => {
    const d = game(); const core = new ShardCore(d); const got: [number, boolean][] = [];
    await send(core, 'p1', 0); await core.flush();
    d.putBatch = async () => { throw new Error('壞了'); };
    await send(core, 'p1', 1, got); await core.flush().catch(() => undefined);
    expect(got).toEqual([[1, false]]);
    expect(await core.choiceOf('p1', 1)).toBe(0);
    await send(core, 'p1', 0, got);
    expect(got.at(-1)).toEqual([0, true]);
  });

  it('截止之後：再送同一個回已收到，換一個就是太晚', async () => {
    const d = game(); const core = new ShardCore(d); const got: [number, boolean][] = [];
    await send(core, 'p1', 0); await core.flush();
    d.clock.now = 60_000;
    expect(await send(core, 'p1', 0, got)).toBe('duplicate');
    expect(got).toEqual([[0, true]]);
    expect(await send(core, 'p1', 1)).toBe('late');
    core.apply({ seq: 1, scene: 'party', quiz: null });
    expect(await send(core, 'p1', 1)).toBe('closed');
    expect((await core.collect(1)).map((r) => r.c)).toEqual([0]);
  });

  it('第二輪起：淘汰的人送來的不收，等待人數也不算他', async () => {
    const core = new ShardCore(game({}, ['p1', 'p2']));
    expect(await send(core, 'p3', 0)).toBe('closed');
    expect(await send(core, 'p1', 0)).toBe('queued');
    await core.flush();
    expect(core.waitingOf(1, ['p1', 'p2', 'p3'])).toBe(1);
    expect([core.isIn('p1'), core.isIn('p3')]).toEqual([true, false]);
  });

  it('提前截止的通知晚到：太晚才改的那一次不算，前面有效的還在（寫好了、還沒寫都一樣）', async () => {
    for (const flushed of [true, false]) {
      const d = game(); const core = new ShardCore(d);
      await send(core, 'p1', 0); if (flushed) await core.flush();
      const early = d.clock.now + 10;
      d.clock.now = early + 1_600; await send(core, 'p1', 1);
      expect((await core.collect(1, early)).map((r) => r.c)).toEqual([0]);
      expect(await core.choiceOf('p1', 1)).toBe(0);
    }
  });

  it('還沒開始就送來的不收', async () => {
    const d = game({ at: 5_000 }); d.clock.now = 4_000;
    expect(await send(new ShardCore(d), 'p1', 0)).toBe('closed');
  });

  it('上一場的清理晚到：不能把下一場已經收下的答案一起清掉', async () => {
    const d = game({ round: 2 }); const core = new ShardCore(d);
    await core.submit('p1', 2, 1, 'a', undefined, () => {}); await core.flush();
    await core.purge(1);
    expect((await core.collect(2)).map((r) => r.c)).toEqual([1]);
    await core.purge(2);
    expect(d.store.size).toBe(0);
  });

  it('超出這一輪選項數的不收', async () => {
    expect(await send(new ShardCore(game()), 'p1', 3)).toBe('closed');
  });
});

describe('手機抖抖樂：收次數（AC-GAM-05）', () => {
  const game = (over: object = {}) => deps({ join: async () => ({ seq: 0, scene: 'party', quiz: { round: 4, at: 0, end: 10_000, n: 0, shake: true as const, ...over }, alive: null }) });
  it('送的是總數：不會變少、不會超過這段時間搖得出來的；截止收得到，重新連上問得到', async () => {
    const d = game(); const core = new ShardCore(d);
    d.clock.now = 2_000;
    expect(await core.shake('p1', 4, 9)).toBe(true);
    expect(await core.shake('p1', 4, 5)).toBe(true);
    expect(await core.shake('p2', 4, 99_999)).toBe(true);
    expect(core.shakes(4)).toEqual([['p1', 9], ['p2', 24]]);
    expect(core.waitingOf(4, ['p1', 'p2', 'p3'])).toBe(1);
    expect(await core.choiceOf('p1', 4)).toBe(9);
    expect((await core.collect(4, 10_000)).map((r) => [r.a, r.c])).toEqual([['p1', 9], ['p2', 24]]);
    await core.purge(3); expect(core.shakes(4)).toHaveLength(2);
    await core.purge(4); expect(core.shakes(4)).toEqual([]);
  });
  it('還沒開始、別場、時間到很久了都不收；一般的答案也不收', async () => {
    const d = game({ at: 5_000 }); const core = new ShardCore(d);
    d.clock.now = 1_000; expect(await core.shake('p1', 4, 1)).toBe(false);
    d.clock.now = 6_000; expect(await core.shake('p1', 3, 1)).toBe(false);
    expect(await core.submit('p1', 4, 0, 'x', undefined, () => {})).toBe('closed');
    d.clock.now = 60_000; expect(await core.shake('p1', 4, 1)).toBe(false);
  });
});

describe('前奏搶答：收搶答（AC-GAM-08）', () => {
  it('同一個人只算第一次；別首、還沒開始、太晚的不收；再送一次回同一個時間', async () => {
    const d = deps({ join: async () => ({ seq: 0, scene: 'party', quiz: { round: 4, at: 1_000, end: 31_000, n: 0, buzz: true as const }, alive: null }) }); const core = new ShardCore(d);
    d.clock.now = 500; expect(await core.buzz('p1', 4, 0)).toBeNull();
    d.clock.now = 2_000; expect(await core.buzz('p1', 4, 700)).toEqual(['p1', 700]);
    d.clock.now = 3_000; expect(await core.buzz('p1', 4, 1)).toEqual(['p1', 700]);
    expect(await core.buzz('p2', 4, 1)).toEqual(['p2', 1200]);
    expect(await core.buzz('p2', 3, 1)).toBeNull();
    d.clock.now = 90_000; expect(await core.buzz('p3', 4, 1)).toBeNull();
  });
});
