import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { deployProduction } from '../deploy-production.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { deployedVersions, pickVersion, rollbackProduction } from '../rollback-production.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { checkEnv } from '../check-env.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { AUTH_LIMITS, authProblems, OTP, workerCrons, workerName } from '../ops/env-checks.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { assertSeparate, loadConfig, parseConfig } from '../ops/env-config.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { productionWranglerConfig } from '../ops/deploy.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { CI_JOBS } from '../ops/production.mjs';
import { fakeDatabase, fakeIo, HEAD, OLD, production, SECRETS, staging, type World, world } from './ops-fakes';

// 正式環境的部署、撤回與設定檢查。git、gh、supabase、wrangler、fetch、資料庫都是假的（ops-fakes.ts），不會連外。

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
let w: World;
beforeEach(() => { w = world(); });

/** 跑一個指令：回傳結束碼（丟錯算 1）、畫面上的字、對外呼叫的紀錄 */
async function run(command: (argv: string[], deps: unknown) => Promise<number>, argv: string[] = []) {
  let code: number;
  let error = '';
  try { code = await command(argv, { io: fakeIo(w), load: w.load, database: fakeDatabase(w), files: w.files }); } catch (e) { code = 1; error = (e as Error).message; }
  const out = `${w.out.join('\n')}\n${error}`;
  // 每一次執行都檢查：輸出沒有金鑰、連線字串與內部編號
  for (const s of SECRETS) expect(out, '輸出裡有金鑰或內部編號').not.toContain(s);
  return { code, out };
}
/** 會改到正式環境的呼叫 */
const changes = () => w.calls.filter((c) => /^npx wrangler (deploy|rollback)|^supabase db push(?!.*--dry-run)/.test(c));

describe('正式環境設定檔', () => {
  let dir = '';
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ''; delete process.env.FAFA_PRODUCTION_CONFIG; });

  it('範例檔只有佔位值；拿測試環境的設定檔來用、少欄位、用 workers.dev 都停', () => {
    expect(() => parseConfig(read('../production.example.json'), 'production')).toThrow(/少了 url/);
    expect(read('../production.example.json')).not.toMatch(/[0-9a-f]{32}|~\/|\.com|@/);
    expect(parseConfig(JSON.stringify(production), 'production')).toMatchObject(production);
    expect(() => parseConfig(JSON.stringify({ ...production, environment: 'staging' }), 'production')).toThrow(/只能用在正式環境/);
    expect(() => parseConfig(JSON.stringify(production), 'staging')).toThrow(/只能用在測試環境/);
    for (const f of ['dbHost', 'dbCaFile', 'accountId']) expect(() => parseConfig(JSON.stringify({ ...production, [f]: undefined }), 'production')).toThrow(new RegExp(`少了 ${f}`));
    expect(() => parseConfig(JSON.stringify({ ...production, url: 'https://x.y.workers.dev' }), 'production')).toThrow(/自己的網域/);
    expect(() => parseConfig(JSON.stringify({ ...production, dbHost: 'db.example.test' }), 'production')).toThrow(/dbHost/);
  });

  it.each([['accountId', 'Cloudflare 帳號'], ['supabaseRef', '資料庫'], ['url', '網址'], ['hyperdriveId', 'Hyperdrive']] as const)('和測試環境的 %s 相同就停，不印內容', (field, label) => {
    const same = { ...production, [field]: staging[field] };
    expect(() => assertSeparate(same, staging)).toThrow(label);
    try { assertSeparate(same, staging); } catch (e) { expect((e as Error).message).not.toContain(staging[field]); }
    expect(() => assertSeparate(production, staging)).not.toThrow();
  });

  it('設定檔與金鑰從 repo 以外的位置讀；找不到時說清楚', () => {
    dir = mkdtempSync(join(tmpdir(), 'fafa-prod-'));
    process.env.FAFA_PRODUCTION_CONFIG = join(dir, 'production.json');
    expect(() => loadConfig('production')).toThrow(/找不到正式環境設定檔/);
    writeFileSync(join(dir, 'production.json'), JSON.stringify({ ...production, secretFiles: { dbPassword: 'db.txt' } }));
    writeFileSync(join(dir, 'db.txt'), 'pw\n');
    const config = loadConfig('production');
    expect(config.secret('dbPassword')).toBe('pw');
    expect(config.caPath).toBe(join(dir, 'ca.pem'));
    expect(() => config.secret('roomSecret')).toThrow('正式環境設定檔的 secretFiles 少了 roomSecret。');
  });

  it('正式環境的 wrangler 設定：換掉 Hyperdrive、關掉 workers.dev、綁自己的網域', () => {
    const out = productionWranglerConfig(read('../../apps/api/wrangler.jsonc'), production);
    expect(out).toContain(`"id": "${production.hyperdriveId}"`);
    expect(out).toContain('"workers_dev": false');
    expect(out).toContain('"routes": [{"pattern":"live.example.test","custom_domain":true}]');
    expect(() => productionWranglerConfig('{}', production)).toThrow(/佔位代號/);
  });
});

