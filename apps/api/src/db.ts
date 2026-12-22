import pg from 'pg';
import type { Env } from './env.js';

export interface DbContext {
  orgId?: string | null;
  userId?: string | null;
}

export type Query = <R extends Record<string, unknown> = Record<string, unknown>>(
  text: string,
  values?: unknown[],
) => Promise<R[]>;

/**
 * 開一筆交易：開頭用 set_config(..., true) 設定目前的組織與使用者，
 * 這些設定只在這筆交易內有效，連線池不會把身分帶給下一個請求。
 */
export async function withTx<T>(env: Env, ctx: DbContext, fn: (q: Query) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: env.HYPERDRIVE.connectionString });
  await client.connect();
  try {
    await client.query('begin');
    await client.query(
      "select set_config('app.org_id', $1, true), set_config('app.user_id', $2, true)",
      [ctx.orgId ?? '', ctx.userId ?? ''],
    );
    const q: Query = async (text, values) => (await client.query(text, values)).rows;
    const result = await fn(q);
    await client.query('commit');
    return result;
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * 單一查詢、不開交易：只給不需要組織身分的呼叫（例如 security definer 函式）用。
 * 少了 begin、set_config、commit 三趟來回；資料庫在遠方時差很多（T03 實測）。
 */
export async function queryOnce<R extends Record<string, unknown>>(env: Env, text: string, values: unknown[]): Promise<R[]> {
  const client = new pg.Client({ connectionString: env.HYPERDRIVE.connectionString });
  await client.connect();
  try {
    return (await client.query(text, values)).rows as R[];
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * 有時限的單一查詢。資料庫端用 statement_timeout 在 ms 之後中止，這一端再多等 graceMs 就把連線關掉：
 * 不會這裡不等了、查詢還留在資料庫裡跑。set local 只在這筆交易有效，連線池不會帶給下一個請求。
 */
export async function queryWithin<R extends Record<string, unknown>>(env: Env, text: string, values: unknown[], ms: number, graceMs = 3_000): Promise<R[]> {
  const client = new pg.Client({ connectionString: env.HYPERDRIVE.connectionString });
  // 關掉還沒回應的連線時會有錯誤事件，沒人接會變成沒處理的例外
  client.on('error', () => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = async () => {
    await client.connect();
    await client.query('begin read only');
    await client.query(`set local statement_timeout = ${Math.max(1, Math.trunc(ms))}`);
    const { rows } = await client.query(text, values);
    await client.query('commit');
    return rows as R[];
  };
  const work = run();
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => {
      reject(new Error('資料庫沒有回應'));
      // 連線卡住時 end() 只會等對方，直接斷掉
      (client as unknown as { connection?: { stream?: { destroy?: () => void } } }).connection?.stream?.destroy?.();
    }, ms + graceMs); })]);
  } finally {
    clearTimeout(timer);
    work.catch(() => undefined);
    // 沒做完的交易隨連線關閉自動取消。不等它關完
    void client.end().catch(() => undefined);
  }
}

/** 同一條連線上依序做幾句，各自獨立（不是一筆交易，前一句的鎖不會留到下一句）：一句失敗不影響下一句。done 在每一句成功後呼叫。 */
export async function runEach(env: Env, list: { text: string; values: unknown[]; done?: () => void }[]): Promise<void> {
  const client = new pg.Client({ connectionString: env.HYPERDRIVE.connectionString });
  client.on('error', () => undefined);
  await client.connect();
  let failed: unknown;
  try {
    for (const q of list) {
      try { await client.query(q.text, q.values); q.done?.(); } catch (e) { failed ??= e; }
    }
  } finally {
    await client.end().catch(() => {});
  }
  if (failed) throw failed;
}
