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
  close() {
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

function start(getToken: () => Promise<string>, onFatal?: (e: Error) => void) {
  const statuses: string[] = [];
  const c = connectRoom({ url: 'ws://x/ws', getToken, onMessage: () => {}, onStatus: (s) => statuses.push(s), onFatal });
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

describe('作答訊息格式', () => {
  it('只接受合理範圍的題號、選項與去重編號', async () => {
    const { parseClientMessage } = await import('../src/index.js');
    expect(parseClientMessage(JSON.stringify({ t: 'answer', q: 1, c: 2, id: 'abc' }))).toEqual({ t: 'answer', q: 1, c: 2, id: 'abc' });
    expect(parseClientMessage(JSON.stringify({ t: 'answer', q: 1, c: 9, id: 'abc' }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ t: 'answer', q: -1, c: 0, id: 'abc' }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ t: 'answer', q: 1, c: 0, id: 'x'.repeat(41) }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ t: 'answer', q: 1.5, c: 0, id: 'a' }))).toBeNull();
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
