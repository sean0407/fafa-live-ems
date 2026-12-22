// 測試與正式環境的部署共用的部分：commit 檢查、Hyperdrive 檢查、密鑰與設定的暫存檔、讀回。
// 對外的呼叫（git、npm、wrangler、fetch）都從 io 進來（scripts/ops/io.mjs），測試換成假的。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PLACEHOLDER, POOLER_HOST } from './env-config.mjs';
import { ROOT } from './io.mjs';

/** 沒有還沒 commit 的改動。 */
export function assertClean(git) {
  if (git('status', '--porcelain')) throw new Error('有還沒 commit 的改動。');
}

/** 部署的內容要跟已 push 的 commit 一致；remoteMain 是 origin/main 現在的 commit。回傳這個 commit。 */
export function assertPushed(git, remoteMain) {
  const head = git('rev-parse', 'HEAD');
  if (head !== remoteMain()) throw new Error('目前的 commit 還沒 push 到 origin/main。');
  return head;
}

/** Hyperdrive 真的連到設定檔寫的那個 Supabase 專案的連線池，才算對的環境。 */
export function hyperdriveMatches(origin, supabaseRef) {
  return typeof origin?.user === 'string' && origin.user.endsWith(`.${supabaseRef}`)
    && typeof origin.host === 'string' && POOLER_HOST.test(origin.host);
}

/** Hyperdrive 的設定能不能用；不能用時回傳白話原因，可以用回 null。 */
export function hyperdriveProblem(result, supabaseRef, label) {
  if (result?.caching?.disabled !== true) return 'Hyperdrive 的查詢快取沒有關閉，可能把一家公司的資料回給另一家。';
  if (!hyperdriveMatches(result?.origin, supabaseRef)) return `Hyperdrive 連的不是設定檔寫的${label}資料庫。`;
  // Supabase 連線池 session 模式每個使用者最多 15 條；Hyperdrive 開超過就會被拒絕（T03 實測）。
  const limit = result?.origin_connection_limit;
  if (!(typeof limit === 'number' && limit <= 12)) return `Hyperdrive 對資料庫的連線上限是 ${limit}，要 12 以下（連線池只有 15 條）。`;
  return null;
}

export async function getJson(io, url, token) {
  const res = await io.fetch(url, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`${new URL(url).host} 回應 ${res.status}`);
  return res.json();
}

export const cloudflare = (io, config, path) =>
  getJson(io, `https://api.cloudflare.com/client/v4/accounts/${config.accountId}${path}`, config.secret('cloudflareToken')).then((r) => r.result);
export const supabaseApi = (io, config, path) =>
  getJson(io, `https://api.supabase.com/v1/projects/${config.supabaseRef}${path}`, config.secret('supabaseToken'));

/** 部署用的 wrangler 設定：把 Hyperdrive 的佔位代號換成這個環境的。 */
export function withHyperdrive(base, hyperdriveId) {
  const parts = base.split(PLACEHOLDER);
  if (parts.length !== 2) throw new Error('wrangler.jsonc 裡找不到唯一的 Hyperdrive 佔位代號。');
  return parts.join(hyperdriveId);
}

/** 正式環境的 wrangler 設定：另外關掉 workers.dev 與預覽網址，只從自己的網域進得來。 */
export function productionWranglerConfig(base, { hyperdriveId, url }) {
  const parts = withHyperdrive(base, hyperdriveId).split('"workers_dev": true,');
  if (parts.length !== 2) throw new Error('wrangler.jsonc 裡找不到唯一的 workers_dev 設定。');
  const route = JSON.stringify({ pattern: new URL(url).host, custom_domain: true });
  return parts.join(`"workers_dev": false,\n  "preview_urls": false,\n  "routes": [${route}],`);
}

/** Worker 要的密鑰。公開金鑰每次部署時向 Supabase 讀，不另外存。 */
export async function workerSecrets(io, config) {
  const keys = await supabaseApi(io, config, '/api-keys?reveal=false');
  const publishable = keys.find((k) => k.type === 'publishable')?.api_key;
  if (!publishable) throw new Error('找不到 Supabase 的公開金鑰。');
  return { ROOM_SECRET: config.secret('roomSecret'), SUPABASE_URL: `https://${config.supabaseRef}.supabase.co`, SUPABASE_PUBLISHABLE_KEY: publishable };
}

export const baseWranglerConfig = () => readFileSync(join(ROOT, 'apps/api/wrangler.jsonc'), 'utf8');

/**
 * 部署一次。密鑰寫進只有自己能讀的暫存檔，用完就刪；wranglerConfig 要先算好再進來，算錯就停，不會留下任何暫存檔。
 */
export function wranglerDeploy(io, { config, environment, wranglerConfig, secrets, head }) {
  const name = `wrangler.${environment}.jsonc`;
  const configFile = join(ROOT, 'apps/api', name);
  const dir = mkdtempSync(join(tmpdir(), 'fafa-deploy-'));
  const cleanup = () => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(configFile, { force: true });
  };
  // 正常結束、中途停止、丟出例外都會走 exit；按 Ctrl-C 或被要求結束時先轉成正常結束
  const stop = () => process.exit(1);
  process.on('exit', cleanup);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, stop);
  try {
    const secretsFile = join(dir, 'secrets.json');
    writeFileSync(secretsFile, JSON.stringify(secrets), { mode: 0o600 });
    writeFileSync(configFile, wranglerConfig, { mode: 0o600 });
    return io.run('npx', ['wrangler', 'deploy', '--config', name, '--secrets-file', secretsFile, '--var', `BUILD_COMMIT:${head}`, '--message', `commit ${head.slice(0, 7)}`], {
      cwd: join(ROOT, 'apps/api'),
      env: { CLOUDFLARE_API_TOKEN: config.secret('cloudflareToken'), CLOUDFLARE_ACCOUNT_ID: config.accountId },
    });
  } finally {
    cleanup();
    process.off('exit', cleanup);
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(sig, stop);
  }
}

/** 線上讀回一次：commit、部署檢查（會查資料庫）、頁面與安全標頭。 */
export async function readBack(io, url, head) {
  const health = await io.fetch(`${url}/api/health`, { cache: 'no-store' });
  const version = health.ok ? (await health.json()).version : null;
  const checkRes = await io.fetch(`${url}/api/ops/deploy-check`, { cache: 'no-store' });
  const isJson = (checkRes.headers.get('content-type') ?? '').includes('application/json');
  const check = isJson ? await checkRes.json() : null;
  const page = await io.fetch(`${url}/app/`);
  const database = check !== null && typeof check.ok === 'boolean';
  return { version, database, page: page.ok, headers: page.headers, ok: version === head && database && page.ok, csp: !!page.headers.get('content-security-policy') };
}

/** 新版生效可能要一兩分鐘：隔 9 秒重試，最多 tries 次。 */
export async function readBackUntil(io, url, head, tries = 10) {
  const none = { ok: false, csp: false, version: null, database: false, page: false, headers: new Headers() };
  let result = none;
  for (let i = 0; i < tries && !result.ok; i++) {
    if (i > 0) await io.sleep(9000);
    result = await readBack(io, url, head).catch(() => none);
  }
  return result;
}
