import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { deployProduction } from '../deploy-production.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { rollbackProduction } from '../rollback-production.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { checkEnv } from '../check-env.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { AUTH_LIMITS, authProblems, hiddenFromSearch, OTP, workerCrons, workerName } from '../ops/env-checks.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { assertSeparate, loadConfig, parseConfig } from '../ops/env-config.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { absolutePaths, nearConfigs, productionWranglerConfig, wranglerDeploy } from '../ops/deploy.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { realIo } from '../ops/io.mjs';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { CI_JOBS } from '../ops/production.mjs';
import { bindings, fakeDatabase, fakeIo, HEAD, OLD, OLDER, production, restored, SECRETS, staging, type World, world } from './ops-fakes';

// 正式環境的部署、撤回與設定檢查。git、gh、supabase、wrangler、fetch、資料庫都是假的（ops-fakes.ts），不會連外。

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const LIVE = { code: 'abc123', status: 'live', date: '2027-01-20', starts_at: null };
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
    expect(read('../production.example.json')).not.toMatch(/[0-9a-f]{32}|~\/|\.com|@|age1/);
    expect(parseConfig(JSON.stringify(production), 'production')).toMatchObject(production);
    expect(() => parseConfig(JSON.stringify({ ...production, environment: 'staging' }), 'production')).toThrow(/只能用在正式環境/);
    expect(() => parseConfig(JSON.stringify(production), 'staging')).toThrow(/只能用在測試環境/);
    for (const f of ['dbHost', 'dbCaFile', 'accountId']) expect(() => parseConfig(JSON.stringify({ ...production, [f]: undefined }), 'production')).toThrow(new RegExp(`少了 ${f}`));
    expect(() => parseConfig(JSON.stringify({ ...production, url: 'https://x.y.workers.dev' }), 'production')).toThrow(/自己的網域/);
    expect(() => parseConfig(JSON.stringify({ ...production, dbHost: 'db.example.test' }), 'production')).toThrow(/dbHost/);
    for (const backupRecipient of [undefined, [], 'AGE-SECRET-KEY-1ABC', ['age1短']]) expect(() => parseConfig(JSON.stringify({ ...production, backupRecipient }), 'production')).toThrow(/backupRecipient 要是 age 的公鑰/);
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
    expect(config.logPath).toBe(join(dir, 'production-emergency.jsonl'));
    expect(() => config.secret('roomSecret')).toThrow('正式環境設定檔的 secretFiles 少了 roomSecret。');
  });

  it('正式環境的 wrangler 設定：換掉 Hyperdrive、關掉 workers.dev、綁自己的網域', () => {
    const out = productionWranglerConfig(read('../../apps/api/wrangler.jsonc'), production);
    expect(out).toContain(`"id": "${production.hyperdriveId}"`);
    expect(out).toContain('"workers_dev": false');
    expect(out).toContain('"routes": [{"pattern":"live.example.test","custom_domain":true}]');
    expect(() => productionWranglerConfig('{}', production)).toThrow(/佔位代號/);
    // 設定檔放在暫存資料夾：位置都換成絕對的
    expect(absolutePaths(out)).toMatch(/"main": "\/.+\/apps\/api\/src\/index\.ts"/);
    expect(absolutePaths(out)).toMatch(/"directory": "\/.+\/apps\/api\/public"/);
    expect(() => absolutePaths('{}')).toThrow(/main/);
  });
});

describe('同一套程式部署成兩份', () => {
  const base = productionWranglerConfig(read('../../apps/api/wrangler.jsonc'), production);
  const { front, alone, near } = nearConfigs(base, 'p1');
  const n = JSON.parse(near) as Record<string, unknown> & { durable_objects: { bindings: { script_name: string }[] } };

  it('靠近資料庫的那一份：在資料庫旁邊、沒有對外網址、不重複跑排程、房間物件用前台的', () => {
    expect(n).toMatchObject({ name: 'fafa-live-near-db', workers_dev: false, preview_urls: false, placement: { region: 'aws:ap-northeast-1' }, vars: { NEAR_DB: '1', DEPLOY_PAIR: 'p1' }, hyperdrive: [{ id: production.hyperdriveId }] });
    for (const k of ['routes', 'triggers', 'assets', 'migrations', 'services']) expect(n, k).not.toHaveProperty(k);
    expect(n.durable_objects.bindings.map((b) => b.script_name)).toEqual(['fafa-live', 'fafa-live', 'fafa-live']);
  });
  it('前台：只多綁那一份，其他不變', () => {
    expect(front.replace(/\n {2}"services": [^\n]+/, '')).toBe(alone);
    expect(alone.replace(/\n {2}"vars": [^\n]+/, '')).toBe(base);
    expect(front).toContain('"vars": {"DEPLOY_PAIR":"p1"}');
    expect(front).not.toContain('"placement"');
    expect(() => nearConfigs('{}', 'p1')).toThrow();
  });
  it('那一份部署失敗（第一次部署時前台還不在）：前台照樣部署，不綁它，全部自己處理', async () => {
    const seen: string[] = [];
    const said: string[] = [];
    const io = { log: (l: string) => { said.push(l); }, run: (_c: string, args: string[]) => { const text = readFileSync(args[args.indexOf('--config') + 1]!, 'utf8'); seen.push(text); return { status: text.includes('near-db"') ? 1 : 0, out: '', err: 'script fafa-live not found, token x' }; } };
    const r = wranglerDeploy(io as never, { config: { ...production, secret: () => 'x' } as never, environment: 'production', wranglerConfig: base, secrets: { SUPABASE_URL: 'https://a.supabase.co' } as never, head: HEAD });
    expect([r.status, r.near, seen.length]).toEqual([0, false, 2]);
    expect(seen[1]).not.toContain('"services"');
    // 配對碼照樣有：讀回時要認得出是這一次部署
    expect(seen[1]).toContain(`"DEPLOY_PAIR":"${r.pair}"`);
    expect(said.join()).toContain('not found');
  });
  it('部署第一份時被按 Ctrl-C（沒有結束代碼）：停下來，不接著部署前台', () => {
    let runs = 0;
    const io = { log: () => {}, run: () => { runs += 1; return { status: null, out: '', err: '' }; } };
    expect(() => wranglerDeploy(io as never, { config: { ...production, secret: () => 'x' } as never, environment: 'production', wranglerConfig: base, secrets: { SUPABASE_URL: 'https://a.supabase.co' } as never, head: HEAD })).toThrow(/部署被中斷/);
    expect(runs).toBe(1);
  });
});

