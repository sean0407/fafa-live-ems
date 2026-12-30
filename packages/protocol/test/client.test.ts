import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectRoom, FatalConnectError } from '../src/client';

class FakeWS {
  static OPEN = 1;
  static instances: FakeWS[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: ((e: unknown) => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: unknown) => void) | null = null;
  constructor(public url: string) {
    FakeWS.instances.push(this);
  }
  send(d: string) {
    this.sent.push(d);
  }
  closeCode: number | undefined;
  close(code?: number) {
    this.closeCode ??= code;
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({});
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  recv(m: unknown) {
    this.onmessage?.({ data: typeof m === 'string' ? m : JSON.stringify(m) });
  }
  hellos() {
    return this.sent
      .filter((s) => s.startsWith('{'))
      .map((s) => JSON.parse(s) as { t: string })
      .filter((m) => m.t === 'hello');
  }
}

let visListener: (() => void) | null = null;
const tokenFor = (n: number) =>
  `${Buffer.from(JSON.stringify({ x: Math.floor(Date.now() / 1000) + 600, n })).toString('base64url')}.sig`;
const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};
const welcome = { t: 'welcome', now: 0, seq: 0, scene: 'standby' };

beforeEach(() => {
  vi.useFakeTimers();
  FakeWS.instances = [];
  const g = globalThis as Record<string, unknown>;
  g.WebSocket = FakeWS;
  g.document = {
    visibilityState: 'visible',
    addEventListener: (_: string, f: () => void) => {
      visListener = f;
    },
    removeEventListener: () => {
      visListener = null;
    },
  };
});
afterEach(() => {
  vi.useRealTimers();
});

function start(getToken: () => Promise<string>, onFatal?: (e: Error) => void, reuseToken = false) {
  const statuses: string[] = [];
  const c = connectRoom({ url: 'ws://x/ws', getToken, onMessage: () => {}, onStatus: (s) => statuses.push(s), onFatal, reuseToken });
  return { c, statuses };
}

describe('房間連線（客戶端）', () => {
  it('憑證到期前用新憑證在同一條連線重送 hello，不會被踢掉', async () => {
    let n = 0;
    const getToken = vi.fn(async () => tokenFor(++n));
    start(getToken);
    await flush();
    const ws = FakeWS.instances[0]!;
    ws.open();
    ws.recv(welcome);
    for (let t = 0; t < 33; t++) {
      await vi.advanceTimersByTimeAsync(17_000);
      ws.recv('pong');
    }
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(FakeWS.instances).toHaveLength(1);
    expect(ws.hellos()).toHaveLength(2);
  });

  it('換憑證期間回到前景，不會開出第二條連線', async () => {
    let resolve!: (t: string) => void;
    const getToken = vi.fn(() => new Promise<string>((r) => (resolve = r)));
    start(getToken);
    visListener?.();
    visListener?.();
    resolve(tokenFor(1));
    await flush();
    expect(getToken).toHaveBeenCalledTimes(1);
    expect(FakeWS.instances).toHaveLength(1);
  });

  it('換憑證期間關掉，之後不會再連', async () => {
    let resolve!: (t: string) => void;
    const { c } = start(() => new Promise<string>((r) => (resolve = r)));
    c.close();
    resolve(tokenFor(1));
    await flush();
    expect(FakeWS.instances).toHaveLength(0);
  });

  it('連線看似還在但收不到任何回應（半開）時，主動重連', async () => {
    start(async () => tokenFor(1));
    await flush();
    const ws = FakeWS.instances[0]!;
    ws.open();
    ws.recv(welcome);
    await vi.advanceTimersByTimeAsync(70_000);
    expect(ws.sent).toContain('ping');
    expect(FakeWS.instances.length).toBeGreaterThan(1);
    // 伺服器靠代碼分辨「等不到回應」和「使用者關掉」（顧場畫面）
    expect(ws.closeCode).toBe(4000);
  });

  it('有回 pong 就不重連', async () => {
    start(async () => tokenFor(1));
    await flush();
    const ws = FakeWS.instances[0]!;
    ws.open();
    ws.recv(welcome);
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(20_000);
      ws.recv('pong');
    }
    expect(FakeWS.instances).toHaveLength(1);
  });

  it('連線 10 秒還沒建立就放棄重來', async () => {
    const { statuses } = start(async () => tokenFor(1));
    await flush();
    await vi.advanceTimersByTimeAsync(10_500);
    expect(statuses).toContain('reconnecting');
    await vi.advanceTimersByTimeAsync(3000);
    expect(FakeWS.instances.length).toBeGreaterThan(1);
  });

  it('憑證確定無效（例如 QR 已重新產生）就停止重試', async () => {
    const getToken = vi.fn(async () => {
      throw new FatalConnectError('QR 無效');
    });
    const onFatal = vi.fn();
    start(getToken, onFatal);
    await flush();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(getToken).toHaveBeenCalledTimes(1);
    expect(onFatal).toHaveBeenCalledOnce();
  });
});

