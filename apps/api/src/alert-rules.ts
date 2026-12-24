// 系統通知的規則：什麼時候要通知平台管理員、多久一次、寫什麼。純計算，不碰網路與儲存（alert-desk.ts 負責送與記）。
//
// * 內容只有固定的文字、時間、次數與活動代碼。錯誤原文、組織與活動名稱、姓名、Email 都不會進來（照 errors.ts 的原則）。
// * webhook 網址本身就是金鑰：只在 parseWebhook 讀一次，不放進任何文字、紀錄或回應。

import { taipeiDateTime } from '@fafa/core';

const MIN = 60_000;
const HOUR = 60 * MIN;

// ---- 門檻（要調整改這裡）
/** 有活動進行中：最近 5 分鐘至少這麼多筆錯誤，而且是前半小時平均的 SPIKE_TIMES 倍以上，算「突然變多」。 */
export const SPIKE_MIN = 5;
export const SPIKE_TIMES = 3;
/** 任何時候：一小時累計這麼多筆錯誤 */
export const HOURLY_MAX = 30;
/** 最近 10 分鐘少於這麼多筆，算平靜下來 */
export const QUIET_BELOW = 3;
/** 連續失敗幾次才通知。有活動進行中就快一點；排程每分鐘一次，刪除與清房間每小時一次。 */
export const STREAK_LIVE: Record<JobKey, number> = { db: 1, open: 1, expire: 1, retention: 1, wipe: 1, check: 3 };
export const STREAK_IDLE: Record<JobKey, number> = { db: 1, open: 3, expire: 3, retention: 2, wipe: 2, check: 5 };
/** 每分鐘看得到的狀況：連續看到好的這麼久才算恢復，時好時壞不會一直來回通知。每小時才做一次的，成功一次就算。 */
export const RECOVER_MS = 5 * MIN;
const RECOVER: Record<AlertKey, number> = { db: RECOVER_MS, errors: RECOVER_MS, open: RECOVER_MS, expire: RECOVER_MS, check: RECOVER_MS, retention: 0, wipe: 0 };
/** 一次觀測的有效時間：比這更久的不拿來通知，也不算「連續」；晚這麼久才送到的回報不收 */
const FRESH: Record<AlertKey, number> = { db: 5 * MIN, errors: 5 * MIN, open: 5 * MIN, expire: 5 * MIN, check: 5 * MIN, retention: 150 * MIN, wipe: 150 * MIN };
/** 同一種狀況（恢復後又壞）最快隔這麼久才再通知 */
export const COOLDOWN_MS = 10 * MIN;
/** 一直沒好：隔這麼久再提醒一次 */
export const REMIND_LIVE_MS = 30 * MIN;
export const REMIND_IDLE_MS = 6 * HOUR;
/** 每小時最多送幾則（送失敗的也算）；測試另外算 */
export const MAX_PER_HOUR = 12;
/** 送失敗後隔這麼久再試，連續失敗就慢慢拉長到 RETRY_MAX_MS（一小時不超過 8 次，不會把每小時上限用完） */
export const RETRY_MS = 3 * MIN;
export const RETRY_MAX_MS = 10 * MIN;
/** 「已恢復」送不出去時最多留這麼久；這麼久沒有任何回報（例如拿掉設定）時，之前記的狀況也不算數 */
export const KEEP_MS = 24 * HOUR;
/** 資料庫連不上之後，之前看到的「有活動進行中」最多再算這麼久 */
const LIVE_KEEP_MS = 6 * HOUR;
/** 平台後台的「送一則測試」：10 分鐘最多 3 則 */
export const TEST_LIMIT = 3;
export const TEST_WINDOW_MS = 10 * MIN;
/** Discord 一則最多 2,000 字 */
const MAX_CHARS = 1_900;
const MAX_CODES = 5;

// ---- 網址
export type Service = 'Slack' | 'Google Chat' | 'Discord';
export type Webhook = { state: 'none' } | { state: 'bad' } | { state: 'ready'; service: Service; url: string };

