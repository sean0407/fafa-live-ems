// 準備本機開發需要的設定：讀本機 Supabase 的網址與公開金鑰，產生 .dev.vars（不進版控）。
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { pageFiles } from '../apps/api/src/page-files.ts';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const devVars = `${root}apps/api/.dev.vars`;

export function prepareDevEnv() {
  let status;
  try {
    status = JSON.parse(execFileSync('supabase', ['status', '-o', 'json'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    throw new Error('本機 Supabase 沒有在跑：先執行 `colima start`，再執行 `npm run db:start`。');
  }
  const existing = existsSync(devVars) ? readFileSync(devVars, 'utf8') : '';
  const roomSecret = /ROOM_SECRET="([^"]+)"/.exec(existing)?.[1] ?? randomBytes(32).toString('hex');
  writeFileSync(
    devVars,
    [
      `ROOM_SECRET="${roomSecret}"`,
      `SUPABASE_URL="${status.API_URL}"`,
      `SUPABASE_PUBLISHABLE_KEY="${status.PUBLISHABLE_KEY}"`,
      '',
    ].join('\n'),
  );
  for (const [name, text] of Object.entries(pageFiles(status.API_URL))) writeFileSync(`${root}apps/api/public/${name}`, text);
  // 應用程式角色 fafa_app 的本機密碼定義在第一個 migration，只用在本機。
  const db = new URL(status.DB_URL);
  db.username = 'fafa_app';
  db.password = 'fafa_app_local_only';
  return {
    CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: db.toString(),
    MAILPIT_URL: status.MAILPIT_URL,
  };
}
