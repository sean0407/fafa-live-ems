// 測試環境的網址、帳號代號與金鑰位置：放在 repo 以外的設定檔，不進版控。
// 位置：FAFA_STAGING_CONFIG 指定的檔案，沒指定就是 ~/.config/fafa-live/staging.json；格式見 scripts/staging.example.json。
// 設定檔只記金鑰「放在哪個檔案」，不記金鑰本身。
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';

const PLACEHOLDER = '0'.repeat(32);
const FIELDS = ['url', 'accountId', 'hyperdriveId', 'supabaseRef'];
const home = (p) => p.replace(/^~(?=\/)/, homedir());

/** 檢查設定內容；少了欄位、還是範例值、或網址不是 https 都停下來。 */
export function parseStaging(raw) {
  let v;
  try { v = JSON.parse(raw); } catch { throw new Error('測試環境設定檔不是正確的 JSON。'); }
  for (const f of FIELDS) {
    if (typeof v?.[f] !== 'string' || !v[f] || v[f].includes('<')) throw new Error(`測試環境設定檔少了 ${f}。`);
  }
  if (v.environment !== 'staging') throw new Error('設定檔的 environment 不是 staging：這些腳本只能用在測試環境。');
  if (!/^[0-9a-f]{32}$/.test(v.hyperdriveId) || v.hyperdriveId === PLACEHOLDER) throw new Error('測試環境設定檔的 hyperdriveId 格式不對。');
  if (!/^https:\/\/[^/]+$/.test(v.url)) throw new Error('測試環境設定檔的 url 要是 https 網址，結尾不加斜線。');
  if (!/^[a-z0-9]+$/.test(v.supabaseRef)) throw new Error('測試環境設定檔的 supabaseRef 格式不對。');
  return v;
}

/** Hyperdrive 真的連到設定檔寫的那個 Supabase 專案的連線池，才算對的環境。 */
export function hyperdriveMatches(origin, supabaseRef) {
  return typeof origin?.user === 'string' && origin.user.endsWith(`.${supabaseRef}`)
    && typeof origin.host === 'string' && /^aws-[0-9]+-[a-z0-9-]+\.pooler\.supabase\.com$/.test(origin.host);
}

/** 部署用的 wrangler 設定：把 Hyperdrive 的佔位代號換成測試環境的。 */
export function stagingWranglerConfig(base, hyperdriveId) {
  const parts = base.split(PLACEHOLDER);
  if (parts.length !== 2) throw new Error('wrangler.jsonc 裡找不到唯一的 Hyperdrive 佔位代號。');
  return parts.join(hyperdriveId);
}

export function loadStaging() {
  const file = resolve(home(process.env.FAFA_STAGING_CONFIG || '~/.config/fafa-live/staging.json'));
  let raw;
  try { raw = readFileSync(file, 'utf8'); } catch { throw new Error(`找不到測試環境設定檔：${file}（格式見 scripts/staging.example.json）。`); }
  const config = parseStaging(raw);
  return {
    ...config,
    /** 讀一把金鑰（cloudflareToken、supabaseToken、roomSecret、dbPassword）。錯誤訊息只寫名稱，不印內容。 */
    secret(name) {
      const path = config.secretFiles?.[name];
      if (typeof path !== 'string' || !path) throw new Error(`測試環境設定檔的 secretFiles 少了 ${name}。`);
      try { return readFileSync(resolve(dirname(file), home(path)), 'utf8').trim(); } catch { throw new Error(`讀不到金鑰檔：${name}。`); }
    },
  };
}
