import { PROTOCOL_VERSION, type ClientMessage, type ServerMessage } from './index.js';

export type ConnectionStatus = 'connecting' | 'online' | 'reconnecting' | 'closed';

export interface RoomClient {
  send(message: ClientMessage): void;
  close(): void;
}

/** getToken 丟出這個錯誤代表不可能成功（例如 QR 已重新產生、沒登入），停止重試。 */
export class FatalConnectError extends Error {
  readonly fatal = true;
}

/** 同一個人在另一支手機（或另一個分頁）開啟了，伺服器換掉這條連線：不自動重連，不然兩支手機會互相踢。 */
export class ElsewhereError extends FatalConnectError {
  constructor() {
    super('這個 QR 已經在另一支手機開啟。');
  }
}

/** 這一頁的程式太舊，伺服器不收了：要更新（重新整理）才能再連，不自動重連。 */
export class OldVersionError extends FatalConnectError {
  constructor() {
    super('這個頁面的版本太舊，請更新後再使用。');
  }
}

const CONNECT_TIMEOUT_MS = 10_000;
const HEARTBEAT_MS = 20_000;
/** 這麼久沒收到任何東西（含 pong）就當作半開連線，主動重連 */
const SILENCE_LIMIT_MS = 45_000;
/** 憑證到期前多久換新 */
const REFRESH_BEFORE_MS = 60_000;
const REFRESH_RETRY_MS = 15_000;
/** 重連時，手上的憑證至少還要有這麼久的效期才沿用 */
const REUSE_MARGIN_MS = 30_000;
/** 沿用憑證連回來之後，在這段時間內隨機一刻到背景換新 */
const CATCH_UP_MS = 2000;

/** 0 到 1 的隨機小數，用來把全場手機錯開。 */
const spread = () => crypto.getRandomValues(new Uint32Array(1))[0]! / 2 ** 32;

/** 伺服器因為這個原因關掉連線時，手上的憑證還能用嗎（只有太慢、太頻繁和憑證無關）。 */
const tokenStillGood = (code: string) => code === 'hello_timeout' || code === 'rate_limited';