/** 只送到這幾個聊天服務的 webhook。要加別的服務，這裡與 webhookBody 一起改。 */
const SERVICES: { host: string; path: RegExp; service: Service }[] = [
  { host: 'hooks.slack.com', path: /^\/services\/./, service: 'Slack' },
  { host: 'chat.googleapis.com', path: /^\/v1\/spaces\/[^/]+\/messages$/, service: 'Google Chat' },
  { host: 'discord.com', path: /^\/api\/webhooks\/./, service: 'Discord' },
];

export function parseWebhook(raw: string | undefined): Webhook {
  const text = raw?.trim();
  if (!text) return { state: 'none' };
  let url: URL;
  try { url = new URL(text); } catch { return { state: 'bad' }; }
  const hit = SERVICES.find((s) => s.host === url.hostname && s.path.test(url.pathname));
  if (!hit || url.protocol !== 'https:' || url.port || url.username || url.password) return { state: 'bad' };
  return { state: 'ready', service: hit.service, url: url.toString() };
}

/** 各服務收的格式：Discord 讀 content，Slack 與 Google Chat 讀 text。 */
export const webhookBody = (service: Service, text: string): Record<string, unknown> =>
  service === 'Discord' ? { content: text, allowed_mentions: { parse: [] } } : { text };

// ---- 每次檢查收到的東西
/** db：連不連得上資料庫；check：連得上但讀不到錯誤筆數；其他是排程的工作 */
export type JobKey = 'db' | 'open' | 'expire' | 'retention' | 'wipe' | 'check';
export type AlertKey = JobKey | 'errors';
/** 一次觀測：什麼時候看到的、是好是壞。同一種狀況只收比手上新的，晚到的舊結果不算。 */
export interface Seen { result: 'ok' | 'failed'; at: number }

/** app.alert_snapshot() 的結果。筆數來自 error_minutes（errors.ts 節流時略過的也算在裡面，最慢晚一分鐘）。 */
export interface Snapshot {
  /** 進行中的活動代碼（今天的、已開放報到到結束），最多 20 個；liveTotal 是總數 */
  live: string[]; liveTotal: number;
  last5: number; last10: number; prev30: number; hour: number;
  /** 最近 10 分鐘的錯誤分得出是哪一場的 */
  events: { code: string; n: number }[];
}
/** watch：每分鐘看一次資料庫與錯誤；jobs：排程的工作做完。只寫這一次真的看到的，沒看到的不要放。 */
export interface Report { from: 'watch' | 'jobs'; outcomes: Partial<Record<JobKey, Seen>>; snapshot?: Snapshot }

// ---- 記著的狀態（存在 AlertBox，沒有個資）
interface Incident {
  since: number;
  /** 從什麼時候開始連續看到好的；還壞著、或中間斷了看不到是 null */
  okSince: number | null;
  /** 確定恢復的時間；「已恢復」還沒送到之前一直留著，除非同一種狀況又發生 */
  recovered: number | null;
  /** 最近一次送成功（出狀況或提醒）的時間；還沒送出過是 null */
  told: number | null;
}
export type SendResult = 'ok' | 'timeout' | 'network' | 'redirect' | 'refused' | 'server';
export interface LastSend { at: number; kind: 'alert' | 'test'; result: SendResult }
export interface AlertState {
  /** 最近一次收到「看資料庫與錯誤」與「排程工作」的回報 */
  checkedAt: number | null;
  jobsAt: number | null;
  /** 每種狀況最近一次真的看到的時間 */
  seen: Partial<Record<AlertKey, number>>;
  streaks: Partial<Record<JobKey, { n: number; since: number }>>;
  snapshot: Snapshot | null;
  snapshotAt: number;
  incidents: Partial<Record<AlertKey, Incident>>;
  told: Partial<Record<AlertKey, number>>;
  sends: number[];
  tests: number[];
  /** 連續送失敗幾次 */
  fails: number;
  retryAt: number;
  last: LastSend | null;
}
export const freshState = (): AlertState =>
  ({ checkedAt: null, jobsAt: null, seen: {}, streaks: {}, snapshot: null, snapshotAt: 0, incidents: {}, told: {}, sends: [], tests: [], fails: 0, retryAt: 0, last: null });

