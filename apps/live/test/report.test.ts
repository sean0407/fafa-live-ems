import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { describe as pick, Reporter, type Problem } from '../src/report';

const stackAt = (e: Error, line: string) => Object.assign(e, { stack: `${e.name}: ${e.message}\n    at x (${line})` });
const mine = 'https://x.test/live/assets/index-DkPq81xZ.js:12:345';

describe('挑出可以送的部分', () => {
  it('只留種類與自己程式的位置，訊息裡的姓名不會送', () => {
    const p = pick(stackAt(new TypeError('王小明 is not a function'), mine));
    expect(p).toEqual({ name: 'TypeError', place: 'index-DkPq81xZ.js:12:345' });
    expect(pick(null, 'https://x.test/live/assets/a.js', 3, 4)).toEqual({ name: 'Error', place: 'a.js:3:4' });
    expect(pick(stackAt(Object.assign(new Error('x'), { name: '王小明' }), mine))!.name).toBe('Error');
  });
  it('外掛的、沒有網路、畫面上已經說明過的都不送', () => {
    expect(pick(stackAt(new TypeError('x'), 'chrome-extension://abc/content.js:1:2'))).toBeNull();
    expect(pick(stackAt(new TypeError('Failed to fetch'), mine))).toBeNull();
    expect(pick(stackAt(Object.assign(new Error('連不上'), { code: 'network' }), mine))).toBeNull();
    expect(pick(stackAt(Object.assign(new Error('不是主控'), { status: 409 }), mine))).toBeNull();
    expect(pick(stackAt(Object.assign(new Error('要登入'), { fatal: true }), mine))).toBeNull();
    // 缺檔案（新版部署後舊頁面）不是沒有網路，要送
    expect(pick(stackAt(new TypeError('Failed to fetch dynamically imported module: x'), mine))).not.toBeNull();
    expect(pick('字串')).toBeNull();
  });
});

describe('分批送', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const a = { name: 'TypeError', place: 'a.js:1:1' };

  it('還不知道怎麼送時先留著；一直重複的合成一筆，一分鐘最多送一次', async () => {
    const r = new Reporter(); const sent: Problem[][] = [];
    r.add(a);
    await vi.advanceTimersByTimeAsync(10_000);
    r.via(async (e) => { sent.push(e); return true; });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sent).toEqual([[{ ...a, n: 1 }]]);
    for (let i = 0; i < 500; i += 1) r.add(a);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent[1]).toEqual([{ ...a, n: 500 }]);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(sent).toHaveLength(2);
  });

  it('送不出去的留著再送，次數不會少；種類太多時有上限；憑證無效就不再送', async () => {
    const r = new Reporter(); const sent: Problem[][] = []; let down = true;
    r.via(async (e) => { if (down) throw new Error('斷線'); sent.push(e); return false; });
    r.add(a); r.add(a);
    await vi.advanceTimersByTimeAsync(2_000);
    r.add(a);
    down = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toEqual([[{ ...a, n: 3 }]]);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(sent).toHaveLength(1);
    for (let i = 0; i < 100; i += 1) r.add({ name: 'Error', place: `a.js:${i}:1` });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent[1]).toHaveLength(20);
  });
});
