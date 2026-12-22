// 備份整個應用資料庫成一個加密檔，放在專案以外的資料夾。
//
//   npm run db:backup -- --target staging|production|local --out <資料夾> [--keep 7] [--recipient <age 公鑰，逗號分開>]
//
// * 內容、格式與加密見 scripts/ops/backup.mjs。加密只用公鑰（設定檔的 backupRecipient；--recipient 只給本機用），
//   這台電腦不需要、也不要放私鑰。
// * 寫完會從磁碟讀回來核對，並在旁邊存一份說明（各表筆數與雜湊，不含個資）。能不能解開，用 db:verify 在有私鑰的地方確認。
// * 超過 --keep 份、或放超過 30 天的舊檔只列出來提醒，不會自動刪：刪檔由人做。
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { backup, MAX_AGE_DAYS, surplus } from './ops/backup.mjs';
import { connectionOf, localConnection, sourceId, withDatabase } from './ops/database.mjs';
import { assertSeparate, ENVIRONMENTS, loadConfig, recipientsOf } from './ops/env-config.mjs';
import { command, expandPath, parseFlags, realIo } from './ops/io.mjs';

export const LABELS = { local: '本機', staging: ENVIRONMENTS.staging.label, production: ENVIRONMENTS.production.label };
export const labelOf = (environment) => {
  if (typeof environment !== 'string' || !Object.hasOwn(LABELS, environment)) throw new Error('不認得的環境，停止。');
  return LABELS[environment];
};

/** 讀一個環境的設定，並和另一個環境比對：填錯的話，備份會標錯環境、還原會寫錯地方。 */
export function configFor(io, environment, load = loadConfig) {
  const config = load(environment);
  if (environment === 'production') assertSeparate(config, load('staging'));
  else {
    const production = load('production', { optional: true });
    if (production) assertSeparate(production, config);
    else io.log('這台電腦沒有正式環境設定檔，沒辦法比對這是不是正式環境的資料庫（正式環境還沒建立時是正常的）。');
  }
  return config;
}

/** 目標的連線、設定與名稱 */
export function target(io, flags, load = loadConfig) {
  if (!Object.hasOwn(LABELS, flags.target ?? '')) throw new Error('請用 --target 指定 local、staging 或 production。');
  const label = labelOf(flags.target);
  if (flags.target === 'local') return { conn: localConnection(io, flags.database), config: {}, label };
  if (flags.database) throw new Error('--database 只能用在本機。');
  const config = configFor(io, flags.target, load);
  return { conn: connectionOf(config), config, label };
}

export async function dbBackup(argv, { io = realIo, load = loadConfig, database = withDatabase } = {}) {
  const flags = parseFlags(argv, { values: ['target', 'database', 'out', 'keep', 'recipient'] });
  const keep = Number(flags.keep ?? 7);
  if (!flags.out) throw new Error('請用 --out 指定備份要放的資料夾（專案以外）。');
  if (!Number.isInteger(keep) || keep < 1) throw new Error('--keep 要是 1 以上的整數。');
  if (flags.recipient && flags.target !== 'local') throw new Error('--recipient 只能用在本機；測試與正式環境用設定檔的 backupRecipient。');
  const { conn, config, label } = target(io, flags, load);
  const recipients = recipientsOf(flags.recipient ?? config.backupRecipient);
  const now = io.now();
  const { file, summary, unknown } = await database(conn, (query) => backup({ query, environment: flags.target, source: sourceId(conn), dir: flags.out, recipients, now }));
  const rows = Object.values(summary.tables).reduce((n, t) => n + t.rows, 0);
  io.log(`${label}備份完成：${basename(file)}（${Object.keys(summary.tables).length} 張表、共 ${rows} 筆，用 ${recipients.length} 把公鑰加密）。`);
  io.log('已從磁碟讀回核對，寫入完整。這台電腦沒有私鑰，還沒確認解得開：請在有私鑰的地方執行 npm run db:verify。');
  io.log('備份含個人資料：只放在自己管理的加密磁碟，不要放進雲端共用資料夾或傳給別人。');
  if (unknown.length) io.log(`注意：登入帳號多了 ${unknown.length} 個還沒決定怎麼處理的欄位，這次沒有備份：${unknown.join('、')}。請通知開發人員。`);
  const old = surplus(expandPath(flags.out), flags.target, keep, now);
  if (old.length) io.log(`這幾份該刪了（最多留 ${keep} 份、最久 ${MAX_AGE_DAYS} 天），請連同 .json 一起刪掉：\n${old.map((f) => `  ${f.name}（${f.why}）`).join('\n')}`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await command(() => dbBackup(process.argv.slice(2)));
