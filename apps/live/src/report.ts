// 現場電腦（控台、舞台、報到站）的程式錯誤送回後台的「顧場」頁。
// 只送錯誤種類（例如 TypeError）、自己程式的檔名與行欄、次數；錯誤訊息常把畫面上的姓名帶進去，不送。
// 沒有網路時先留在記憶體，連上再送；畫面整個壞掉時照樣送得出去（這裡不靠 React）。

import { ERROR_NAMES } from '@fafa/protocol';

export interface Problem { name: string; place: string; n: number }

/** 自己的程式檔（這個網站 /live/ 底下的 .js）：瀏覽器外掛的錯誤不算 */
const OWN = /^(https?:\/\/[^/\s]+)\/live\/(?:[\w-]+\/)*([\w.-]{1,60}\.js)(?:\?[^\s:)]*)?:(\d{1,7}):(\d{1,7})$/;
/** 堆疊裡真正的一行：Chrome 是「    at 函式 (網址)」，Safari、Firefox 是「函式@網址」。 */
const LINE = /^(?:\s+at (?:.*\()?|[^@:]*@)(https?:\/\/[^\s()]+)\)?$/;

function own(url: string): string | null {
  const m = OWN.exec(url);
  return m && m[1] === location.origin ? `${m[2]}:${m[3]}:${m[4]}` : null;
}
/** Chrome 的堆疊開頭是原始訊息（裡面什麼字都可能有）：先整段拿掉，再一行一行找自己的程式。Safari、Firefox 的沒有訊息。 */
function placeIn(stack: string, message: string): string | null {
  const bare = /^[^@:\n]*@/.test(stack) && !(message && stack.startsWith(message));
  const at = bare || !message ? 0 : stack.indexOf(message);
  // 訊息後來被改過，對不上：分不出哪裡是訊息，寧可不送
  if (at < 0) return null;
  for (const line of stack.slice(bare ? 0 : at + message.length).split('\n')) {
    const place = own(LINE.exec(line)?.[1] ?? '');
    if (place) return place;
  }
  return null;
}

/** 沒有網路、連線被取消、瀏覽器自己的雜訊：不是程式壞掉 */
const NOISE = /^(Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.?|ResizeObserver loop .*|The network connection was lost\.?)$/i;

/** 從錯誤挑出可以送的部分；不必送的回 null。 */
export function describe(error: unknown, filename = '', line = 0, col = 0): Omit<Problem, 'n'> | null {
  const e = error as { name?: unknown; message?: unknown; stack?: unknown; code?: unknown; status?: unknown; fatal?: unknown } | null | undefined;
  if (e && typeof e === 'object') {
    if (typeof e.message === 'string' && NOISE.test(e.message)) return null;
    // 程式自己丟的、畫面上已經有說明的（沒連上、伺服器擋下、要重新登入）
    if (e.name === 'AbortError' || e.code === 'network' || typeof e.status === 'number' || e.fatal === true) return null;
  }
  const place = own(`${filename}:${line}:${col}`) ?? (typeof e?.stack === 'string' ? placeIn(e.stack, typeof e.message === 'string' ? e.message : '') : null);
  if (!place) return null;
  return { name: typeof e?.name === 'string' && ERROR_NAMES.has(e.name) ? e.name : 'Error', place };
}

const keyOf = (p: Omit<Problem, 'n'>) => `${p.name}|${p.place}`;
const MAX_KINDS = 20;
const SOON_MS = 2_000;
const AGAIN_MS = 60_000;

/** 攢錯誤、分批送。send 回傳 true 表示收下了、false 表示不必再送（憑證無效）；丟錯表示晚點再試。 */
export class Reporter {
  private pending = new Map<string, Problem>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastSent = 0;
  private send: ((errors: Problem[]) => Promise<boolean>) | null = null;

  /** 知道怎麼送之後才開始送（拿到憑證之前發生的先留著）。 */
  via(send: (errors: Problem[]) => Promise<boolean>): void {
    this.send = send;
    this.plan();
  }

  add(p: Omit<Problem, 'n'> | null): void {
    if (!p) return;
    this.put({ ...p, n: 1 });
    this.plan();
  }

  private put(p: Problem): void {
    const have = this.pending.get(keyOf(p));
    if (have) have.n += p.n;
    else if (this.pending.size < MAX_KINDS) this.pending.set(keyOf(p), { ...p });
  }

  /** 第一個錯誤兩秒後就送；之後最快一分鐘一次：一直重複的錯誤不會把現場的網路和伺服器拖慢。 */
  private plan(): void {
    if (this.timer || !this.send || this.pending.size === 0) return;
    this.timer = setTimeout(() => void this.flush(), Math.max(SOON_MS, this.lastSent + AGAIN_MS - Date.now()));
  }

  private async flush(): Promise<void> {
    const batch = [...this.pending.values()];
    this.pending.clear();
    this.lastSent = Date.now();
    try {
      await this.send!(batch);
    } catch (e) {
      // 沒登入、被移出組織：再試也不會過，丟掉
      if ((e as { fatal?: unknown } | null)?.fatal === true) { this.timer = null; return; }
      // 放回去，次數加起來；種類一樣有上限（斷網很久也不會越積越多），先發生的優先
      const newer = [...this.pending.values()];
      this.pending = new Map(batch.map((p) => [keyOf(p), p]));
      for (const p of newer) this.put(p);
    }
    this.timer = null;
    this.plan();
  }
}

const reporter = new Reporter();

/** 開頁面時就開始聽，越早越好。 */
export function startReports(): void {
  window.addEventListener('error', (e) => reporter.add(describe(e.error, e.filename, e.lineno, e.colno)));
  window.addEventListener('unhandledrejection', (e) => reporter.add(describe(e.reason)));
}

async function post(path: string, authorization: string, errors: Problem[]): Promise<boolean> {
  // 不用平常的呼叫工具：那些會把畫面上的按鈕標成處理中
  const res = await fetch(path, { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify({ errors }), signal: AbortSignal.timeout(10_000) });
  if (res.status >= 500 || res.status === 429) throw new Error('晚點再送');
  return res.ok;
}

/** 畫面壞掉、元件被收掉之後還要送得出去，所以不提供「取消」；換一頁時蓋掉前一個。 */
export const reportAsHost = (eventId: string, token: () => Promise<string>): void =>
  reporter.via(async (errors) => post(`/api/live/${eventId}/report`, `Room ${await token()}`, errors));
export const reportAsStation = (token: string): void =>
  reporter.via((errors) => post('/api/station/report', `Station ${token}`, errors));
