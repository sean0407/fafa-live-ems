import { afterEach, describe, expect, it, vi } from 'vitest';
import { byOrder } from '@fafa/ui/reorder';

const calls: { path: string; method: string; body: unknown }[] = [];
let answer: (path: string, method: string, body: unknown) => unknown = () => ({});
vi.mock('../src/token', () => ({ hostPost: async (path: string, body: unknown, method = 'POST') => { calls.push({ path, method, body }); return answer(path, method, body); } }));
const { clashes, dropOrder, forceOrder, noteOrder, ordersLeft, sendOrders } = await import('../src/orders');
const fail = (status: number | undefined, code: string) => Object.assign(new Error(code), { status, code });
afterEach(() => { calls.length = 0; });
const rows = (...ids: string[]) => ids.map((id) => ({ id }));
const puts = () => calls.filter((c) => c.method === 'PUT');

describe('離線時換的順序，回線後補傳（AC-CON-18）', () => {
  it('照記下來的排；後來新增的接在後面，刪掉的不會回來', () => {
    expect(byOrder(rows('a', 'b', 'c', 'd'), ['c', 'x', 'a']).map((x) => x.id)).toEqual(['c', 'a', 'b', 'd']);
    expect(byOrder(rows('a', 'b'), undefined).map((x) => x.id)).toEqual(['a', 'b']);
  });
  const o = (ids: string[], was: string[] = [...ids].sort()) => ({ ids, was });
  it('先讀現在的清單再送；已經一樣就不送', async () => {
    answer = (path) => (path.endsWith('/intros') ? { intros: rows('a', 'b', 'new') } : { prizes: rows('p2', 'p1') });
    expect(await sendOrders('e', { intros: o(['b', 'a']), prizes: o(['p2', 'p1']) })).toBeUndefined();
    expect(puts()).toEqual([{ path: '/events/e/intros/order', method: 'PUT', body: { ids: ['b', 'a', 'new'], was: ['a', 'b', 'new'] } }]);
  });
  it('別人也換過順序：不蓋掉，等人選；選了用這台的才送。只是新增、刪掉不算換過', async () => {
    answer = () => ({ intros: rows('a', 'c', 'b') });
    const left = await sendOrders('e', { intros: o(['b', 'a', 'c']) });
    expect(left).toEqual({ intros: { ids: ['b', 'a', 'c'], was: ['a', 'b', 'c'], now: ['a', 'c', 'b'] } });
    expect(clashes(left)).toEqual(['intros']);
    expect(await sendOrders('e', left!)).toEqual(left);
    expect(puts()).toEqual([]);
    expect(await sendOrders('e', forceOrder(left, 'intros')!)).toBeUndefined();
    expect(puts()[0]!.body).toEqual({ ids: ['b', 'a', 'c'], was: ['a', 'c', 'b'] });
    // 選過一次之後沒送成，後台又換了：再問一次，不能直接蓋掉
    answer = () => ({ intros: rows('c', 'a', 'b') });
    expect(await sendOrders('e', forceOrder(left, 'intros')!)).toEqual({ intros: { ids: ['b', 'a', 'c'], was: ['a', 'c', 'b'], now: ['c', 'a', 'b'] } });
    expect(dropOrder(left, 'intros')).toBeUndefined();
    calls.length = 0;
    answer = () => ({ intros: rows('b', 'x', 'c') });
    expect(await sendOrders('e', { intros: o(['c', 'a', 'b']) })).toBeUndefined();
    expect(puts()[0]!.body).toEqual({ ids: ['c', 'b', 'x'], was: ['b', 'x', 'c'] });
  });
  it('讀完到寫入之間別人換過（409），再加上新增的項目：重試時要問人，不能默默蓋掉', async () => {
    let now = rows('a', 'b', 'c', 'd');
    answer = (_path, method) => { if (method === 'PUT') { now = rows('d', 'a', 'b', 'c'); throw fail(409, 'sort_changed'); } return { intros: now }; };
    const left = await sendOrders('e', { intros: o(['b', 'a', 'c']) });
    expect(clashes(left)).toEqual([]);
    calls.length = 0;
    expect(clashes(await sendOrders('e', left!))).toEqual(['intros']);
    expect(puts()).toEqual([]);
  });
  it('讀和寫之間清單剛好變了（404）、題庫正在用、連不上：留著再送；活動結束、題庫刪掉了：不再送', async () => {
    answer = (_p, method) => { if (method === 'PUT') throw fail(404, 'prize_not_found'); return { prizes: rows('a', 'b') }; };
    expect(await sendOrders('e', { prizes: o(['b', 'a']) })).toEqual({ prizes: o(['b', 'a']) });
    calls.length = 0;
    const bank = (id: string) => ({ id, name: id, version: 3, questions: rows('q1', 'q2') });
    const all = { quizzes: [bank('busy'), bank('ok'), bank('over')] };
    answer = (path, method) => { if (method === 'GET') return all; if (path.includes('busy')) throw fail(409, 'quiz_in_use'); if (path.includes('over')) throw fail(409, 'event_closed'); return all; };
    const v = o(['q2', 'q1']);
    expect(await sendOrders('e', { quizzes: { busy: v, ok: v, over: v, gone: v } })).toEqual({ quizzes: { busy: v } });
    expect(puts().find((c) => c.path.includes('/ok/'))!.body).toEqual({ version: 3, questions: rows('q2', 'q1') });
    answer = () => { throw fail(undefined, 'network'); };
    expect(await sendOrders('e', { intros: o(['b', 'a']), quizzes: { ok: v } })).toEqual({ intros: o(['b', 'a']), quizzes: { ok: v } });
  });
  it('連換好幾次：記得的是第一次換之前的順序；送的期間又換了，新的那一次留著', () => {
    const once = noteOrder(undefined, 'intros', ['b', 'a'], ['a', 'b']);
    expect(noteOrder(once, 'intros', ['a', 'b'], ['b', 'a'])).toEqual({ intros: { ids: ['a', 'b'], was: ['a', 'b'] } });
    const p = o(['p']);
    expect(ordersLeft({ intros: o(['b', 'a']), prizes: p }, { intros: o(['a', 'b']), prizes: p }, undefined)).toEqual({ intros: o(['b', 'a']) });
    expect(ordersLeft(once, once!, undefined)).toBeUndefined();
    const two = { quizzes: { x: o(['1']), y: o(['2']) } };
    expect(ordersLeft(two, two, { quizzes: { y: { ...o(['2']), now: ['2'] } } })).toEqual({ quizzes: { y: { ...o(['2']), now: ['2'] } } });
  });
});
