import { afterEach, expect, it, vi } from 'vitest';
import { app } from '../src/app.js';

afterEach(() => { vi.restoreAllMocks(); });

it('沒有處理到的錯誤：紀錄寫得出是哪一個功能（路由樣板），不寫實際網址', async () => {
  const seen = vi.spyOn(console, 'error').mockImplementation(() => {});
  const env = { HYPERDRIVE: { connectionString: 'postgresql://x:x@127.0.0.1:1/x' }, SUPABASE_URL: 'https://abc.supabase.co' };
  expect((await app.request('/api/look/9d4681db-1b5c-4311-85ba-e82fb3f2ed43', undefined, env)).status).toBe(500);
  expect(JSON.parse(String(seen.mock.calls[0]![0]))).toMatchObject({ at: 'error', source: 'api', path: '/api/look/:eventId' });
});
