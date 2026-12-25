// 維運工具對外的動作都經過這裡：跑其他程式、連網路、問問題、輸出。測試換成假的，就不會真的連外。
import { spawnSync } from 'node:child_process';
import { closeSync, fchmodSync, fsyncSync, openSync, writeFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** 使用者給的位置：開頭的 ~ 換成家目錄（引號裡或「--參數=~/…」時 shell 不會幫忙換），再換成絕對路徑。 */
export const expandPath = (p, base = process.cwd()) => resolve(base, p.replace(/^~(?=\/|$)/, homedir()));

/** 寫一個新檔：只有自己能讀；同名的檔案或捷徑已經存在就停，不覆寫、不跟著捷徑走。 */
export const writeNew = (path, data) => writeFileSync(path, data, { flag: 'wx', mode: 0o600 });

/** 在檔案最後加一行（沒有就建立，只有自己能讀），確定寫進硬碟才回來：之後就算當掉，這一行也還在。 */
export function append(path, line) {
  const fd = openSync(path, 'a', 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeSync(fd, `${line}\n`);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

/**
 * 輸出前遮掉不該出現的內容：已知的值（帳號代號、專案代號、金鑰……）加上看起來像編號、信箱、連線字串的字。
 * wrangler、supabase 的輸出會帶這些東西。40 字的 commit 編號不遮。
 */
export function redact(text, values = []) {
  let out = String(text);
  for (const v of values.filter((x) => typeof x === 'string' && x.length >= 4).sort((a, b) => b.length - a.length)) out = out.split(v).join('〔略〕');
  return out
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]*@[^\s'"]+/gi, '〔略〕')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '〔略〕')
    .replace(/\b[0-9a-f]{32}\b/gi, '〔略〕')
    .replace(/[^\s<>"'（）]+@[^\s<>"'（）]+\.[a-z]{2,}/gi, '〔略〕');
}

/** 資料庫的錯誤只留代碼：訊息裡可能帶著資料內容或主機。自己丟的錯（沒有代碼）照原文。 */
export function plainError(e, values = []) {
  // JSON 解析錯誤的訊息會帶一段原文
  if (e instanceof SyntaxError) return '內容的格式不對，讀不懂。';
  const code = e?.code;
  if (typeof code === 'string' && /^E[A-Z_]+$|^[A-Z_]*CERT[A-Z_]*$|^UNABLE_/.test(code)) return `連線或讀寫檔案失敗（${code}）。`;
  if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return `資料庫回報錯誤（代碼 ${code}）。`;
  return redact(e instanceof Error ? e.message : String(e), values);
}

/** show：輸出直接給使用者看（測試環境部署沿用）；預設收回來，由呼叫的人決定印什麼。 */
function run(cmd, args, { cwd = ROOT, env = {}, show = false, bare = false } = {}) {
  const r = spawnSync(cmd, args, {
    cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    stdio: show ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    env: bare ? env : { ...process.env, ...env },
  });
  return { status: r.status, out: r.stdout ?? '', err: r.stderr ?? '', missing: r.error?.code === 'ENOENT' };
}

async function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await rl.question(question)).trim(); } finally { rl.close(); }
}

export const realIo = {
  run,
  ask,
  append,
  fetch: (url, init) => fetch(url, { signal: AbortSignal.timeout(20_000), ...init }),
  sleep: (ms) => new Promise((r) => { setTimeout(r, ms); }),
  now: () => new Date(),
  log: (line = '') => console.log(line),
  /** 有人坐在終端機前面才算互動：排程、CI、管線都不是 */
  interactive: () => process.stdin.isTTY === true && process.stdout.isTTY === true && !process.env.CI,
};

/** 跑 git；失敗就停，不印 git 的原文（可能帶遠端網址）。 */
export const gitWith = (io) => (...a) => {
  const r = io.run('git', a);
  if (r.status !== 0) throw new Error(`git ${a[0]} 失敗。`);
  return r.out.trim();
};

/** 其他程式失敗時，只印最後幾行，而且遮過。 */
export const tail = (r, values = [], lines = 15) => redact(`${r.out}\n${r.err}`.trim().split('\n').slice(-lines).join('\n'), values);

/** 解析「--名稱 內容」與開關；不認得的參數就停。 */
export function parseFlags(argv, { values = [], switches = [] }) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const name = argv[i].startsWith('--') ? argv[i].slice(2) : null;
    if (name !== null && switches.includes(name)) { out[name] = true; continue; }
    if (name === null || !values.includes(name)) throw new Error(`不認得的參數：${argv[i]}`);
    if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new Error(`${argv[i]} 後面要接內容。`);
    out[name] = argv[i += 1];
  }
  return out;
}

/** 指令的外殼：照結束碼結束；出錯只印白話，不印堆疊與原始訊息。 */
export async function command(fn) {
  try {
    process.exitCode = await fn();
  } catch (e) {
    console.error(`停止：${plainError(e)}`);
    process.exitCode = 1;
  }
}

/** 要人輸入一段一模一樣的文字才繼續；不是互動環境一律拒絕。 */
export async function confirmText(io, text) {
  if (!io.interactive()) throw new Error('這個指令要有人在終端機前確認，排程、CI 或管線裡不能執行。');
  const typed = await io.ask(`要繼續請完整輸入「${text}」：`);
  if (typed !== text) throw new Error('確認文字不對，什麼都沒做。');
}
