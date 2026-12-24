import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// 測試環境部署指令整支跑一次：git、npm、npx 換成假的程式，fetch 與資料庫連線換成假的回應，不會連外。
// 抽出和正式環境共用的部分時，靠這支確認順序、參數、暫存檔與訊息都沒變。

const SCRIPT = new URL('../deploy-staging.mjs', import.meta.url).pathname;
const ROOT = new URL('../..', import.meta.url).pathname;
const PG = new URL('../../node_modules/pg/esm/index.mjs', import.meta.url).href;
const POOLER = 'aws-1-ap-northeast-1.pooler.supabase.com';
const HEAD = 'c'.repeat(40);
const temporary = (calls: string[]) => [...calls.join('\n').matchAll(/--(?:config|secrets-file) (\S+)/g)].map((m) => m[1]!);
const HYPERDRIVE = 'ab'.repeat(16);
let dir = '';
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ''; });

interface Fake { dirty?: string; remote?: string; caching?: boolean; user?: string; limit?: number; guard?: unknown; build?: number; wrangler?: number; /** 線上是上一次部署的（commit 相同） */ before?: boolean; /** 查價格的狀態碼 */ prices?: number; near?: boolean; version?: string; csp?: boolean; database?: string; state?: string; db?: 'down' | 'no-password'; dbHost?: string; events?: number; /** 建置之後才開始的活動 */ late?: number; args?: string[]; typed?: string }

function deploy(fake: Fake = {}) {
  dir = mkdtempSync(join(tmpdir(), 'fafa-deploy-test-'));
  const calls = join(dir, 'calls.log');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const sh = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${calls}"\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  sh('git', `case "$*" in
  "status --porcelain") printf '%s' "${fake.dirty ?? ''}";;
  "rev-parse HEAD") echo ${HEAD};;
  "rev-parse origin/main") echo ${fake.remote ?? HEAD};;
