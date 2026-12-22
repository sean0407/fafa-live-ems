import type { Env } from './env.js';
import { runEach } from './db.js';

// 錯誤紀錄（AC-OPS-04）：錯誤寫進資料庫，平台「今日活動」看得到；不存個資。
//
// * 只存「哪裡」（路由樣板，例如 /api/events/:id/search，或房間、排程的固定名稱）、錯誤種類、資料庫錯誤代碼，
//   和由代碼決定的固定說明。原始錯誤訊息一律不存（資料庫與 JSON 解析的錯誤訊息常把資料內容放進去）。
// * 錯誤風暴時不把資料庫拖垮：同一個 Worker 內，同一種錯誤 60 秒只寫一次、每分鐘最多 30 筆；
//   連線類的資料庫錯誤（資料庫本身出事）不寫資料庫，只記日誌；寫入 2 秒逾時。
//   資料庫端同一小時同一種錯誤合併成一列並累加次數（app.error_record）。
// * 節流時略過的次數記在記憶體，同一場活動下次寫入時一起加進每分鐘的筆數（app.error_count）：
//   系統通知（alert-rules.ts）靠它判斷錯誤是不是突然變多。最慢晚一分鐘；執行個體中途被收掉的那一點會少算。

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SOURCES = ['api', 'room', 'scheduled'] as const;
type Source = (typeof SOURCES)[number];

const CODE_TEXT: Record<string, string> = {
  '57014': '查詢逾時',
  '40001': '同時修改衝突（序列化失敗）',
  '40P01': '死結',
  '23505': '資料重複',
  '23503': '關聯的資料不存在',
  '23514': '資料不符合限制',
  '22P02': '格式不正確',
  '42501': '權限不足',
  '53300': '連線數已滿',
  'P0001': '資料庫規則擋下',
};

/** 資料庫本身出事（連不上、滿了、關機中）：這時候再寫資料庫只會更糟 */
export function isConnectionTrouble(name: string, code: string | null): boolean {
  if (code && /^(08|53|57P)/.test(code)) return true;
  return /connect|ECONN|ETIMEDOUT|socket/i.test(name);
}

/** 把一個錯誤變成可以安全存起來的一列：沒有原始訊息、只有種類與代碼 */
export function safeError(e: unknown): { name: string; code: string | null; message: string } {
  const err = e instanceof Error ? e : null;
  const rawName = err?.name ?? 'Error';
  const name = /^[A-Za-z][A-Za-z0-9_]{0,59}$/.test(rawName) ? rawName : 'Error';
  const rawCode = (e as { code?: unknown } | null)?.code;
  const code = typeof rawCode === 'string' && /^[0-9A-Z]{5}$/.test(rawCode) ? rawCode : null;
  const raw = err?.message ?? '';
  const message = code ? (CODE_TEXT[code] ?? `資料庫錯誤 ${code}`)
    : /timed? ?out|逾時/i.test(raw) ? '逾時'
    : '（原始訊息不記錄）';
  return { name, code, message };
}

const recent = new Map<string, number>();
let windowStart = 0;
let windowCount = 0;

/** 同一個 Worker 內的節流：同一種錯誤 60 秒一次、每分鐘最多 30 筆。回傳 true 表示這筆要寫。 */
export function allowRecord(key: string, now: number): boolean {
  if (now - windowStart >= 60_000) { windowStart = now; windowCount = 0; }
  const last = recent.get(key);
  if (last !== undefined && now - last < 60_000) return false;
  if (windowCount >= 30) return false;
  windowCount += 1;
  recent.set(key, now);
  if (recent.size > 500) for (const [k, t] of recent) if (now - t >= 60_000) recent.delete(k);
  return true;
}

/** 節流時略過、還沒寫進每分鐘筆數的次數，照活動分（分不出是哪一場的是空字串） */
const skipped = new Map<string, number>();
const addSkipped = (event: string, n: number): void => {
  // 活動編號來自網址，可能是亂填的：種類太多時併到「分不出是哪一場」
  const key = skipped.has(event) || skipped.size < 500 ? event : '';
  skipped.set(key, (skipped.get(key) ?? 0) + n);
};

/** 測試用：清掉節流狀態 */
export function resetErrorThrottle(): void {
  recent.clear(); skipped.clear(); windowStart = 0; windowCount = 0;
}

/**
 * 寫一筆錯誤紀錄。where 是路由樣板或固定名稱（不能放實際網址）；eventId 只接受編號格式。
 * 寫不進去只記日誌，不丟錯、不影響原本的回應。
 */
export async function recordError(env: Env, source: Source, where: string, e: unknown, eventId?: string | null): Promise<void> {
  const row = safeError(e);
  const path = where.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id').slice(0, 200);
  const event = eventId && UUID.test(eventId) ? eventId : null;
  console.error(JSON.stringify({ at: 'error', source, path, ...row }));
  if (isConnectionTrouble(row.name, row.code)) return;
  // 排程自己的失敗另外通知（alerts.ts），不算進筆數
  const counts = source !== 'scheduled';
  if (!allowRecord(`${source}|${path}|${row.name}|${row.code ?? ''}|${event ?? ''}`, Date.now())) {
    if (counts) addSkipped(event ?? '', 1);
    return;
  }
  let n = 0;
  if (counts) { n = 1 + (skipped.get(event ?? '') ?? 0); skipped.delete(event ?? ''); }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      runEach(env, [
        // 先記筆數：error_record 有全域的鎖，錯誤風暴時會排隊
        ...(n > 0 ? [{ text: 'select app.error_count($1, $2)', values: [event, n], done: () => { n = 0; } }] : []),
        { text: 'select app.error_record($1, $2, $3, $4, $5, $6)', values: [source, path, row.name, row.code, row.message, event] },
      ]),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 2000); }),
    ]);
  } catch {
    console.error(JSON.stringify({ at: 'error_record_failed' }));
  } finally {
    if (timer) clearTimeout(timer);
    // 筆數沒寫進去：留到下一次一起寫
    if (n > 0) addSkipped(event ?? '', n);
  }
}
