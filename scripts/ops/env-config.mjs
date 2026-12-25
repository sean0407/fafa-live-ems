// 測試與正式環境的網址、帳號代號與金鑰位置：放在 repo 以外的設定檔，不進版控。
// 位置：FAFA_STAGING_CONFIG、FAFA_PRODUCTION_CONFIG 指定的檔案，沒指定就是 ~/.config/fafa-live/<環境>.json；
// 格式見 scripts/staging.example.json、scripts/production.example.json。
// 設定檔只記金鑰「放在哪個檔案」，不記金鑰本身。
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { expandPath } from './io.mjs';

export const PLACEHOLDER = '0'.repeat(32);
export const ENVIRONMENTS = {
  staging: { label: '測試環境', variable: 'FAFA_STAGING_CONFIG' },
  production: { label: '正式環境', variable: 'FAFA_PRODUCTION_CONFIG' },
};
const FIELDS = ['url', 'accountId', 'hyperdriveId', 'supabaseRef'];
/** Supabase 連線池的主機（session 模式）。資料庫密碼只送到這種位址。 */
export const POOLER_HOST = /^aws-[0-9]+-[a-z0-9-]+\.pooler\.supabase\.com$/;
/** age 的公鑰（收件者）。備份只需要公鑰；私鑰只在還原時用。 */
const RECIPIENT = /^age1[0-9a-z]{50,}$/;
export const recipientsOf = (v) => {
  const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',').map((x) => x.trim()) : [];
  if (!list.length || !list.every((x) => typeof x === 'string' && RECIPIENT.test(x))) throw new Error('備份的收件者要是 age 的公鑰（age1 開頭），可以有好幾個。');
  return list;
};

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
  if (v.backupRecipient !== undefined || environment === 'production') {
    try { recipientsOf(v.backupRecipient); } catch { throw new Error(`${label}設定檔的 backupRecipient 要是 age 的公鑰（age1 開頭），可以寫成清單。`); }
  }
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

/** optional：檔案不存在時回 null（正式環境還沒建立時）；存在但讀不到、內容不對，照樣停。 */
export function loadConfig(environment, { optional = false } = {}) {
  const { label, variable } = ENVIRONMENTS[environment];
  const file = expandPath(process.env[variable] || `~/.config/fafa-live/${environment}.json`);
  let raw;
  try { raw = readFileSync(file, 'utf8'); } catch (e) {
    if (optional && e.code === 'ENOENT' && !process.env[variable]) return null;
    throw new Error(`找不到${label}設定檔：${file}（格式見 scripts/${environment}.example.json）。`);
  }
  const config = parseConfig(raw, environment);
  const beside = (p) => expandPath(p, dirname(file));
  return {
    ...config,
    /** 讀一把金鑰（cloudflareToken、supabaseToken、roomSecret、dbPassword）。錯誤訊息只寫名稱，不印內容。 */
    secret(name) {
      const path = config.secretFiles?.[name];
      if (typeof path !== 'string' || !path) throw new Error(`${label}設定檔的 secretFiles 少了 ${name}。`);
      try { return readFileSync(beside(path), 'utf8').trim(); } catch { throw new Error(`讀不到金鑰檔：${name}。`); }
    },
    /** 資料庫憑證的根憑證（PEM）在哪個檔案；測試環境可以沒有 */
    caPath: config.dbCaFile === undefined ? null : beside(config.dbCaFile),
    /** 緊急放行的紀錄，放在設定檔旁邊（repo 以外） */
    logPath: beside(`${environment}-emergency.jsonl`),
  };
}
