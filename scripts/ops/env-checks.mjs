// 環境設定檢查：只讀，不改任何東西。每一項回傳 {name, ok, detail}，detail 是白話，不含金鑰與編號。
import { appliedMigrations, planMigrations } from './database.mjs';
import { appRoleLogin, databaseChecks } from './db-checks.mjs';
import { appHyperdriveProblem, baseWranglerConfig, cloudflare, databaseAnswer, supabaseApi } from './deploy.mjs';
import { ENVIRONMENTS } from './env-config.mjs';
import { plainError } from './io.mjs';
import { assertUsable, restoreState } from './restore-state.mjs';

/** Worker 一定要有的密鑰（部署腳本會寫進去） */
export const REQUIRED_SECRETS = ['ROOM_SECRET', 'SUPABASE_URL', 'SUPABASE_PUBLISHABLE_KEY'];

/** 登入的次數限制：線上的數字不能比 supabase/config.jsonc 寫的寬（測試會核對兩邊相同）。 */
export const AUTH_LIMITS = [
  ['rate_limit_email_sent', '每小時寄信', 1000, 'email_sent'],
  ['rate_limit_otp', '每 5 分鐘登入與註冊', 30, 'sign_in_sign_ups'],
  ['rate_limit_verify', '每 5 分鐘核對驗證碼', 30, 'token_verifications'],
  ['rate_limit_token_refresh', '每 5 分鐘更新登入', 150, 'token_refresh'],
];
export const OTP = { seconds: 600, digits: 6 };

export const workerName = (base = baseWranglerConfig()) => /"name":\s*"([^"]+)"/.exec(base)[1];
export const workerCrons = (base = baseWranglerConfig()) => JSON.parse(/"crons":\s*(\[[^\]]*\])/.exec(base)[1]);
const script = () => `/workers/scripts/${workerName()}`;

/** 查一項；查不到也算沒過，不能當成通過。 */
export async function attempt(name, fn, values = []) {
  try { return { name, ...await fn() }; } catch (e) { return { name, ok: false, detail: `查不到：${plainError(e, values)}` }; }
}

export function authProblems(auth, config, environment) {
  const bad = [];
  for (const [key, label, max] of AUTH_LIMITS) {
    const v = auth[key];
    if (!(typeof v === 'number' && v > 0 && v <= max)) bad.push(`${label}的上限是 ${typeof v === 'number' ? v : '沒設定'}，要在 1～${max}`);
  }
  if (!(typeof auth.mailer_otp_exp === 'number' && auth.mailer_otp_exp > 0 && auth.mailer_otp_exp <= OTP.seconds)) bad.push('驗證碼的有效時間超過 10 分鐘，或查不到');
  if (!(typeof auth.mailer_otp_length === 'number' && auth.mailer_otp_length >= OTP.digits)) bad.push('驗證碼少於 6 位，或查不到');
  // 沒開的話，別人可以先用你的 Email 註冊；之後你用 Google 登入會併進對方設好密碼的帳號
  if (auth.mailer_autoconfirm !== false) bad.push('沒有要求先驗證 Email（Confirm email）');
  if (auth.external_anonymous_users_enabled !== false) bad.push('匿名登入沒有關閉');
  let site = null;
  try { site = new URL(auth.site_url).origin; } catch { /* 沒設定 */ }
  if (site !== new URL(config.url).origin) bad.push('網站網址（Site URL）不是這個環境的網址');
  if (environment === 'production' && !auth.smtp_host) bad.push('沒有設定自己的寄信服務，內建的寄信量太少');
  return bad;
}

/** 排程：Cloudflare 上有設定，而且資料庫真的有最近的執行紀錄（每小時一次的刪除排程會留一筆）。 */
export async function scheduleCheck(io, config, query, { first = false } = {}) {
  const { schedules } = await cloudflare(io, config, `${script()}/schedules`);
  const set = new Set((schedules ?? []).map((s) => s.cron));
  if (!workerCrons().every((c) => set.has(c))) return { ok: false, detail: 'Cloudflare 上沒有這個排程' };
  const [{ minutes }] = await query("select floor(extract(epoch from now() - max(created_at)) / 60)::int as minutes from public.deletion_log where kind = 'run'");
  if (first && !(minutes <= 75 && minutes !== null)) return { ok: true, detail: '已設定，還沒有最近的執行紀錄：過了下一個整點 25 分再跑一次 check:env 確認' };
  if (minutes === null) return { ok: false, detail: '從來沒有執行紀錄' };
  return minutes <= 75 ? { ok: true, detail: `最近一次在 ${minutes} 分鐘前` } : { ok: false, detail: `最近一次在 ${minutes} 分鐘前，應該每小時一次` };
}

export const SECURITY_HEADERS = {
  'content-security-policy': /frame-ancestors 'none'/, 'x-content-type-options': /^nosniff$/, 'referrer-policy': /^no-referrer$/,
  'permissions-policy': /camera=/, 'strict-transport-security': /max-age=[1-9]/,
};
export const missingHeaders = (headers) => Object.entries(SECURITY_HEADERS).filter(([k, re]) => !re.test(headers.get(k) ?? '')).map(([k]) => k);

