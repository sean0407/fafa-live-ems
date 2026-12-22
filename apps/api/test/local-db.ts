import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { afterAll, beforeAll } from 'vitest';

/** 本機 Supabase 的位置（`npm run db:start` 之後才有）。 */
export const local = (() => {
  const s = JSON.parse(execFileSync('supabase', ['status', '-o', 'json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  return { apiUrl: s.API_URL as string, publishableKey: s.PUBLISHABLE_KEY as string, secretKey: s.SECRET_KEY as string, dbUrl: s.DB_URL as string };
})();

/** 用應用程式角色 fafa_app 連線，跟 Worker 一樣受資料列權限限制。 */
export async function asApp<T>(ctx: { userId?: string; orgId?: string }, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const url = new URL(local.dbUrl);
  url.username = 'fafa_app';
  url.password = 'fafa_app_local_only';
  const c = new pg.Client({ connectionString: url.toString() });
  await c.connect();
  try {
    await c.query('begin');
    if (ctx.userId) await c.query("select set_config('app.user_id', $1, true)", [ctx.userId]);
    if (ctx.orgId) await c.query("select set_config('app.org_id', $1, true)", [ctx.orgId]);
    const r = await fn(c);
    await c.query('commit');
    return r;
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw e;
  } finally {
    await c.end();
  }
}

/** 用資料庫管理者身分查詢（只給測試準備資料與檢查結果用）。 */
export async function asAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: local.dbUrl });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/**
 * 會執行「整個資料庫都掃」的排程（過期轉唯讀、到期刪除）的測試檔用：這幾個檔輪流跑，不會改到彼此的活動。
 * 拿到鎖之後先清掉 2002 年以前的活動（上一個檔案或上一次留下的），排程的筆數斷言才準。只動本機測試資料庫。
 */
export function ownsPastEvents(): void {
  const lock = new pg.Client({ connectionString: local.dbUrl });
  beforeAll(async () => {
    await lock.connect();
    await lock.query('select pg_advisory_lock(20021231)');
    await lock.query("delete from events where event_date < '2002-01-01' or created_at < '2002-01-01'");
  }, 120_000);
  // 連線關掉，鎖就放開
  afterAll(async () => { await lock.end(); });
}

export interface TestUser {
  id: string;
  email: string;
  /** 登入後的憑證，打 API 時放在 authorization 標頭 */
  token: string;
}

/** 在本機 Supabase Auth 建一個信箱已驗證的使用者並登入。 */
export async function createUser(label = 'u', opts: { confirmed?: boolean } = {}): Promise<TestUser> {
  const email = `${label}-${crypto.randomUUID().slice(0, 12)}@example.test`;
  const password = crypto.randomUUID();
  const admin = { apikey: local.secretKey, authorization: `Bearer ${local.secretKey}`, 'content-type': 'application/json' };
  const made = await fetch(`${local.apiUrl}/auth/v1/admin/users`, {
    method: 'POST', headers: admin, body: JSON.stringify({ email, password, email_confirm: opts.confirmed ?? true }),
  });
  if (!made.ok) throw new Error(`建立測試使用者失敗 ${made.status} ${await made.text()}`);
  const { id } = (await made.json()) as { id: string };
  // 信箱沒驗證的帳號不能登入，只拿來測資料庫規則
  if (opts.confirmed === false) return { id, email, token: '' };
  const login = await fetch(`${local.apiUrl}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: { apikey: local.publishableKey, 'content-type': 'application/json' }, body: JSON.stringify({ email, password }),
  });
  if (!login.ok) throw new Error(`測試使用者登入失敗 ${login.status} ${await login.text()}`);
  const { access_token } = (await login.json()) as { access_token: string };
  return { id, email, token: access_token };
}
