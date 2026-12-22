import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SCRIPT = new URL('../secret-scan.mjs', import.meta.url).pathname;

/** 在一個暫時的 git repo 放檔案，跑掃描，回傳結束碼。 */
function scan(files: Record<string, string>): number {
  const dir = mkdtempSync(join(tmpdir(), 'scan-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return spawnSync('node', [SCRIPT], { cwd: dir, encoding: 'utf8' }).status ?? -1;
}

const fake = (prefix: string, n: number) => prefix + 'Ab1'.repeat(Math.ceil(n / 3)).slice(0, n);

describe('金鑰掃描', () => {
  it('中文檔名的檔案也會掃', () => {
    expect(scan({ '研究筆記.md': `key = ${fake('sb_secret_', 20)}\n` })).toBe(1);
  });
  it('抓得到 CLOUDFLARE_API_TOKEN=… 這種寫法', () => {
    expect(scan({ 'a.env.example': `CLOUDFLARE_API_TOKEN=${fake('', 40)}\n` })).toBe(1);
  });
  it('一行裡有 cloudflare 字樣和 commit 編號不算金鑰', () => {
    expect(scan({ 'notes.md': 'cloudflare 部署 commit 336ae98f0e1d2c3b4a5968778695a4b3c2d1e0f9\n' })).toBe(0);
  });
  it.each([
    ['AWS', fake('AKIA', 16).toUpperCase()],
    ['Stripe', fake('sk_live_', 24)],
    ['Slack', fake('xoxb-', 30)],
    ['GitHub 細部權杖', fake('github_pat_', 40)],
    ['Supabase 個人權杖', fake('sbp_', 40)],
    ['age 私鑰', fake('AGE-SECRET-KEY-1', 58).toUpperCase()],
  ])('抓得到 %s 金鑰', (_n, key) => {
    expect(scan({ 'x.txt': `${key}\n` })).toBe(1);
  });
  it('乾淨的 repo 通過', () => {
    expect(scan({ 'README.md': '# hello\n' })).toBe(0);
  });
});