describe('部署正式環境', () => {
  it('全部通過：先套用 migration 再部署程式，部署後讀回；暫存的設定檔不會留下', async () => {
    const r = await run(deployProduction);
    expect(r.code, r.out).toBe(0);
    const order = w.calls.filter((c) => /^(npm|npx|supabase db push)/.test(c)).map((c) => c.replace(/--(workdir|remote|secrets-file)[= ]\S+/g, '--$1 …'));
    expect(order).toEqual([
      'supabase db push --workdir … --remote … --output-format json --agent no --yes --dry-run',
      'npm run build',
      'supabase db push --workdir … --remote … --output-format json --agent no --yes',
      `npx wrangler deploy --config wrangler.production.jsonc --secrets-file … --var BUILD_COMMIT:${HEAD} --message commit ${HEAD.slice(0, 7)}`,
    ]);
    expect(r.out).toContain('正式環境已部署 commit');
    expect(r.out).toContain('00000000000002_b.sql：只有新增，要退回時退程式就好');
    expect(existsSync(new URL('../../apps/api/wrangler.production.jsonc', import.meta.url))).toBe(false);
    // 資料庫密碼只在環境變數，不在任何指令列；要驗證伺服器憑證；不帶這個終端機的其他變數
    const push = w.runs.find((x) => x.cmd === 'supabase')!;
    expect(push.opts.env).toMatchObject({ PGPASSWORD: 'prod-db-password', PGSSLMODE: 'verify-full', PGSSLROOTCERT: '/ca.pem' });
    expect(push.opts.bare).toBe(true);
    expect(w.runs.map((x) => x.args.join(' ')).join('\n')).not.toContain('prod-db-password');
  });

  const blocked: [string, (x: World) => void, RegExp][] = [
    ['正式設定檔其實是測試環境的帳號', (x) => { x.production.accountId = staging.accountId; }, /設定相同：Cloudflare 帳號/],
    ['正式設定檔填了測試環境的資料庫', (x) => { x.production.supabaseRef = staging.supabaseRef; }, /設定相同：資料庫/],
    ['正式設定檔填了測試環境的網址', (x) => { x.production.url = staging.url; }, /設定相同：網址/],
    ['兩個環境用同一把 roomSecret', (x) => { x.secrets.roomSecret = 'staging-room'; }, /同一把 roomSecret/],
    ['有還沒 commit 的改動', (x) => { x.git.dirty = ' M a.ts'; }, /還沒 commit/],
    ['不在 main', (x) => { x.git.branch = 'feature'; }, /不在 main/],
    ['commit 還沒推上去', (x) => { x.git.remote = OLD; }, /還沒 push/],
    ['問不到遠端', (x) => { x.git.remote = ''; }, /問不到 origin\/main/],
    ['沒有雲端測試的紀錄', (x) => { x.ci.runs = []; }, /沒有雲端測試的紀錄/],
    ['只有 PR 的測試，沒有這個 commit 本身的', (x) => { x.ci.runs[0]!.event = 'pull_request'; }, /沒有雲端測試的紀錄/],
    ['雲端測試還在跑', (x) => { x.ci.runs[0]!.status = 'in_progress'; }, /還沒跑完/],
    ['四個工作有一個沒過', (x) => { x.ci.jobs[2]!.conclusion = 'failure'; }, /沒有全過：流程測試 2\/2/],
    ['四個工作少了一個', (x) => { x.ci.jobs.pop(); }, /沒有全過：版面檢查/],
    ['較新的一次沒過，舊的有過', (x) => { x.ci.runs.push({ databaseId: 2, status: 'completed', conclusion: 'failure', event: 'push', createdAt: '2027-01-02T00:00:00Z' }); x.ci.jobsOf[2] = x.ci.jobs.map((j) => ({ ...j, conclusion: 'cancelled' })); }, /沒有全過/],
    ['gh 查不到', (x) => { x.ci.fails = true; }, /gh 失敗/],
    ['測試環境是別的版本', (x) => { x.stagingVersion = OLD; }, /測試環境不是同一版/],
    ['測試環境讀不到', (x) => { x.stagingVersion = null; }, /測試環境不是同一版（線上版本：讀不到）/],
    ['Hyperdrive 連到測試環境的資料庫', (x) => { x.hyperdrive.origin.user = `fafa_app.${staging.supabaseRef}`; }, /不是設定檔寫的正式環境資料庫/],
    ['Hyperdrive 快取沒關', (x) => { x.hyperdrive.caching.disabled = false; }, /查詢快取沒有關閉/],
    ['資料庫比這份程式新', (x) => { x.db.applied = ['00000000000001', '00000000000099']; }, /不在這份程式裡/],
    ['migration 要插隊', (x) => { x.db.applied = ['00000000000002']; }, /不會照順序/],
    ['migration 預演失敗', (x) => { x.pushFails = 'dry'; }, /migration 預演失敗（資料庫代碼 42P01）/],
    ['CLI 說的和資料庫紀錄不同', (x) => { x.pushNames = ['別的.sql']; }, /算出來的不同/],
    ['活動進行中', (x) => { x.db.events = [{ code: 'abc123', status: 'live', date: '2027-01-20', starts_at: null }]; x.answers = ['']; }, /活動代碼不對/],
    ['活動 3 小時內開始', (x) => { x.db.events = [{ code: 'abc123', status: 'draft', date: '2027-02-01', starts_at: new Date(x.now.getTime() + 2 * 3600_000) }]; x.answers = ['別的代碼']; }, /活動代碼不對/],
    ['兩場活動只輸入一場的代碼', (x) => { x.db.events = ['abc123', 'def456'].map((code) => ({ code, status: 'live', date: '2027-01-20', starts_at: null })); x.answers = ['abc123']; }, /活動代碼不對/],
    ['線上說有活動、資料庫查不到', (x) => { x.guard = { ok: false, reason: '有活動' }; }, /資料庫卻查不到/],
    ['問不到線上有沒有活動', (x) => { x.guard = null; }, /問不到正式環境現在有沒有活動/],
    ['不是互動環境', (x) => { x.interactive = false; }, /有人在終端機前/],
    ['確認文字不對', (x) => { x.answers = ['部署']; }, /確認文字不對，什麼都沒做/],
    ['確認文字是別的 commit', (x) => { x.answers = [`部署正式環境 ${OLD.slice(0, 7)}`]; }, /確認文字不對/],
    ['前端建置失敗', (x) => { x.buildStatus = 1; }, /前端建置失敗，正式環境沒有任何改動/],
    ['確認之後才有活動開始', (x) => { x.onBuild = () => { x.db.events = [{ code: 'abc123', status: 'live', date: '2027-01-20', starts_at: null }]; }; }, /有 1 場活動正在進行/],
    ['確認之後程式被改了', (x) => { x.onBuild = () => { x.git.dirty = ' M b.ts'; }; }, /還沒 commit/],
  ];
  it.each(blocked)('擋下：%s', async (_name, change, message) => {
    change(w);
    const r = await run(deployProduction);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(message);
    expect(changes()).toEqual([]);
  });

  it('環境變數略過不了：測試環境用的強制字串、第一次部署的標示都沒有作用', async () => {
    w.db.events = [{ code: 'abc123', status: 'live', date: '2027-01-20', starts_at: null }];
    w.answers = [''];
    process.env.FAFA_DEPLOY_CONFIRM = '我確認現在部署會中斷進行中的活動';
    process.env.FAFA_DEPLOY_FIRST = '1';
    try { expect((await run(deployProduction)).code).toBe(1); } finally { delete process.env.FAFA_DEPLOY_CONFIRM; delete process.env.FAFA_DEPLOY_FIRST; }
    expect(changes()).toEqual([]);
  });

  it('有活動時輸入每一場的代碼才放行，而且不把代碼印出來', async () => {
    w.db.events = ['abc123', 'def456'].map((code) => ({ code, status: 'live', date: '2027-01-20', starts_at: null }));
    w.answers = ['def456 abc123', `部署正式環境 ${HEAD.slice(0, 7)}`];
    const r = await run(deployProduction);
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toMatch(/abc123|def456/);
  });

  it('migration 失敗：不部署程式，說出停在哪裡', async () => {
    w.pushFails = 'real';
    const r = await run(deployProduction);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/migration 套用失敗（資料庫代碼 42P01）.*還沒套用：00000000000002_b\.sql.*程式沒有部署/s);
    expect(w.calls.filter((c) => c.startsWith('npx'))).toEqual([]);
  });

  it('migration 指令說成功、資料庫卻沒有紀錄：不部署程式', async () => {
    w.pushFails = 'silent';
    const r = await run(deployProduction);
    expect(r.out).toMatch(/資料庫沒有紀錄/);
    expect(w.calls.filter((c) => c.startsWith('npx'))).toEqual([]);
  });

  it('沒有 migration 要套用就不跑', async () => {
    w.db.applied = w.files.map((f) => f.version);
    expect((await run(deployProduction)).code).toBe(0);
    expect(w.calls.filter((c) => c.startsWith('supabase'))).toEqual([]);
  });

  it.each<[string, (x: World) => void, RegExp]>([
    ['線上不是這個 commit', (x) => { x.deployed = OLD; }, /沒過　線上就是這個 commit：線上版本：1111111/],
    ['少了安全標頭', (x) => { delete x.headers['x-content-type-options']; }, /沒過　安全標頭齊全：少了 x-content-type-options/],
    ['頁面打不開', (x) => { x.pages['/live/'] = 500; }, /沒過　控台頁面打得開/],
    ['沒有排程', (x) => { x.schedules = []; }, /沒過　排程有在跑：Cloudflare 上沒有這個排程/],
    ['排程很久沒跑', (x) => { x.db.lastRun = 200; }, /沒過　排程有在跑：最近一次在 200 分鐘前/],
  ])('部署後讀回不對（%s）：說失敗並印出撤回步驟', async (_name, change, message) => {
    change(w);
    const r = await run(deployProduction);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(message);
    expect(r.out).toMatch(/部署失敗.*撤回步驟：.*rollback:production/s);
  });

  it('wrangler 失敗：說清楚 migration 已經套用，輸出裡的編號遮掉', async () => {
    w.wranglerStatus = 1;
    const r = await run(deployProduction);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/wrangler deploy 失敗.*migration 已經套用/s);
    expect(r.out).toContain('〔略〕');
  });

  it('--dry-run：不用互動、不改任何東西；每一道關卡都印結果，沒過的一次列完', async () => {
    w.interactive = false;
    let r = await run(deployProduction, ['--dry-run']);
    expect(r.code, r.out).toBe(0);
    expect(r.out.match(/^通過　/gm)).toHaveLength(7);
    expect(r.out).toContain('沒有改動任何東西');
    // 只有查詢與預演：不建置、不 fetch 遠端紀錄、不寫
    expect(w.calls.filter((c) => /^(npm|npx)|git (fetch|pull|push|checkout)/.test(c))).toEqual([]);
    expect(changes()).toEqual([]);

    w = world();
    w.git.branch = 'feature'; w.stagingVersion = OLD; w.ci.runs = [];
    w.db.events = [{ code: 'abc123', status: 'live', date: '2027-01-20', starts_at: null }];
    r = await run(deployProduction, ['--dry-run']);
    expect(r.code).toBe(1);
    expect(r.out.match(/^沒過　/gm)).toHaveLength(4);
    expect(w.asked).toEqual([]);
    expect(changes()).toEqual([]);
  });

  it('第一次部署：網址上沒有系統才行，排程還沒跑過不算失敗；已經有系統就不收 --first', async () => {
    w.guard = null; w.db.lastRun = null; w.db.applied = [];
    let r = await run(deployProduction, ['--first']);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('還沒有最近的執行紀錄');
    w = world();
    r = await run(deployProduction, ['--first']);
    expect(r.out).toMatch(/不是第一次部署/);
    expect(changes()).toEqual([]);
  });

  it('不認得的參數就停', async () => {
    expect((await run(deployProduction, ['--force'])).out).toContain('不認得的參數：--force');
    expect(w.calls).toEqual([]);
  });

  it('雲端測試的工作名稱、Worker 名稱、排程和專案設定相同', () => {
    expect([...read('../../.github/workflows/test.yml').matchAll(/^ {10}- name: (.+)$/gm)].map((m) => m[1])).toEqual(CI_JOBS);
    expect(workerName()).toBe('fafa-live');
    expect(workerCrons()).toEqual(['* * * * *']);
  });
});

