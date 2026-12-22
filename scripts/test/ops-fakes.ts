import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 正式環境工具的測試替身：一個可以調整的「世界」，git、gh、supabase、wrangler、fetch、資料庫都從這裡回答。
// 沒準備回應的呼叫一律丟錯，測試不可能真的連外。

export const HEAD = 'c'.repeat(40);
export const OLD = '1'.repeat(40);
const POOLER = 'aws-1-ap-northeast-1.pooler.supabase.com';
export const production = { environment: 'production', url: 'https://live.example.test', accountId: 'acc-production', hyperdriveId: 'ab'.repeat(16), supabaseRef: 'prodref', dbHost: POOLER, dbCaFile: 'ca.pem', backupRecipient: [`age1${'q'.repeat(58)}`] };
export const staging = { environment: 'staging', url: 'https://staging.example.test', accountId: 'acc-staging', hyperdriveId: 'cd'.repeat(16), supabaseRef: 'stagref', dbHost: POOLER, backupRecipient: `age1${'p'.repeat(58)}` };
const prodSecrets = { cloudflareToken: 'prod-cf-token', supabaseToken: 'prod-sb-token', roomSecret: 'prod-room', dbPassword: 'prod-db-password' };
const stagingSecrets = { cloudflareToken: 'staging-cf-token', supabaseToken: 'staging-sb-token', roomSecret: 'staging-room', dbPassword: 'staging-db-password' };
/** 任何輸出都不能出現的字 */
export const SECRETS = [...Object.values(prodSecrets), ...Object.values(stagingSecrets),
  production.accountId, production.hyperdriveId, production.supabaseRef, staging.accountId, staging.hyperdriveId, staging.supabaseRef, POOLER, 'postgresql://', 'version-id-'];