describe('部署正式環境', () => {
  it('全部通過：先套用 migration 再部署程式，部署後讀回；暫存的設定檔不會留下', async () => {
    const r = await run(deployProduction);
    expect(r.code, r.out).toBe(0);
    const order = w.calls.filter((c) => /^(npm|npx|supabase db push)/.test(c)).map((c) => c.replace(/--(workdir|remote|secrets-file|config)[= ]\S+/g, '--$1 …'));
    expect(order).toEqual([
      'supabase db push --workdir … --remote … --output-format json --agent no --yes --dry-run',
      'npm run build',
      'supabase db push --workdir … --remote … --output-format json --agent no --yes',
      // 先靠近資料庫的那一份，再前台
      ...Array.from({ length: 2 }, () => `npx wrangler deploy --config … --secrets-file … --var BUILD_COMMIT:${HEAD} --var DEPLOY_ENV:production --var SITE_ORIGIN:${production.url} --message commit ${HEAD.slice(0, 7)}`),
    ]);
    expect(r.out).toContain('正式環境已部署 commit');
    expect(r.out).toContain('00000000000002_b.sql：只有新增，要退回時退程式就好');
    // 設定檔在這一次專用的暫存資料夾，不在專案裡，用完就刪
    const configFile = /--config (\S+)/.exec(w.calls.find((c) => c.startsWith('npx wrangler deploy'))!)![1]!;
    expect(configFile.startsWith(new URL('../..', import.meta.url).pathname)).toBe(false);
    expect(existsSync(configFile)).toBe(false);
    expect(w.configSeen).toContain('"custom_domain":true');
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
    ['只有別的分支的測試', (x) => { x.ci.runs[0]!.headBranch = 't28-prod-tools'; }, /在 main 上沒有雲端測試的紀錄/],
    ['紀錄的 commit 不是這一個', (x) => { x.ci.runs[0]!.headSha = `${HEAD.slice(0, 39)}0`; }, /沒有雲端測試的紀錄/],
    ['雲端測試還在跑', (x) => { x.ci.runs[0]!.status = 'in_progress'; }, /還沒跑完/],
    ['整次失敗，但四個工作都成功', (x) => { x.ci.runs[0]!.conclusion = 'failure'; }, /整體沒有成功/],
    ['拆成兩半的那一組，後半沒過', (x) => { x.ci.jobs[2]!.conclusion = 'failure'; }, /沒有全過：流程測試 1\/4 後半/],
    ['有一組沒過', (x) => { x.ci.jobs[3]!.conclusion = 'failure'; }, /沒有全過：流程測試 2\/4/],
    ['四個工作少了一個', (x) => { x.ci.jobs.pop(); }, /沒有全過：版面檢查/],
    ['較新的一次沒過，舊的有過', (x) => { x.ci.runs.push({ ...x.ci.runs[0]!, databaseId: 2, conclusion: 'cancelled', createdAt: '2027-01-02T00:00:00Z' }); }, /整體沒有成功/],
    ['gh 查不到', (x) => { x.ci.fails = true; }, /gh 失敗/],
    ['測試環境是別的版本', (x) => { x.stagingVersion = OLD; }, /測試環境不是同一版/],
    ['測試環境讀不到', (x) => { x.stagingVersion = null; }, /測試環境不是同一版（線上版本：讀不到）/],
    ['Hyperdrive 連到測試環境的資料庫', (x) => { x.hyperdrive.origin.user = `fafa_app.${staging.supabaseRef}`; }, /不是設定檔寫的正式環境資料庫/],
    ['Hyperdrive 用管理者連線', (x) => { x.hyperdrive.origin.user = `postgres.${production.supabaseRef}`; }, /不是用應用程式角色/],
    ['Hyperdrive 連到別的資料庫名稱', (x) => { x.hyperdrive.origin.database = 'other'; }, /資料庫名稱或連接埠不對/],
    ['Hyperdrive 快取沒關', (x) => { x.hyperdrive.caching.disabled = false; }, /查詢快取沒有關閉/],
    ['資料庫比這份程式新', (x) => { x.db.applied = ['00000000000001', '00000000000099']; }, /不在這份程式裡/],
    ['migration 要插隊', (x) => { x.db.applied = ['00000000000002']; }, /不會照順序/],
    ['migration 預演失敗', (x) => { x.pushFails = 'dry'; }, /migration 預演失敗（資料庫代碼 42P01）/],
    ['CLI 說的和資料庫紀錄不同', (x) => { x.pushNames = ['別的.sql']; }, /算出來的不同/],
    ['活動進行中', (x) => { x.db.events = [LIVE]; }, /有 1 場活動正在進行或 3 小時內開始，不能部署/],
    ['活動進行中，輸入代碼也不放行', (x) => { x.db.events = [LIVE]; x.answers = ['abc123', `部署正式環境 ${HEAD.slice(0, 7)}`]; }, /不能部署/],
    ['活動 3 小時內開始', (x) => { x.db.events = [{ code: 'abc123', status: 'draft', date: '2027-02-01', starts_at: new Date(x.now.getTime() + 2 * 3600_000) }]; }, /不能部署/],
    ['線上說有活動', (x) => { x.guard = { ok: false, reason: '有活動' }; }, /線上有活動正在進行/],
    ['檢查端點不見了', (x) => { x.guard = null; }, /問不到線上現在有沒有活動（找不到檢查端點）/],
    ['檢查端點回 500', (x) => { x.guard = 500; }, /問不到線上現在有沒有活動（檢查端點回應 500）/],
    ['檢查端點的 ok 是字串', (x) => { x.guard = { ok: 'false', reason: null }; }, /回應格式不對/],
    ['檢查端點連不上', (x) => { x.guard = 'down'; }, /連不上/],
    ['資料庫少了檢查活動的函式', (x) => { x.db.guardFunction = false; }, /少了檢查活動的函式/],
    ['資料庫剛還原、還沒確認', (x) => { x.db.state = restored('review'); }, /還有 1 件事等人確認/],
    ['資料庫還原失敗過', (x) => { x.db.state = restored('failed'); }, /不能使用/],
    ['資料庫剛還原、確認過，但沒有標明', (x) => { x.db.state = restored('confirmed'); }, /要加 --after-restore/],
    ['還原後的第一次部署還沒做完', (x) => { x.db.state = restored('deploying', { claim: 'c', claim_commit: OLD, claim_minutes: 5 }); }, /5 分鐘前開始（commit 1111111）.*--takeover/],
    ['不是互動環境', (x) => { x.interactive = false; }, /有人在終端機前/],
    ['確認文字不對', (x) => { x.answers = ['部署']; }, /確認文字不對，什麼都沒做/],
    ['確認文字是別的 commit', (x) => { x.answers = [`部署正式環境 ${OLD.slice(0, 7)}`]; }, /確認文字不對/],
    ['前端建置失敗', (x) => { x.buildStatus = 1; }, /前端建置失敗，正式環境沒有任何改動/],
    ['確認之後才有活動開始', (x) => { x.onBuild = () => { x.db.events = [LIVE]; }; }, /有 1 場活動正在進行/],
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
    w.db.events = [LIVE];
    process.env.FAFA_DEPLOY_CONFIRM = '我確認現在部署會中斷進行中的活動';
    process.env.FAFA_DEPLOY_FIRST = '1';
    try { expect((await run(deployProduction)).code).toBe(1); } finally { delete process.env.FAFA_DEPLOY_CONFIRM; delete process.env.FAFA_DEPLOY_FIRST; }
    expect(changes()).toEqual([]);
  });

  describe('緊急放行（--emergency "<原因>"）', () => {
    const WHY = '現場抽獎按不動';
    const go = (...more: string[]) => run(deployProduction, ['--emergency', WHY, ...more]);
    const sent = () => w.runs.filter((x) => x.args[1] === 'deploy').map((x) => x.args[x.args.indexOf('--message') + 1]);
    beforeEach(() => { w.db.events = [LIVE]; w.guard = { ok: false, reason: '有活動' }; w.answers = ['abc123', `部署正式環境 ${HEAD.slice(0, 7)}`]; });

    it('寫了原因、輸入每一場的代碼才部署；原因印出來，也留在 Cloudflare 的部署紀錄', async () => {
      const r = await go();
      expect(r.code, r.out).toBe(0);
      expect(r.out).toContain(`緊急放行，原因：${WHY}`);
      expect(sent()).toEqual(Array(2).fill(`commit ${HEAD.slice(0, 7)} 緊急：${WHY}`));
      // 活動代碼不印出來，要自己去查
      expect(r.out).not.toContain('abc123');
    });

    it('沒有帶這個參數：照樣擋，並說有這個做法', async () => {
      const r = await run(deployProduction);
      expect([r.code, r.out]).toEqual([1, expect.stringMatching(/不能部署.*--emergency/s)]);
      expect(changes()).toEqual([]);
    });

    it.each([[[]], [['']], [['   ']], [['急']], [['a'.repeat(26)]], [['第一行\n第二行']], [['--dry-run']]])('原因沒寫、太短、太長或有換行就停：%j', async (reason) => {
      const r = await run(deployProduction, ['--emergency', ...reason]);
      expect([r.code, r.out]).toEqual([1, expect.stringMatching(/--emergency/)]);
      expect(w.asked).toEqual([]);
      expect(changes()).toEqual([]);
    });

    it.each<[string, (x: World) => void, RegExp]>([
      ['代碼輸入錯', (x) => { x.answers[0] = 'zzz999'; }, /活動代碼不對/],
      ['確認之後又有別的活動開始', (x) => { x.onBuild = () => { x.db.events = [LIVE, { ...LIVE, code: 'def456' }]; }; }, /確認之後，進行中的活動變了/],
      ['問不到線上的狀態', (x) => { x.guard = 'down'; }, /問不到線上現在有沒有活動/],
      ['雲端測試沒過', (x) => { x.ci.runs = []; }, /沒有雲端測試的紀錄/],
      ['還原還沒確認', (x) => { x.db.state = restored('review'); }, /等人確認/],
    ])('只放行「有活動」這一關，其他照擋：%s', async (_name, change, message) => {
      change(w);
      const r = await go();
      expect([r.code, r.out]).toEqual([1, expect.stringMatching(message)]);
      expect(changes()).toEqual([]);
    });

    it('確認之後活動結束了：照樣部署', async () => {
      w.onBuild = () => { w.db.events = []; w.guard = { ok: true, reason: null }; };
      expect((await go()).code).toBe(0);
    });

    describe('線上說有活動，資料庫卻列不出來', () => {
      const GAP = '線上說有活動，資料庫查不到，確定要部署';
      beforeEach(() => { w.db.events = []; w.answers = [GAP, `部署正式環境 ${HEAD.slice(0, 7)}`]; });

      it('先說清楚兩邊不一樣，另外確認過才繼續', async () => {
        const r = await go();
        expect(r.code, r.out).toBe(0);
        expect(w.asked[0]).toContain(GAP);
        expect(r.out).toMatch(/兩邊說的不一樣.*還原/s);
        expect(w.logged[0]).toMatchObject({ scope: { codes: [], mismatch: true } });
      });

      it('沒有照著確認就停，什麼都沒改', async () => {
        w.answers[0] = '';
        const r = await go();
        expect([r.code, r.out]).toEqual([1, expect.stringMatching(/確認文字不對/)]);
        expect(changes()).toEqual([]);
        expect(w.logged).toEqual([]);
      });

      it('確認過代碼之後才變成這樣：不沿用剛才的確認，停下來', async () => {
        w.db.events = [LIVE];
        w.guard = { ok: true, reason: null };
        w.answers[0] = 'abc123';
        w.onBuild = () => { w.db.events = []; w.guard = { ok: false, reason: '有活動' }; };
        const r = await go();
        expect([r.code, r.out]).toEqual([1, expect.stringMatching(/進行中的活動變了/)]);
        expect(changes()).toEqual([]);
      });

      it('預演：說出不一樣，提醒執行時要另外確認', async () => {
        const r = await go('--dry-run');
        expect([r.code, r.out]).toEqual([0, expect.stringMatching(/線上說有活動，資料庫查不到.*另外確認/)]);
        expect([w.asked, w.logged]).toEqual([[], []]);
      });
    });

    describe('留在這台電腦的紀錄', () => {
      it('第一個會改到正式環境的步驟之前就寫好：原因、時間、版本、哪幾場；做完再記結果', async () => {
        expect((await go()).code).toBe(0);
        expect(w.logged).toEqual([
          { at: w.now.toISOString(), action: 'deploy', id: expect.any(String), step: 'start', commit: HEAD, reason: WHY, scope: { codes: ['abc123'], mismatch: false }, migrations: ['00000000000002_b.sql'] },
          { at: w.now.toISOString(), action: 'deploy', id: w.logged[0]!.id, step: 'end', commit: HEAD, result: 'ok' },
        ]);
        expect(w.calls.indexOf('寫緊急放行紀錄')).toBeLessThan(w.calls.indexOf(changes()[0]!));
        for (const s of SECRETS) expect(JSON.stringify(w.logged)).not.toContain(s);
      });

      it.each<[string, (x: World) => void, string]>([
        ['migration 失敗', (x) => { x.pushFails = 'real'; }, 'migration'],
        ['程式送不上去', (x) => { x.wranglerStatus = 1; }, 'deploy'],
        ['讀回不對', (x) => { x.pages['/live/'] = 500; }, 'check'],
      ])('沒成功也記，寫停在哪一步：%s', async (_name, change, failedAt) => {
        change(w);
        expect((await go()).code).toBe(1);
        expect(w.logged).toHaveLength(2);
        expect(w.logged[1]).toMatchObject({ step: 'end', result: 'failed', failedAt });
      });

      it('紀錄寫不進去：什麼都不改', async () => {
        w.logFailsFrom = 0;
        const r = await go();
        expect([r.code, r.out]).toEqual([1, expect.stringMatching(/紀錄.*寫不進去.*沒有任何改動/)]);
        expect(changes()).toEqual([]);
      });

      it('做完了但結果記不下來：說出來，不改變部署的結果', async () => {
        w.logFailsFrom = 1;
        const r = await go();
        expect([r.code, r.out]).toEqual([0, expect.stringMatching(/結果沒有記進/)]);
      });

      it('一般部署不寫這個紀錄', async () => {
        w.db.events = []; w.guard = { ok: true, reason: null }; w.answers = [`部署正式環境 ${HEAD.slice(0, 7)}`];
        expect((await run(deployProduction)).code).toBe(0);
        expect(w.logged).toEqual([]);
      });

      it('紀錄檔放在設定檔旁邊，一行一筆，只有自己能讀，寫過的不會蓋掉', () => {
        const at = mkdtempSync(join(tmpdir(), 'fafa-log-'));
        try {
          const file = join(at, 'x.jsonl');
          realIo.append(file, '{"a":1}');
          realIo.append(file, '{"a":2}');
          expect(readFileSync(file, 'utf8')).toBe('{"a":1}\n{"a":2}\n');
          expect(statSync(file).mode & 0o777).toBe(0o600);
        } finally { rmSync(at, { recursive: true, force: true }); }
      });
    });

    it('預演：不問代碼，說執行時要輸入幾場；第一次部署不能用', async () => {
      const r = await go('--dry-run');
      expect([r.code, r.out]).toEqual([0, expect.stringMatching(/有 1 場活動.*執行時要輸入活動代碼/)]);
      expect(w.asked).toEqual([]);
      expect((await go('--first')).out).toMatch(/--first 不能和 --emergency 一起用/);
    });
  });

  it('擋部署的活動：只算已開通、不是彩排的（資料庫的函式還沒更新時也一樣）', () => {
    const query = /select distinct e\.code[\s\S]+?order by e\.code/.exec(read('../ops/production.mjs'))![0];
    expect(query).toContain('e.activated_at is not null');
    expect(query).toContain('e.rehearsal_of is null');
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
    ['新版查不到資料庫（500，內容看起來正常）', (x) => { x.after = 500; }, /沒過　新版連得到資料庫/],
    ['新版的回應格式不對', (x) => { x.after = { ok: 'true', reason: null }; }, /沒過　新版連得到資料庫/],
    ['一直是部署前留在暫存裡的答案', (x) => { x.stale = 99; }, /沒過　新版連得到資料庫/],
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
    w.db.events = [LIVE];
    r = await run(deployProduction, ['--dry-run']);
    expect(r.code).toBe(1);
    expect(r.out.match(/^沒過　/gm)).toHaveLength(4);
    expect(w.asked).toEqual([]);
    expect(changes()).toEqual([]);
  });

  describe('第一次部署（--first）', () => {
    beforeEach(() => { w.guard = 'down'; w.history = 10007; w.db.filled = false; w.db.guardFunction = false; w.db.applied = []; w.db.lastRun = null; });

    it('Cloudflare 沒有這個 Worker、資料庫沒有資料：可以部署；排程還沒跑過不算失敗', async () => {
      const r = await run(deployProduction, ['--first']);
      expect(r.code, r.out).toBe(0);
      expect(r.out).toContain('還沒有最近的執行紀錄');
    });

    it('上一次第一次部署失敗、Worker 刪掉後重來：只有系統自己寫的執行與錯誤紀錄，不算有資料', async () => {
      w.db.filled = true; w.db.filledTables = ['public.deletion_log', 'public.error_events', 'public.error_minutes'];
      const r = await run(deployProduction, ['--first']);
      expect(r.code, r.out).toBe(0);
    });

    it.each<[string, (x: World) => void, RegExp]>([
      ['Cloudflare 上已經部署過', (x) => { x.history = world().history; }, /已經有這個 Worker/],
      ['Worker 在、部署紀錄是空的', (x) => { x.history = []; }, /已經有這個 Worker/],
      ['Cloudflare 回 200 但說沒成功', (x) => { x.history = { status: 200, body: { success: false, result: { deployments: [] } } }; }, /查不到 Cloudflare 的部署紀錄/],
      ['Cloudflare 回 200、什麼都沒有', (x) => { x.history = { status: 200, body: {} }; }, /查不到 Cloudflare 的部署紀錄/],
      ['Cloudflare 回 404 但不是說沒有這個 Worker', (x) => { x.history = 10090; }, /查不到 Cloudflare 的部署紀錄/],
      ['Cloudflare 回 404、沒有代碼', (x) => { x.history = { status: 404, body: 'not found' }; }, /查不到 Cloudflare 的部署紀錄/],
      ['刪除紀錄裡有活動：有人用過', (x) => { x.db.filled = true; x.db.filledTables = ['public.deletion_log']; x.db.usedBefore = true; }, /資料庫已經有資料/],
      ['查不到 Cloudflare 的紀錄', (x) => { x.history = 10000; }, /查不到 Cloudflare 的部署紀錄/],
      ['資料庫已經有資料', (x) => { x.db.filled = true; }, /資料庫已經有資料/],
      ['網址回 500', (x) => { x.guard = 503; }, /有東西回應，但不對（檢查端點回應 503）/],
      ['網址的回應格式不對', (x) => { x.guard = { ok: 'yes', reason: null }; }, /有東西回應，但不對/],
      ['網址太久沒回', (x) => { x.guard = 'slow'; }, /有東西回應，但不對（太久沒有回應）/],
      ['網址上已經有系統', (x) => { x.guard = { ok: true, reason: null }; }, /已經有系統在跑/],
      ['線上說有活動', (x) => { x.guard = { ok: false, reason: '有活動' }; }, /有活動正在進行/],
      ['資料庫裡有活動正在進行', (x) => { x.db.guardFunction = true; x.db.events = [LIVE]; }, /有 1 場活動正在進行/],
      ['資料庫是還原出來的', (x) => { x.db.state = restored('confirmed'); }, /要加 --after-restore/],
    ])('擋下：%s', async (_name, change, message) => {
      change(w);
      const r = await run(deployProduction, ['--first']);
      expect([r.code, r.out]).toEqual([1, expect.stringMatching(message)]);
      expect(changes()).toEqual([]);
    });
  });

  describe('還原之後的第一次部署（--after-restore）', () => {
    const states = () => w.calls.filter((c) => /^資料庫：|^npx wrangler deploy/.test(c)).map((c) => c.replace(/ --config.*/, ''));
    const again = ['--after-restore', '--takeover'];
    const TAKE = '沒有別的部署在進行，由我接手';
    const DEPLOY = `部署正式環境 ${HEAD.slice(0, 7)}`;
    beforeEach(() => { w.db.state = restored('confirmed'); w.guard = 500; });

    it('先拿到資格才部署，讀回都正常才算用掉；舊網站答不出來沒關係；用過一次就不能再用', async () => {
      const r = await run(deployProduction, ['--after-restore']);
      expect(r.code, r.out).toBe(0);
      expect(states()).toEqual(['資料庫：還原狀態 deploying', 'npx wrangler deploy', 'npx wrangler deploy', '資料庫：還原狀態 deployed']);
      const state = w.db.state;
      w = world(); w.db.state = state;
      expect((await run(deployProduction, ['--after-restore'])).out).toMatch(/已經部署過/);
      expect((await run(deployProduction)).code).toBe(0);
    });

    it('兩個人同時跑：只有一個拿得到資格，另一個什麼都沒做', async () => {
      const other = { ...world(), db: w.db, guard: 500 };
      const first = w;
      const go = async (x: World) => { try { return await deployProduction(['--after-restore'], { io: fakeIo(x), load: x.load, database: fakeDatabase(x), files: x.files }); } catch (e) { return (e as Error).message; } };
      // 兩邊都過了關卡、輸入完確認文字，才一起往下走
      const results = await Promise.all([go(first), go(other)]);
      expect(results.filter((x) => x === 0)).toHaveLength(1);
      expect(results.find((x) => x !== 0)).toMatch(/沒有拿到這一次的部署資格|5 分鐘前|0 分鐘前開始/);
      expect([...first.calls, ...other.calls].filter((c) => c.startsWith('npx wrangler deploy'))).toHaveLength(2);
    });

    it('讀回失敗：資格停在「部署中」，直接重跑會擋；核對線上版本、由人接手後能重跑', async () => {
      w.deployed = OLD;
      let r = await run(deployProduction, ['--after-restore']);
      expect([r.code, r.out]).toEqual([1, expect.stringContaining('--after-restore --takeover')]);
      expect(w.db.state!.status).toBe('deploying');
      const state = w.db.state;
      const next = () => { w = world(); w.db.state = state; w.guard = 500; };
      next();
      expect((await run(deployProduction, ['--after-restore'])).out).toMatch(/還在進行，或做到一半結果不明/);
      expect((await run(deployProduction, ['--takeover'])).out).toMatch(/要和 --after-restore 一起用/);
      expect(changes()).toEqual([]);
      next(); w.answers = ['好', DEPLOY];
      expect((await run(deployProduction, again)).out).toMatch(/確認文字不對/);
      next(); w.answers = [TAKE, DEPLOY];
      r = await run(deployProduction, again);
      expect(r.code, r.out).toBe(0);
      expect(r.out).toMatch(/線上現在：commit 1111111（不是那一次要部署的）/);
      expect(w.db.state!.status).toBe('deployed');
    });

    it.each<[string, (x: World) => void]>([
      ['別人也接手了', (x) => { x.db.state!.claim = '別人的'; }],
      ['線上換了版本', (x) => { x.deployed = OLDER; }],
      ['Cloudflare 多了一次部署', (x) => { (x.history as object[]).push({ created_on: '2027-01-19T00:00:00Z', versions: [] }); }],
    ])('接手的確認期間有變化（%s）：停', async (_name, change) => {
      w.db.state = restored('deploying', { claim: 'c', claim_commit: HEAD, claim_minutes: 9 });
      w.answers = [TAKE, DEPLOY];
      w.onAsk = () => { change(w); w.onAsk = () => {}; };
      expect((await run(deployProduction, again)).out).toMatch(/還有別的部署在進行，停止/);
      expect(changes()).toEqual([]);
    });

    it('建置期間資格被別人接手：不部署', async () => {
      w.db.state = restored('deploying', { claim: 'c', claim_commit: HEAD, claim_minutes: 9 });
      w.answers = [TAKE, DEPLOY];
      w.onBuild = () => { w.db.state!.claim = '別人的'; };
      expect((await run(deployProduction, again)).out).toMatch(/沒有拿到這一次的部署資格/);
      expect(changes()).toEqual([]);
    });

    it('套用 migration 期間資格被別人接手：不部署程式', async () => {
      w.onPush = () => { w.db.state!.claim = '別人的'; };
      expect((await run(deployProduction, ['--after-restore'])).out).toMatch(/資格已經被別人接手，停止/);
      expect(w.calls.filter((c) => c.startsWith('npx wrangler deploy'))).toEqual([]);
    });

    it('部署成功，記下狀態時斷線：算失敗，說清楚程式已經部署，之後要接手核對', async () => {
      w.db.finishFails = true;
      const r = await run(deployProduction, ['--after-restore']);
      expect([r.code, r.out]).toEqual([1, expect.stringMatching(/程式已經部署，讀回都正常，但沒辦法記下.*ECONNRESET.*--takeover/)]);
      expect(w.db.state!.status).toBe('deploying');
    });

    it.each<[string, (x: World) => void, RegExp, string[]?]>([
      ['不是還原出來的資料庫', (x) => { x.db.state = null; }, /不是還原出來的/],
      ['還沒確認', (x) => { x.db.state = restored('review', { todo: ['a', 'b'] }); }, /還有 2 件事等人確認/],
      ['有活動', (x) => { x.db.events = [LIVE]; }, /有 1 場活動/],
      ['沒有可以接手的', () => {}, /沒有做到一半的部署可以接手/, again],
      ['和 --first 一起', () => {}, /只能選一個/, ['--first', '--after-restore']],
    ])('擋下：%s', async (_name, change, message, argv = ['--after-restore']) => {
      change(w);
      expect((await run(deployProduction, argv)).out).toMatch(message);
      expect(changes()).toEqual([]);
    });
  });

  it('部署後第一次讀到的是暫存裡的舊答案：再讀，讀到新版答的才算', async () => {
    w.stale = 2;
    const r = await run(deployProduction);
    expect(r.code, r.out).toBe(0);
    expect(w.calls.filter((c) => c.endsWith('live.example.test/api/health'))).toHaveLength(3);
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
  const ANSWER = `撤回正式環境到 ${OLD.slice(0, 7)}`;
  beforeEach(() => { w.deployed = HEAD; w.answers = [ANSWER]; });
  const rolledBackTo = (id: string, commit: string) => expect(changes()).toEqual([`npx wrangler rollback ${id} --message rollback to ${commit.slice(0, 7)} --yes --name fafa-live`]);

  it('照實際部署紀錄退回比較舊的那個 commit；同一個 commit 的其他版本跳過；不看雲端測試，不動資料庫', async () => {
    w.ci.runs[0]!.conclusion = 'failure';
    const r = await run(rollbackProduction);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('00000000000002_b.sql：只有新增');
    rolledBackTo('version-id-1', OLD);
    expect(w.calls.filter((c) => /^(supabase|gh)/.test(c))).toEqual([]);
  });

  it('--to 指定更舊的；給完整編號就完整比對', async () => {
    w.answers = [`撤回正式環境到 ${OLDER.slice(0, 7)}`];
    w.gitDiff = '';
    let r = await run(rollbackProduction, ['--to', OLDER]);
    expect(r.code, r.out).toBe(0);
    rolledBackTo('version-id-2', OLDER);
    w = world(); w.deployed = HEAD;
    r = await run(rollbackProduction, ['--to', `${OLD.slice(0, 7)}${'9'.repeat(33)}`]);
    expect(r.out).toMatch(/git 找不到這個 commit/);
    expect(changes()).toEqual([]);
  });

  it('別的舊版本讀不到，不影響退到讀得到的那一版', async () => {
    w.unreadable = ['version-id-c1', 'version-id-2'];
    let r = await run(rollbackProduction);
    expect(r.code, r.out).toBe(0);
    rolledBackTo('version-id-1', OLD);
    // 只讀了線上這版、往舊的找到目標為止；更舊的沒有去讀
    expect(w.calls.filter((c) => c.includes('/versions/')).map((c) => c.split('/').at(-1))).toEqual(['version-id-c2', 'version-id-c1', 'version-id-1']);
    w = world(); w.deployed = HEAD; w.unreadable = ['version-id-1']; w.answers = [`撤回正式環境到 ${OLDER.slice(0, 7)}`]; w.gitDiff = '';
    r = await run(rollbackProduction);
    expect(r.out).toContain('有 1 個版本讀不到是哪個 commit，已跳過');
    rolledBackTo('version-id-2', OLDER);
  });

  it.each<[string, (x: World) => void, RegExp, string[]?]>([
    ['不是互動環境', (x) => { x.interactive = false; }, /有人在終端機前/],
    ['不在 main', (x) => { x.git.branch = 'feature'; }, /不在 main/],
    ['有還沒 commit 的改動', (x) => { x.git.dirty = ' M a.ts'; }, /還沒 commit/],
    ['和遠端不同步', (x) => { x.git.remote = OLD; }, /還沒 push/],
    ['確認文字不對', (x) => { x.answers = ['撤回']; }, /確認文字不對/],
    ['設定檔拿錯', (x) => { x.production.supabaseRef = staging.supabaseRef; }, /設定相同/],
    ['查不到部署紀錄', (x) => { x.history = 10000; }, /查不到 Cloudflare 的部署紀錄/],
    ['線上正在分流', (x) => { (x.history as { versions: object[] }[])[3]!.versions = [{ version_id: 'version-id-c2', percentage: 50 }, { version_id: 'version-id-1', percentage: 50 }]; }, /正在分流/],
    ['線上這版連的 Hyperdrive 和設定檔不同（設定檔是舊的）', (x) => { x.bindings['version-id-c2'] = bindings(HEAD, 'ef'.repeat(16)); }, /線上現在這版連的 Hyperdrive 和設定檔寫的不同/],
    ['Hyperdrive 被改去連別的資料庫', (x) => { x.hyperdrive.origin.user = 'fafa_app.otherref'; }, /不是設定檔寫的正式環境資料庫/],
    ['等確認的時候線上換了版本', (x) => { x.onAsk = () => { (x.history as object[]).push({ created_on: '2027-01-19T00:00:00Z', versions: [{ version_id: 'version-id-1', percentage: 100 }] }); }; }, /線上的版本變了，沒有撤回/],
    ['要退的那版讀不到，也沒有更舊的', (x) => { x.unreadable = ['version-id-1', 'version-id-2']; }, /沒有更舊的版本可以退。有 2 個版本讀不到/],
    ['看不出線上是哪個 commit', (x) => { x.bindings['version-id-c2'] = undefined; }, /看不出線上現在是哪個 commit/],
    ['目標不是 main 的祖先', (x) => { x.git.ancestors = []; }, /沒有更舊的版本/],
    ['指定的不在 main 的歷史裡', (x) => { x.git.ancestors = []; }, /不在 main 的歷史裡/, ['--to', OLD]],
    ['指定的比現在新', (x) => { x.bindings['version-id-c2'] = bindings(OLDER); x.bindings['version-id-c1'] = bindings(OLDER); }, /只能退回比現在舊的版本/, ['--to', OLD]],
    ['指定的就是現在這版', () => {}, /已經是這個版本/, ['--to', HEAD]],
    ['沒有在正式環境部署過', (x) => { x.history = (x.history as { created_on: string }[]).filter((d) => d.created_on !== '2027-01-02T00:00:00Z') as never; }, /部署紀錄裡沒有這個 commit/, ['--to', OLD]],
    ['git 找不到指定的 commit', () => {}, /git 找不到這個 commit/, ['--to', '9999999']],
    ['目標連的是還原前的舊資料庫', (x) => { x.bindings['version-id-1'] = bindings(OLD, 'ef'.repeat(16)); }, /連的資料庫和現在的不同/],
    ['查不到目標連哪個資料庫', (x) => { x.bindings['version-id-1'] = bindings(OLD).filter((b) => b.type !== 'hyperdrive'); }, /查不到它連哪裡/],
    ['目標不是為正式環境部署的', (x) => { x.bindings['version-id-1'] = bindings(OLD, production.hyperdriveId, 'staging'); }, /確認不了這個版本是為正式環境部署的/],
    ['兩版的房間物件遷移不同', (x) => { x.git.wrangler[HEAD] = '{ "migrations": [{ "tag": "v1" }, { "tag": "v2" },\n    // 說明\n    { "tag": "v3" }] }'; }, /改過房間物件的遷移.*v1、v2 → v1、v2、v3.*Cloudflare 會拒絕/],
    ['資料庫剛還原、還沒確認', (x) => { x.db.state = restored('review'); }, /等人確認/],
    ['資料庫少了檢查活動的函式', (x) => { x.db.guardFunction = false; }, /少了檢查活動的函式/],
    ['有活動，沒加緊急參數', (x) => { x.db.events = [LIVE]; }, /有 1 場活動.*加 --emergency/],
    ['緊急撤回，代碼不對', (x) => { x.db.events = [LIVE]; x.answers = ['別的代碼', ANSWER]; }, /活動代碼不對/, ['--emergency']],
    ['緊急撤回，兩場只輸入一場', (x) => { x.db.events = [LIVE, { ...LIVE, code: 'def456' }]; x.answers = ['abc123', ANSWER]; }, /活動代碼不對/, ['--emergency']],
    ['等確認的時候有活動開始', (x) => { x.onAsk = () => { x.db.events = [LIVE]; }; }, /進行中的活動變了，沒有撤回/],
    ['緊急撤回，等確認的時候又多一場', (x) => { x.db.events = [LIVE]; x.answers = ['abc123', ANSWER]; x.onAsk = () => { x.db.events = [LIVE, { ...LIVE, code: 'def456' }]; }; }, /進行中的活動變了，沒有撤回/, ['--emergency']],
  ])('擋下：%s', async (_name, change, message, argv = []) => {
    change(w);
    const r = await run(rollbackProduction, argv);
    expect([r.code, r.out]).toEqual([1, expect.stringMatching(message)]);
    expect(changes()).toEqual([]);
  });

  it('緊急撤回：每一場的代碼都對才放行，畫面不印代碼', async () => {
    w.db.events = [LIVE, { ...LIVE, code: 'def456' }];
    w.answers = ['def456 abc123', ANSWER];
    const r = await run(rollbackProduction, ['--emergency']);
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toMatch(/abc123|def456/);
    rolledBackTo('version-id-1', OLD);
    expect(w.logged).toMatchObject([
      { action: 'rollback', step: 'start', reason: '緊急撤回', commit: OLD, scope: { codes: ['abc123', 'def456'] } },
      { action: 'rollback', step: 'end', commit: OLD, result: 'ok' },
    ]);
    // 紀錄寫不進去：救火照做，只提醒
    w = world(); w.deployed = HEAD; w.db.events = [LIVE]; w.answers = ['abc123', ANSWER]; w.logFailsFrom = 0;
    const again = await run(rollbackProduction, ['--emergency']);
    expect([again.code, again.out]).toEqual([0, expect.stringContaining('請自己補記')]);
  });

  it('兩版之間換過密鑰：退版後說出是哪幾個', async () => {
    w.rollbackSays = '? The following secrets have changed since version x was deployed. Please confirm you wish to continue with the rollback\n  * ROOM_SECRET\n  * ALERT_WEBHOOK_URL\n🤖 Using fallback value in non-interactive context: yes\n';
    expect((await run(rollbackProduction)).out).toContain('換過密鑰（ROOM_SECRET、ALERT_WEBHOOK_URL）');
    w = world(); w.deployed = HEAD; w.answers = [ANSWER];
    expect((await run(rollbackProduction)).out).not.toContain('換過密鑰');
  });

  it('預演不改東西；wrangler 說成功、線上卻沒變，算失敗', async () => {
    w.interactive = false;
    expect((await run(rollbackProduction, ['--dry-run'])).code).toBe(0);
    expect(changes()).toEqual([]);
    w = world();
    w.deployed = HEAD; w.rollbackIgnored = true; w.answers = [ANSWER];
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
    ['workers.dev 的回答少了預覽網址', (x) => { x.subdomain = { enabled: false } as never; }, /沒過　workers\.dev.*查不到/],
    ['workers.dev 的回答是 null', (x) => { x.subdomain = { enabled: null, previews_enabled: null } as never; }, /沒過　workers\.dev.*查不到/],
    ['workers.dev 整個沒回答', (x) => { x.subdomain = null as never; }, /沒過　workers\.dev.*查不到/],
    ['密鑰清單是 null', (x) => { x.workerSecrets = null as never; }, /沒過　Worker 的密鑰都設了：查不到/],
    ['登入設定少了欄位', (x) => { x.auth = { ...x.auth, mailer_otp_exp: null, rate_limit_otp: undefined, external_anonymous_users_enabled: undefined } as never; }, /沒過　登入.*登入與註冊的上限是 沒設定.*有效時間.*匿名登入/],
    ['線上的網站查不到資料庫', (x) => { x.guard = 500; }, /沒過　線上的網站查得到資料庫/],
    ['應用程式角色不允許登入', (x) => { x.db.role.login = false; }, /沒過　應用程式角色的登入屬性已開啟（這一項沒有驗證密碼）/],
    ['只授權了某幾個欄位', (x) => { x.db.columns = ['attendees']; }, /沒過　匿名與一般登入者沒有任何欄位的權限：attendees/],
    ['抽獎紀錄的保護被關掉', (x) => { x.db.triggers[0]!.enabled = false; }, /沒過　抽獎與領獎紀錄不可竄改的觸發都啟用：draws/],
    ['抽獎紀錄的保護不見了', (x) => { x.db.triggers.pop(); }, /沒過　抽獎與領獎紀錄不可竄改的觸發都啟用：prize_claims/],
    ['外鍵檢查被關掉', (x) => { x.db.triggers.push({ t: 'attendees', name: 'RI_x', enabled: false, internal: true }); }, /沒過　沒有被關掉的觸發與外鍵檢查：attendees 的外鍵/],
    ['資料庫剛還原、還沒確認', (x) => { x.db.state = restored('review'); }, /沒過　不是還沒確認的還原資料庫：這個資料庫剛還原/],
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

  it('線上的資料庫查詢避開 15 秒的暫存：先等超過 15 秒再問', async () => {
    // 換掉密碼之前的成功答案還在暫存裡；等過了才會露出真正的樣子
    w.onSleep = (ms) => { if (ms > 15_000) w.guard = 500; };
    const r = await run(checkEnv, ['--target', 'production']);
    expect([r.code, r.out]).toEqual([1, expect.stringMatching(/沒過　線上的網站查得到資料庫/)]);
  });

  it('測試環境的設定檔其實是正式環境：停', async () => {
    w.staging.supabaseRef = w.production.supabaseRef;
    expect((await run(checkEnv, ['--target', 'staging'])).out).toMatch(/設定相同：資料庫/);
  });

  it('不讓搜尋引擎收錄的標記：屬性順序、引號、大小寫都認得；註解與別的標記不算', () => {
    const hidden = (html: string, tag?: string) => hiddenFromSearch(new Headers(tag ? { 'x-robots-tag': tag } : {}), html);
    for (const html of [
      '<meta name="robots" content="noindex">', '<meta content="noindex, nofollow" name="robots">', "<meta name='robots' content='noindex'>", '<META NAME=robots CONTENT=noindex>',
      '<meta\n  content="NOINDEX"\n  data-x="a>b"\n  name="Robots" />', '<meta name="googlebot" content="none">',
    ]) expect(hidden(html), html).toBe(true);
    for (const html of ['', '<meta name="robots" content="index, follow">', '<!-- <meta name="robots" content="noindex"> -->', '<meta name="description" content="noindex 是什麼">', '<meta name="robots" content="max-snippet:-1"><p>noindex</p>']) expect(hidden(html), html).toBe(false);
    expect(hidden('', 'googlebot: noindex')).toBe(true);
    expect(hidden('', 'nofollow')).toBe(false);
  });

  it('登入限制的標準和 supabase/config.jsonc 相同', () => {
    const cfg = read('../../supabase/config.jsonc');
    for (const [, , max, key] of AUTH_LIMITS) expect(Number(new RegExp(`"${key}":\\s*(\\d+)`).exec(cfg)![1]), key).toBe(max);
    expect(Number(/"otp_expiry":\s*(\d+)/.exec(cfg)![1])).toBe(OTP.seconds);
    expect(Number(/"otp_length":\s*(\d+)/.exec(cfg)![1])).toBe(OTP.digits);
    expect(authProblems({ ...w.auth, mailer_autoconfirm: true, external_anonymous_users_enabled: true, mailer_otp_length: 4, mailer_otp_exp: 3600, site_url: 'https://other.example.test' }, production, 'production')).toHaveLength(5);
  });
});
