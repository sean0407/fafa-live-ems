import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { dbAdmin, loginAndCreateOrg } from './helpers';

const run = promisify(execFile);

async function guard(env: Record<string, string>) {
  try {
    const r = await run('node', ['scripts/deploy-guard.mjs'], { env: { ...process.env, ...env } });
    return { code: 0, out: r.stdout + r.stderr };
  } catch (e) {
    const err = e as { code: number; stdout: string; stderr: string };
    return { code: err.code, out: err.stdout + err.stderr };
  }
}

// AC-OPS-03：今天有活動時，部署指令拒絕執行，除非輸入確認字串。
test('今天有活動時部署指令會拒絕，輸入確認字串才放行', async ({ page }) => {
  await loginAndCreateOrg(page);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
  const name = `今天的活動 ${Date.now()}`;
  await page.getByLabel('活動名稱').fill(name);
  await page.getByLabel('活動日期').fill(today);
  await page.getByRole('button', { name: '建立活動' }).click();
  await expect(page.getByRole('heading', { name })).toBeVisible();

  const url = process.env.FAFA_E2E_BASE ?? 'http://127.0.0.1:8787';
  // 真的要辦的活動（已開通）才擋；檢查端點的答案會暫存 15 秒，等它更新
  await dbAdmin('update events set activated_at = now(), attendee_limit = 100 where name = $1', [name]);
  let blocked = { code: 0, out: '' };
  await expect.poll(async () => { blocked = await guard({ FAFA_DEPLOY_URL: url }); return blocked.code; }, { timeout: 30_000, intervals: [1000] }).toBe(1);
  expect(blocked.out).toContain('拒絕部署');

  const forced = await guard({ FAFA_DEPLOY_URL: url, FAFA_DEPLOY_CONFIRM: '我確認現在部署會中斷進行中的活動' });
  expect(forced.code).toBe(0);

  const wrong = await guard({ FAFA_DEPLOY_URL: url, FAFA_DEPLOY_CONFIRM: '確認' });
  expect(wrong.code).toBe(1);

  const unreachable = await guard({ FAFA_DEPLOY_URL: 'http://127.0.0.1:9' });
  expect(unreachable.code, '連不到目標環境時不部署').toBe(1);
});


test('目標環境回 404（還沒有檢查端點或網址錯）時拒絕部署，要明確標示第一次部署才放行', async () => {
  const server = createServer((_req, res) => { res.statusCode = 404; res.end('not found'); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  try {
    const blocked = await guard({ FAFA_DEPLOY_URL: `http://127.0.0.1:${port}` });
    expect(blocked.code).toBe(1);
    const first = await guard({ FAFA_DEPLOY_URL: `http://127.0.0.1:${port}`, FAFA_DEPLOY_FIRST: '1' });
    expect(first.code).toBe(0);
  } finally {
    server.close();
  }
});

test('公開的部署檢查端點不說明是哪一種情況，也會被暫存', async ({ request }) => {
  const res = await request.get('/api/ops/deploy-check');
  const body = (await res.json()) as { ok: boolean; reason: string | null };
  expect(['有活動進行中或即將開始', null]).toContain(body.reason);
  expect(res.headers()['cache-control']).toContain('max-age=');
});
