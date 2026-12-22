// 測試與正式環境的網址、帳號代號與金鑰位置：放在 repo 以外的設定檔，不進版控。
// 位置：FAFA_STAGING_CONFIG、FAFA_PRODUCTION_CONFIG 指定的檔案，沒指定就是 ~/.config/fafa-live/<環境>.json；
// 格式見 scripts/staging.example.json、scripts/production.example.json。
// 設定檔只記金鑰「放在哪個檔案」，不記金鑰本身。
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';

export const PLACEHOLDER = '0'.repeat(32);
export const ENVIRONMENTS = {
  staging: { label: '測試環境', variable: 'FAFA_STAGING_CONFIG' },
  production: { label: '正式環境', variable: 'FAFA_PRODUCTION_CONFIG' },
};
const FIELDS = ['url', 'accountId', 'hyperdriveId', 'supabaseRef'];
/** Supabase 連線池的主機（session 模式）。資料庫密碼只送到這種位址。 */
export const POOLER_HOST = /^aws-[0-9]+-[a-z0-9-]+\.pooler\.supabase\.com$/;
const home = (p) => p.replace(/^~(?=\/)/, homedir());

/** 檢查設定內容；少了欄位、還是範例值、拿錯環境、或網址不是 https 都停下來。 */
export function parseConfig(raw, environment) {
  const { label } = ENVIRONMENTS[environment];
  let v;
  try { v = JSON.parse(raw); } catch { throw new Error(`${label}設定檔不是正確的 JSON。`); }
  const required = environment === 'production' ? [...FIELDS, 'dbHost', 'dbCaFile'] : FIELDS;
  for (const f of required) {
    if (typeof v?.[f] !== 'string' || !v[f] || v[f].includes('<')) throw new Error(`${label}設定檔少了 ${f}。`);
  }
  if (v.environment !== environment) throw new Error(`設定檔的 environment 不是 ${environment}：這些腳本只能用在${label}。`);
  if (!/^[0-9a-f]{32}$/.test(v.hyperdriveId) || v.hyperdriveId === PLACEHOLDER) throw new Error(`${label}設定檔的 hyperdriveId 格式不對。`);
  if (!/^https:\/\/[^/]+$/.test(v.url)) throw new Error(`${label}設定檔的 url 要是 https 網址，結尾不加斜線。`);
  if (!/^[a-z0-9]+$/.test(v.supabaseRef)) throw new Error(`${label}設定檔的 supabaseRef 格式不對。`);
  if (v.dbHost !== undefined && !POOLER_HOST.test(v.dbHost)) throw new Error(`${label}設定檔的 dbHost 要是 Supabase 連線池的主機名稱。`);
  if (environment === 'production' && !/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(v.url)) throw new Error('正式環境設定檔的 url 只能是小寫的網域，不加連接埠。');
  if (environment === 'production' && v.url.endsWith('.workers.dev')) throw new Error('正式環境要用自己的網域，不能用 workers.dev 的網址。');
  return v;
}

/** 測試與正式環境不能共用任何一樣東西：有一項相同，就是設定檔拿錯或填錯。只說是哪一項，不印內容。 */
export function assertSeparate(production, staging) {
  const host = (u) => new URL(u).host.toLowerCase();
  const same = [
    ['Cloudflare 帳號', production.accountId === staging.accountId],
    ['資料庫（Supabase 專案）', production.supabaseRef === staging.supabaseRef],
    ['網址', host(production.url) === host(staging.url)],
    ['Hyperdrive 設定', production.hyperdriveId === staging.hyperdriveId],
  ].filter(([, hit]) => hit).map(([name]) => name);
  if (same.length) throw new Error(`正式環境和測試環境的設定相同：${same.join('、')}。兩邊的設定檔可能拿錯，停止。`);
}

export function loadConfig(environment) {
  const { label, variable } = ENVIRONMENTS[environment];
  const file = resolve(home(process.env[variable] || `~/.config/fafa-live/${environment}.json`));
  let raw;
  try { raw = readFileSync(file, 'utf8'); } catch { throw new Error(`找不到${label}設定檔：${file}（格式見 scripts/${environment}.example.json）。`); }
  const config = parseConfig(raw, environment);
  const beside = (p) => resolve(dirname(file), home(p));
  const secretPath = (name) => {
    const path = config.secretFiles?.[name];
    if (typeof path !== 'string' || !path) throw new Error(`${label}設定檔的 secretFiles 少了 ${name}。`);
    return beside(path);
  };
  return {
    ...config,
    /** 讀一把金鑰（cloudflareToken、supabaseToken、roomSecret、dbPassword）。錯誤訊息只寫名稱，不印內容。 */
    secret(name) {
      const path = secretPath(name);
      try { return readFileSync(path, 'utf8').trim(); } catch { throw new Error(`讀不到金鑰檔：${name}。`); }
    },
    /** 金鑰檔的位置：只給要自己讀檔的工具用（備份加密的 age） */
    secretPath,
    /** 資料庫憑證的根憑證（PEM）在哪個檔案；測試環境可以沒有 */
    caPath: config.dbCaFile === undefined ? null : beside(config.dbCaFile),
  };
}
