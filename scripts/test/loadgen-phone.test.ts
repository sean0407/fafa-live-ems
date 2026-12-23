import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectRoom } from '../../packages/protocol/src/client.js';
// @ts-expect-error 純 JS 模組
import { dropStats, HEARTBEAT_MS, reconnect, retryDelayMs, SILENCE_LIMIT_MS } from '../../tools/loadgen/phone-link.mjs';
// @ts-expect-error 純 JS 模組
import { summary } from '../../tools/loadgen/stats.mjs';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** 假的連線：開啟、收訊息、斷線都由測試控制。 */
class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 1;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor() { FakeSocket.all.push(this); }
  send(m: string) { this.sent.push(m); }
  close() { this.readyState = 3; }
}

describe('模擬手機的重連和真手機一樣', () => {
  it('等待時間：和 connectRoom 實際排的一樣（連續失敗 7 次）', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.3);
    vi.stubGlobal('document', { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' });
    vi.stubGlobal('WebSocket', FakeSocket);
    FakeSocket.all = [];
    const client = connectRoom({ url: 'ws://x', getToken: async () => 'a.b', onMessage() {}, onStatus() {} });
    await vi.advanceTimersByTimeAsync(0);
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      const n = FakeSocket.all.length;
      const t0 = Date.now();
      FakeSocket.all.at(-1)!.onclose!();
      while (FakeSocket.all.length === n) await vi.advanceTimersByTimeAsync(1);
      waits.push(Date.now() - t0);
    }
    client.close();
    const mine = waits.map((_, i) => retryDelayMs(i, () => 0.3));
    waits.forEach((w, i) => expect(Math.abs(w - mine[i]!), `第 ${i + 1} 次`).toBeLessThanOrEqual(1));
  });

  it('每 20 秒送 ping、45 秒沒收到東西就當作斷線：和 connectRoom 一樣', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('document', { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' });
    vi.stubGlobal('WebSocket', FakeSocket);
    FakeSocket.all = [];
    const status: string[] = [];
    const client = connectRoom({ url: 'ws://x', getToken: async () => 'a.b', onMessage() {}, onStatus: (s) => status.push(s) });
    await vi.advanceTimersByTimeAsync(0);
    const ws = FakeSocket.all[0]!;
    ws.onopen!();
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS - 1);
    expect(ws.sent).not.toContain('ping');
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.sent).toContain('ping');
    // 到期後的第一次心跳才會發現
    const found = Math.ceil((SILENCE_LIMIT_MS + 1) / HEARTBEAT_MS) * HEARTBEAT_MS;
    await vi.advanceTimersByTimeAsync(found - HEARTBEAT_MS - 1);
    expect(status).not.toContain('reconnecting');
    await vi.advanceTimersByTimeAsync(1);
    expect(status).toContain('reconnecting');
    client.close();
  });
});

describe('自動重連', () => {
  const setup = (over: Record<string, unknown> = {}) => {
    const log: string[] = [];
    const phone = { s: 'old' };
    let n = 0;
    const deps = {
      renew: async () => { log.push('renew'); return `s${++n}`; },
      connect: async (p: { s: string }) => { log.push(`connect ${p.s}`); return { ok: true }; },
      active: () => true, sleep: async () => { log.push('sleep'); }, random: () => 0.5, ...over,
    };
    return { log, phone, deps };
  };

  it('先等、換新憑證，再用新憑證連線', async () => {
    const { log, phone, deps } = setup();
    expect(await reconnect(phone, deps)).toEqual({ ok: true, attempts: 1 });
    expect(log).toEqual(['sleep', 'renew', 'connect s1']);
  });

  it('換憑證被擋（429）或連不上就再試，每次等更久', async () => {
    const waits: number[] = [];
    let renews = 0;
    let connects = 0;
    const { phone, deps } = setup({
      sleep: async (ms: number) => { waits.push(ms); },
      renew: async () => { if (++renews === 1) throw new Error('session 429'); return 's'; },
      connect: async () => (++connects === 1 ? { ok: false, why: 'close 1006' } : { ok: true }),
    });
    expect(await reconnect(phone, deps)).toEqual({ ok: true, attempts: 3 });
    expect(waits).toEqual([1000, 2000, 4000]);
  });

  it('個人碼失效、別支手機已開啟：不再試', async () => {
    const a = setup({ renew: async () => { throw Object.assign(new Error('session 404'), { fatal: true }); } });
    expect(await reconnect(a.phone, a.deps)).toEqual({ ok: false, attempts: 1, why: 'session 404' });
    const b = setup({ connect: async () => ({ ok: false, why: 'error elsewhere', fatal: true }) });
    expect(await reconnect(b.phone, b.deps)).toEqual({ ok: false, attempts: 1, why: 'error elsewhere' });
  });

  it('等待中或換憑證時測試段落結束（重連風暴接手）：停手，不換掉手機的憑證、不連線', async () => {
    const a = setup({ active: () => false });
    expect(await reconnect(a.phone, a.deps)).toEqual({ ok: false, attempts: 0, why: 'stopped' });
    expect(a.log).toEqual(['sleep']);
    let on = true;
    const b = setup({ active: () => on, renew: async () => { on = false; return 'new'; } });
    expect(await reconnect(b.phone, b.deps)).toEqual({ ok: false, attempts: 1, why: 'stopped' });
    expect(b.phone.s).toBe('old');
    expect(b.log).toEqual(['sleep']);
  });
});

describe('斷線紀錄', () => {
  const d = (sec: number, over: Record<string, unknown> = {}) => ({ at: `t${sec}`, sec, phone: sec, shard: 0, section: 'quiz', question: 1, code: 1006, backMs: 1500, ...over });

  it('相隔不到 5 秒的併成一批，並數出分散在幾個分片', () => {
    const s = dropStats([d(100), d(12, { shard: 1 }), d(10), d(14, { shard: 2 })], summary);
    expect(s.bursts).toEqual([
      { at: 't10', fromSec: 10, toSec: 14, count: 3, shards: 3 },
      { at: 't100', fromSec: 100, toSec: 100, count: 1, shards: 1 },
    ]);
  });

  it('同一支斷兩次算兩次斷線、一支手機；沒連回來的另外數', () => {
    const s = dropStats([d(1, { phone: 7 }), d(30, { phone: 7, question: 2 }), d(60, { phone: 8, backMs: null, section: 'broadcast', question: null, code: 1001 })], summary);
    expect(s).toMatchObject({ count: 3, phones: 2, back: 2, notBack: 1, byCode: { 1006: 2, 1001: 1 }, bySection: { quiz: 2, broadcast: 1 }, byQuestion: { 1: 1, 2: 1 } });
    expect(s.backMs.n).toBe(2);
    expect(s.list.map((x: { sec: number }) => x.sec)).toEqual([1, 30, 60]);
  });

  it('沒有斷線', () => {
    expect(dropStats([], summary)).toMatchObject({ count: 0, phones: 0, back: 0, notBack: 0, bursts: [], list: [] });
  });
});