describe('撤回正式環境', () => {
  const versions = () => deployedVersions(JSON.stringify(w.versions));

  it('退回現在這版之前的另一個 commit；同一個 commit 重複部署過的跳過', async () => {
    expect(versions().map((v: { commit: string }) => v.commit)).toEqual(['ccccccc', 'ccccccc', '1111111', '2222222']);
    expect(pickVersion(versions(), HEAD).commit).toBe('1111111');
    expect(pickVersion(versions(), HEAD, '2222222').commit).toBe('2222222');
    expect(() => pickVersion(versions(), HEAD, '9999999')).toThrow(/沒有這個 commit/);
    expect(() => pickVersion(versions(), null)).toThrow(/用 --to 指定/);
    expect(() => pickVersion(versions(), '2222222')).toThrow(/沒有更早/);

    w.deployed = HEAD; w.answers = ['撤回正式環境到 1111111'];
    const r = await run(rollbackProduction);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('00000000000002_b.sql：只有新增');
    expect(changes()).toEqual([`npx wrangler rollback ${w.versions[1]!.id} --message rollback to 1111111 --yes --name fafa-live`]);
    expect(w.calls.filter((c) => c.startsWith('supabase'))).toEqual([]);
  });

  it.each<[string, (x: World) => void, RegExp]>([
    ['不是互動環境', (x) => { x.interactive = false; }, /有人在終端機前/],
    ['確認文字不對', (x) => { x.answers = ['撤回']; }, /確認文字不對/],
    ['活動進行中、沒輸入代碼', (x) => { x.db.events = [{ code: 'abc123', status: 'live', date: '2027-01-20', starts_at: null }]; x.answers = ['']; }, /活動代碼不對/],
    ['設定檔拿錯', (x) => { x.production.supabaseRef = staging.supabaseRef; }, /設定相同/],
  ])('擋下：%s', async (_name, change, message) => {
    w.deployed = HEAD; w.answers = ['撤回正式環境到 1111111'];
    change(w);
    const r = await run(rollbackProduction);
    expect([r.code, r.out]).toEqual([1, expect.stringMatching(message)]);
    expect(changes()).toEqual([]);
  });

  it('預演不改東西；wrangler 說成功、線上卻沒變，算失敗', async () => {
    w.deployed = HEAD; w.interactive = false;
    expect((await run(rollbackProduction, ['--dry-run'])).code).toBe(0);
    expect(changes()).toEqual([]);
    w = world();
    w.deployed = HEAD; w.rollbackIgnored = true; w.answers = ['撤回正式環境到 1111111'];
    const r = await run(rollbackProduction);
    expect([r.code, r.out]).toEqual([1, expect.stringContaining('退版後讀回不對')]);
  });
});

