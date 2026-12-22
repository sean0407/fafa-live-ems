// 部署到測試環境。
// 順序：確認已 push → Hyperdrive 快取關閉 → 部署保護 → 建置前端 → 部署（連同密鑰）→ 線上讀回。
// 網址、帳號代號與金鑰位置從 repo 以外的設定檔讀（scripts/staging-config.mjs），不印出、不寫進 repo。
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hyperdriveMatches, loadStaging, stagingWranglerConfig } from './staging-config.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const staging = loadStaging();
const { url: URL_BASE, accountId: ACCOUNT, hyperdriveId: HYPERDRIVE, supabaseRef: SUPABASE_REF } = staging;
const fail = (msg) => {
  console.error(`部署中止：${msg}`);
  process.exit(1);
};
const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8' }).trim();

// 1. 部署的內容要跟已 push 的 commit 一致
if (git('status', '--porcelain')) fail('有還沒 commit 的改動。');
git('fetch', '-q', 'origin');
const head = git('rev-parse', 'HEAD');
if (head !== git('rev-parse', 'origin/main')) fail('目前的 commit 還沒 push 到 origin/main。');

const cfToken = staging.secret('cloudflareToken');
const sbToken = staging.secret('supabaseToken');

async function getJson(url, token) {
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) fail(`${new URL(url).host} 回應 ${res.status}`);
  return res.json();
}

// 2. Hyperdrive 必須關閉查詢快取
const hd = await getJson(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/hyperdrive/configs/${HYPERDRIVE}`, cfToken);
if (hd.result?.caching?.disabled !== true) fail('Hyperdrive 的查詢快取沒有關閉，可能把一家公司的資料回給另一家。');
if (!hyperdriveMatches(hd.result?.origin, SUPABASE_REF)) fail('Hyperdrive 連的不是設定檔寫的測試環境資料庫。');
// Supabase 連線池 session 模式每個使用者最多 15 條；Hyperdrive 開超過就會被拒絕（T03 實測）。
const limit = hd.result?.origin_connection_limit;
if (!(typeof limit === 'number' && limit <= 12)) fail(`Hyperdrive 對資料庫的連線上限是 ${limit}，要 12 以下（連線池只有 15 條）。`);

// 3. 部署保護（有活動進行中或 3 小時內要開始就拒絕）
const guard = spawnSync('node', ['scripts/deploy-guard.mjs'], { cwd: ROOT, stdio: 'inherit', env: { ...process.env, FAFA_DEPLOY_URL: URL_BASE } });
if (guard.status !== 0) process.exit(guard.status ?? 1);

// 4. 建置前端
const build = spawnSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' });
if (build.status !== 0) fail('前端建置失敗。');

// 5. 部署，密鑰寫進只有自己能讀的暫存檔，用完就刪
const keys = await getJson(`https://api.supabase.com/v1/projects/${SUPABASE_REF}/api-keys?reveal=false`, sbToken);
const publishable = keys.find((k) => k.type === 'publishable')?.api_key;
if (!publishable) fail('找不到 Supabase 的公開金鑰。');
// wrangler.jsonc 裡的 Hyperdrive 代號是佔位的 0，換成測試環境的。先算好再寫檔：算錯就停，不會留下任何暫存檔
const wranglerConfig = stagingWranglerConfig(readFileSync(join(ROOT, 'apps/api/wrangler.jsonc'), 'utf8'), HYPERDRIVE);
const roomSecret = staging.secret('roomSecret');
const configFile = join(ROOT, 'apps/api/wrangler.staging.jsonc');
const dir = mkdtempSync(join(tmpdir(), 'fafa-deploy-'));
const cleanup = () => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(configFile, { force: true });
};
// 正常結束、中途 fail()、丟出例外都會走 exit；按 Ctrl-C 或被要求結束時先轉成正常結束
process.on('exit', cleanup);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => process.exit(1));
const secretsFile = join(dir, 'secrets.json');
writeFileSync(
  secretsFile,
  JSON.stringify({ ROOM_SECRET: roomSecret, SUPABASE_URL: `https://${SUPABASE_REF}.supabase.co`, SUPABASE_PUBLISHABLE_KEY: publishable }),
  { mode: 0o600 },
);
writeFileSync(configFile, wranglerConfig, { mode: 0o600 });
const deploy = spawnSync('npx', ['wrangler', 'deploy', '--config', 'wrangler.staging.jsonc', '--secrets-file', secretsFile, '--var', `BUILD_COMMIT:${head}`, '--var', 'DEPLOY_ENV:staging', '--message', `commit ${head.slice(0, 7)}`], {
  cwd: join(ROOT, 'apps/api'),
  stdio: 'inherit',
  env: { ...process.env, CLOUDFLARE_API_TOKEN: cfToken, CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
});
cleanup();
if (deploy.status !== 0) fail('wrangler deploy 失敗。');

// 6. 線上讀回（新的 workers.dev 網址生效可能要一兩分鐘，最多重試 90 秒）
async function readBack() {
  const health = await fetch(`${URL_BASE}/api/health`, { cache: 'no-store' });
  const version = health.ok ? (await health.json()).version : null;
  const checkRes = await fetch(`${URL_BASE}/api/ops/deploy-check`, { cache: 'no-store' });
  const isJson = (checkRes.headers.get('content-type') ?? '').includes('application/json');
  const check = isJson ? await checkRes.json() : null;
  const page = await fetch(`${URL_BASE}/app/`);
  return { version, ok: version === head && check !== null && typeof check.ok === 'boolean' && page.ok, csp: !!page.headers.get('content-security-policy') };
}
let result = { ok: false, csp: false, version: null };
for (let i = 0; i < 10 && !result.ok; i++) {
  if (i > 0) await new Promise((r) => setTimeout(r, 9000));
  result = await readBack().catch(() => ({ ok: false, csp: false, version: null }));
}
console.log(`已部署 commit ${head.slice(0, 7)} 到 ${URL_BASE}`);
console.log(`讀回：${result.ok ? '網站、API、資料庫連線都正常，線上就是這個 commit' : `失敗（線上版本：${result.version ?? '讀不到'}）`}；安全標頭 ${result.csp ? '有' : '沒有'}`);
if (!result.ok || !result.csp) process.exit(1);