const dir = mkdtempSync(join(tmpdir(), 'fafa-ops-test-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const SQL: Record<string, string> = {
  '00000000000001_a.sql': 'create table public.a (id int);\ndrop function app.old();\n',
  '00000000000002_b.sql': '-- drop table 只寫在說明裡\ncreate table public.b (id int);\ncreate function app.b() returns void language sql as $$ delete from public.b $$;\n',
};
for (const [name, sql] of Object.entries(SQL)) writeFileSync(join(dir, name), sql);

export function world() {
  const now = new Date('2027-01-20T04:00:00Z');
  return {
    now,
    interactive: true,
    answers: [`部署正式環境 ${HEAD.slice(0, 7)}`] as string[],
    production: { ...production }, staging: { ...staging }, secrets: { ...prodSecrets },
    files: Object.keys(SQL).map((file) => ({ version: file.split('_')[0]!, file, path: join(dir, file) })),
    git: { dirty: '', branch: 'main', remote: HEAD },
    ci: {
      fails: false,
      runs: [{ databaseId: 1, status: 'completed', conclusion: 'success', event: 'push', createdAt: '2027-01-01T00:00:00Z' }],
      jobs: ['型別與單元測試', '流程測試 1/2', '流程測試 2/2', '版面檢查'].map((name) => ({ name, conclusion: 'success' })),
      jobsOf: {} as Record<number, { name: string; conclusion: string }[]>,
    },
    stagingVersion: HEAD as string | null,
    /** 正式環境線上的版本；null 表示照部署的結果 */
    deployed: null as string | null,
    /** /api/ops/deploy-check 的回答；null 表示還沒部署過（404） */
    guard: { ok: true, reason: null } as { ok: boolean; reason: string | null } | null,
    hyperdrive: { caching: { disabled: true }, origin_connection_limit: 10, origin: { host: POOLER, user: `fafa_app.${production.supabaseRef}` } },
    workerSecrets: ['ROOM_SECRET', 'SUPABASE_URL', 'SUPABASE_PUBLISHABLE_KEY'],
    schedules: [{ cron: '* * * * *' }],
    subdomain: { enabled: false, previews_enabled: false },
    auth: {
      rate_limit_email_sent: 100, rate_limit_otp: 30, rate_limit_verify: 30, rate_limit_token_refresh: 150, mailer_otp_exp: 600, mailer_otp_length: 6,
      external_anonymous_users_enabled: false, smtp_host: 'smtp.example.test' as string | null,
    },
    pages: {} as Record<string, number>,
    home: '<html></html>',
    headers: {
      'content-security-policy': "default-src 'self'; frame-ancestors 'none'", 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
      'permissions-policy': 'camera=(self)', 'strict-transport-security': 'max-age=31536000',
    } as Record<string, string>,
    db: {
      down: false,
      applied: ['00000000000001'] as string[],
      events: [] as { code: string; status: string; date: string; starts_at: Date | null }[],
      lastRun: 20 as number | null,
      role: { strong: false, login: true, groups: 0, owned: 0 },
      tables: [{ t: 'events', rls: true, registered: true }],
      open: [] as string[],
      /** 有欄位層級授權的表、資料庫裡的觸發 */
      columns: [] as string[],
      triggers: ['draws', 'draw_actions', 'winners', 'winner_actions', 'prize_claims'].map((t) => ({ t, name: `${t}_append_only`, enabled: true, internal: false })),
    },
    pushFails: null as 'dry' | 'real' | 'silent' | null,
    pushNames: null as string[] | null,
    buildStatus: 0, wranglerStatus: 0, rollbackIgnored: false,
    onBuild: () => {},
    versions: [
      { id: 'version-id-2', metadata: { created_on: '2027-01-01T00:00:00Z' }, annotations: { 'workers/message': 'commit 2222222' } },
      { id: 'version-id-1', metadata: { created_on: '2027-01-02T00:00:00Z' }, annotations: { 'workers/message': 'commit 1111111' } },
      { id: 'version-id-x', metadata: { created_on: '2027-01-03T00:00:00Z' }, annotations: { 'workers/message': '改了一個密鑰' } },
      { id: 'version-id-c1', metadata: { created_on: '2027-01-04T00:00:00Z' }, annotations: { 'workers/message': 'commit ccccccc' } },
      { id: 'version-id-c2', metadata: { created_on: '2027-01-05T00:00:00Z' }, annotations: { 'workers/message': 'commit ccccccc' } },
    ],
    // 紀錄
    out: [] as string[], asked: [] as string[], calls: [] as string[], methods: [] as string[],
    runs: [] as { cmd: string; args: string[]; opts: { env?: Record<string, string>; bare?: boolean } }[],
    wranglerRan: false,
    /** 這台電腦有沒有正式環境設定檔 */
    hasProduction: true,
    load(this: void, _environment: string, _opts?: { optional?: boolean }): unknown { return undefined; },
  };
}
export type World = ReturnType<typeof world>;

export function fakeIo(w: World) {
  w.load = (environment, opts) => {
    if (environment === 'production' && !w.hasProduction) { if (opts?.optional) return null; throw new Error('找不到正式環境設定檔'); }
    const [config, secrets] = environment === 'production' ? [w.production, w.secrets] : [w.staging, stagingSecrets];
    return { ...config, caPath: environment === 'production' ? '/ca.pem' : null, secret: (n: string) => (secrets as Record<string, string>)[n] };
  };
  const ok = (out = '') => ({ status: 0, out, err: '', missing: false });
  const bad = (err = '', status = 1) => ({ status, out: '', err, missing: false });

  function git(args: string): ReturnType<typeof ok> {
    if (args === 'status --porcelain') return ok(w.git.dirty);
    if (args === 'rev-parse --abbrev-ref HEAD') return ok(`${w.git.branch}\n`);
    if (args === 'rev-parse HEAD') return ok(`${HEAD}\n`);
    if (args === 'ls-remote origin refs/heads/main') return ok(w.git.remote ? `${w.git.remote}\trefs/heads/main\n` : '');
    if (args === 'rev-parse --verify 1111111^{commit}') return ok(`${OLD}\n`);
    if (args.startsWith(`diff --name-only --diff-filter=A ${OLD}..${HEAD}`)) return ok('supabase/migrations/00000000000002_b.sql\n');
    if (args.startsWith(`show ${HEAD}:`)) return ok(SQL['00000000000002_b.sql']);
    throw new Error(`沒有準備這個 git 指令：${args}`);
  }
  function run(cmd: string, args: string[], opts: World['runs'][number]['opts'] = {}) {
    const line = args.join(' ');
    if (cmd === 'supabase' && line === 'status -o json') return ok('{"DB_URL":"postgresql://postgres:postgres@127.0.0.1:1/postgres"}');
    w.calls.push(`${cmd} ${line}`);
    w.runs.push({ cmd, args, opts });
    if (cmd === 'git') return git(line);
    if (cmd === 'gh') {
      if (w.ci.fails) return bad('gh: not logged in');
      if (line.startsWith(`run list --commit ${HEAD} --workflow test.yml`)) return ok(JSON.stringify(w.ci.runs));
      if (args[1] === 'view') return ok(JSON.stringify({ jobs: w.ci.jobsOf[Number(args[2])] ?? w.ci.jobs }));
    }
    if (cmd === 'npm' && line === 'run build') { w.onBuild(); return w.buildStatus ? bad('build failed') : ok(); }
    if (cmd === 'supabase' && line.startsWith('db push')) {
      const dry = args.includes('--dry-run');
      if (w.pushFails === (dry ? 'dry' : 'real')) return bad('ERROR: relation "secret" does not exist (SQLSTATE 42P01)');
      const pending = w.files.filter((f) => !w.db.applied.includes(f.version));
      if (!dry && w.pushFails !== 'silent') w.db.applied = w.files.map((f) => f.version);
      return ok(`Target: custom Postgres\n${JSON.stringify({ dryRun: dry, migrations: w.pushNames ?? pending.map((f) => f.file) })}\n`);
    }
    if (cmd === 'npx' && line.startsWith('wrangler deploy ')) {
      w.wranglerRan = w.wranglerStatus === 0;
      return w.wranglerStatus ? bad(`failed for account ${production.accountId}, hyperdrive ${production.hyperdriveId}`) : ok();
    }
    if (cmd === 'npx' && line.startsWith('wrangler versions list --json')) return ok(JSON.stringify(w.versions));
    if (cmd === 'npx' && line.startsWith('wrangler rollback ')) { if (!w.rollbackIgnored) w.deployed = OLD; return ok(); }
    throw new Error(`沒有準備這個指令：${cmd} ${line}`);
  }

  async function fetchFake(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const url = new URL(String(input));
    w.calls.push(`fetch ${url}`);
    w.methods.push(init.method ?? 'GET');
    const isProduction = [production.accountId, production.supabaseRef].some((x) => url.pathname.includes(x));
    if (url.host === 'api.cloudflare.com') {
      const reply = (result: unknown) => Response.json({ success: true, result });
      if (url.pathname.includes('/hyperdrive/configs/')) return reply(isProduction ? w.hyperdrive : { ...w.hyperdrive, origin: { host: POOLER, user: `fafa_app.${staging.supabaseRef}` } });
      if (url.pathname.endsWith('/scripts/fafa-live/secrets')) return reply(w.workerSecrets.map((name) => ({ name, type: 'secret_text' })));
      if (url.pathname.endsWith('/scripts/fafa-live/schedules')) return reply({ schedules: w.schedules });
      if (url.pathname.endsWith('/scripts/fafa-live/subdomain')) return reply(w.subdomain);
    }
    if (url.host === 'api.supabase.com') {
      if (url.pathname.endsWith('/api-keys')) return Response.json([{ type: 'publishable', api_key: 'sb_publishable_x' }]);
      if (url.pathname.endsWith('/config/auth')) return w.auth ? Response.json({ ...w.auth, site_url: isProduction ? production.url : staging.url }) : new Response('', { status: 403 });
    }
    if (url.host === 'staging.example.test' && url.pathname === '/api/health') return w.stagingVersion ? Response.json({ ok: true, version: w.stagingVersion }) : new Response('', { status: 503 });
    if (url.host === 'staging.example.test' && url.pathname === '/') return new Response(w.home, { headers: w.headers });
    if (url.host === 'live.example.test') {
      if (url.pathname === '/api/health') return Response.json({ ok: true, version: w.deployed ?? (w.wranglerRan ? HEAD : OLD) });
      if (url.pathname === '/api/ops/deploy-check') return w.guard || w.wranglerRan ? Response.json(w.guard ?? { ok: true }) : new Response('', { status: 404 });
      return new Response(url.pathname === '/' ? w.home : '<html></html>', { status: w.pages[url.pathname] ?? 200, headers: w.headers });
    }
    throw new Error('沒有準備這個網址的回應');
  }

  return {
    run, fetch: fetchFake,
    ask: async (q: string) => { w.asked.push(q); return w.answers.shift() ?? ''; },
    sleep: async () => {}, now: () => w.now, log: (line = '') => { w.out.push(line); }, interactive: () => w.interactive,
  };
}

/** 假的資料庫連線：看查詢裡的關鍵字回答 */
export function fakeDatabase(w: World) {
  return async (_conn: unknown, fn: (q: (text: string) => Promise<unknown[]>) => Promise<unknown>) => {
    if (w.db.down) throw Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:5432'), { code: 'ECONNREFUSED' });
    return fn(async (text) => {
      if (text.includes("to_regclass('supabase_migrations")) return [{ ok: w.db.applied.length > 0 }];
      if (text.startsWith('select version from supabase_migrations')) return w.db.applied.map((version) => ({ version }));
      if (text.includes('to_regprocedure(')) return [{ ready: true }];
      if (text.includes('app.deploy_window_events() w')) return w.db.events;
      if (text.includes("kind = 'run'")) return [{ minutes: w.db.lastRun }];
      if (text.includes('pg_auth_members')) return [w.db.role];
      if (text.includes('relrowsecurity')) return w.db.tables;
      if (text.includes('has_function_privilege')) return w.db.open.map((proname) => ({ proname }));
      if (text.includes('has_any_column_privilege')) return w.db.columns.map((t) => ({ t }));
      if (text.includes('tgenabled')) return w.db.triggers;
      if (text.includes('has_table_privilege')) return [];
      throw new Error(`沒有準備這個查詢：${text.slice(0, 80)}`);
    });
  };
}
