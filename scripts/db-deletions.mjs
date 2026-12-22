// 匯出「刪除清單」：還原舊備份時，用它把備份之後才刪的活動再刪一次（scripts/ops/restore.mjs）。
//
//   npm run db:deletions -- --target staging|production|local --out <資料夾>
//
// 只讀。內容是活動、組織與使用者的編號加時間，沒有姓名、Email 或名稱；還是只給平台管理員看。
// 出事時原本的資料庫可能已經讀不到，所以平常就要每天匯出一次，放在和備份相同的地方。
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { outputDir } from './ops/backup.mjs';
import { withDatabase } from './ops/database.mjs';
import { loadConfig } from './ops/env-config.mjs';
import { command, parseFlags, realIo } from './ops/io.mjs';
import { exportDeletions } from './ops/restore.mjs';
import { target } from './db-backup.mjs';

export async function dbDeletions(argv, { io = realIo, load = loadConfig, database = withDatabase } = {}) {
  const flags = parseFlags(argv, { values: ['target', 'database', 'out'] });
  if (!flags.out) throw new Error('請用 --out 指定要放的資料夾（專案以外）。');
  const { conn, label } = target(io, { key: '不需要', ...flags }, load);
  const list = await database(conn, (query) => exportDeletions(query, { environment: flags.target, now: io.now() }));
  const name = `fafa-${flags.target}-deletions-${list.exportedAt.replace(/[-:]|\.\d+/g, '')}.json`;
  writeFileSync(join(outputDir(flags.out), name), `${JSON.stringify(list, null, 1)}\n`, { mode: 0o600, flag: 'wx' });
  io.log(`${label}的刪除清單已匯出：${name}（${list.deletions.length} 筆刪除、${list.review.length} 筆要人確認的操作）。`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await command(() => dbDeletions(process.argv.slice(2)));
