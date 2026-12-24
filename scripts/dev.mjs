// 本機啟動整套系統：http://localhost:8787（官網 / 、後台 /app、控台 /live、參加者頁 /a）。
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { prepareDevEnv } from './dev-env.mjs';
import { writeDevConfigs } from './ops/deploy.mjs';

// 關掉 wrangler 存在本機的執行記錄（.wrangler/state/v3/observability）：沒有大小上限，跑幾輪整套測試就會長到十幾 GB 塞滿硬碟。
// 官方文件沒寫這個開關，升級 wrangler 後要確認還有效。只影響本機，線上記錄看 wrangler.jsonc 的 observability。
const env = { X_LOCAL_OBSERVABILITY: 'false', ...process.env, ...prepareDevEnv() };
const port = process.env.PORT ?? '8787';
// 和線上一樣跑兩份：前台，與靠近資料庫的那一份（apps/api/src/near.ts）
const child = spawn('npx', ['wrangler', 'dev', ...writeDevConfigs().flatMap((f) => ['--config', f]), '--port', port, '--ip', '127.0.0.1'], {
  cwd: fileURLToPath(new URL('../apps/api', import.meta.url)),
  env,
  stdio: 'inherit',
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
child.on('exit', (code) => process.exit(code ?? 0));
