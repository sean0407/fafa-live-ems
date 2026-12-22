import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// 測試環境部署指令整支跑一次：git、npm、npx 換成假的程式，fetch 換成假的回應，不會連外。
// 抽出和正式環境共用的部分時，靠這支確認順序、參數、暫存檔與訊息都沒變。

const SCRIPT = new URL('../deploy-staging.mjs', import.meta.url).pathname;
const ROOT = new URL('../..', import.meta.url).pathname;
const HEAD = 'c'.repeat(40);
const temporary = (calls: string[]) => [...calls.join('\n').matchAll(/--(?:config|secrets-file) (\S+)/g)].map((m) => m[1]!);
const HYPERDRIVE = 'ab'.repeat(16);
let dir = '';
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ''; });

interface Fake { dirty?: string; remote?: string; caching?: boolean; user?: string; limit?: number; guard?: unknown; build?: number; wrangler?: number; version?: string; csp?: boolean; database?: string }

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
  sh('npx', `while [ $# -gt 0 ]; do [ "$1" = --secrets-file ] && cp "$2" "${dir}/secrets-seen.json"; [ "$1" = --config ] && cp -p "$2" "${dir}/config-seen.jsonc"; shift; done
echo "帳號 $CLOUDFLARE_ACCOUNT_ID 權杖 $CLOUDFLARE_API_TOKEN" > "${dir}/env-seen.txt"
exit ${fake.wrangler ?? 0}`);
  for (const [name, value] of Object.entries({ cloudflareToken: 'cf-test', supabaseToken: 'sb-test', roomSecret: 'room-test' })) writeFileSync(join(dir, name), `${value}\n`);
  writeFileSync(join(dir, 'staging.json'), JSON.stringify({
    environment: 'staging', url: 'https://demo.example.test', accountId: 'acc-test', hyperdriveId: HYPERDRIVE, supabaseRef: 'abcref',
    secretFiles: { cloudflareToken: 'cloudflareToken', supabaseToken: 'supabaseToken', roomSecret: 'roomSecret' },
  }));
  const answers = {
    'https://api.cloudflare.com/client/v4/accounts/acc-test/hyperdrive/configs/': { result: {
      caching: { disabled: fake.caching ?? true }, origin_connection_limit: fake.limit ?? 10,
      origin: { host: 'aws-1-ap-northeast-1.pooler.supabase.com', user: fake.user ?? 'fafa_app.abcref' } } },
    'https://api.supabase.com/v1/projects/abcref/api-keys': [{ type: 'publishable', api_key: 'sb_publishable_test' }],
    'https://demo.example.test/api/ops/deploy-check': fake.guard ?? { ok: true, reason: null, version: fake.database ?? fake.version ?? HEAD },
    'https://demo.example.test/api/health': { ok: true, version: fake.version ?? HEAD },
    'https://demo.example.test/app/': '<!doctype html>',
  };
  // --import 會帶到子程序（部署保護是另外開的 node）；等重試的時間縮成 0
  writeFileSync(join(dir, 'fake.mjs'), `
    import { appendFileSync } from 'node:fs';
    const answers = ${JSON.stringify(answers)};
    const later = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...a) => later(fn, ms === 9000 ? 0 : ms, ...a);
    globalThis.fetch = async (input) => {
      const url = String(input);
      appendFileSync(${JSON.stringify(calls)}, 'fetch ' + url + '\\n');
      const hit = Object.keys(answers).find((k) => url.startsWith(k));
      if (!hit) throw new Error('測試沒有準備這個網址的回應');
      const v = answers[hit];
      return typeof v === 'string'
        ? new Response(v, { headers: ${fake.csp === false ? '{}' : "{ 'content-security-policy': \"default-src 'self'\" }"} })
        : Response.json(v);
    };`);
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, FAFA_STAGING_CONFIG: join(dir, 'staging.json'), NODE_OPTIONS: `--import=${join(dir, 'fake.mjs')}` };
  const r = spawnSync(process.execPath, [SCRIPT], { env, encoding: 'utf8' });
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
      'fetch https://demo.example.test/api/ops/deploy-check',
      'npm run build',
      'fetch https://api.supabase.com/v1/projects/abcref/api-keys?reveal=false',
      `npx wrangler deploy --config <暫存檔> --secrets-file <暫存檔> --var BUILD_COMMIT:${HEAD} --var DEPLOY_ENV:staging --message commit ccccccc`,
      'fetch https://demo.example.test/api/health', 'fetch https://demo.example.test/api/ops/deploy-check', 'fetch https://demo.example.test/app/',
    ]);
    expect(JSON.parse(r.seen('secrets-seen.json')!)).toEqual({ ROOM_SECRET: 'room-test', SUPABASE_URL: 'https://abcref.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test' });
    expect(r.seen('config-seen.jsonc')).toContain(`"id": "${HYPERDRIVE}"`);
    expect(r.seen('config-seen.jsonc')).toContain('"workers_dev": true');
    expect(r.seen('env-seen.txt')).toBe('帳號 acc-test 權杖 cf-test\n');
    expect(r.out).toContain('已部署 commit ccccccc 到 https://demo.example.test');
    expect(r.out).toContain('讀回：網站、API、資料庫連線都正常，線上就是這個 commit；安全標頭 有');
    // 兩個檔案都在這一次專用的暫存資料夾，不碰專案裡維護者自己的 wrangler.staging.jsonc
    expect(statSync(join(dir, 'config-seen.jsonc')).mode & 0o777).toBe(0o600);
    for (const file of temporary(r.calls)) { expect(file.startsWith(ROOT)).toBe(false); expect(existsSync(file)).toBe(false); }
    expect(r.out).not.toMatch(/cf-test|sb-test|room-test/);
  });

  it.each<[string, Fake, string]>([
    ['有還沒 commit 的改動', { dirty: ' M a.ts' }, '部署中止：有還沒 commit 的改動。'],
    ['commit 還沒 push', { remote: 'd'.repeat(40) }, '部署中止：目前的 commit 還沒 push 到 origin/main。'],
    ['查詢快取沒關', { caching: false }, '部署中止：Hyperdrive 的查詢快取沒有關閉，可能把一家公司的資料回給另一家。'],
    ['連到別的資料庫', { user: 'fafa_app.other' }, '部署中止：Hyperdrive 連的不是設定檔寫的測試環境資料庫。'],
    ['連線上限太高', { limit: 20 }, '部署中止：Hyperdrive 對資料庫的連線上限是 20，要 12 以下（連線池只有 15 條）。'],
    ['有活動進行中', { guard: { ok: false, reason: '有活動進行中或即將開始' } }, '部署保護：有活動進行中或即將開始，拒絕部署。'],
    ['前端建置失敗', { build: 2 }, '部署中止：前端建置失敗。'],
  ])('%s：停下來，不部署', (_name, fake, message) => {
    const r = deploy(fake);
    expect(r.code).toBe(1);
    expect(r.out).toContain(message);
    expect(r.calls.filter((c) => c.startsWith('npx'))).toEqual([]);
  });

  it('wrangler 失敗、線上不是這個 commit、沒有安全標頭：都算失敗，暫存檔照樣刪掉', () => {
    const failed = deploy({ wrangler: 1 });
    expect([failed.code, failed.out]).toEqual([1, expect.stringContaining('部署中止：wrangler deploy 失敗。')]);
    expect(temporary(failed.calls).map((f) => existsSync(f))).toEqual([false, false]);
    const old = deploy({ version: 'old' });
    expect([old.code, old.out]).toEqual([1, expect.stringContaining('讀回：失敗（線上版本：old）')]);
    expect(old.calls.filter((c) => c.endsWith('/api/health'))).toHaveLength(10);
    // 部署檢查一直是舊版留在暫存裡的答案：不能當成新版連得到資料庫
    const stale = deploy({ database: 'old' });
    expect([stale.code, stale.out]).toEqual([1, expect.stringContaining('讀回：失敗')]);
    const bare = deploy({ csp: false });
    expect([bare.code, bare.out]).toEqual([1, expect.stringContaining('安全標頭 沒有')]);
  });
});