describe('重連時沿用還有效的憑證（reuseToken：參加者手機）', () => {
  const tk = (w: FakeWS, i = 0) => (w.hellos()[i] as { tk?: string } | undefined)?.tk;
  const hi = () => ({ ...welcome, now: Date.now() });
  /** 連上一次；之後 getToken 的行為由 later 決定。 */
  async function online(later: () => Promise<string> = async () => tokenFor(2), opts: { reuse?: boolean; first?: string; now?: number } = {}) {
    let n = 0;
    const first = opts.first ?? tokenFor(1);
    const getToken = vi.fn(async () => (++n === 1 ? first : later()));
    const onFatal = vi.fn();
    const { statuses, c } = start(getToken, onFatal, opts.reuse ?? true);
    await flush();
    const ws = FakeWS.instances[0]!;
    ws.open();
    ws.recv({ ...welcome, now: opts.now ?? Date.now() });
    return { ws, first, getToken, onFatal, statuses, c };
  }
  const cut = async (ws: FakeWS, wait = 2000) => { ws.close(); await vi.advanceTimersByTimeAsync(wait); return FakeWS.instances.at(-1)!; };

  it('換憑證一直被擋（人數較多）也連得回來，而且之後會再試著換', async () => {
    const { ws, first, getToken, statuses } = await online(async () => { throw new Error('429'); });
    const again = await cut(ws);
    expect(again).not.toBe(ws);
    expect(getToken).toHaveBeenCalledTimes(1); // 還沒去換就先連
    again.open();
    expect(tk(again)).toBe(first);
    again.recv(hi());
    expect(statuses.at(-1)).toBe('online');
    await vi.advanceTimersByTimeAsync(2000);
    expect(getToken).toHaveBeenCalledTimes(2);
    again.recv('pong');
    await vi.advanceTimersByTimeAsync(23_000);
    expect(getToken).toHaveBeenCalledTimes(3);
    expect(statuses.at(-1)).toBe('online');
    expect(FakeWS.instances).toHaveLength(2);
  });

  it('連回來 2 秒內在背景換新，用同一條連線送出；之後斷線沿用的是新的那一張', async () => {
    const second = tokenFor(2);
    const { ws, getToken } = await online(async () => second);
    const again = await cut(ws);
    again.open();
    again.recv(hi());
    await vi.advanceTimersByTimeAsync(2000);
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(tk(again, 1)).toBe(second);
    again.recv(hi());
    const third = await cut(again);
    third.open();
    expect(tk(third)).toBe(second);
  });

  it('連回來才發現個人碼已經失效：通知頁面，並關掉這條連線、不再收東西', async () => {
    const { ws, onFatal, statuses } = await online(async () => { throw new FatalConnectError('QR 無效'); });
    const again = await cut(ws);
    again.open();
    again.recv(hi());
    await vi.advanceTimersByTimeAsync(2000);
    expect(onFatal).toHaveBeenCalledOnce();
    expect(again.readyState).toBe(3);
    expect(again.onmessage).toBeNull();
    expect(statuses.at(-1)).toBe('closed');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWS.instances).toHaveLength(2);
  });

  it('伺服器不收這張憑證（到期、失效、活動刪除）：下一次一定先換新', async () => {
    for (const reject of [
      (w: FakeWS) => { w.recv({ t: 'error', code: 'expired' }); w.onclose?.({ code: 1008, reason: 'expired' }); },
      (w: FakeWS) => w.onclose?.({ code: 1008, reason: 'expired' }), // 只有關閉、沒有訊息
      (w: FakeWS) => { w.recv({ t: 'error', code: 'unauthorized' }); w.onclose?.({ code: 1006, reason: '' }); },
    ]) {
      FakeWS.instances = [];
      const { ws, getToken, c } = await online();
      reject(ws);
      await vi.advanceTimersByTimeAsync(2000);
      expect(getToken).toHaveBeenCalledTimes(2);
      expect(FakeWS.instances).toHaveLength(2);
      c.close();
    }
  });

  it('連線太慢被關（和憑證無關）、網路一直連不上：繼續沿用，不去擠換憑證', async () => {
    const { ws, first, getToken } = await online();
    ws.recv({ t: 'error', code: 'hello_timeout' });
    ws.onclose?.({ code: 1008, reason: 'hello_timeout' });
    await vi.advanceTimersByTimeAsync(2000);
    for (let i = 0; i < 4; i++) { FakeWS.instances.at(-1)!.onclose?.({ code: 1006, reason: '' }); await vi.advanceTimersByTimeAsync(13_000); }
    FakeWS.instances.at(-1)!.open();
    expect(tk(FakeWS.instances.at(-1)!)).toBe(first);
    expect(getToken).toHaveBeenCalledTimes(1);
  });

  it('剩不到 30 秒就換新；用伺服器的時間算，手機時鐘快 10 分鐘也能沿用、慢 10 分鐘也不會用過期的', async () => {
    const sec = (ms: number) => `${Buffer.from(JSON.stringify({ x: Math.floor(ms / 1000) })).toString('base64url')}.sig`;
    const calls = async (exp: number, serverNow: number) => {
      FakeWS.instances = [];
      const { ws, getToken, c } = await online(undefined, { first: sec(exp), now: serverNow });
      await cut(ws);
      const n = getToken.mock.calls.length;
      c.close();
      return n;
    };
    const t = Date.now();
    expect(await calls(t + 25_000, t)).toBe(2);
    expect(await calls(t + 60_000, t)).toBe(1);
    const T = Date.now();
    expect(await calls(T - 600_000 + 300_000, T - 600_000)).toBe(1); // 手機快 10 分鐘：還有 5 分鐘
    const U = Date.now();
    expect(await calls(U + 600_000 + 10_000, U + 600_000)).toBe(2); // 手機慢 10 分鐘：只剩 10 秒
  });

  it('換憑證到一半斷線、連回來之後那一張才到：不送到新的連線，也不多換一次', async () => {
    const waiting: ((t: string) => void)[] = [];
    const { ws, first, getToken } = await online(() => new Promise<string>((r) => waiting.push(r)));
    const again = await cut(ws);
    again.open();
    again.recv(hi());
    await vi.advanceTimersByTimeAsync(2000); // 第一次背景換新，還沒回來
    const third = await cut(again);
    third.open();
    third.recv(hi());
    waiting[0]!(tokenFor(8));
    await flush();
    expect(third.hellos()).toHaveLength(1);
    expect(tk(third)).toBe(first);
    await vi.advanceTimersByTimeAsync(2000);
    const newest = tokenFor(9);
    waiting[1]!(newest);
    await flush();
    expect(tk(third, 1)).toBe(newest);
    for (let i = 0; i < 20; i++) { await vi.advanceTimersByTimeAsync(20_000); third.recv('pong'); }
    expect(getToken).toHaveBeenCalledTimes(3); // 之後 6 分多鐘都不再換
  });

  it('手機時鐘快 10 分鐘：換新之後不會每 5 秒又去換；慢 10 分鐘：到期前就換', async () => {
    const sec = (ms: number) => `${Buffer.from(JSON.stringify({ x: Math.floor(ms / 1000) })).toString('base64url')}.sig`;
    for (const skew of [-600_000, 600_000]) {
      FakeWS.instances = [];
      const server = () => Date.now() + skew;
      const { ws, getToken, c } = await online(async () => sec(server() + 600_000), { first: sec(server() + 600_000), now: server() });
      const again = await cut(ws);
      again.open();
      again.recv({ ...welcome, now: server() });
      await vi.advanceTimersByTimeAsync(2000);
      again.recv({ ...welcome, now: server() });
      expect(getToken).toHaveBeenCalledTimes(2);
      const run = async (s: number) => { for (let i = 0; i < s / 10; i++) { await vi.advanceTimersByTimeAsync(10_000); again.recv('pong'); } };
      await run(520);
      expect(getToken, `時差 ${skew}`).toHaveBeenCalledTimes(2);
      await run(40); // 換到之後第 540 秒（到期前 1 分鐘）換下一張
      expect(getToken, `時差 ${skew}`).toHaveBeenCalledTimes(3);
      c.close();
    }
  });

  it('控台、舞台沒有打開這個選項：重連一律先換新憑證', async () => {
    const { ws, getToken } = await online(undefined, { reuse: false });
    await cut(ws);
    expect(getToken).toHaveBeenCalledTimes(2);
  });
});

