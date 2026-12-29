import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 正式環境工具的測試替身：一個可以調整的「世界」，git、gh、supabase、wrangler、fetch、資料庫都從這裡回答。
// 沒準備回應的呼叫一律丟錯，測試不可能真的連外。

export const HEAD = 'c'.repeat(40);
export const OLD = '1'.repeat(40);
export const OLDER = '2'.repeat(40);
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

const deployment = (day: string, id: string) => ({ created_on: `${day}T00:00:00Z`, versions: [{ version_id: id, percentage: 100 }] });
export const bindings = (commit: string, hyperdrive = production.hyperdriveId, env = 'production') => [
  { type: 'plain_text', name: 'BUILD_COMMIT', text: commit }, { type: 'plain_text', name: 'DEPLOY_ENV', text: env }, { type: 'hyperdrive', name: 'HYPERDRIVE', id: hyperdrive }, { type: 'secret_text', name: 'ROOM_SECRET' },
];

export interface RestoreState { status: string; todo: string[]; detail: object; claim?: string | null; claim_commit?: string | null; claim_minutes?: number | null }
export const restored = (status: string, more: Partial<RestoreState> = {}): RestoreState => ({ status, todo: ['a'], detail: {}, claim: null, claim_commit: null, claim_minutes: null, ...more });

/** 還原狀態的寫入，照真的條件更新：條件不符就是零筆。給所有假資料庫共用 */
export function restoreWrites(db: { state?: RestoreState | null; finishFails?: boolean }, text: string, values: unknown[] = []): unknown[] | null {
  const s = db.state;
  if (text.includes("set status = 'deploying'")) {
    const ok = s && (text.includes("status = 'confirmed' and $3") ? s.status === 'confirmed' && values[2] === null : s.status === 'deploying' && (!text.includes('claim = $3') || s.claim === values[2]));
    if (!ok) return [];
    Object.assign(s, { status: 'deploying', claim: values[0], claim_commit: values[1], claim_minutes: 0 });
    return [{ status: 'deploying' }];
  }
  if (text.startsWith("select status from fafa_restore.state where status = 'deploying'")) return s?.status === 'deploying' && s.claim === values[0] ? [{ status: 'deploying' }] : [];
  if (text.includes("set status = 'deployed'")) {
    if (db.finishFails) throw Object.assign(new Error('connection lost'), { code: 'ECONNRESET' });
    if (s?.status !== 'deploying' || s.claim !== values[0]) return [];
    s.status = 'deployed';
    return [{ status: 'deployed' }];
  }
  return null;
}

