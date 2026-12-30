// 匯出「刪除清單」：還原舊備份時，用它把備份之後才刪的活動、出場頁與全螢幕圖片再刪一次（scripts/ops/deletions.mjs）。
//
//   npm run db:deletions -- --target staging|production|local --out <資料夾>
//
// 只讀。內容是活動、出場頁、圖片、組織與使用者的編號加日期時間，沒有姓名、Email 或名稱；還是只給平台管理員看。
// 出事時原本的資料庫可能已經讀不到，所以平常就要每天匯出一次，放在和備份相同的地方。
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { outputDir } from './ops/backup.mjs';
import { sourceId, withDatabase } from './ops/database.mjs';
import { exportDeletions } from './ops/deletions.mjs';
import { loadConfig } from './ops/env-config.mjs';
import { command, parseFlags, realIo, writeNew } from './ops/io.mjs';
import { target } from './db-backup.mjs';

export async function dbDeletions(argv, { io = realIo, load = loadConfig, database = withDatabase } = {}) {
  const flags = parseFlags(argv, { values: ['target', 'database', 'out'] });
  if (!flags.out) throw new Error('請用 --out 指定要放的資料夾（專案以外）。');
  const { conn, label } = target(io, flags, load);
  const dir = outputDir(flags.out);
  const list = await database(conn, (query) => exportDeletions(query, { environment: flags.target, source: sourceId(conn) }));
  const name = `fafa-${flags.target}-deletions-${list.exportedAt.slice(0, 19).replace(/[-:]/g, '')}Z.json`;
  writeNew(join(dir, name), `${JSON.stringify(list, null, 1)}\n`);
  io.log(`${label}的刪除清單已匯出：${name}（${list.deletions.length} 筆刪除、${list.items.length} 個刪掉的出場頁與全螢幕圖片、${list.inquiries.length} 筆結案或刪除的洽詢、${list.events.length} 場還在的活動、${list.review.length} 筆還原後要人確認的操作）。`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await command(() => dbDeletions(process.argv.slice(2)));