describe('作答訊息格式', () => {
  it('只接受合理範圍的題號、選項與去重編號', async () => {
    const { parseClientMessage } = await import('../src/index.js');
    expect(parseClientMessage(JSON.stringify({ t: 'shake', q: 1, n: 20 }))).toEqual({ t: 'shake', q: 1, n: 20 });
    expect(parseClientMessage(JSON.stringify({ t: 'buzz', q: 1, ms: 820 }))).toEqual({ t: 'buzz', q: 1, ms: 820 });
    for (const ms of [-1, 1.5, 1e9, '3']) expect(parseClientMessage(JSON.stringify({ t: 'buzz', q: 1, ms }))).toBeNull();
    for (const n of [-1, 1.5, 1e9, '3']) expect(parseClientMessage(JSON.stringify({ t: 'shake', q: 1, n }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ t: 'answer', q: 1, c: 2, id: 'abc' }))).toEqual({ t: 'answer', q: 1, c: 2, id: 'abc' });
    expect(parseClientMessage(JSON.stringify({ t: 'answer', q: 1, c: 16, id: 'abc' }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ t: 'answer', q: -1, c: 0, id: 'abc' }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ t: 'answer', q: 1, c: 0, id: 'x'.repeat(41) }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ t: 'answer', q: 1.5, c: 0, id: 'a' }))).toBeNull();
  });

  it('舞台回報認得到第幾批遊戲；舊版沒有這一項，亂填的不收', async () => {
    const { parseClientMessage, STAGE_PARTY } = await import('../src/index.js');
    const parse = (p: unknown) => parseClientMessage(JSON.stringify({ t: 'shown', on: { s: 'party', p } }));
    expect(parse(STAGE_PARTY)).toEqual({ t: 'shown', on: { s: 'party', p: STAGE_PARTY } });
    for (const p of [undefined, 0, -1, 1.5, '1', 1e9]) expect(parse(p)).toEqual({ t: 'shown', on: { s: 'party' } });
  });

  it('切換場景：自訂圖片一定要帶格式正確的代號；其他場景帶了也不理；不認得的場景不收', async () => {
    const { parseClientMessage, stageImageUrl, isStageImageRef } = await import('../src/index.js');
    const ref = '0b7e1f7e-1c1d-4e2f-8a3b-4c5d6e7f8091-0123456789abcdef';
    const parse = (m: unknown) => parseClientMessage(JSON.stringify(m));
    expect(parse({ t: 'scene', s: 'image', i: ref })).toEqual({ t: 'scene', s: 'image', i: ref });
    for (const i of [undefined, null, '', 3, ref.slice(0, 36), `${ref}0`, ref.toUpperCase(), `../${ref}`, `${ref}\n`, 'x'.repeat(53)]) expect(parse({ t: 'scene', s: 'image', i }), String(i)).toBeNull();
    expect(parse({ t: 'scene', s: 'rules', i: ref })).toEqual({ t: 'scene', s: 'rules' });
    expect(parse({ t: 'scene', s: 'nope', i: ref })).toBeNull();
    // 網址要符合離線外殼（sw.template.js）會存的圖片格式
    expect(isStageImageRef(ref)).toBe(true);
    expect(stageImageUrl('0b7e1f7e-1c1d-4e2f-8a3b-4c5d6e7f8092', ref)).toMatch(/^\/api\/look\/[0-9a-f-]{36}\/[a-z_]+-(?:[0-9a-f-]{36}-)?[0-9a-f]{16}$/);
  });
});
