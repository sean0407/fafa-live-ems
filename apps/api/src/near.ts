import type { HonoRequest } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { Env } from './env.js';

// 同一套程式部署成兩份（scripts/ops/deploy.mjs 的 nearConfigs）：
//   前台：網址指到的這一份，在離使用者最近的主機。網頁、圖片、即時連線由它處理。
//   靠近資料庫的那一份：在資料庫（東京）旁邊，沒有對外的網址，只收前台轉過來的 API。
// 一個 API 要和資料庫來回好幾趟，跨海的話每一趟多等 0.1 秒以上；轉過去就只跨一次。
// 那一份沒部署、不是同一次部署的、沒有回應時，前台自己處理：結果一樣，只是比較慢。退版、換版的那幾秒都靠這個。
// 用配對碼而不是 commit 來認：還原資料庫後重新部署時，程式沒變、連的資料庫變了，也不能混用。

const PAIR = 'x-fafa-pair';
const OTHER = 'x-fafa-other-pair';
const SOURCE = 'x-fafa-source';
const IP = 'cf-connecting-ip';
/** 回應帶這個標頭，代表是靠近資料庫的那一份處理的（部署後讀回用） */
export const NEAR = 'x-fafa-near';
/** 要留一份內容才能在對不上時自己處理；太大的（圖片）不轉 */
const MAX_BODY = 1_000_000;
/** 那一份沒有回應之後，多久內都自己處理 */
const REST_MS = 30_000;
let restUntil = 0;

interface Ctx { env: Env; req: HonoRequest }

/** 只有前台能做的：健康檢查與部署檢查（要由網址指到的這一份回答）、公開設定、系統通知（網址只存在前台） */
const stays = (path: string) => ['/api/health', '/api/config', '/api/ops/deploy-check'].includes(path) || path.startsWith('/api/platform/alerts');
/** 讀的同時會留下操作紀錄的：重做會記兩筆 */
const records = (path: string) => path.endsWith('/export') || path.startsWith('/api/platform/');

/** 沒說多大的內容：邊讀邊算，超過上限就不收（畫面送出的一定會說多大） */
async function readUpTo(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel().catch(() => undefined);
      throw new HTTPException(413, { res: Response.json({ error: '送出的資料太大了。', code: 'too_large' }, { status: 413 }) });
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}

/** 前台：轉給靠近資料庫的那一份。回 null 就是這一份自己處理。 */
export async function askNear(c: Ctx): Promise<Response | null> {
  const { API: api, DEPLOY_PAIR: pair } = c.env;
  const raw = c.req.raw;
  const path = c.req.path;
  if (!api || !pair || Date.now() < restUntil || stays(path)) return null;
  let body: Uint8Array | undefined;
  if (raw.body) {
    if (Number(raw.headers.get('content-length') ?? 0) > MAX_BODY) return null;
    body = await readUpTo(raw.body);
    c.req.raw = new Request(raw.url, { method: raw.method, headers: raw.headers, body });
  }
  const headers = new Headers(raw.headers);
  headers.set(PAIR, pair);
  // 次數限制看來源位址。Cloudflare 自己的標頭轉手後會不會留著沒有保證，另外帶一份
  headers.set(SOURCE, raw.headers.get(IP) ?? '');
  let res: Response;
  try {
    res = await api.fetch(new Request(raw.url, { method: raw.method, headers, body, redirect: 'manual' }));
  } catch (e) {
    // 只記在這一個執行個體裡；從失敗的這一刻開始算
    restUntil = Date.now() + REST_MS;
    // 只是讀的話自己再做一次；會改資料的不知道做到哪裡，不能重做，照一般的錯誤回
    if ((raw.method === 'GET' || raw.method === 'HEAD') && !records(path)) return null;
    throw e;
  }
  return res.headers.has(OTHER) ? null : res;
}

/** 靠近資料庫的那一份：不是同一次部署的前台轉來的就不做，請它自己處理。是的話把來源位址放回原本的標頭。 */
export function fromFront(c: Ctx): Response | null {
  if (!c.env.NEAR_DB) return null;
  const headers = new Headers(c.req.raw.headers);
  if (!c.env.DEPLOY_PAIR || headers.get(PAIR) !== c.env.DEPLOY_PAIR) return new Response(null, { status: 421, headers: { [OTHER]: '1' } });
  const source = headers.get(SOURCE);
  if (source) headers.set(IP, source);
  else headers.delete(IP);
  c.req.raw = new Request(c.req.raw, { headers });
  return null;
}

/** 測試用 */
export const forgetRest = () => { restUntil = 0; };