/** 讀連線憑證裡的到期時間（epoch 秒）；讀不到回傳 null。 */
function tokenField(token: string, key: 'x' | 'a'): unknown {
  try {
    const body = token.split('.')[0] ?? '';
    const json = atob(body.replace(/-/g, '+').replace(/_/g, '/'));
    return (JSON.parse(json) as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}
function tokenExpiry(token: string): number | null {
  const x = tokenField(token, 'x');
  return typeof x === 'number' ? x : null;
}
/** 參加者憑證上的參加者編號（手機存東西時用來分開不同的人；不是驗證用）。 */
export function tokenAttendee(token: string): string | null {
  const a = tokenField(token, 'a');
  return typeof a === 'string' ? a : null;
}

/**
 * 連到房間物件：連上就送 hello，斷線自動重連。
 * - 重連等待 0.5～1.5 秒（隨機），之後每次加倍、上限 10 秒，都加抖動（design.md 第 5.5 節）。
 * - 每 20 秒送 ping，45 秒沒收到任何東西就重連（手機換網路時連線可能看似還在）。
 * - 憑證到期前 1 分鐘在同一條連線用新憑證重送 hello。
 * - 頁面回到前景時立刻檢查連線。
 * - reuseToken（參加者手機）：重連時手上的憑證還有效就直接用，連上之後才在背景換新。
 *   換憑證有次數限制（同一個對外 IP 算在一起）：整個會場的網路斷一下，幾千支手機不能都卡在換憑證才連得回來。
 *   背景換新不能省：斷線期間漏掉的得獎、報到狀態，和個人碼已經失效，都是換憑證時才知道。
 */
export function connectRoom(opts: {
  url: string;
  getToken: () => Promise<string>;
  onMessage: (m: ServerMessage) => void;
  onStatus: (s: ConnectionStatus) => void;
  onFatal?: (e: Error) => void;
  reuseToken?: boolean;
}): RoomClient {
  let ws: WebSocket | null = null;
  let opening = false;
  let closed = false;
  let attempt = 0;
  let lastSeq: number | undefined;
  /** 這一次開啟頁面的裝置編號；還沒收到過 welcome 前的連線都算「剛打開」（take） */
  // 舊的手機瀏覽器沒有 randomUUID：用同樣是密碼學等級的 getRandomValues
  const device = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b: number) => b.toString(16).padStart(2, '0')).join('');
  let welcomed = false;
  /** 伺服器收過的最後一張憑證，與收下那時還剩多久（用伺服器的時間算，手機時鐘不準也沒關係） */
  let accepted: { token: string; at: number; leftMs: number } | null = null;
  /** 伺服器時間 − 這支手機的時間（參加者手機才用）：時鐘快的手機不能以為憑證快到期、一直去換 */
  let skew = 0;
  /** 目前這條連線最後送出的憑證 */
  let sent = '';
  let lastSeen = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let connectTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  const delay = () => {
    const base = attempt === 0 ? 500 + Math.random() * 1000 : Math.min(10_000, 1000 * 2 ** attempt);
    return base * (0.75 + Math.random() * 0.5);
  };

  function stopTimers() {
    clearTimeout(connectTimer);
    clearTimeout(refreshTimer);
    clearInterval(heartbeat);
  }

  function fatal(e: Error) {
    closed = true;
    stopTimers();
    clearTimeout(retryTimer);
    document.removeEventListener('visibilitychange', onVisible);
    // 連線中換憑證才發現不能用了（個人碼已經重新產生）：目前這條連線也要關掉，不再收任何東西
    const old = ws;
    ws = null;
    if (old) {
      old.onopen = old.onmessage = old.onclose = null;
      try { old.close(); } catch { /* 已經關閉 */ }
    }
    opts.onStatus('closed');
    opts.onFatal?.(e);
  }

  /** 丟掉目前的連線（不觸發它的 onclose），排下一次重連。 */
  function drop() {
    const old = ws;
    ws = null;
    stopTimers();
    if (old) {
      old.onopen = old.onmessage = old.onclose = null;
      try {
        // 是「等不到回應所以放棄」，不是使用者關掉：伺服器靠這個代碼分辨斷線和關閉
        old.close(4000);
      } catch {
        // 已經關閉
      }
    }
    schedule();
  }

  function schedule() {
    if (closed) return;
    opts.onStatus('reconnecting');
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => void open(), delay());
    attempt += 1;
  }

  function scheduleRefresh(token: string) {
    clearTimeout(refreshTimer);
    const exp = tokenExpiry(token);
    if (exp === null) return;
    const wait = Math.max(5000, exp * 1000 - (Date.now() + skew) - REFRESH_BEFORE_MS);
    refreshTimer = setTimeout(() => void refresh(), wait);
  }

  function reusable(): string | null {
    if (!opts.reuseToken || !accepted) return null;
    const passed = Date.now() - accepted.at;
    return passed >= 0 && passed < accepted.leftMs - REUSE_MARGIN_MS ? accepted.token : null;
  }

  async function refresh() {
    const socket = ws;
    if (!socket || closed) return;
    try {
      const token = await opts.getToken();
      if (ws !== socket || closed || socket.readyState !== WebSocket.OPEN) return;
      sent = token;
      socket.send(JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, tk: token, ...(lastSeq !== undefined ? { seq: lastSeq } : {}) }));
      scheduleRefresh(token);
    } catch (e) {
      if ((e as { fatal?: boolean }).fatal) fatal(e as Error);
      // 換到一半斷線了：下一條連線會自己排
      else if (ws === socket) refreshTimer = setTimeout(() => void refresh(), REFRESH_RETRY_MS * (opts.reuseToken ? 1 + spread() * 0.5 : 1));
    }
  }

  async function open() {
    if (closed || opening || ws) return;
    opening = true;
    opts.onStatus(attempt === 0 ? 'connecting' : 'reconnecting');
    let token: string;
    const reused = reusable();
    try {
      token = reused ?? await opts.getToken();
    } catch (e) {
      opening = false;
      if ((e as { fatal?: boolean }).fatal) fatal(e as Error);
      else schedule();
      return;
    }
    opening = false;
    if (closed || ws) return;

    const socket = new WebSocket(opts.url);
    ws = socket;
    sent = token;
    let catchUp = reused !== null;
    connectTimer = setTimeout(() => {
      if (ws === socket && socket.readyState !== WebSocket.OPEN) drop();
    }, CONNECT_TIMEOUT_MS);
    socket.onopen = () => {
      clearTimeout(connectTimer);
      lastSeen = Date.now();
      socket.send(JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, tk: token, d: device, ...(welcomed ? {} : { take: true }), ...(lastSeq !== undefined ? { seq: lastSeq } : {}) }));
      clearInterval(heartbeat);
      heartbeat = setInterval(() => {
        if (ws !== socket) return;
        if (Date.now() - lastSeen > SILENCE_LIMIT_MS) drop();
        else socket.send('ping');
      }, HEARTBEAT_MS);
    };
    socket.onmessage = (ev) => {
      lastSeen = Date.now();
      const data = String(ev.data);
      if (data === 'pong') return;
      let m: ServerMessage;
      try {
        m = JSON.parse(data) as ServerMessage;
      } catch {
        return;
      }
      if (m.t === 'error' && m.code === 'elsewhere') {
        if (ws === socket) {
          ws = null;
          socket.onopen = socket.onmessage = socket.onclose = null;
        }
        fatal(new ElsewhereError());
        return;
      }
      if (m.t === 'error' && m.code === 'old_version') {
        if (ws === socket) {
          ws = null;
          socket.onopen = socket.onmessage = socket.onclose = null;
          try { socket.close(); } catch { /* 已經關閉 */ }
        }
        fatal(new OldVersionError());
        return;
      }
      if (m.t === 'error' && !tokenStillGood(m.code)) accepted = null;
      if (m.t === 'welcome') {
        welcomed = true;
        if (opts.reuseToken) skew = m.now - Date.now();
        const exp = tokenExpiry(sent);
        accepted = exp === null ? null : { token: sent, at: Date.now(), leftMs: exp * 1000 - m.now };
        if (catchUp) {
          catchUp = false;
          clearTimeout(refreshTimer);
          refreshTimer = setTimeout(() => void refresh(), spread() * CATCH_UP_MS);
        } else if (attempt > 0 || !refreshTimer) scheduleRefresh(token);
        attempt = 0;
        opts.onStatus('online');
      }
      if ('seq' in m) lastSeq = m.seq;
      opts.onMessage(m);
    };
    socket.onclose = (ev) => {
      if (ev.code === 1008 && !tokenStillGood(ev.reason)) accepted = null;
      if (ws === socket) drop();
    };
  }

  function onVisible() {
    if (document.visibilityState !== 'visible' || closed) return;
    if (!ws && !opening) {
      clearTimeout(retryTimer);
      void open();
      return;
    }
    // 背景回來時連線可能已經半開：送 ping，5 秒內沒任何回應就重連。
    const socket = ws;
    if (socket && socket.readyState === WebSocket.OPEN) {
      const sentAt = Date.now();
      socket.send('ping');
      setTimeout(() => {
        if (ws === socket && lastSeen < sentAt) drop();
      }, 5000);
    }
  }

  document.addEventListener('visibilitychange', onVisible);
  void open();

  return {
    send(message) {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
    },
    close() {
      closed = true;
      stopTimers();
      clearTimeout(retryTimer);
      document.removeEventListener('visibilitychange', onVisible);
      const old = ws;
      ws = null;
      if (old) {
        old.onclose = null;
        old.close();
      }
      opts.onStatus('closed');
    },
  };
}

export function roomUrl(eventId: string): string {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws/r/${eventId}`;
}

/** 參加者手機連到自己的分片房間（分片編號由換憑證時的回應告知）。 */
export function shardUrl(eventId: string, shard: number): string {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws/a/${eventId}/${shard}`;
}
