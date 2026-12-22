// 把備份還原到空的資料庫。
//
//   npm run db:restore -- --file <備份檔> --target production|staging|local --deletions <刪除清單>|none [--database <本機資料庫名稱>] [--key <金鑰檔>] [--dry-run]
//
// * 只接受空的資料庫：有任何資料就拒絕，不會覆蓋。結構由 migration 建到備份當時的版本。
// * 一定要有人在終端機前輸入確認文字。--dry-run 只核對備份檔與目標，不寫入。
// * 正式環境只能還原正式環境的備份；正式環境的備份含真實個資，不能還原到測試環境。
// * 還原後的補刪、保存期限刪除與比對見 scripts/ops/restore.mjs；要人處理的事寫進備份檔旁邊的 .restore.json。
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBackup } from './ops/backup.mjs';
import { localMigrations, withDatabase } from './ops/database.mjs';
import { loadConfig } from './ops/env-config.mjs';
import { command, confirmText, parseFlags, realIo } from './ops/io.mjs';
import { checkTarget, readDeletions, restore, REVIEW } from './ops/restore.mjs';
import { LABELS, target } from './db-backup.mjs';

const DAY = 86400_000;

export async function dbRestore(argv, { io = realIo, load = loadConfig, database = withDatabase, files = localMigrations(), read = readBackup } = {}) {
  const flags = parseFlags(argv, { values: ['file', 'target', 'database', 'deletions', 'key'], switches: ['dry-run'] });
  if (!flags.file) throw new Error('請用 --file 指定備份檔。');
  if (!flags.deletions) throw new Error('請用 --deletions 指定刪除清單；真的沒有就寫 --deletions none（會列出要人補做的事）。');
  if (!flags['dry-run'] && !io.interactive()) throw new Error('還原要有人在終端機前確認，排程、CI 或管線裡不能執行。');
  const { conn, keyFile, label } = target(io, flags, load);
  if (!keyFile) throw new Error('請用 --key 指定備份的金鑰檔。');
  const file = resolve(flags.file);

  // 先整份核對過，才碰目標資料庫
  const { header, digests } = await read(file, keyFile);
  const from = LABELS[header.environment];
  if (!from) throw new Error('備份檔沒有寫是哪個環境的，停止。');
  if (flags.target === 'production' && header.environment !== 'production') throw new Error(`這是${from}的備份，不能還原到正式環境。`);
  if (flags.target === 'staging' && header.environment === 'production') throw new Error('正式環境的備份含真實個資，不能還原到測試環境。演練請還原到本機，或另外開的空白專案（見 docs/runbook/production.md）。');
  const list = flags.deletions === 'none' ? null : readDeletions(flags.deletions, header);
  const rows = Object.values(digests).reduce((n, t) => n + t.rows, 0);
  io.log(`備份檔核對過了：${from}，${header.createdAt.slice(0, 16).replace('T', ' ')}（UTC），${Object.keys(digests).length} 張表、${rows} 筆。`);
  if (io.now() - Date.parse(header.createdAt) > 30 * DAY) io.log('注意：這份備份超過 30 天，中間改過日期或開通的活動要特別核對。');

  return database(conn, async (query) => {
    const { pending } = await checkTarget(query, header, files);
    io.log(`目標：${label}，是空的；會先套用 ${pending.length} 個 migration。`);
    if (flags['dry-run']) { io.log('這次只核對，沒有寫入任何東西。'); return 0; }
    if (!list) io.log('沒有刪除清單：備份之後才刪的活動會先回來，還原後要照手冊由人補刪。');
    await confirmText(io, `把${from}的備份還原到${label}`);

    const r = await restore({ io, conn, query, file, keyFile, header, files, list });
    io.log(`還原完成：${Object.keys(r.digests).length} 張表的筆數與雜湊都和備份相同；權限檢查 ${r.checks.length} 項都通過。`);
    io.log(`補刪：整場 ${r.replayed.whole} 場、名單等個資 ${r.replayed.personal} 場、中獎清冊姓名 ${r.replayed.winners} 場。`);
    io.log(`保存期限到期刪除：試用 ${r.retention.trials} 場、名單等個資 ${r.retention.events} 場、中獎清冊姓名 ${r.retention.winners} 場。`);
    const todo = [];
    if (!list) todo.push('沒有刪除清單：備份之後主辦提早刪除的活動已經跟著回來。請照手冊「還原之後要人做的事」逐一確認並補刪，做完才能開放。');
    else todo.push(`刪除清單匯出的時間（${list.exportedAt.slice(0, 16).replace('T', ' ')} UTC）之後才刪的，要向主辦確認並補刪。`);
    if (r.held) todo.push(`${r.held} 場試用活動在備份之後到期，不確定有沒有開通，先重新起算 30 天沒有刪，請逐一確認。`);
    if (r.reactivate.length) todo.push(`${r.reactivate.length} 場活動是備份之後才開通或付款的，要重新開通（編號在 .restore.json）。`);
    for (const [action, name] of Object.entries(REVIEW)) {
      const n = r.review.filter((x) => x.action === action).length;
      if (n) todo.push(`備份之後有 ${n} 次「${name}」，要再做一次（明細在 .restore.json）。`);
    }
    if (r.differs.length) todo.push(`結構和備份當時不同（${r.differs.join('、')}）：線上可能有人手動改過，查清楚之前不要開放。`);
    writeFileSync(`${file}.restore.json`, `${JSON.stringify({ restoredAt: io.now().toISOString(), target: flags.target, reactivate: r.reactivate, review: r.review, todo }, null, 1)}\n`, { mode: 0o600 });
    io.log(`開放使用之前要人處理：\n${todo.map((t, i) => `  ${i + 1}. ${t}`).join('\n')}`);
    return r.differs.length ? 1 : 0;
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await command(() => dbRestore(process.argv.slice(2)));
