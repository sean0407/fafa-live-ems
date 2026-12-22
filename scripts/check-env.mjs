// 檢查一個環境的設定對不對。只讀；密鑰只看有沒有，不讀內容。有一項沒過就以非零結束。
//
//   npm run check:env -- --target staging|production
import { fileURLToPath } from 'node:url';
import { connectionOf, localMigrations, withDatabase } from './ops/database.mjs';
import { environmentChecks } from './ops/env-checks.mjs';
import { assertSeparate, ENVIRONMENTS, loadConfig } from './ops/env-config.mjs';
import { command, parseFlags, realIo } from './ops/io.mjs';

export async function checkEnv(argv, { io = realIo, load = loadConfig, database = withDatabase, files = localMigrations() } = {}) {
  const { target } = parseFlags(argv, { values: ['target'] });
  if (!Object.hasOwn(ENVIRONMENTS, target ?? '')) throw new Error('請用 --target 指定 staging 或 production。');
  const config = load(target);
  if (target === 'production') assertSeparate(config, load('staging'));
  const list = await environmentChecks({ io, config, environment: target, files, database: async (fn) => database(connectionOf(config), fn) });
  for (const c of list) io.log(`${c.ok ? '通過' : '沒過'}　${c.name}${c.detail ? `：${c.detail}` : ''}`);
  const bad = list.filter((c) => !c.ok).length;
  io.log(bad ? `${ENVIRONMENTS[target].label}有 ${bad} 項沒過。` : `${ENVIRONMENTS[target].label}的 ${list.length} 項設定都正確。`);
  return bad ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await command(() => checkEnv(process.argv.slice(2)));
