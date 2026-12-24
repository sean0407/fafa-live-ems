import type { HonoRequest } from 'hono';
import type { Env } from './env.js';

// 同一套程式部署成兩份（scripts/ops/deploy.mjs 的 nearConfigs）：
//   前台：網址指到的這一份，在離使用者最近的主機。網頁、圖片、即時連線由它處理。
//   靠近資料庫的那一份：在資料庫（東京）旁邊，沒有對外的網址，只收前台轉過來的 API。
// 一個 API 要和資料庫來回好幾趟，跨海的話每一趟多等 0.1 秒以上；轉過去就只跨一次。
// 那一份沒部署、不是同一次部署的、沒有回應時，前台自己處理：結果一樣，只是比較慢。退版、換版的那幾秒都靠這個。
// 用配對碼而不是 commit 來認：還原資料庫後重新部署時，程式沒變、連的資料庫變了，也不能混用。

const PAIR = 'x-fafa-pair';
const OTHER = 'x-fafa-other-pair';
/** 回應帶這個標頭，代表是靠近資料庫的那一份處理的（部署後讀回用） */
export const NEAR = 'x-fafa-near';
/** 要留一份內容才能在對不上時自己處理；太大的（圖片）不轉 */
const MAX_BODY = 1_000_000;
/** 那一份沒有回應之後，多久內都自己處理 */
const REST_MS = 30_000;
let restUntil = 0;

interface Ctx { env: Env; req: HonoRequest }

/** 不用查資料庫，或只有前台有設定的（系統通知的網址只存在前台） */
const stays = (path: string) => path === '/api/health' || path === '/api/config' || path.startsWith('/api/platform/alerts');

/** 前台：轉給靠近資料庫的那一份。回 null 就是這一份自己處理。 */
export async function askNear(c: Ctx, now = Date.now()): Promise<Response | null> {
  const { API: api, DEPLOY_PAIR: pair } = c.env;
  const raw = c.req.raw;
  if (!api || !pair || now < restUntil || raw.headers.has('upgrade') || stays(c.req.path)) return null;
  let body: ArrayBuffer | undefined;
  if (raw.body) {
    const size = Number(raw.headers.get('content-length') ?? Number.NaN);
    if (!(size <= MAX_BODY)) return null;
    body = await raw.arrayBuffer();
    c.req.raw = new Request(raw.url, { method: raw.method, headers: raw.headers, body });
  }
  const headers = new Headers(raw.headers);
  headers.set(PAIR, pair);
  let res: Response;
  try {
    res = await api.fetch(new Request(raw.url, { method: raw.method, headers, body, redirect: 'manual' }));
  } catch (e) {
    restUntil = now + REST_MS;
    // 只是讀的話自己再做一次；會改資料的不知道做到哪裡，不能重做，照一般的錯誤回
    if (raw.method === 'GET' || raw.method === 'HEAD') return null;
    throw e;
  }
  return res.headers.has(OTHER) ? null : res;
}

/** 靠近資料庫的那一份：不是同一次部署的前台轉來的就不做，請它自己處理。 */
export function refuseOther(c: Ctx): Response | null {
  if (!c.env.NEAR_DB || (c.env.DEPLOY_PAIR && c.req.header(PAIR) === c.env.DEPLOY_PAIR)) return null;
  return new Response(null, { status: 421, headers: { [OTHER]: '1' } });
}

/** 測試用 */
export const forgetRest = () => { restUntil = 0; };