describe('環境設定檢查', () => {
  beforeEach(() => { w.db.applied = w.files.map((f) => f.version); w.deployed = HEAD; w.home = '<html><head></head></html>'; });

  it('正式與測試環境都正確時全部通過；只讀', async () => {
    let r = await run(checkEnv, ['--target', 'production']);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('項設定都正確');
    expect(w.calls.filter((c) => !c.startsWith('fetch'))).toEqual([]);
    expect(w.methods.every((m) => m === 'GET')).toBe(true);
    w.home = '<meta name="robots" content="noindex">';
    r = await run(checkEnv, ['--target', 'staging']);
    expect(r.code, r.out).toBe(0);
  });

  it.each<[string, (x: World) => void, RegExp]>([
    ['少了密鑰', (x) => { x.workerSecrets.pop(); }, /沒過　Worker 的密鑰都設了：少了 SUPABASE_PUBLISHABLE_KEY/],
    ['Hyperdrive 用管理者連線', (x) => { x.hyperdrive.origin.user = `postgres.${production.supabaseRef}`; }, /沒過　Hyperdrive.*不是用應用程式角色/],
    ['登入次數放太寬', (x) => { x.auth.rate_limit_verify = 3000; }, /沒過　登入.*核對驗證碼的上限是 3000/],
    ['沒有自己的寄信服務', (x) => { x.auth.smtp_host = null; }, /沒過　登入.*寄信服務/],
    ['查不到登入設定', (x) => { x.auth = null as never; }, /沒過　登入的次數限制與設定：查不到/],
    ['workers.dev 還開著', (x) => { x.subdomain.enabled = true; }, /沒過　workers\.dev/],
    ['首頁還標 noindex', (x) => { x.home = '<meta name="robots" content="noindex">'; }, /沒過　可以讓搜尋引擎收錄/],
    ['少了安全標頭', (x) => { delete x.headers['content-security-policy']; }, /沒過　安全標頭齊全/],
    ['應用程式角色權限太大', (x) => { x.db.role.strong = true; }, /沒過　應用程式角色的權限受限.*有管理權限/],
    ['有表沒開資料列權限', (x) => { x.db.tables.push({ t: 'leaky', rls: false, registered: true }); }, /沒過　每張資料表都開了資料列權限：leaky/],
    ['匿名能執行 app 函式', (x) => { x.db.open = ['create_org']; }, /沒過　匿名與一般登入者不能執行 app 函式：create_org/],
    ['migration 沒套用完', (x) => { x.db.applied.pop(); }, /沒過　migration 都套用了：還沒套用：00000000000002_b\.sql/],
    ['排程沒在跑', (x) => { x.db.lastRun = null; }, /沒過　排程有在跑：從來沒有執行紀錄/],
    ['連不上資料庫', (x) => { x.db.down = true; }, /沒過　連得上資料庫：查不到：連線或讀寫檔案失敗（ECONNREFUSED）/],
  ])('%s：列出沒過並以非零結束', async (_name, change, message) => {
    change(w);
    const r = await run(checkEnv, ['--target', 'production']);
    expect([r.code, r.out]).toEqual([1, expect.stringMatching(message)]);
    expect(r.out).toMatch(/正式環境有 \d+ 項沒過/);
  });

  it('登入限制的標準和 supabase/config.jsonc 相同', () => {
    const cfg = read('../../supabase/config.jsonc');
    for (const [, , max, key] of AUTH_LIMITS) expect(Number(new RegExp(`"${key}":\\s*(\\d+)`).exec(cfg)![1]), key).toBe(max);
    expect(Number(/"otp_expiry":\s*(\d+)/.exec(cfg)![1])).toBe(OTP.seconds);
    expect(Number(/"otp_length":\s*(\d+)/.exec(cfg)![1])).toBe(OTP.digits);
    expect(authProblems({ ...w.auth, external_anonymous_users_enabled: true, mailer_otp_length: 4, mailer_otp_exp: 3600, site_url: 'https://other.example.test' }, production, 'production')).toHaveLength(4);
  });
});
