// 測試與正式環境的部署共用的部分：commit 檢查、Hyperdrive 檢查、密鑰與設定的暫存檔、讀回。
// 對外的呼叫（git、npm、wrangler、fetch）都從 io 進來（scripts/ops/io.mjs），測試換成假的。
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pageFiles } from '../../apps/api/src/page-files.ts';
import { PLACEHOLDER, POOLER_HOST } from './env-config.mjs';
import { ROOT, tail, writeNew } from './io.mjs';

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

/** 比 hyperdriveProblem 更嚴：一定要用應用程式角色，連到設定檔寫的主機。正式部署與 check:env 用同一份。 */
export function appHyperdriveProblem(result, config, label) {
  const o = result?.origin;
  return hyperdriveProblem(result, config.supabaseRef, label)
    ?? (o.user !== `fafa_app.${config.supabaseRef}` ? 'Hyperdrive 不是用應用程式角色 fafa_app 連線，程式會拿到太大的權限。' : null)
    ?? (config.dbHost && o.host !== config.dbHost ? 'Hyperdrive 的主機和設定檔的 dbHost 不同。' : null)
    ?? (o.database !== 'postgres' || o.port !== 5432 ? 'Hyperdrive 連的資料庫名稱或連接埠不對（要是 postgres、5432，也就是連線池的 session 模式）。' : null);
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

/** 本機用的兩份設定（不進版控），放在 apps/api 才讀得到旁邊的 .dev.vars。回傳檔名，前台在前。 */
export function writeDevConfigs() {
  const { front, near } = nearConfigs(baseWranglerConfig(), 'local');
  const files = [['wrangler.dev.jsonc', front], ['wrangler.dev-near.jsonc', near]];
  for (const [file, text] of files) writeFileSync(join(ROOT, 'apps/api', file), text);
  return files.map(([file]) => file);
}

/** Worker 要的密鑰。公開金鑰每次部署時向 Supabase 讀，不另外存。 */
export async function workerSecrets(io, config) {
  const keys = await supabaseApi(io, config, '/api-keys?reveal=false');
  const publishable = keys.find((k) => k.type === 'publishable')?.api_key;
  if (!publishable) throw new Error('找不到 Supabase 的公開金鑰。');
  return { ROOM_SECRET: config.secret('roomSecret'), SUPABASE_URL: `https://${config.supabaseRef}.supabase.co`, SUPABASE_PUBLISHABLE_KEY: publishable };
}

export const baseWranglerConfig = () => readFileSync(join(ROOT, 'apps/api/wrangler.jsonc'), 'utf8');

/** 設定檔要放到別的資料夾時，把裡面的相對位置換成絕對的。files 是靜態檔的資料夾。 */
export function absolutePaths(config, files = join(ROOT, 'apps/api/public')) {
  let out = config;
  for (const [key, path, to] of [['main', 'src/index.ts', join(ROOT, 'apps/api/src/index.ts')], ['directory', './public', files]]) {
    const parts = out.split(`"${key}": "${path}"`);
    if (parts.length !== 2) throw new Error(`wrangler.jsonc 裡找不到唯一的 ${key} 設定。`);
    out = parts.join(`"${key}": ${JSON.stringify(to)}`);
  }
  return out;
}

/** 靠近資料庫的那一份放在哪裡：和資料庫同一區（東京） */
const NEAR_REGION = 'aws:ap-northeast-1';

/**
 * 同一套程式部署成兩份（apps/api/src/near.ts）。從一份設定產生兩份：
 * front：原本的設定，多綁一個 API 指到另一份。alone：不綁，全部自己處理。
 * pair 是這一次部署的配對碼：兩份對得上，前台才會轉過去。
 * near：沒有對外網址、沒有靜態檔、沒有排程；房間物件用前台那一份的，不另外開。
 */
export function nearConfigs(config, pair) {
  const { name, assets, migrations, triggers, routes, durable_objects: objects, ...rest } = JSON.parse(config.replace(/^\s*\/\/.*$/gm, ''));
  const parts = config.split(`"name": ${JSON.stringify(name)},`);
  if (parts.length !== 2) throw new Error('wrangler.jsonc 裡找不到唯一的 name 設定。');
  const near = `${name}-near-db`;
  const head = `"name": ${JSON.stringify(name)},\n  "vars": ${JSON.stringify({ DEPLOY_PAIR: pair })},`;
  return {
    alone: parts.join(head),
    front: parts.join(`${head}\n  "services": [${JSON.stringify({ binding: 'API', service: near })}],`),
    near: JSON.stringify({
      ...rest, name: near, workers_dev: false, preview_urls: false, placement: { region: NEAR_REGION }, vars: { NEAR_DB: '1', DEPLOY_PAIR: pair },
      durable_objects: { bindings: objects.bindings.map((b) => ({ ...b, script_name: name })) },
    }, null, 2),
  };
}

/**
 * 部署一次。先部署靠近資料庫的那一份，再部署前台；前一份失敗不擋（第一次部署時前台還不在，它綁不到房間物件），
 * 前台就不綁它、全部自己處理，下一次部署會接上。回傳前台的結果；near 是有沒有接上，pair 是配對碼，讀回時用。
 * 設定檔與密鑰放在這一次專用、只有自己能讀的暫存資料夾，用完就刪：
 * 不碰專案裡維護者自己的 wrangler.<環境>.jsonc，兩個人同時部署也不會互相蓋掉。
 * 正式環境另外帶官網的網域：只有從這個網址打開才給搜尋引擎收錄（法務頁還是草稿時仍然不收錄）。
 * note：接在部署紀錄的 commit 後面（緊急放行的原因）。
 * wranglerConfig 要先算好再進來，算錯就停，不會留下任何暫存檔。
 */
export function wranglerDeploy(io, { config, environment, wranglerConfig, secrets, head, note = '' }) {
  const dir = mkdtempSync(join(tmpdir(), 'fafa-deploy-'));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  // 正常結束、中途停止、丟出例外都會走 exit；按 Ctrl-C 或被要求結束時先轉成正常結束
  const stop = () => process.exit(1);
  process.on('exit', cleanup);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, stop);
  try {
    // 網頁的安全標頭裡有這個環境的登入服務網址：在自己的一份靜態檔上產生
    cpSync(join(ROOT, 'apps/api/public'), join(dir, 'public'), { recursive: true });
    for (const [name, content] of Object.entries(pageFiles(secrets.SUPABASE_URL))) writeFileSync(join(dir, 'public', name), content);
    const pair = randomUUID();
    const plain = absolutePaths(wranglerConfig, join(dir, 'public'));
    const both = nearConfigs(plain, pair);
    const configFile = join(dir, 'wrangler.jsonc');
    const nearFile = join(dir, 'wrangler.near.jsonc');
    const secretsFile = join(dir, 'secrets.json');
    writeNew(secretsFile, JSON.stringify(secrets));
    writeNew(nearFile, both.near);
    const deploy = (file) => io.run('npx', ['wrangler', 'deploy', '--config', file, '--secrets-file', secretsFile, '--var', `BUILD_COMMIT:${head}`, '--var', `DEPLOY_ENV:${environment}`, ...(environment === 'production' ? ['--var', `SITE_ORIGIN:${new URL(config.url).origin}`] : []), '--message', `commit ${head.slice(0, 7)}${note && ` ${note}`}`], {
      cwd: join(ROOT, 'apps/api'),
      env: { CLOUDFLARE_API_TOKEN: config.secret('cloudflareToken'), CLOUDFLARE_ACCOUNT_ID: config.accountId },
    });
    const first = deploy(nearFile);
    // 沒有結束代碼：被人按 Ctrl-C 或被系統中斷。不能當成失敗、接著部署前台
    if (first.status === null) throw new Error('部署被中斷，前台沒有更新，線上還是原本的版本。');
    const near = first.status === 0;
    if (!near) io.log(`靠近資料庫的那一份沒有部署成功，前台照樣部署：\n${tail(first, Object.values(secrets).concat(config.accountId, config.supabaseRef, config.hyperdriveId, config.secret('cloudflareToken')))}`);
    writeNew(configFile, near ? both.front : both.alone);
    return { ...deploy(configFile), near, pair };
  } finally {
    cleanup();
    process.off('exit', cleanup);
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(sig, stop);
  }
}

