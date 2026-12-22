// 確認一份備份真的解得開：整份解密，核對每張表的筆數與雜湊。只讀檔案，不連資料庫。
//
//   npm run db:verify -- --file <備份檔> --key <私鑰檔>
//
// 在保管私鑰的電腦執行；做備份的電腦不要放私鑰。
import { fileURLToPath } from 'node:url';
import { readBackup } from './ops/backup.mjs';
import { command, expandPath, parseFlags, realIo } from './ops/io.mjs';
import { labelOf } from './db-backup.mjs';

export async function dbVerify(argv, { io = realIo } = {}) {
  const flags = parseFlags(argv, { values: ['file', 'key'] });
  if (!flags.file || !flags.key) throw new Error('請用 --file 指定備份檔、--key 指定私鑰檔。');
  const { header, digests } = await readBackup(expandPath(flags.file), expandPath(flags.key));
  const rows = Object.values(digests).reduce((n, t) => n + t.rows, 0);
  io.log(`解得開，內容完整：${labelOf(header.environment)}，${header.createdAt.slice(0, 16).replace('T', ' ')}（UTC），${Object.keys(digests).length} 張表、${rows} 筆。`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await command(() => dbVerify(process.argv.slice(2)));
