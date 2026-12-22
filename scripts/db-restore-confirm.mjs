// 還原之後要人做的事都做完了，解除「等人確認」。做完這一步，才能用 --after-restore 部署。
//
//   npm run db:restore-confirm -- --target production|staging|local [--database <本機資料庫名稱>] [--out <資料夾>]
//
// 會先印出要做的事。--out 只把編號明細再匯出一次，不會確認。
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { outputDir } from './ops/backup.mjs';
import { withDatabase } from './ops/database.mjs';
import { loadConfig } from './ops/env-config.mjs';
import { command, confirmText, parseFlags, realIo, writeNew } from './ops/io.mjs';
import { confirmRestore, restoreState } from './ops/restore-state.mjs';
import { target } from './db-backup.mjs';

export async function dbRestoreConfirm(argv, { io = realIo, load = loadConfig, database = withDatabase } = {}) {
  const flags = parseFlags(argv, { values: ['target', 'database', 'out'] });
  const { conn, label } = target(io, flags, load);
  return database(conn, async (query) => {
    const state = await restoreState(query);
    if (!state) throw new Error('這個資料庫不是還原出來的，沒有要確認的事。');
    if (state.status === 'confirmed') { io.log('已經確認過了。'); return 0; }
    if (state.status !== 'review') throw new Error('這個資料庫的還原沒有成功，不能確認。請刪掉它、重建一個空的再還原。');
    io.log(`${label}剛還原，要先做完這 ${state.todo.length} 件事：\n${state.todo.map((t, i) => `  ${i + 1}. ${t}`).join('\n')}`);
    if (flags.out) {
      const name = `fafa-${flags.target}-restore-${io.now().toISOString().replace(/[-:]|\.\d+/g, '')}.restore.json`;
      writeNew(join(outputDir(flags.out), name), `${JSON.stringify({ target: flags.target, todo: state.todo, detail: state.detail }, null, 1)}\n`);
      io.log(`明細已匯出：${name}。這次沒有確認。`);
      return 0;
    }
    await confirmText(io, `${label}這 ${state.todo.length} 件事都做完了`);
    if ((await confirmRestore(query)).length !== 1) throw new Error('狀態剛剛被改過，沒有確認成功，請重新執行。');
    io.log('已確認。接著照手冊部署，第一次要加 --after-restore。');
    return 0;
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await command(() => dbRestoreConfirm(process.argv.slice(2)));