export function world() {
  const now = new Date('2027-01-20T04:00:00Z');
  return {
    now,
    interactive: true,
    answers: [`部署正式環境 ${HEAD.slice(0, 7)}`] as string[],
    production: { ...production }, staging: { ...staging }, secrets: { ...prodSecrets },
    files: Object.keys(SQL).map((file) => ({ version: file.split('_')[0]!, file, path: join(dir, file) })),
    /** ancestors：這幾個 commit 是現在這版的祖先（由新到舊）；wrangler：各 commit 的 wrangler.jsonc */
    git: { dirty: '', branch: 'main', remote: HEAD, ancestors: [OLD, OLDER], wrangler: {} as Record<string, string> },
    gitDiff: 'supabase/migrations/00000000000002_b.sql\n',
    ci: {
      fails: false,
      runs: [{ databaseId: 1, status: 'completed', conclusion: 'success', event: 'push', createdAt: '2027-01-01T00:00:00Z', headBranch: 'main', headSha: HEAD }],
      jobs: ['型別與單元測試', '流程測試 1/4 前半', '流程測試 1/4 後半', '流程測試 2/4', '流程測試 3/4', '流程測試 4/4', '版面檢查'].map((name) => ({ name, conclusion: 'success' })),
      jobsOf: {} as Record<number, { name: string; conclusion: string }[]>,
    },
    stagingVersion: HEAD as string | null,
    /** 正式環境線上的版本；null 表示照部署的結果 */
    deployed: null as string | null,
    /** /api/ops/deploy-check 的回答；null 表示沒有這個端點（404），數字是狀態碼，'down' 是連不上，'slow' 是太久沒回 */
    guard: { ok: true, reason: null } as { ok: unknown; reason: unknown } | number | 'down' | 'slow' | null,
    /** 部署之後端點的回答（沒設就照 guard）；stale：先回幾次舊版留在暫存裡的答案 */
    after: undefined as { ok: unknown; reason: unknown } | number | undefined,
    stale: 0,
    /** 查資料庫的請求有沒有轉到靠近資料庫的那一份 */
    near: true,
    hyperdrive: { caching: { disabled: true }, origin_connection_limit: 10, origin: { host: POOLER, port: 5432, database: 'postgres', user: `fafa_app.${production.supabaseRef}` } },
    workerSecrets: ['ROOM_SECRET', 'SUPABASE_URL', 'SUPABASE_PUBLISHABLE_KEY'],
    schedules: [{ cron: '* * * * *' }],
    subdomain: { enabled: false, previews_enabled: false },
    auth: {
      rate_limit_email_sent: 100, rate_limit_otp: 30, rate_limit_verify: 30, rate_limit_token_refresh: 150, mailer_otp_exp: 600, mailer_otp_length: 6,
      mailer_autoconfirm: false, external_anonymous_users_enabled: false, smtp_host: 'smtp.example.test' as string | null,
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
      /** 有檢查活動的函式、有應用資料、還原狀態 */
      guardFunction: true, filled: true,
      state: null as RestoreState | null,
      /** 哪些表有資料（filled 是 true 時）、刪除紀錄裡有沒有活動 */
      filledTables: ['public.events'], usedBefore: false,
      /** 記下「已經部署過」的時候斷線 */
      finishFails: false,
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
    buildStatus: 0, wranglerStatus: 0, rollbackIgnored: false, rollbackSays: '',
    onBuild: () => {},
    /** 真的套用 migration 的時候 */
    onPush: () => {},
    /** 每問完一次問題之後 */
    onAsk: () => {}, onSleep: (_ms: number) => {},
    slept: [] as number[],
    /** 讀不到綁定的版本 */
    unreadable: [] as string[],
    /** Cloudflare 的部署紀錄；數字是錯誤代碼（10007：沒有這個 Worker）；物件是原樣的回答 */
    history: [
      deployment('2027-01-01', 'version-id-2'), deployment('2027-01-02', 'version-id-1'),
      // 改了一個密鑰：同一個 commit 的新版本
      deployment('2027-01-04', 'version-id-c1'), deployment('2027-01-05', 'version-id-c2'),
    ] as { created_on: string; versions: { version_id: string; percentage: number }[] }[] | number | { status: number; body: unknown },
    bindings: {
      'version-id-2': bindings(OLDER), 'version-id-1': bindings(OLD), 'version-id-c1': bindings(HEAD), 'version-id-c2': bindings(HEAD),
    } as Record<string, Record<string, string>[] | undefined>,
    // 紀錄
    out: [] as string[], asked: [] as string[], calls: [] as string[], methods: [] as string[],
    runs: [] as { cmd: string; args: string[]; opts: { env?: Record<string, string>; bare?: boolean } }[],
    wranglerRan: false, configSeen: '',
    /** 緊急放行的紀錄檔：寫進去的每一行；寫不進去的情況（第幾次開始） */
    logged: [] as Record<string, unknown>[], logFailsFrom: Infinity,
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
    return { ...config, caPath: environment === 'production' ? '/ca.pem' : null, logPath: `/config/${environment}-emergency.jsonl`, secret: (n: string) => (secrets as Record<string, string>)[n] };
  };
  const ok = (out = '') => ({ status: 0, out, err: '', missing: false });
  const bad = (err = '', status = 1) => ({ status, out: '', err, missing: false });

  function git(args: string): ReturnType<typeof ok> {
    if (args === 'status --porcelain') return ok(w.git.dirty);
    if (args === 'rev-parse --abbrev-ref HEAD') return ok(`${w.git.branch}\n`);
    if (args === 'rev-parse HEAD') return ok(`${HEAD}\n`);
    if (args === 'ls-remote origin refs/heads/main') return ok(w.git.remote ? `${w.git.remote}\trefs/heads/main\n` : '');
    const known = /^rev-parse --verify --quiet (\w+)\^\{commit\}$/.exec(args);
    if (known) { const hits = [HEAD, OLD, OLDER].filter((c) => c.startsWith(known[1]!)); return hits.length === 1 ? ok(`${hits[0]}\n`) : bad(); }
    const [, a, b] = /^merge-base --is-ancestor (\S+) (\S+)$/.exec(args) ?? [];
    if (a && b) { const line = [HEAD, ...w.git.ancestors]; return line.includes(b) && line.indexOf(a) >= line.indexOf(b) ? ok() : bad(); }
    const config = /^show (\S+):apps\/api\/wrangler\.jsonc$/.exec(args);
    if (config) return ok(w.git.wrangler[config[1]!] ?? '{ "migrations": [{ "tag": "v1" }, { "tag": "v2" }] }');
    if (/^diff --name-only --diff-filter=A \w+\.\.\w+ -- supabase\/migrations$/.test(args)) return ok(w.gitDiff);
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
      if (line.startsWith(`run list --commit ${HEAD} --branch main --workflow test.yml`)) return ok(JSON.stringify(w.ci.runs));
      if (args[1] === 'view') return ok(JSON.stringify({ jobs: w.ci.jobsOf[Number(args[2])] ?? w.ci.jobs }));
    }
    if (cmd === 'npm' && line === 'run build') { w.onBuild(); return w.buildStatus ? bad('build failed') : ok(); }
    if (cmd === 'supabase' && line.startsWith('db push')) {
      const dry = args.includes('--dry-run');
      if (w.pushFails === (dry ? 'dry' : 'real')) return bad('ERROR: relation "secret" does not exist (SQLSTATE 42P01)');
      if (!dry) w.onPush();
      const pending = w.files.filter((f) => !w.db.applied.includes(f.version));
      if (!dry && w.pushFails !== 'silent') w.db.applied = w.files.map((f) => f.version);
      return ok(`Target: custom Postgres\n${JSON.stringify({ dryRun: dry, migrations: w.pushNames ?? pending.map((f) => f.file) })}\n`);
    }
    if (cmd === 'npx' && line.startsWith('wrangler deploy ')) {
      w.configSeen = readFileSync(args[args.indexOf('--config') + 1]!, 'utf8');
      w.wranglerRan = w.wranglerStatus === 0;
      return w.wranglerStatus ? bad(`failed for account ${production.accountId}, hyperdrive ${production.hyperdriveId}`) : ok();
    }
    if (cmd === 'npx' && line.startsWith('wrangler rollback ')) { if (!w.rollbackIgnored) w.deployed = w.bindings[args[2]!]!.find((b) => b.name === 'BUILD_COMMIT')!.text!; return ok(w.rollbackSays); }
    throw new Error(`沒有準備這個指令：${cmd} ${line}`);
  }

  /** 線上回的配對碼：最後送上去的設定檔裡的那一個 */
  const pair = () => /"DEPLOY_PAIR":"([^"]+)"/.exec(w.configSeen)?.[1] ?? null;
  async function fetchFake(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const url = new URL(String(input));
    w.calls.push(`fetch ${url}`);
    w.methods.push(init.method ?? 'GET');
    const isProduction = [production.accountId, production.supabaseRef].some((x) => url.pathname.includes(x));
    if (url.host === 'api.cloudflare.com') {
      const reply = (result: unknown) => Response.json({ success: true, result });
      if (url.pathname.includes('/hyperdrive/configs/')) return reply(isProduction ? w.hyperdrive : { ...w.hyperdrive, origin: { ...w.hyperdrive.origin, user: `fafa_app.${staging.supabaseRef}` } });
      if (url.pathname.endsWith('/scripts/fafa-live/deployments')) {
        if (typeof w.history === 'number') return Response.json({ success: false, errors: [{ code: w.history }] }, { status: w.history === 10000 ? 500 : 404 });
        return 'status' in w.history ? Response.json(w.history.body, { status: w.history.status }) : reply({ deployments: w.history });
      }
      const version = /\/scripts\/fafa-live\/versions\/([^/]+)$/.exec(url.pathname);
      if (version && w.unreadable.includes(version[1]!)) return Response.json({ success: false }, { status: 500 });
      if (version) return reply({ id: version[1], resources: { bindings: w.bindings[version[1]!] } });
      if (url.pathname.endsWith('/scripts/fafa-live/secrets')) return reply(w.workerSecrets && w.workerSecrets.map((name) => ({ name, type: 'secret_text' })));
      if (url.pathname.endsWith('/scripts/fafa-live/schedules')) return reply({ schedules: w.schedules });
      if (url.pathname.endsWith('/scripts/fafa-live/subdomain')) return reply(w.subdomain);
    }
    if (url.host === 'api.supabase.com') {
      if (url.pathname.endsWith('/api-keys')) return Response.json([{ type: 'publishable', api_key: 'sb_publishable_x' }]);
      if (url.pathname.endsWith('/config/auth')) return w.auth ? Response.json({ ...w.auth, site_url: isProduction ? production.url : staging.url }) : new Response('', { status: 403 });
    }
    if (url.host === 'staging.example.test' && url.pathname === '/api/health') return w.stagingVersion ? Response.json({ ok: true, version: w.stagingVersion }) : new Response('', { status: 503 });
    if (url.host === 'staging.example.test' && url.pathname === '/api/ops/deploy-check') return Response.json({ ok: true, reason: null, version: w.stagingVersion });
    if (url.host === 'staging.example.test' && url.pathname === '/') return new Response(w.home, { headers: w.headers });
    if (url.host === 'live.example.test') {
      if (url.pathname === '/api/health') return Response.json({ ok: true, version: w.deployed ?? (w.wranglerRan ? HEAD : OLD), deploy: pair() });
      if (url.pathname === '/api/pricing') return Response.json({ tiers: [] }, { headers: w.near ? { 'x-fafa-near': '1' } : {} });
      if (url.pathname === '/api/ops/deploy-check') {
        const version = w.deployed ?? (w.wranglerRan ? HEAD : OLD);
        const say = w.wranglerRan ? w.after ?? (typeof w.guard === 'object' && w.guard ? w.guard : { ok: true, reason: null }) : w.guard;
        if (say === 'down') throw new TypeError('fetch failed');
        if (say === 'slow') throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
        if (say === null) return new Response('', { status: 404 });
        if (typeof say === 'number') return Response.json({ ok: false, reason: null, version }, { status: say });
        if (w.wranglerRan && w.stale > 0) { w.stale -= 1; return Response.json({ ok: true, reason: null, version: OLD }); }
        return Response.json({ ...say, version, deploy: pair() });
      }
      return new Response(url.pathname === '/' ? w.home : '<html></html>', { status: w.pages[url.pathname] ?? 200, headers: w.headers });
    }
    throw new Error('沒有準備這個網址的回應');
  }

  return {
    run, fetch: fetchFake,
    append: (path: string, line: string) => {
      if (path !== '/config/production-emergency.jsonl') throw new Error(`沒有準備這個檔案：${path}`);
      if (w.logged.length >= w.logFailsFrom) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
      w.logged.push(JSON.parse(line)); w.calls.push('寫緊急放行紀錄');
    },
    ask: async (q: string) => { w.asked.push(q); const a = w.answers.shift() ?? ''; w.onAsk(); return a; },
    sleep: async (ms: number) => { w.slept.push(ms); w.onSleep(ms); }, now: () => w.now, log: (line = '') => { w.out.push(line); }, interactive: () => w.interactive,
  };
}

