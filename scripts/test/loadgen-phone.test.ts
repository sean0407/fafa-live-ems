import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectRoom } from '../../packages/protocol/src/client.js';
// @ts-expect-error 純 JS 模組
import { accept, dropStats, keepAlive, reconnect, retryDelayMs, reusable } from '../../tools/loadgen/phone-link.mjs';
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
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  constructor() { FakeSocket.all.push(this); }
  send(m: string) { this.sent.push(m); }
  close() { this.readyState = 3; }
}

/** 真手機的背景換新用密碼學亂數錯開：固定成 x，才能和工具比對。 */
const fixedCrypto = (x: number) => vi.spyOn(crypto, 'getRandomValues').mockImplementation((a) => { if (a instanceof Uint32Array) a.fill(Math.floor(x * 2 ** 32)); return a; });

/** 帶到期時間的假憑證（內容之外都不重要）。 */
const token = (name: string, expMs: number) => `${Buffer.from(JSON.stringify({ x: expMs / 1000, n: name })).toString('base64url')}.sig`;

/** 開一條真手機的連線（connectRoom），回傳第一個假連線。 */
async function realPhone(getToken: () => Promise<string>, onStatus: (s: string) => void = () => {}) {
  vi.stubGlobal('document', { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' });
  vi.stubGlobal('WebSocket', FakeSocket);
  FakeSocket.all = [];
  const client = connectRoom({ url: 'ws://x', getToken, onMessage() {}, onStatus, reuseToken: true });
  await vi.advanceTimersByTimeAsync(0);
  return { client, ws: FakeSocket.all[0]! };
}

describe('模擬手機的連線和真手機一樣', () => {
  it('重連等待時間：和 connectRoom 實際排的一樣（連續失敗 7 次）', async () => {
    vi.useFakeTimers();
    const seq = [0.1, 0.9, 0.35, 0.6, 0.8, 0.2, 0.55]; // 每次不同，順序用錯會被抓到
    const cycle = () => { let i = 0; return () => seq[i++ % seq.length]!; };
    vi.spyOn(Math, 'random').mockImplementation(cycle());
    const { client } = await realPhone(async () => 'a.b');
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      const n = FakeSocket.all.length;
      const t0 = Date.now();
      FakeSocket.all.at(-1)!.onclose!({ code: 1006, reason: '' });
      while (FakeSocket.all.length === n) await vi.advanceTimersByTimeAsync(1);
      waits.push(Date.now() - t0);
    }
    client.close();
    const random = cycle();
    const mine = waits.map((_, i) => retryDelayMs(i, random));
    waits.forEach((w, i) => expect(Math.abs(w - mine[i]!), `第 ${i + 1} 次`).toBeLessThanOrEqual(1));
  });

  it('送 ping、換新憑證（含換不到再試）、判定沒回應的時間點，都和 connectRoom 一樣', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    fixedCrypto(0.5);
    const t0 = Date.now();
    // 第一張憑證 100 秒到期；第一次換新失敗、第二次成功
    const supply = () => { let n = 0; return async () => { n += 1; if (n === 2) throw new Error('session 429'); return token(`t${n}`, n === 1 ? t0 + 100_000 : t0 + 700_000); }; };
    const seenAt = (log: [number, string][]) => (m: string) => { log.push([Date.now() - t0, m === 'ping' ? 'ping' : (JSON.parse(m) as { tk: string }).tk]); };

    const realLog: [number, string][] = [];
    let realLost = 0;
    const { client, ws } = await realPhone(supply(), (s) => { if (s === 'reconnecting') realLost ||= Date.now() - t0; });
    ws.send = seenAt(realLog);
    ws.onopen!();
    ws.onmessage!({ data: JSON.stringify({ t: 'welcome', now: Date.now(), seq: 1, scene: 'standby' }) });

    const myLog: [number, string][] = [];
    let myLost = 0;
    let lastSeen = Date.now();
    const renew = supply();
    const first = await renew();
    const stop = keepAlive({ socket: { send: seenAt(myLog) }, token: first, silentMs: () => Date.now() - lastSeen, onSilent: () => { myLost = Date.now() - t0; }, renew: async () => ({ token: await renew() }), onRenewed() {} });

    // 前 95 秒都有收到東西，之後斷訊
    for (let s = 0; s < 95; s++) { await vi.advanceTimersByTimeAsync(1000); ws.onmessage!({ data: 'pong' }); lastSeen = Date.now(); }
    await vi.advanceTimersByTimeAsync(90_000);
    client.close();
    stop();
    expect(realLog.shift()![1]).toBe(first); // 真手機一連上先送的 hello，工具在別處送
    expect(myLog).toEqual(realLog);
    expect(myLog.filter(([, m]) => m !== 'ping')).toHaveLength(1); // 真的換了一次新憑證
    expect(myLost).toBe(realLost);
    expect(myLost).toBeGreaterThan(0);
  });

  it('沿用憑證連回來：和 connectRoom 在同一刻去換新、同一刻再試', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    fixedCrypto(0.5);
    const t0 = Date.now();
    const asked: Record<'real' | 'mine', number[]> = { real: [], mine: [] };
    const supply = (who: 'real' | 'mine', okFrom: number) => { let n = 0; return async () => { asked[who].push(Date.now()); if (++n < okFrom) throw new Error('session 429'); return token(`${who}${n}`, t0 + 600_000); }; };
    let first = true;
    const later = supply('real', 3);
    vi.stubGlobal('document', { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' });
    vi.stubGlobal('WebSocket', FakeSocket);
    FakeSocket.all = [];
    const client = connectRoom({ url: 'ws://x', getToken: async () => { if (first) { first = false; return token('0', t0 + 600_000); } return later(); }, onMessage() {}, onStatus() {}, reuseToken: true });
    await vi.advanceTimersByTimeAsync(0);
    const hi = () => ({ data: JSON.stringify({ t: 'welcome', now: Date.now(), seq: 1, scene: 'standby' }) });
    FakeSocket.all[0]!.onopen!();
    FakeSocket.all[0]!.onmessage!(hi());
    FakeSocket.all[0]!.onclose!({ code: 1006, reason: '' });
    await vi.advanceTimersByTimeAsync(3000);
    FakeSocket.all[1]!.onopen!();
    FakeSocket.all[1]!.onmessage!(hi());
    const renew = supply('mine', 3);
    const stop = keepAlive({ socket: { send() {} }, token: token('0', t0 + 600_000), silentMs: () => 0, onSilent() {}, renew: async () => ({ token: await renew() }), onRenewed() {}, catchUp: true });
    for (let s = 0; s < 60; s++) { await vi.advanceTimersByTimeAsync(1000); FakeSocket.all[1]!.onmessage!({ data: 'pong' }); }
    client.close();
    stop();
    expect(asked.real).toHaveLength(3);
    expect(asked.mine).toEqual(asked.real);
  });

  it('剩多少效期才沿用：邊界和 connectRoom 一樣', async () => {
    for (const leftMs of [28_000, 29_000, 32_000, 33_000]) { // 斷線到重連約 1 秒（隨機固定 0.5）
      vi.useFakeTimers();
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const t0 = Math.ceil(Date.now() / 1000) * 1000;
      vi.setSystemTime(t0);
      let asked = 0;
      vi.stubGlobal('document', { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' });
      vi.stubGlobal('WebSocket', FakeSocket);
      FakeSocket.all = [];
      const tk = token('x', t0 + leftMs);
      const client = connectRoom({ url: 'ws://x', getToken: async () => { asked += 1; return tk; }, onMessage() {}, onStatus() {}, reuseToken: true });
      await vi.advanceTimersByTimeAsync(0);
      FakeSocket.all[0]!.onopen!();
      FakeSocket.all[0]!.onmessage!({ data: JSON.stringify({ t: 'welcome', now: t0, seq: 1, scene: 'standby' }) });
      const accepted = accept(tk, t0);
      FakeSocket.all[0]!.onclose!({ code: 1006, reason: '' });
      let mine: boolean | null = null;
      while (FakeSocket.all.length === 1) { mine = reusable(accepted); await vi.advanceTimersByTimeAsync(1); }
      expect(asked === 1, `剩 ${leftMs}`).toBe(mine);
      expect(mine).toBe(leftMs > 31_000);
      client.close();
      vi.useRealTimers();
    }
  });

  it('個人碼失效：停下來並通知，不再送任何東西', async () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const fatals: string[] = [];
    keepAlive({ socket: { send: (m: string) => sent.push(m) }, token: token('a', Date.now() + 600_000), catchUp: true, silentMs: () => 0, onSilent() {}, onRenewed() {}, renew: async () => { throw Object.assign(new Error('session 404'), { fatal: true }); }, onFatal: (e: Error) => fatals.push(e.message) });
    await vi.advanceTimersByTimeAsync(100_000);
    expect(fatals).toEqual(['session 404']);
    expect(sent).toEqual([]);
  });

  it('停止之後不再送 ping、不再換憑證；正在換的那一張也不用', async () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const used: unknown[] = [];
    let give: (s: { token: string }) => void = () => {};
    const stop = keepAlive({ socket: { send: (m: string) => sent.push(m) }, token: token('a', Date.now() + 65_000), silentMs: () => 0, onSilent() {}, renew: () => new Promise((r) => { give = r; }), onRenewed: (s: unknown) => used.push(s) });
    await vi.advanceTimersByTimeAsync(6000); // 開始換
    stop();
    give({ token: token('b', Date.now() + 600_000) });
    await vi.advanceTimersByTimeAsync(700_000);
    expect(sent).toEqual([]);
    expect(used).toEqual([]);
  });
});

describe('自動重連', () => {
  const setup = (over: Record<string, unknown> = {}) => {
    const log: string[] = [];
    const phone: { s: string; accepted?: unknown } = { s: 'old' };
    let n = 0;
    const deps = {
      renew: async () => { log.push('renew'); return `s${++n}`; },
      connect: async (p: { s: string }, reused: boolean) => { log.push(`connect ${p.s}${reused ? ' 沿用' : ''}`); return { ok: true }; },
      active: () => true, sleep: async () => { log.push('sleep'); }, random: () => 0.5, ...over,
    };
    return { log, phone, deps };
  };

  it('手上的憑證還有效：不換新，直接用它連；剩不到 30 秒或伺服器不收了才先換', async () => {
    const t = Date.now();
    const a = setup();
    a.phone.accepted = accept(token('a', t + 60_000), t);
    expect(await reconnect(a.phone, a.deps)).toEqual({ ok: true, attempts: 1 });
    expect(a.log).toEqual(['sleep', 'connect old 沿用']);
    const b = setup();
    b.phone.accepted = accept(token('b', t + 25_000), t);
    await reconnect(b.phone, b.deps);
    expect(b.log).toEqual(['sleep', 'renew', 'connect s1']);
    const log: unknown[] = [];
    const c = setup({ connect: async (p: { accepted?: unknown }, reused: boolean) => { log.push(reused); if (reused) { p.accepted = null; return { ok: false, why: 'error expired' }; } return { ok: true }; } });
    c.phone.accepted = accept(token('c', t + 60_000), t);
    expect(await reconnect(c.phone, c.deps)).toEqual({ ok: true, attempts: 2 });
    expect(log).toEqual([true, false]);
  });

  it('沒有能沿用的憑證：先等、換新憑證，再用新憑證連線', async () => {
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
    on = true;
    const c = setup({ active: () => on, connect: async () => { on = false; return { ok: false, why: 'welcome timeout' }; } });
    expect(await reconnect(c.phone, c.deps)).toEqual({ ok: false, attempts: 1, why: 'stopped' });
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

  it('還在重連時這一段就結束的：另外算，不當成沒連回來', () => {
    const s = dropStats([d(1), d(2, { backMs: null, why: 'stopped' }), d(3, { backMs: null, why: 'session 404' })], summary);
    expect(s).toMatchObject({ count: 3, back: 1, interrupted: 1, notBack: 1 });
  });

  it('沒有斷線', () => {
    expect(dropStats([], summary)).toMatchObject({ count: 0, phones: 0, back: 0, notBack: 0, bursts: [], list: [] });
  });
});