// 嚴重的排前面：一則裝不下、快到上限時先說重要的
const KEYS: AlertKey[] = ['db', 'errors', 'open', 'expire', 'wipe', 'retention', 'check'];

type Level = 'raise' | 'hold' | 'clear';

export function errorLevel(s: Snapshot | null): Level {
  if (!s) return 'hold';
  if (s.last10 < QUIET_BELOW) return 'clear';
  const spike = s.liveTotal > 0 && s.last5 >= SPIKE_MIN && s.last5 >= (s.prev30 / 6) * SPIKE_TIMES;
  return spike || s.hour >= HOURLY_MAX ? 'raise' : 'hold';
}

const isLive = (st: AlertState, now: number): boolean => (st.snapshot?.liveTotal ?? 0) > 0 && now - st.snapshotAt <= LIVE_KEEP_MS;

function levelOf(st: AlertState, key: AlertKey, now: number): Level {
  if (key === 'errors') return errorLevel(st.snapshot);
  const n = st.streaks[key]?.n ?? 0;
  return n === 0 ? 'clear' : n >= (isLive(st, now) ? STREAK_LIVE : STREAK_IDLE)[key] ? 'raise' : 'hold';
}

/** 這次觀測比手上的新、也沒有晚到太久才收 */
const isNews = (st: AlertState, key: AlertKey, at: number, now: number): boolean => at > (st.seen[key] ?? -Infinity) && now - at <= FRESH[key];

/** 收下一次觀測，重新判斷這一種狀況（只有這一種：沒看到的不能因為別的回報來了就往前推） */
function observe(st: AlertState, key: AlertKey, at: number, failed: boolean): void {
  const gap = at - (st.seen[key] ?? -Infinity) > FRESH[key];
  st.seen[key] = at;
  if (key !== 'errors') {
    const before = gap ? undefined : st.streaks[key];
    if (failed) st.streaks[key] = { n: (before?.n ?? 0) + 1, since: before?.since ?? at };
    else delete st.streaks[key];
  }
  const inc = st.incidents[key];
  const level = levelOf(st, key, at);
  if (level === 'raise') {
    if (inc) { inc.okSince = null; inc.recovered = null; }
    else st.incidents[key] = { since: key === 'errors' ? at : st.streaks[key]!.since, okSince: null, recovered: null, told: null };
  } else if (!inc || inc.recovered !== null) {
    // 沒有這種狀況，或已經確定恢復、只等「已恢復」送到
  } else if (level === 'hold') {
    inc.okSince = null;
  } else {
    if (inc.okSince === null || gap) inc.okSince = at;
    if (at - inc.okSince < RECOVER[key]) return;
    // 從頭到尾都沒通知出去的，好了也不用說
    if (inc.told === null) delete st.incidents[key];
    else inc.recovered = at;
  }
}

/** 把一份回報記進狀態（就地更新） */
export function applyReport(st: AlertState, report: Report, now: number): void {
  if (now - Math.max(st.checkedAt ?? now, st.jobsAt ?? 0) > KEEP_MS) Object.assign(st, { incidents: {}, streaks: {}, snapshot: null });
  for (const key of KEYS) if (now - (st.incidents[key]?.recovered ?? now) > KEEP_MS) delete st.incidents[key];
  if (report.from === 'watch') st.checkedAt = now; else st.jobsAt = now;
  const { db, ...others } = report.outcomes;
  if (db && isNews(st, 'db', db.at, now)) observe(st, 'db', db.at, db.result === 'failed');
  if (st.streaks.db) {
    // 資料庫連不上：其他的都看不準，這一份裡的不收。事故留著，等連上之後有新的觀測再判斷
    for (const key of KEYS) { const inc = st.incidents[key]; if (key !== 'db' && inc && inc.recovered === null) inc.okSince = null; }
    return;
  }
  for (const [key, seen] of Object.entries(others) as [JobKey, Seen][]) {
    if (!isNews(st, key, seen.at, now)) continue;
    if (key === 'check' && report.snapshot) { st.snapshot = report.snapshot; st.snapshotAt = seen.at; }
    observe(st, key, seen.at, seen.result === 'failed');
    if (key === 'check' && report.snapshot) observe(st, 'errors', seen.at, false);
  }
}

