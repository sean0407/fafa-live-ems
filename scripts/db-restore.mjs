// 把備份還原到空的資料庫。
//
//   npm run db:restore -- --file <備份檔> --key <私鑰檔> --target production|staging|local --deletions <刪除清單>|none [--database <本機資料庫名稱>] [--dry-run]
//
// * 只接受全新、空的資料庫：有任何資料、或還原過一次的都拒絕。結構由 migration 建到備份當時的版本。
// * 備份只能還原到同一種環境。演練用同一種環境的空白專案（docs/runbook/production.md），不放進別的環境或本機。
// * 一定要有人在終端機前輸入確認文字。--dry-run 只核對備份檔與目標，不寫入。
// * 失敗：資料一筆都不會寫入，但那個資料庫就不能再用了，要刪掉重建。
// * 成功：資料庫是「等人確認」，部署工具會擋住。要做的事印在畫面、寫進備份檔旁邊的報告，也存在資料庫裡；
//   做完執行 npm run db:restore-confirm。
import { closeSync, ftruncateSync, openSync, writeSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_AGE_DAYS, readBackup } from './ops/backup.mjs';
import { localMigrations, withDatabase } from './ops/database.mjs';
import { readDeletions } from './ops/deletions.mjs';
import { loadConfig } from './ops/env-config.mjs';
import { command, confirmText, expandPath, parseFlags, plainError, realIo } from './ops/io.mjs';
import { checkTarget, restore } from './ops/restore.mjs';
import { labelOf, target } from './db-backup.mjs';

/** 還原報告：動手之前就先開好檔案，確定寫得進去；之後都寫同一個檔案。 */
function openReport(path) {
  const fd = openSync(path, 'wx', 0o600);
  return {
    write(body) {
      const data = Buffer.from(`${JSON.stringify(body, null, 1)}\n`);
      ftruncateSync(fd, 0);
      for (let at = 0; at < data.length;) at += writeSync(fd, data, at, data.length - at, at);
    },
    close() { closeSync(fd); },
  };
}

export async function dbRestore(argv, { io = realIo, load = loadConfig, database = withDatabase, files = localMigrations(), read = readBackup, perform = restore } = {}) {
  const flags = parseFlags(argv, { values: ['file', 'target', 'database', 'deletions', 'key'], switches: ['dry-run'] });
  if (!flags.file) throw new Error('請用 --file 指定備份檔。');
  if (!flags.key) throw new Error('請用 --key 指定備份的私鑰檔。');
  if (!flags.deletions) throw new Error('請用 --deletions 指定刪除清單；真的沒有就寫 --deletions none（要人補做的事會多很多）。');
  if (!flags['dry-run'] && !io.interactive()) throw new Error('還原要有人在終端機前確認，排程、CI 或管線裡不能執行。');
  const { conn, label } = target(io, flags, load);
  const file = expandPath(flags.file);
  const keyFile = expandPath(flags.key);

  // 先整份核對過，才碰目標資料庫
  const { header, digests } = await read(file, keyFile);
  const from = labelOf(header.environment);
  if (header.environment !== flags.target) throw new Error(`這是${from}的備份，不能還原到${label}。演練請用${from}專用的空白專案（見 docs/runbook/production.md）。`);
  const list = flags.deletions === 'none' ? null : readDeletions(expandPath(flags.deletions), header);
  const rows = Object.values(digests).reduce((n, t) => n + t.rows, 0);
  io.log(`備份檔核對過了：${from}，${header.createdAt.slice(0, 16).replace('T', ' ')}（UTC），${Object.keys(digests).length} 張表、${rows} 筆。`);
  if (io.now() - Date.parse(header.createdAt) > MAX_AGE_DAYS * 86400_000) io.log(`注意：這份備份超過 ${MAX_AGE_DAYS} 天，早就該刪了；中間改過的事會特別多。`);

  return database(conn, async (query) => {
    const { pending } = await checkTarget(query, header, files);
    io.log(`目標：${label}，是空的；會先套用 ${pending.length} 個 migration。`);
    if (flags['dry-run']) { io.log('這次只核對，沒有寫入任何東西。'); return 0; }
    if (!list) io.log('沒有刪除清單：備份之後才刪的活動會先回來，要由人逐一確認並補刪，做完才能部署。');
    await confirmText(io, `把${from}的備份還原到${label}`);

    const path = `${file}.${io.now().toISOString().replace(/[-:]|\.\d+/g, '')}.restore.json`;
    const report = openReport(path);
    try {
      const about = { backup: basename(file), target: flags.target, startedAt: io.now().toISOString() };
      report.write({ ...about, status: '還原中。如果停在這裡，代表中途斷掉：請刪掉那個資料庫重建' });
      let r;
      try {
        r = await perform({ io, conn, query, file, keyFile, header, digests, files, list });
      } catch (e) {
        report.write({ ...about, status: '失敗', reason: plainError(e) });
        throw e;
      }
      io.log(`資料已經寫進資料庫：${Object.keys(r.digests).length} 張表的筆數與雜湊都和備份相同，${r.links} 個外鍵都對得起來，結構相同，權限檢查 ${r.checks.length} 項都通過。`);
      io.log(`補刪：整場 ${r.replayed.whole} 場、名單等個資 ${r.replayed.personal} 場、中獎清冊姓名 ${r.replayed.winners} 場、出場頁與全螢幕圖片 ${r.replayed.items} 個、洽詢 ${r.replayed.inquiries} 筆。`);
      io.log(`保存期限到期刪除：名單等個資 ${r.retention.events} 場、中獎清冊姓名 ${r.retention.winners} 場。刪除之後的結果也核對過了。`);
      io.log(`這個資料庫現在是「等人確認」，還不能部署。要先做完：\n${r.todo.map((t, i) => `  ${i + 1}. ${t}`).join('\n')}`);
      try {
        report.write({ ...about, status: '還原完成，等人確認', finishedAt: io.now().toISOString(), todo: r.todo, detail: r.detail });
        io.log(`編號明細在 ${basename(path)}。做完執行 npm run db:restore-confirm -- --target ${flags.target}。`);
      } catch (e) {
        // 資料已經提交了，不能說成還原失敗；明細也存在資料庫裡
        io.log(`還原已經完成並存進資料庫，但報告檔寫不進去（${plainError(e)}）。明細也存在資料庫裡：用 npm run db:restore-confirm -- --target ${flags.target} --out <資料夾> 再匯出一次。`);
        return 1;
      }
      return 0;
    } finally {
      report.close();
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await command(() => dbRestore(process.argv.slice(2)));
