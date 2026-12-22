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