type Kind = 'new' | 'remind' | 'recovered';
export interface Plan { items: { key: AlertKey; kind: Kind }[]; text: string }

function dueKind(st: AlertState, key: AlertKey, now: number): Kind | null {
  const inc = st.incidents[key];
  if (!inc || now - (st.seen[key] ?? -Infinity) > FRESH[key]) return null;
  // 資料庫連不上時只說資料庫：其他的數字都是連不上之前的
  if ((st.streaks.db && key !== 'db') || (st.streaks.check && key === 'errors')) return null;
  if (inc.recovered !== null) return 'recovered';
  if (inc.okSince !== null) return null;
  if (inc.told === null) return now - (st.told[key] ?? -Infinity) >= COOLDOWN_MS ? 'new' : null;
  return now - inc.told >= (isLive(st, now) ? REMIND_LIVE_MS : REMIND_IDLE_MS) ? 'remind' : null;
}

const retryIn = (fails: number): number => Math.min(RETRY_MS * 2 ** fails, RETRY_MAX_MS);

/**
 * 現在該送什麼；沒有就回 null。同一次檢查的幾件事合成一則。
 * 會先記下「這一則算一次、送失敗要隔一陣子再試」：呼叫的人存好狀態再送，中途斷掉也不會每分鐘重送。
 */
export function planSend(st: AlertState, now: number, deployEnv?: string): Plan | null {
  st.sends = st.sends.filter((t) => now - t < HOUR);
  if (now < st.retryAt || st.sends.length >= MAX_PER_HOUR) return null;
  const items = KEYS.flatMap((key) => { const kind = dueKind(st, key, now); return kind ? [{ key, kind }] : []; });
  if (items.length === 0) return null;
  st.sends.push(now);
  st.retryAt = now + retryIn(st.fails);
  const parts = items.map((i) => section(st, i.key, i.kind, now));
  if (st.sends.length >= MAX_PER_HOUR) parts.push('這一小時的通知到上限了，接下來先不送。請直接到平台後台看。');
  return { items, text: clip([header(deployEnv), ...parts].join('\n\n')) };
}

/** 送完之後記結果（就地更新） */
export function settleSend(st: AlertState, plan: Plan, result: SendResult, now: number): void {
  st.last = { at: now, kind: 'alert', result };
  if (result !== 'ok') { st.retryAt = now + retryIn(st.fails); st.fails += 1; return; }
  st.retryAt = 0;
  st.fails = 0;
  for (const { key, kind } of plan.items) {
    if (kind === 'recovered') { delete st.incidents[key]; continue; }
    st.incidents[key]!.told = now;
    st.told[key] = now;
  }
}

/** 該說但還沒送到的（送失敗、到上限、還在冷卻）：平台後台列出來 */
export const waiting = (st: AlertState): string[] => KEYS.flatMap((key) => {
  const inc = st.incidents[key];
  if (inc?.recovered) return [`已恢復：${WHAT[key]}`];
  return inc && inc.told === null && inc.okSince === null ? [`出狀況：${WHAT[key]}`] : [];
});

/** 還能不能送測試；能送就記一次 */
export function allowTest(st: AlertState, now: number): boolean {
  st.tests = st.tests.filter((t) => now - t < TEST_WINDOW_MS);
  if (st.tests.length >= TEST_LIMIT) return false;
  st.tests.push(now);
  return true;
}

// ---- 文字
/** 正式環境不加標記；沒有設定環境的也要看得出來 */
const envMark = (deployEnv?: string): string =>
  deployEnv === 'production' ? '' : deployEnv === 'staging' ? '【測試環境】' : '【沒有標明環境】';
