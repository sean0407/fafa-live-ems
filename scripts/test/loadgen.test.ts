import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const SCRIPT = new URL('../../tools/loadgen/run.mjs', import.meta.url).pathname;
const run = (args: string[]) => spawnSync('node', [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, FAFA_LOADGEN_ALLOW_OVER_300: '' } });

describe('壓測工具的界線（沒連網前就擋下）', () => {
  it('手機超過 300 支要先確認規定；名單超過單場上限 4,500 也擋', () => {
    const r = run(['--n', '301', '--yes']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('300');
    expect(run(['--n', '10', '--roster', '100000', '--yes']).status).toBe(2);
  });
  it('回合數與加入時間有上限', () => {
    expect(run(['--n', '10', '--rounds', '1000', '--yes']).status).toBe(2);
    expect(run(['--n', '10', '--ramp', '99999', '--yes']).status).toBe(2);
  });
  it('問答題數 0–20（AC-SCL-01 跑 20 題）', () => {
    expect(run(['--n', '10', '--questions', '21', '--yes']).status).toBe(2);
    expect(run(['--n', '10', '--questions=-1', '--yes']).status).toBe(2);
    expect(run(['--n', '10', '--questions', '2.5', '--yes']).status).toBe(2);
    expect(run(['--n', '10', '--questions', '-1', '--yes']).status).toBe(2); // 空格寫法會被當成另一個選項
  });
  it('故意切斷的手機數（--drop）要是 0 到 n 的整數，而且要有 2 題以上', () => {
    for (const bad of [['--drop', '11', '--questions', '2'], ['--drop', '1.5', '--questions', '2'], ['--drop=-1', '--questions', '2'], ['--drop', '3', '--questions', '1'], ['--drop', '3']]) {
      const r = run(['--n', '10', ...bad, '--yes']);
      expect(r.status, bad.join(' ')).toBe(2);
      expect(r.stderr).toContain('drop');
    }
  });
  it('手機數與名單人數要是整數', () => {
    expect(run(['--n', '10.5', '--yes']).status).toBe(2);
    expect(run(['--n', '10', '--roster', '20.5', '--yes']).status).toBe(2);
  });
  it('連線回呼用到的 section、錯誤計數在任何連線之前宣告（不然舞台回呼會讓程序當掉、測試資料留下）', () => {
    const src = readFileSync(SCRIPT, 'utf8');
    const declared = src.indexOf('let section');
    expect(declared).toBeGreaterThan(0);
    for (const use of ['section ===', 'section !==', 'new WebSocket(', 'addErr(', 'let finishing']) {
      const first = src.indexOf(use, src.indexOf('*/'));
      if (use === 'let finishing') expect(first).toBeGreaterThan(declared);
      else expect(first, use).toBeGreaterThan(declared);
    }
    expect(src.indexOf('const addErr')).toBeLessThan(src.indexOf('new WebSocket('));
  });
  it('沒加 --yes 不會執行', () => {
    const r = run(['--n', '10']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--yes');
  });
});