/** 假的資料庫連線：看查詢裡的關鍵字回答 */
export function fakeDatabase(w: World) {
  return async (_conn: unknown, fn: (q: (text: string, values?: unknown[]) => Promise<unknown[]>) => Promise<unknown>) => {
    if (w.db.down) throw Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:5432'), { code: 'ECONNREFUSED' });
    return fn(async (text, values) => {
      if (text.includes("to_regclass('supabase_migrations")) return [{ ok: w.db.applied.length > 0 }];
      if (text.startsWith('select version from supabase_migrations')) return w.db.applied.map((version) => ({ version }));
      if (text.includes("to_regclass('fafa_restore.state')")) return [{ ok: w.db.state !== null }];
      const wrote = restoreWrites(w.db, text, values);
      if (wrote) { if (text.startsWith('update')) w.calls.push(`資料庫：還原狀態 ${w.db.state!.status}`); return wrote; }
      if (text.includes('from fafa_restore.state')) return [w.db.state];
      if (text.includes("where c.relkind in ('r', 'p') and (n.nspname = 'public'")) return w.db.filledTables.map((name) => ({ name, columns: [], key: ['id'] }));
      if (text.includes('as used')) return [{ used: w.db.usedBefore }];
      if (text.startsWith('select exists (select 1 from "')) return [{ any: w.db.filled }];
      if (text.includes('to_regprocedure(')) return [{ ready: w.db.guardFunction }];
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