const header = (deployEnv?: string): string => `${envMark(deployEnv)}發發互動系統通知`;
const clip = (text: string): string => (text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}…` : text);

/** 台北時間的「月/日 時:分」 */
const at = (ms: number): string => taipeiDateTime(new Date(ms)).slice(5, 16).replace('-', '/');
const lasted = (ms: number): string => {
  const min = Math.max(1, Math.round(ms / MIN));
  return min < 60 ? `${min} 分鐘` : min % 60 ? `${Math.floor(min / 60)} 小時 ${min % 60} 分鐘` : `${min / 60} 小時`;
};

/** 活動代碼是系統產生的英數字；不是這個樣子的不放進通知 */
const safeCode = (code: string): boolean => /^[a-z0-9-]{1,32}$/i.test(code);
const listCodes = (items: string[], total: number): string =>
  `${items.slice(0, MAX_CODES).join('、')}${total > MAX_CODES ? ` 等 ${total} 場` : ''}`;

const WHAT: Record<AlertKey, string> = {
  db: '資料庫連不上',
  errors: '系統錯誤變多',
  open: '定時開放報到的排程失敗，設定的時間到了可能不會自己開放',
  expire: '每分鐘的排程失敗（活動到期轉成唯讀）',
  retention: '到期的資料沒有刪除完',
  wipe: '活動房間的暫存資料沒有清乾淨',
  check: '讀不到錯誤紀錄，現在看不出有沒有其他狀況',
};
const LOOK = '平台後台（/app/platform）的「今日活動」，展開「最近的錯誤」';
const NEXT: Record<AlertKey, string> = {
  db: '平台後台這時可能也打不開。請現場先切到離線進行，再看資料庫服務的狀態；恢復後到平台後台（/app/platform）的「今日活動」確認。',
  errors: `看${LOOK}，並問現場有沒有受影響。`,
  open: `今天有活動的，請主辦到後台「現場」的「報到」按「開放報到」。再看${LOOK}，找來源是「排程」的。`,
  expire: `看${LOOK}，找來源是「排程」的。`,
  retention: `看${LOOK}，找來源是「排程」的。下一個整點過後會自動再刪一次。`,
  wipe: `看${LOOK}，找來源是「排程」的。下一個整點過後會自動再清一次。`,
  check: `看${LOOK}，找來源是「排程」的。`,
};

function affected(st: AlertState, key: AlertKey): string {
  const live = (st.snapshot?.live ?? []).filter(safeCode);
  const running = live.length > 0 ? `進行中的活動代碼：${listCodes(live, st.snapshot!.liveTotal)}` : '現在沒有進行中的活動';
  if (key === 'db') return `全部活動。${st.snapshot ? `${running}（連不上之前的資料）` : '查不到有沒有進行中的活動'}。`;
  if (key === 'retention' || key === 'wipe') return `已經到期的活動，不影響現場。${running}。`;
  if (key !== 'errors' || !st.snapshot) return `${running}。`;
  const { last5, hour, events } = st.snapshot;
  const hit = events.filter((e) => safeCode(e.code)).map((e) => `${e.code}（${e.n} 次）`);
  return `最近 5 分鐘 ${last5} 次、最近 1 小時 ${hour} 次。${hit.length > 0 ? `出錯的活動代碼：${listCodes(hit, hit.length)}` : `分不出是哪一場；${running}`}。`;
}

function section(st: AlertState, key: AlertKey, kind: Kind, now: number): string {
  const inc = st.incidents[key]!;
  if (kind === 'recovered') return `已恢復：${WHAT[key]}\n時間：${at(inc.since)} 到 ${at(inc.okSince!)}（${lasted(inc.okSince! - inc.since)}）`;
  return [
    kind === 'new' ? `出狀況：${WHAT[key]}` : `還沒好：${WHAT[key]}（已經 ${lasted(now - inc.since)}）`,
    `開始：${at(inc.since)}`,
    `影響：${affected(st, key)}`,
    `接下來：${NEXT[key]}`,
  ].join('\n');
}

export const testText = (deployEnv: string | undefined, now: number): string =>
  `${header(deployEnv)}\n\n這是一則測試，系統沒有出狀況。\n時間：${at(now)}\n收得到這一則，代表通知設定好了。`;
