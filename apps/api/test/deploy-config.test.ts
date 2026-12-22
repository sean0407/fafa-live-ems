import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
// @ts-expect-error 腳本是 .mjs，沒有型別
import { absolutePaths, baseWranglerConfig, productionWranglerConfig, withHyperdrive } from '../../../scripts/ops/deploy.mjs';

// 部署腳本把 wrangler 設定檔放在暫存資料夾、位置換成絕對的。這裡確認 wrangler 照那份設定真的打包得起來，
// 而且打包出來的程式和直接用專案裡的設定一樣。只打包（--dry-run），沒有任何憑證，不連 Cloudflare。

const dir = mkdtempSync(join(tmpdir(), 'fafa-config-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const ID = 'ab'.repeat(16);
const API = new URL('..', import.meta.url).pathname;

function bundle(name: string, config: string) {
  const out = join(dir, name);
  const r = spawnSync('npx', ['wrangler', 'deploy', '--dry-run', '--config', config, '--outdir', out], {
    cwd: API, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir, CI: '1', WRANGLER_SEND_METRICS: 'false' },
  });
  expect(r.status, r.stdout + r.stderr).toBe(0);
  // 註解與套件的檔案位置會隨設定檔的位置不同，其他要一樣
  const code = readFileSync(join(out, 'index.js'), 'utf8').replace(/^\s*\/\/.*$/gm, '').replace(/"(?:\.\.\/)+(?:[^"\n]*?\/)?node_modules\//g, '"node_modules/');
  return { log: r.stdout, code };
}
/** 第一個不同的地方前後各一小段；相同回空字串 */
function difference(a: string, b: string): string {
  if (a === b) return '';
  let i = 0;
  while (a[i] === b[i]) i += 1;
  return `${a.slice(Math.max(0, i - 80), i + 120)}\n--- 變成 ---\n${b.slice(Math.max(0, i - 80), i + 120)}`;
}

describe('部署用的 wrangler 設定', () => {
  it('測試與正式環境的設定都打包得起來，程式和專案裡的設定打包出來的相同', () => {
    const put = (name: string, text: string) => { const f = join(dir, name); writeFileSync(f, text); return f; };
    const base = bundle('base', join(API, 'wrangler.jsonc'));
    const staging = bundle('staging', put('staging.jsonc', absolutePaths(withHyperdrive(baseWranglerConfig(), ID))));
    const production = bundle('production', put('production.jsonc', absolutePaths(productionWranglerConfig(baseWranglerConfig(), { hyperdriveId: ID, url: 'https://live.example.test' }))));
    expect(base.code.length).toBeGreaterThan(10_000);
    expect(difference(base.code, staging.code), '測試環境打包出來的程式不同').toBe('');
    expect(difference(base.code, production.code), '正式環境打包出來的程式不同').toBe('');
    expect(production.log).toContain('EVENT_ROOM');
  }, 120_000);
});