esac`);
  sh('npm', `exit ${fake.build ?? 0}`);
  sh('npx', `while [ $# -gt 0 ]; do [ "$1" = --secrets-file ] && cp "$2" "${dir}/secrets-seen.json"; [ "$1" = --config ] && cp -p "$2" "${dir}/config-seen.jsonc" && cp "$(dirname "$2")/public/_headers" "${dir}/headers-seen.txt"; shift; done
echo "帳號 $CLOUDFLARE_ACCOUNT_ID 權杖 $CLOUDFLARE_API_TOKEN" > "${dir}/env-seen.txt"
exit ${fake.wrangler ?? 0}`);
  for (const [name, value] of Object.entries({ cloudflareToken: 'cf-test', supabaseToken: 'sb-test', roomSecret: 'room-test', dbPassword: 'db-test' })) writeFileSync(join(dir, name), `${value}\n`);
  writeFileSync(join(dir, 'staging.json'), JSON.stringify({
    environment: 'staging', url: 'https://demo.example.test', accountId: 'acc-test', hyperdriveId: HYPERDRIVE, supabaseRef: 'abcref',
    ...(fake.dbHost ? { dbHost: fake.dbHost } : {}),
    secretFiles: { cloudflareToken: 'cloudflareToken', supabaseToken: 'supabaseToken', roomSecret: 'roomSecret', ...(fake.db === 'no-password' ? {} : { dbPassword: 'dbPassword' }) },
  }));
  const answers = {
    'https://api.cloudflare.com/client/v4/accounts/acc-test/hyperdrive/configs/': { result: {
      caching: { disabled: fake.caching ?? true }, origin_connection_limit: fake.limit ?? 10,
      origin: { host: POOLER, user: fake.user ?? 'fafa_app.abcref' } } },
    'https://api.supabase.com/v1/projects/abcref/api-keys': [{ type: 'publishable', api_key: 'sb_publishable_test' }],
    'https://demo.example.test/api/ops/deploy-check': fake.guard ?? { ok: true, reason: null, version: fake.database ?? fake.version ?? HEAD },
    'https://demo.example.test/api/health': { ok: true, version: fake.version ?? HEAD },
    'https://demo.example.test/api/pricing': { tiers: [] },
    'https://demo.example.test/app/': '<!doctype html>',
  };
  // --import 會帶到子程序（部署保護是另外開的 node）；等重試的時間縮成 0
  writeFileSync(join(dir, 'fake.mjs'), `
    import { appendFileSync, existsSync, readFileSync } from 'node:fs';
    const answers = ${JSON.stringify(answers)};
    const later = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...a) => later(fn, ms === 9000 ? 0 : ms, ...a);
    // 資料庫：不連線，照查詢裡的關鍵字回答
    if (${JSON.stringify(fake.typed !== undefined)}) { process.stdin.isTTY = true; process.stdout.isTTY = true; }
    const { default: pg } = await import(${JSON.stringify(PG)});
    const note = (line) => appendFileSync(${JSON.stringify(calls)}, line + '\\n');
    const state = ${JSON.stringify(fake.state ?? null)};
    pg.Client.prototype.connect = async function () {
      note('db ' + this.user + ' ' + this.host + ' ' + this.password.length);
      if (${JSON.stringify(fake.db === 'down')}) throw Object.assign(new Error('connect ECONNREFUSED 10.0.0.1'), { code: 'ECONNREFUSED' });
    };
    pg.Client.prototype.end = async () => {};
    const answer = (text) => {
      if (text.includes("to_regclass('fafa_restore.state')")) return [{ ok: state !== null }];
      if (text.startsWith('update fafa_restore.state')) { note('db ' + /set status = '(\\w+)'/.exec(text)[1]); return [{ status: 'x' }]; }
      if (text.includes('from fafa_restore.state')) return [{ status: state, todo: ['a'], detail: {}, claim: null, claim_commit: '${HEAD}', claim_minutes: 3 }];
      if (text.includes('to_regprocedure(')) return [{ ready: true }];
      if (text.includes('app.deploy_window_events() w')) return Array.from({ length: ${fake.events ?? 0} + (readFileSync(${JSON.stringify(calls)}, 'utf8').includes('npm run build') ? ${fake.late ?? 0} : 0) }, (_, i) => ({ code: 'c' + i, status: 'live', date: '2027-01-01', starts_at: null }));
      throw new Error('測試沒有準備這個查詢');
    };
    pg.Client.prototype.query = async (text) => ({ rows: answer(text) });
    globalThis.fetch = async (input) => {
      const url = String(input);
      appendFileSync(${JSON.stringify(calls)}, 'fetch ' + url + '\\n');
      const hit = Object.keys(answers).find((k) => url.startsWith(k));
      if (!hit) throw new Error('測試沒有準備這個網址的回應');
      let v = answers[hit];
      // 部署之後，線上回的配對碼就是送上去的設定檔裡的那一個
      const sent = existsSync(${JSON.stringify(join(dir, 'config-seen.jsonc'))}) ? /"DEPLOY_PAIR":"([^"]+)"/.exec(readFileSync(${JSON.stringify(join(dir, 'config-seen.jsonc'))}, 'utf8'))?.[1] : null;
      if (/health|deploy-check/.test(hit)) v = { ...v, deploy: ${fake.before === true} ? 'old-pair' : sent };
      if (hit.endsWith('/api/pricing')) return Response.json(v, { status: ${fake.prices ?? 200}, headers: ${fake.near === false ? '{}' : "{ 'x-fafa-near': '1' }"} });
      return typeof v === 'string'
        ? new Response(v, { headers: ${fake.csp === false ? '{}' : "{ 'content-security-policy': \"default-src 'self'\" }"} })
        : Response.json(v);
    };`);
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, FAFA_STAGING_CONFIG: join(dir, 'staging.json'), NODE_OPTIONS: `--import=${join(dir, 'fake.mjs')}` };
  const r = spawnSync(process.execPath, [SCRIPT, ...(fake.args ?? [])], { env: fake.typed === undefined ? env : { ...env, CI: '' }, encoding: 'utf8', input: fake.typed === undefined ? '' : `${fake.typed}\n` });
  const seen = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : null);
  return { code: r.status, out: r.stdout + r.stderr, calls: (seen('calls.log') ?? '').trim().split('\n'), seen };
}

describe('測試環境部署指令', () => {
  it('依序檢查、建置、部署、讀回；參數、密鑰檔、設定檔都對，暫存檔用完就刪', () => {
    const r = deploy();
    expect(r.code, r.out).toBe(0);
    const calls = r.calls.map((c) => c.replace(/--(config|secrets-file) \S+/g, '--$1 <暫存檔>'));
    expect(calls).toEqual([
      'git status --porcelain', 'git fetch -q origin', 'git rev-parse HEAD', 'git rev-parse origin/main',
      `fetch https://api.cloudflare.com/client/v4/accounts/acc-test/hyperdrive/configs/${HYPERDRIVE}`,
      // 資料庫的還原狀態：設定檔沒寫主機時，用剛核對過的 Hyperdrive 的主機；密碼用 dbPassword
      `db postgres.abcref ${POOLER} 7`,
      'fetch https://demo.example.test/api/ops/deploy-check',
      'npm run build',
      'fetch https://api.supabase.com/v1/projects/abcref/api-keys?reveal=false',
      // 先靠近資料庫的那一份，再前台
      ...Array.from({ length: 2 }, () => `npx wrangler deploy --config <暫存檔> --secrets-file <暫存檔> --var BUILD_COMMIT:${HEAD} --var DEPLOY_ENV:staging --message commit ccccccc`),
      'fetch https://demo.example.test/api/health', 'fetch https://demo.example.test/api/ops/deploy-check', 'fetch https://demo.example.test/api/pricing', 'fetch https://demo.example.test/app/',
    ]);
    expect(JSON.parse(r.seen('secrets-seen.json')!)).toEqual({ ROOM_SECRET: 'room-test', SUPABASE_URL: 'https://abcref.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test' });
    expect(r.seen('config-seen.jsonc')).toContain(`"id": "${HYPERDRIVE}"`);
    expect(r.seen('config-seen.jsonc')).toContain('"workers_dev": true');
    expect(r.seen('config-seen.jsonc')).toContain('"services": [{"binding":"API","service":"fafa-live-near-db"}]');
    expect(r.out).toContain('查資料庫的請求：由靠近資料庫的那一份處理');
    // 網頁不進程式：這個環境的登入服務網址寫在一起送上去的標頭檔裡，專案裡的那一份不動
    expect(r.seen('config-seen.jsonc')).toMatch(/"directory": "[^"]*fafa-deploy-[^"]*\/public"/);
    expect(r.seen('headers-seen.txt')).toContain("connect-src 'self' https://abcref.supabase.co;");
    expect(r.seen('env-seen.txt')).toBe('帳號 acc-test 權杖 cf-test\n');
    expect(r.out).toContain('已部署 commit ccccccc 到 https://demo.example.test');
    expect(r.out).toContain('讀回：網站、API、資料庫連線都正常，線上就是這個 commit；安全標頭 有');
    // 兩個檔案都在這一次專用的暫存資料夾，不碰專案裡維護者自己的 wrangler.staging.jsonc
    expect(statSync(join(dir, 'config-seen.jsonc')).mode & 0o777).toBe(0o600);
    for (const file of temporary(r.calls)) { expect(file.startsWith(ROOT)).toBe(false); expect(existsSync(file)).toBe(false); }
    expect(r.out).not.toMatch(/cf-test|sb-test|room-test|db-test/);
  });

  it.each<[string, Fake, string]>([
    ['有還沒 commit 的改動', { dirty: ' M a.ts' }, '部署中止：有還沒 commit 的改動。'],
    ['commit 還沒 push', { remote: 'd'.repeat(40) }, '部署中止：目前的 commit 還沒 push 到 origin/main。'],
    ['查詢快取沒關', { caching: false }, '部署中止：Hyperdrive 的查詢快取沒有關閉，可能把一家公司的資料回給另一家。'],
    ['連到別的資料庫', { user: 'fafa_app.other' }, '部署中止：Hyperdrive 連的不是設定檔寫的測試環境資料庫。'],
    ['連線上限太高', { limit: 20 }, '部署中止：Hyperdrive 對資料庫的連線上限是 20，要 12 以下（連線池只有 15 條）。'],
    ['資料庫還原到一半', { state: 'loading' }, '部署中止：這個資料庫的還原沒有成功，不能使用。'],
    ['資料庫還原失敗過', { state: 'failed' }, '部署中止：這個資料庫的還原沒有成功，不能使用。'],
    ['資料庫剛還原、還沒確認', { state: 'review' }, '部署中止：這個資料庫剛還原，還有 1 件事等人確認。'],
    ['資料庫剛還原、確認過，沒有標明', { state: 'confirmed' }, '部署中止：這個資料庫剛還原、還沒接上網站。第一次部署要加 --after-restore。'],
    ['還原後的第一次部署沒做完', { state: 'deploying' }, '部署中止：還原後的第一次部署在 3 分鐘前開始'],
    ['連不上資料庫，不知道還原狀態', { db: 'down' }, '部署中止：查不到測試環境資料庫的還原狀態，不能確定它能不能用，停止。連線或讀寫檔案失敗（ECONNREFUSED）。請檢查設定檔的 dbPassword'],
    ['設定檔沒有資料庫密碼', { db: 'no-password' }, '部署中止：沒辦法查測試環境資料庫的還原狀態：測試環境設定檔的 secretFiles 少了 dbPassword。'],
    ['不是還原出來的資料庫卻標明還原後', { args: ['--after-restore'] }, '部署中止：這個資料庫不是還原出來的，請拿掉 --after-restore。'],
    ['接手沒有和還原後一起標', { args: ['--takeover'] }, '部署中止：--takeover 要和 --after-restore 一起用。'],
    ['還原好的資料庫裡有活動', { state: 'confirmed', args: ['--after-restore'], events: 1 }, '部署中止：有 1 場活動正在進行或 3 小時內開始'],
    ['還原後的部署沒有人在終端機前', { state: 'confirmed', args: ['--after-restore'] }, '部署中止：這個指令要有人在終端機前確認'],
    ['有活動進行中', { guard: { ok: false, reason: '有活動進行中或即將開始' } }, '部署保護：有活動進行中或即將開始，拒絕部署。'],
    ['前端建置失敗', { build: 2 }, '部署中止：前端建置失敗。'],
  ])('%s：停下來，不部署', (_name, fake, message) => {
    const r = deploy(fake);
    expect(r.code).toBe(1);
    expect(r.out).toContain(message);
    expect(r.calls.filter((c) => c.startsWith('npx'))).toEqual([]);
  });

  it('還原過、早就接回網站的資料庫：照平常的方式部署；設定檔寫了 dbHost 就用它', () => {
    const r = deploy({ state: 'deployed', dbHost: 'aws-0-ap-southeast-1.pooler.supabase.com' });
    expect(r.code, r.out).toBe(0);
    expect(r.calls).toContain('db postgres.abcref aws-0-ap-southeast-1.pooler.supabase.com 7');
    expect(r.calls.filter((c) => /^db (deploying|deployed)$/.test(c))).toEqual([]);
  });

  it('還原後的第一次部署：人確認後先拿到資格，讀回都正常才記成已部署；讀回失敗停在部署中', () => {
    const typed = '把測試環境接到還原好的資料庫 ccccccc';
    const steps = (calls: string[]) => calls.filter((c) => /^db (deploying|deployed)$|^npx|^npm|health$/.test(c)).map((c) => c.split(' ').slice(0, 2).join(' '));
    const r = deploy({ state: 'confirmed', args: ['--after-restore'], typed });
    expect(r.code, r.out).toBe(0);
    expect(steps(r.calls)).toEqual(['npm run', 'db deploying', 'npx wrangler', 'npx wrangler', 'fetch https://demo.example.test/api/health', 'db deployed']);
    const failed = deploy({ state: 'confirmed', args: ['--after-restore'], typed, csp: false });
    expect([failed.code, failed.out]).toEqual([1, expect.stringContaining('--after-restore --takeover')]);
    expect(failed.calls).not.toContain('db deployed');
    // 等人確認、建置的時候有活動開始：不換上去，資格也還沒用掉
    const late = deploy({ state: 'confirmed', args: ['--after-restore'], typed, late: 1 });
    expect([late.code, late.out]).toEqual([1, expect.stringContaining('有 1 場活動正在進行或 3 小時內開始')]);
    expect(steps(late.calls)).toEqual(['npm run']);
    const wrong = deploy({ state: 'confirmed', args: ['--after-restore'], typed: '好' });
    expect([wrong.code, wrong.out]).toEqual([1, expect.stringContaining('確認文字不對')]);
    expect(steps(wrong.calls)).toEqual([]);
  });

  it('wrangler 失敗、線上不是這個 commit、沒有安全標頭：都算失敗，暫存檔照樣刪掉', () => {
    const failed = deploy({ wrangler: 1 });
    expect([failed.code, failed.out]).toEqual([1, expect.stringContaining('部署中止：wrangler deploy 失敗。')]);
    expect(temporary(failed.calls).map((f) => existsSync(f))).toEqual([false, false, false, false]);
    const old = deploy({ version: 'old' });
    expect([old.code, old.out]).toEqual([1, expect.stringContaining('讀回：失敗（線上版本：old）')]);
    expect(old.calls.filter((c) => c.endsWith('/api/health'))).toHaveLength(10);
    // 部署檢查一直是舊版留在暫存裡的答案：不能當成新版連得到資料庫
    const stale = deploy({ database: 'old' });
    expect([stale.code, stale.out]).toEqual([1, expect.stringContaining('讀回：失敗')]);
    // commit 相同、但答的是上一次部署的（還原資料庫後重新部署）：不能當成新的那一次
    const before = deploy({ before: true });
    expect([before.code, before.out]).toEqual([1, expect.stringContaining('讀回：失敗')]);
    // 靠近資料庫的那一份查不到資料庫：等於所有功能都壞了
    const broken = deploy({ prices: 500 });
    expect([broken.code, broken.out]).toEqual([1, expect.stringContaining('讀回：失敗')]);
    // 沒接上只是比較慢：等過了還是沒有，照樣算成功，但要說
    const apart = deploy({ near: false });
    expect([apart.code, apart.out]).toEqual([0, expect.stringContaining('注意：靠近資料庫的那一份沒有接上')]);
    const bare = deploy({ csp: false });
    expect([bare.code, bare.out]).toEqual([1, expect.stringContaining('安全標頭 沒有')]);
  }, 60_000);
});
