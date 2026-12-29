import { afterEach, describe, expect, it, vi } from 'vitest';
import { byOrder } from '@fafa/ui/reorder';

const calls: { path: string; method: string; body: unknown }[] = [];
let answer: (path: string, method: string, body: unknown) => unknown = () => ({});
vi.mock('../src/token', () => ({ hostPost: async (path: string, body: unknown, method = 'POST') => { calls.push({ path, method, body }); return answer(path, method, body); } }));
const { ordersLeft, sendOrders } = await import('../src/orders');
const fail = (status: number | undefined, code: string) => Object.assign(new Error(code), { status, code });
afterEach(() => { calls.length = 0; });
const rows = (...ids: string[]) => ids.map((id) => ({ id }));
const puts = () => calls.filter((c) => c.method === 'PUT');

describe('離線時換的順序，回線後補傳（AC-CON-18）', () => {
  it('照記下來的排；後來新增的接在後面，刪掉的不會回來', () => {
    expect(byOrder(rows('a', 'b', 'c', 'd'), ['c', 'x', 'a']).map((x) => x.id)).toEqual(['c', 'a', 'b', 'd']);
    expect(byOrder(rows('a', 'b'), undefined).map((x) => x.id)).toEqual(['a', 'b']);
  });
  it('先讀現在的清單再送；已經一樣就不送', async () => {
    answer = (path) => (path.endsWith('/intros') ? { intros: rows('a', 'b', 'new') } : { prizes: rows('p2', 'p1') });
    expect(await sendOrders('e', { intros: ['b', 'a'], prizes: ['p2', 'p1'] })).toBeNull();
    expect(puts()).toEqual([{ path: '/events/e/intros/order', method: 'PUT', body: { ids: ['b', 'a', 'new'] } }]);
  });
  it('題庫正在用、連不上：留著下次再送；活動結束、題庫刪掉了：不再送', async () => {
    const bank = (id: string) => ({ id, name: id, version: 3, questions: rows('q1', 'q2') });
    answer = (path, method) => { if (method === 'GET') return { quizzes: [bank('busy'), bank('ok'), bank('over')] }; if (path.includes('busy')) throw fail(409, 'quiz_in_use'); if (path.includes('over')) throw fail(409, 'event_closed'); return { quizzes: [bank('over')] }; };
    const ids = ['q2', 'q1'];
    expect(await sendOrders('e', { quizzes: { busy: ids, ok: ids, over: ids, gone: ids } })).toEqual({ quizzes: { busy: ids } });
    expect(puts().find((c) => c.path.includes('/ok/'))!.body).toEqual({ version: 3, questions: rows('q2', 'q1') });
    answer = () => { throw fail(undefined, 'network'); };
    expect(await sendOrders('e', { intros: ['a'], quizzes: { ok: ids } })).toEqual({ intros: ['a'], quizzes: { ok: ids } });
  });
  it('送的期間又換了一次：新的那一次留著', () => {
    expect(ordersLeft({ intros: ['b', 'a'], prizes: ['p'] }, { intros: ['a', 'b'], prizes: ['p'] }, null)).toEqual({ intros: ['b', 'a'] });
    expect(ordersLeft({ intros: ['a'] }, { intros: ['a'] }, null)).toBeUndefined();
    expect(ordersLeft({ quizzes: { x: ['1'], y: ['2'] } }, { quizzes: { x: ['1'], y: ['2'] } }, { quizzes: { y: ['2'] } })).toEqual({ quizzes: { y: ['2'] } });
  });
});