/** 一個標籤的屬性：順序、大小寫、單引號、雙引號、沒有引號都認得 */
function attributes(tag) {
  const out = {};
  for (const m of tag.matchAll(/([a-z][a-z0-9:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)) out[m[1].toLowerCase()] ??= m[2] ?? m[3] ?? m[4];
  return out;
}
const blocksIndex = (rules) => /(^|[\s,:])(noindex|none)(?=$|[\s,])/i.test(rules ?? '');
/** 這一頁有沒有叫搜尋引擎不要收錄：看標頭，也看每一個 robots 標記。註解裡的不算。 */
export function hiddenFromSearch(headers, html) {
  if (blocksIndex(headers.get('x-robots-tag'))) return true;
  return [...html.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<meta\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi)].map((m) => attributes(m[0]))
    .some((a) => ['robots', 'googlebot', 'bingbot'].includes((a.name ?? '').toLowerCase()) && blocksIndex(a.content));
}

export async function siteCheck(io, config, environment) {
  const res = await io.fetch(`${config.url}/`, { cache: 'no-store', redirect: 'manual' });
  if (res.status !== 200) return [{ name: '網域打得開首頁', ok: false, detail: `回應 ${res.status}` }];
  const missing = missingHeaders(res.headers);
  const hidden = hiddenFromSearch(res.headers, await res.text());
  const want = environment !== 'production';
  return [
    { name: '網域打得開首頁', ok: true, detail: '' },
    { name: '安全標頭齊全', ok: missing.length === 0, detail: missing.length ? `少了 ${missing.join('、')}` : '' },
    { name: want ? '不讓搜尋引擎收錄' : '可以讓搜尋引擎收錄', ok: hidden === want,
      detail: hidden === want ? '' : want ? '測試環境的首頁沒有標 noindex' : '首頁還標著 noindex（法務頁還是草稿時會這樣），正式開放前要拿掉' },
  ];
}

/** 全部檢查。query 為 null 時（連不上資料庫）由呼叫的人補上沒過的項目。 */
export async function environmentChecks({ io, config, environment, database, files }) {
  const { label } = ENVIRONMENTS[environment];
  const values = [config.accountId, config.supabaseRef, config.hyperdriveId, config.dbHost];
  const one = (name, fn) => attempt(name, fn, values);
  const out = [
    await one('Worker 的密鑰都設了', async () => {
      const list = await cloudflare(io, config, `${script()}/secrets`);
      if (!Array.isArray(list)) return { ok: false, detail: '查不到（Cloudflare 的回答格式不對）' };
      const have = new Set(list.map((s) => s.name));
      const missing = REQUIRED_SECRETS.filter((s) => !have.has(s));
      return { ok: missing.length === 0, detail: missing.length ? `少了 ${missing.join('、')}` : '' };
    }),
    await one('Hyperdrive 連到對的資料庫、快取關閉、連線數正確', async () => {
      const problem = appHyperdriveProblem(await cloudflare(io, config, `/hyperdrive/configs/${config.hyperdriveId}`), config, label);
      return { ok: problem === null, detail: problem ?? '' };
    }),
    await one('登入的次數限制與設定', async () => {
      const bad = authProblems(await supabaseApi(io, config, '/config/auth'), config, environment);
      return { ok: bad.length === 0, detail: bad.join('；') };
    }),
    ...environment === 'production' ? [await one('workers.dev 的網址已關閉', async () => {
      const s = await cloudflare(io, config, `${script()}/subdomain`);
      // 兩個都要明確說是關的：少了欄位或是 null，就是查不到，不能當成關了
      if (typeof s?.enabled !== 'boolean' || typeof s.previews_enabled !== 'boolean') return { ok: false, detail: '查不到有沒有關閉（Cloudflare 的回答少了欄位）' };
      const off = !s.enabled && !s.previews_enabled;
      return { ok: off, detail: off ? '' : '還能從 workers.dev 進來，重新部署一次' };
    })] : [],
  ];
  const site = await one('網域打得開首頁', async () => ({ list: await siteCheck(io, config, environment) }));
  out.push(...site.list ?? [site]);
  // 線上的網站經 Hyperdrive 用應用程式角色查一次資料庫：密碼、連線、函式權限有一樣不對就答不出來
  out.push(await one('線上的網站查得到資料庫（應用程式角色真的連得上）', async () => {
    // 這個端點的回答會暫存 15 秒。等超過 15 秒再問：拿到的一定是檢查開始之後才查的，不是換密碼、換資料庫之前的舊答案
    await io.sleep(16_000);
    const { answered } = await databaseAnswer(io, config.url);
    return { ok: answered, detail: answered ? '' : '網站答不出來：檢查應用程式角色的密碼，和 Hyperdrive 存的是不是同一組' };
  }));
  const db = await one('連得上資料庫', async () => ({
    ok: true, detail: '',
    list: await database(async (query) => [
      await one('不是還沒確認的還原資料庫', async () => {
        const state = await restoreState(query);
        // 確認過、還沒接上網站的，設定檢查可以先跑
        try { if (state?.status !== 'confirmed') assertUsable(state); } catch (e) { return { ok: false, detail: e.message }; }
        return { ok: true, detail: '' };
      }),
      ...await databaseChecks(query),
      await appRoleLogin(query),
      await one('migration 都套用了', async () => {
        const { pending, problem } = planMigrations(files, await appliedMigrations(query));
        return { ok: !problem && !pending.length, detail: problem ?? (pending.length ? `還沒套用：${pending.map((f) => f.file).join('、')}` : '') };
      }),
      await one('排程有在跑', () => scheduleCheck(io, config, query)),
    ]),
  }));
  const { list = [], ...first } = db;
  return [...out, first, ...list];
}
