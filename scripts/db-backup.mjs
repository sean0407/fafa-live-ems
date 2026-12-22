// 備份整個應用資料庫成一個加密檔，放在專案以外的資料夾。
//
//   npm run db:backup -- --target staging|production|local --out <資料夾> [--keep 7] [--key <金鑰檔>]
//
// * 內容、格式與加密見 scripts/ops/backup.mjs。金鑰檔預設用設定檔 secretFiles 的 backupKey。
// * 備份完會整份解開核對，並在旁邊存一份說明（各表筆數與雜湊，不含個資）。
// * 超過 --keep 份的舊檔只列出來提醒，不會自動刪：刪檔由人做。
import { fileURLToPath } from 'node:url';
import { basename } from 'node:path';
import { backup, surplus } from './ops/backup.mjs';
import { connectionOf, localConnection, withDatabase } from './ops/database.mjs';
import { assertSeparate, ENVIRONMENTS, loadConfig } from './ops/env-config.mjs';
import { command, parseFlags, realIo } from './ops/io.mjs';

export const LABELS = { local: '本機', staging: ENVIRONMENTS.staging.label, production: ENVIRONMENTS.production.label };

/** 目標的連線與金鑰檔位置；local 一定要另外指定金鑰檔 */
export function target(io, flags, load = loadConfig) {
  if (!Object.hasOwn(LABELS, flags.target ?? '')) throw new Error('請用 --target 指定 local、staging 或 production。');
  if (flags.target === 'local') return { conn: localConnection(io, flags.database), keyFile: flags.key, label: LABELS.local };
  if (flags.database) throw new Error('--database 只能用在本機。');
  const config = load(flags.target);
  // 正式設定檔填成測試環境的：備份會標錯環境，還原會寫錯地方
  if (flags.target === 'production') assertSeparate(config, load('staging'));
  return { conn: connectionOf(config), keyFile: flags.key ?? config.secretPath('backupKey'), label: LABELS[flags.target] };
}

export async function dbBackup(argv, { io = realIo, load = loadConfig, database = withDatabase } = {}) {
  const flags = parseFlags(argv, { values: ['target', 'database', 'out', 'keep', 'key'] });
  const keep = Number(flags.keep ?? 7);
  if (!flags.out) throw new Error('請用 --out 指定備份要放的資料夾（專案以外）。');
  if (!Number.isInteger(keep) || keep < 1) throw new Error('--keep 要是 1 以上的整數。');
  const { conn, keyFile, label } = target(io, flags, load);
  if (!keyFile) throw new Error('請用 --key 指定備份的金鑰檔。');
  const { file, summary } = await database(conn, (query) => backup({ query, environment: flags.target, dir: flags.out, keyFile, now: io.now() }));
  const rows = Object.values(summary.tables).reduce((n, t) => n + t.rows, 0);
  io.log(`${label}備份完成：${basename(file)}`);
  io.log(`已解開核對：${Object.keys(summary.tables).length} 張表、共 ${rows} 筆，筆數與雜湊都相符（明細在同名的 .json）。`);
  io.log('備份含個人資料：只放在自己管理的加密磁碟，不要放進雲端共用資料夾或傳給別人。');
  const old = surplus(flags.out, flags.target, keep);
  if (old.length) io.log(`超過要保留的 ${keep} 份，請把這幾份（連同 .json）刪掉：\n${old.map((f) => `  ${f}`).join('\n')}`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await command(() => dbBackup(process.argv.slice(2)));
