import { afterEach, describe, expect, it } from 'vitest';
import { app } from '../src/app.js';
import type { Env } from '../src/env.js';
import { forgetRest } from '../src/near.js';

// 前台把要查資料庫的請求轉給靠近資料庫的那一份（near.ts）。兩份是同一套程式，這裡用同一個 app、不同的環境代表。

const CODE = '1-AAAAAAAAAAAA';
type Options = { pair?: string; nearPair?: string; down?: boolean };
function two({ pair = 'a1', nearPair = 'a1', down = false }: Options = {}) {
  const limits: string[] = [];
  const got: Request[] = [];
  const base = (where: string) => ({
    SUPABASE_URL: 'https://abc.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'k', ROOM_SECRET: 'x'.repeat(32),
    HYPERDRIVE: { connectionString: 'postgresql://x:x@127.0.0.1:1/x' },
    SESSION_LIMITER: { limit: async ({ key }: { key: string }) => { limits.push(`${where} ${key}`); return { success: false }; } },
  });
  const near = { ...base('near'), NEAR_DB: '1', BUILD_COMMIT: 'c', DEPLOY_PAIR: nearPair } as unknown as Env;
  // 靠近資料庫的那一份沒有靜態檔（ASSETS），和線上一樣
  const front = { ...base('front'), ASSETS: { fetch: async () => new Response('page') }, BUILD_COMMIT: 'c', DEPLOY_PAIR: pair, API: { fetch: async (r: Request) => { got.push(r); if (down) throw new Error('down'); return app.fetch(r, near); } } } as unknown as Env;
  const ask = (path: string, init?: RequestInit) => app.request(`https://live.example.test${path}`, init, front);
  // 有合格的個人碼才會走到次數限制：看得出內容有沒有完整送到、是哪一份處理的
  const session = (more: Record<string, string> = {}) => ask('/api/a/abcdefgh/session', { method: 'POST', body: JSON.stringify({ code: CODE }), headers: { 'content-type': 'application/json', 'content-length': '60', 'cf-connecting-ip': '1.2.3.4', ...more } });
  return { ask, session, near, limits, got };
}
afterEach(forgetRest);

describe('兩份程式', () => {
  it('要查資料庫的轉過去：網址、內容、來源位址都原樣，回應帶安全標頭', async () => {
    const t = two();
    const r = await t.session({ 'x-fafa-pair': 'fake' });
    expect(r.headers.get('x-fafa-near')).toBe('1');
    expect(r.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(r.headers.get('strict-transport-security')).toBeTruthy();
    expect([t.got[0]!.url, t.got[0]!.headers.get('cf-connecting-ip'), t.got[0]!.headers.get('x-fafa-pair')]).toEqual(['https://live.example.test/api/a/abcdefgh/session', '1.2.3.4', 'a1']);
    expect(t.limits).toEqual(['near 1.2.3.4']);
  });
  it('不是同一次部署的（換版的那幾秒、只退了前台、還原資料庫後程式沒變）：前台自己處理，內容沒有少', async () => {
    const t = two({ nearPair: 'b2' });
    const r = await t.session();
    expect([r.status, r.headers.get('x-fafa-near'), r.headers.get('x-fafa-other-pair')]).toEqual([429, null, null]);
    expect(t.limits).toEqual(['front 1.2.3.4']);
  });
  it('那一份沒有回應：只是讀的自己再做一次；會改資料的不重做，之後 30 秒都自己處理', async () => {
    const t = two({ down: true });
    expect((await t.ask('/api/nothing')).status).toBe(401);
    expect(t.got).toHaveLength(1);
    forgetRest();
    expect((await t.session()).status).toBe(500);
    expect(t.limits).toEqual([]);
    expect((await t.session()).status).toBe(429);
    expect(t.limits).toEqual(['front 1.2.3.4']);
    expect(t.got).toHaveLength(2);
  });
  it('不轉的：健康檢查、部署檢查、公開設定、系統通知、太大的內容；沒有綁那一份時全部自己來', async () => {
    const t = two();
    for (const p of ['/api/health', '/api/config', '/api/platform/alerts', '/api/platform/alerts/test', '/api/ops/deploy-check']) await t.ask(p);
    await t.session({ 'content-length': '1000001' });
    await t.ask('/app/');
    expect(t.got).toEqual([]);
    expect((await app.request('/api/nothing', undefined, { ...t.near, NEAR_DB: undefined })).status).toBe(401);
  });
  it('來源位址另外帶一份：Cloudflare 的標頭轉手後不見也認得出來；外面自己帶的不算', async () => {
    const t = two();
    await t.session({ 'x-fafa-source': '9.9.9.9' });
    const sent = t.got[0]!;
    const headers = new Headers(sent.headers); headers.delete('cf-connecting-ip');
    await app.fetch(new Request(sent.url, { method: 'POST', headers, body: JSON.stringify({ code: CODE }) }), t.near);
    expect(t.limits).toEqual(['near 1.2.3.4', 'near 1.2.3.4']);
  });
  it('沒說多大的內容照樣轉，次數限制不會因此分成兩處算；真的太大就不收', async () => {
    const t = two();
    const send = (body: string) => t.ask('/api/a/abcdefgh/session', { method: 'POST', body, headers: { 'cf-connecting-ip': '1.2.3.4', upgrade: 'websocket' } });
    expect((await send(JSON.stringify({ code: CODE }))).headers.get('x-fafa-near')).toBe('1');
    const big = await send('x'.repeat(1_000_001));
    expect([big.status, ((await big.json()) as { code: string }).code]).toEqual([413, 'too_large']);
    expect(t.limits).toEqual(['near 1.2.3.4']);
  });
  it('讀的同時會留操作紀錄的（匯出、平台後台）不重做', async () => {
    for (const p of ['/api/events/x/winners/export', '/api/audit/export', '/api/platform/events/x/support']) {
      const t = two({ down: true });
      expect((await t.ask(p)).status, p).toBe(500);
      forgetRest();
    }
  });
  it('靠近資料庫的那一份：不是同一次部署的前台轉來的一律不做', async () => {
    const t = two();
    for (const headers of [{}, { 'x-fafa-pair': 'b2' }]) {
      const r = await app.request('/api/health', { headers }, t.near);
      expect([r.status, r.headers.get('x-fafa-other-pair')]).toEqual([421, '1']);
    }
  });
});