/** 線上的部署檢查端點真的查了一次資料庫：狀態 200、格式正確。有沒有活動（ok 是 true 或 false）都代表資料庫是通的。 */
export async function databaseAnswer(io, url) {
  const res = await io.fetch(`${url}/api/ops/deploy-check`, { cache: 'no-store', redirect: 'manual' });
  const v = res.status === 200 ? await res.json().catch(() => null) : null;
  return typeof v?.ok === 'boolean' ? { answered: true, version: typeof v.version === 'string' ? v.version : null, deploy: v.deploy } : { answered: false, version: null };
}

/**
 * 線上讀回一次：commit、資料庫、頁面與安全標頭。
 * 部署檢查端點的回應會暫存 15 秒：要是這一版、這一次部署答的才算數，不然看到的可能是部署前的舊答案
 * （還原資料庫後重新部署時 commit 沒變，舊的那一次連的是舊資料庫）。pair 沒給就只看 commit（退版）。
 */
export async function readBack(io, url, head, pair) {
  const health = await io.fetch(`${url}/api/health`, { cache: 'no-store' });
  const h = health.status === 200 ? await health.json().catch(() => null) : null;
  const version = h?.version ?? null;
  const same = (v) => pair === undefined || v === pair;
  const db = await databaseAnswer(io, url);
  // 價格表公開、每次都查資料庫，而且會轉給靠近資料庫的那一份：兩份都要連得到資料庫
  const prices = await io.fetch(`${url}/api/pricing`, { cache: 'no-store' });
  const near = prices.headers.get('x-fafa-near') === '1';
  const database = db.answered && db.version === head && same(db.deploy) && prices.status === 200;
  const page = await io.fetch(`${url}/app/`);
  return { version, database, near, page: page.ok, headers: page.headers, ok: version === head && same(h?.deploy) && database && page.ok, csp: !!page.headers.get('content-security-policy') };
}

/** 部署後印一行：查資料庫的請求有沒有走靠近資料庫的那一份。沒有也能用，只是比較慢，不算部署失敗。 */
export const nearLine = (near) => (near ? '查資料庫的請求：由靠近資料庫的那一份處理' : '注意：靠近資料庫的那一份沒有接上，現在由前台自己查（功能正常，比較慢）。正式環境第一次部署一定是這樣，再部署一次就會接上；不是第一次的話，看上面印出的原因。');

/** 新版生效可能要一兩分鐘：隔 9 秒重試，最多 tries 次。near：這次有部署靠近資料庫的那一份，也等它接上（等不到不算失敗）。 */
export async function readBackUntil(io, url, head, tries = 10, { pair, near = false } = {}) {
  let result = { ok: false, csp: false, version: null, database: false, near: false, page: false, headers: new Headers() };
  for (let i = 0; i < tries && !(result.ok && (result.near || !near)); i++) {
    if (i > 0) await io.sleep(9000);
    result = await readBack(io, url, head, pair).catch(() => result);
  }
  return result;
}
