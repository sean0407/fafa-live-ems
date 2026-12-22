import { readFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AlertDesk, sendWebhook } from '../src/alert-desk';
import {
  applyReport, COOLDOWN_MS, errorLevel, freshState, HOURLY_MAX, MAX_PER_HOUR, parseWebhook, planSend, RECOVER_MS, REMIND_IDLE_MS, REMIND_LIVE_MS,
  RETRY_MS, settleSend, SPIKE_MIN, TEST_LIMIT, TEST_WINDOW_MS, webhookBody, type AlertState, type Report, type Snapshot,
} from '../src/alert-rules';
import { checkAlerts, isDbDown, reportJobs } from '../src/alerts';
import { runScheduled } from '../src/scheduled';
import type { Env } from '../src/env';

// 系統通知：門檻、去重、上限、恢復、內容、網址清單。不需要資料庫；對外請求一律攔住。

const MIN = 60_000;
const T0 = Date.parse('2027-01-22T12:03:00Z'); // 台北 20:03
// 假的 webhook：路徑是拿來確認「哪裡都看不到網址」的記號
const MARK = 'not-a-real-hook';
const SLACK = `https://hooks.slack.com/services/${MARK}`;
const GCHAT = `https://chat.googleapis.com/v1/spaces/${MARK}/messages?key=k&token=t`;
const DISCORD = `https://discord.com/api/webhooks/1/${MARK}`;

const snap = (x: Partial<Snapshot> = {}): Snapshot => ({ live: [], liveTotal: 0, last5: 0, last10: 0, prev30: 0, hour: 0, events: [], ...x });
const LIVE = { live: ['abcd2345'], liveTotal: 1 };
const up = (s: Snapshot = snap()): Report => ({ outcomes: { db: 'ok', check: 'ok' }, snapshot: s });
const DOWN: Report = { outcomes: { db: 'failed' } };

const posts: { url: string; init: RequestInit }[] = [];
let respond: (init: RequestInit) => Promise<Response>;
const logs: string[] = [];
beforeEach(() => {
  posts.length = 0; logs.length = 0;
  respond = async () => new Response('ok');
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => { posts.push({ url, init }); return respond(init); });
  for (const m of ['log', 'error', 'warn'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')); });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const texts = () => posts.map((p) => (JSON.parse(p.init.body as string) as { text: string }).text);

/** 一個窗口，時間自己撥 */
function newDesk(webhook: string | undefined = SLACK, deployEnv: string | undefined = 'staging') {
  const box = { state: undefined as AlertState | undefined, now: T0 };
  const store = { get: async () => structuredClone(box.state), put: async (s: AlertState) => { box.state = structuredClone(s); } };
  const make = () => new AlertDesk(store, { webhook, deployEnv }, () => box.now);
  const desk = make();
  /** 每分鐘報一次，連續 n 分鐘 */
  const minutes = async (n: number, r: Report) => { for (let i = 0; i < n; i += 1) { await desk.report(r); box.now += MIN; } };
  return { box, desk, make, minutes };
}

describe('網址清單', () => {
  it('三種服務的 https webhook 才收', () => {
    expect(parseWebhook(SLACK)).toMatchObject({ state: 'ready', service: 'Slack' });
    expect(parseWebhook(` ${GCHAT}\n`)).toMatchObject({ state: 'ready', service: 'Google Chat', url: GCHAT });
    expect(parseWebhook(DISCORD)).toMatchObject({ state: 'ready', service: 'Discord' });
    for (const empty of [undefined, '', '  ']) expect(parseWebhook(empty)).toEqual({ state: 'none' });
  });

  it('http、別的主機、假冒的主機、帶帳密或連接埠、不是 webhook 的路徑都不收，也不把網址帶回來', () => {
    for (const bad of [
      SLACK.replace('https', 'http'), 'https://example.test/services/x', 'https://hooks.slack.com.example.test/services/x', 'https://hooks.slack.com@example.test/services/x',
      'https://user:pw@hooks.slack.com/services/x', 'https://hooks.slack.com:8443/services/x', 'https://hooks.slack.com/', 'https://hooks.slack.com./services/x',
      'https://discord.com/login', 'https://discord.com/api/webhooks/../../login', 'https://chat.googleapis.com/v1/spaces', 'https://127.0.0.1/services/x', '不是網址',
    ]) expect(parseWebhook(bad), bad).toEqual({ state: 'bad' });
  });

  it('Slack、Google Chat 用 text，Discord 用 content 而且不會標記任何人', () => {
    expect(webhookBody('Slack', 'x')).toEqual({ text: 'x' });
    expect(webhookBody('Google Chat', 'x')).toEqual({ text: 'x' });
    expect(webhookBody('Discord', 'x')).toEqual({ content: 'x', allowed_mentions: { parse: [] } });
  });
});

describe('送出', () => {
  const hook = { service: 'Slack' as const, url: SLACK };
  it('不跟隨轉址；各種回應變成固定的結果', async () => {
    const answer = (status: number) => { respond = async () => new Response(null, { status, headers: status === 302 ? { location: 'https://example.test/' } : {} }); return sendWebhook(hook, 'x'); };
    expect(await answer(200)).toBe('ok');
    expect(await answer(204)).toBe('ok');
    expect(await answer(302)).toBe('redirect');
    expect(await answer(404)).toBe('refused');
    expect(await answer(500)).toBe('server');
    expect(posts).toHaveLength(5);
    expect(posts.every((p) => p.init.redirect === 'manual' && p.init.method === 'POST')).toBe(true);
    respond = async () => { throw new TypeError(`fetch failed ${SLACK}`); };
    expect(await sendWebhook(hook, 'x')).toBe('network');
    respond = (init) => new Promise((_, reject) => { init.signal!.addEventListener('abort', () => reject(init.signal!.reason)); });
    expect(await sendWebhook(hook, 'x', 20)).toBe('timeout');
  });
});

describe('錯誤變多的門檻', () => {
  it('有活動進行中：五分鐘到門檻而且比平常多才算；沒有活動看一小時的總數', () => {
    const burst = { last5: SPIKE_MIN, last10: SPIKE_MIN, hour: SPIKE_MIN };
    expect(errorLevel(snap({ ...LIVE, ...burst }))).toBe('raise');
    expect(errorLevel(snap(burst))).toBe('hold');
    expect(errorLevel(snap({ ...LIVE, ...burst, last5: SPIKE_MIN - 1 }))).toBe('hold');
    // 前半小時本來就差不多這麼多：不算突然變多
    expect(errorLevel(snap({ ...LIVE, last5: 6, last10: 9, prev30: 13, hour: 20 }))).toBe('hold');
    expect(errorLevel(snap({ last5: 3, last10: 4, hour: HOURLY_MAX }))).toBe('raise');
    // 一小時的總數還高，但已經平靜下來
    expect(errorLevel(snap({ last10: 2, hour: HOURLY_MAX * 2 }))).toBe('clear');
    expect(errorLevel(null)).toBe('hold');
  });
});

describe('什麼時候送', () => {
  it('資料庫連不上：第一次就送，寫從幾點開始、斷線前進行中的活動；不重複送；恢復穩定後送一則', async () => {
    const { desk, box, minutes } = newDesk();
    await desk.report(up(snap(LIVE)));
    expect(posts).toHaveLength(0);
    await minutes(10, DOWN);
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toMatch(/^【測試環境】發發互動系統通知\n\n出狀況：資料庫連不上\n開始：01\/22 20:03\n影響：全部活動。進行中的活動代碼：abcd2345（連不上之前的資料）。\n接下來：.*\/app\/platform/);
    await minutes(RECOVER_MS / MIN, up(snap(LIVE)));
    expect(posts).toHaveLength(1);
    await desk.report(up(snap(LIVE)));
    expect(texts()[1]).toContain('已恢復：資料庫連不上\n時間：01/22 20:03 到 01/22 20:13（10 分鐘）');
    box.now += MIN;
    await minutes(30, up(snap(LIVE)));
    expect(posts).toHaveLength(2);
  });

  it('時好時壞：沒有穩定五分鐘就當作同一次，不會一直來回通知', async () => {
    const { minutes } = newDesk();
    for (let i = 0; i < 5; i += 1) { await minutes(1, DOWN); await minutes(3, up(snap(LIVE))); }
    expect(posts).toHaveLength(1);
  });

  it('說過已恢復又壞掉：隔夠久才再送，一直壞著就一定會送', async () => {
    const st = freshState();
    const step = (r: Report, now: number) => {
      applyReport(st, r, now);
      const plan = planSend(st, now);
      if (plan) settleSend(st, plan, 'ok', now);
      return plan?.items.map((i) => i.kind) ?? [];
    };
    expect(step(DOWN, T0)).toEqual(['new']);
    step(up(), T0 + MIN);
    expect(step(up(), T0 + MIN + RECOVER_MS)).toEqual(['recovered']);
    expect(step(DOWN, T0 + COOLDOWN_MS - MIN)).toEqual([]);
    expect(step(DOWN, T0 + COOLDOWN_MS)).toEqual(['new']);
  });

  it('一直沒好：有活動時每 30 分鐘提醒，平常每 6 小時', async () => {
    const live = newDesk();
    await live.desk.report(up(snap(LIVE)));
    await live.minutes(REMIND_LIVE_MS / MIN + 1, DOWN);
    expect(texts()).toHaveLength(2);
    expect(texts()[1]).toContain('還沒好：資料庫連不上（已經 30 分鐘）');
    posts.length = 0;
    const idle = newDesk();
    await idle.desk.report(up());
    await idle.minutes(REMIND_IDLE_MS / MIN, DOWN);
    expect(posts).toHaveLength(1);
    await idle.minutes(1, DOWN);
    expect(texts()[1]).toContain('（已經 6 小時）');
  });

  it('排程失敗：平常要連續幾次，有活動進行中一次就送；之後成功才算恢復', async () => {
    const idle = newDesk();
    await idle.desk.report(up());
    await idle.minutes(2, { outcomes: { expire: 'failed' } });
    expect(posts).toHaveLength(0);
    await idle.minutes(1, { outcomes: { expire: 'failed' } });
    expect(texts()[0]).toContain('出狀況：每分鐘的排程失敗');
    posts.length = 0;
    const live = newDesk();
    await live.desk.report(up(snap(LIVE)));
    await live.desk.report({ outcomes: { retention: 'failed', wipe: 'failed' } });
    // 同一次的兩件事合成一則
    expect(posts).toHaveLength(1);
    expect(texts()[0]).toMatch(/暫存資料沒有清乾淨[\s\S]*到期的資料沒有刪除完/);
    // 活動結束了，但刪除還沒成功過：不能說已恢復
    await live.minutes(50, up());
    expect(posts).toHaveLength(1);
    await live.desk.report({ outcomes: { retention: 'ok', wipe: 'ok' } });
    await live.minutes(7, up());
    expect(texts()[1]).toMatch(/已恢復：.*清乾淨[\s\S]*已恢復：.*刪除完/);
  });

  it('資料庫連不上時，因此沒做成的排程與看不準的錯誤數都不另外通知，也不說已恢復', async () => {
    const { desk, minutes } = newDesk();
    await desk.report(up(snap({ ...LIVE, last5: 9, last10: 9, hour: 9, events: [{ code: 'abcd2345', n: 7 }] })));
    expect(texts()[0]).toMatch(/系統錯誤變多[\s\S]*最近 5 分鐘 9 次、最近 1 小時 9 次。出錯的活動代碼：abcd2345（7 次）/);
    for (let i = 0; i < 20; i += 1) { await minutes(1, DOWN); await desk.report({ outcomes: { expire: 'unknown' } }); }
    expect(posts).toHaveLength(2);
    expect(texts()[1]).toContain('資料庫連不上');
    expect(texts()[1]).not.toContain('排程');
  });

  it('每小時有上限：最後一則會說明，之後不送；過了一小時沒好的會補送', () => {
    const st = freshState();
    st.sends = Array.from({ length: MAX_PER_HOUR - 1 }, () => T0 - 10 * MIN);
    applyReport(st, DOWN, T0);
    const last = planSend(st, T0)!;
    expect(last.text).toContain('到上限了');
    settleSend(st, last, 'server', T0);
    for (let m = 1; m < 50; m += 1) { applyReport(st, DOWN, T0 + m * MIN); expect(planSend(st, T0 + m * MIN)).toBeNull(); }
    applyReport(st, DOWN, T0 + 51 * MIN);
    expect(planSend(st, T0 + 51 * MIN)!.items).toEqual([{ key: 'db', kind: 'new' }]);
  });

  it('送失敗：隔幾分鐘再試，不是每分鐘；送成功後照常去重', async () => {
    const { minutes } = newDesk();
    respond = async () => new Response(null, { status: 500 });
    await minutes(RETRY_MS / MIN, DOWN);
    expect(posts).toHaveLength(1);
    respond = async () => new Response('ok');
    await minutes(20, DOWN);
    expect(posts).toHaveLength(2);
  });

  it('同時來的報告、換一個執行個體都不會重複送', async () => {
    const { desk, make } = newDesk();
    await Promise.all(Array.from({ length: 5 }, () => desk.report(DOWN)));
    await make().report(DOWN);
    expect(posts).toHaveLength(1);
  });

  it('中間停用過很久：舊的狀況不算數，不會冒出一則很久以前的已恢復', async () => {
    const { desk, box, minutes } = newDesk();
    await desk.report(DOWN);
    box.now += 5 * 60 * MIN;
    await minutes(10, up());
    expect(posts).toHaveLength(1);
  });
});

describe('內容', () => {
  it('標明環境；正式環境不標', async () => {
    for (const [deployEnv, start] of [['staging', '【測試環境】發發互動'], ['production', '發發互動'], [undefined, '【沒有標明環境】發發互動']] as const) {
      const box: { s?: AlertState } = {};
      await new AlertDesk({ get: async () => box.s, put: async (s) => { box.s = s; } }, { webhook: SLACK, deployEnv }).report(DOWN);
      expect(texts().at(-1)!.startsWith(start)).toBe(true);
    }
  });

  it('不像活動代碼的內容（姓名、Email、網址）不會進到通知；多場只列幾場；長度在 Discord 的限制內', async () => {
    const st = freshState();
    const codes = Array.from({ length: 20 }, (_, i) => `code${i}`);
    applyReport(st, {
      outcomes: { db: 'ok', expire: 'failed', retention: 'failed', wipe: 'failed' },
      snapshot: snap({ live: ['王小明的尾牙', 'a@example.test', ...codes], liveTotal: 22, last5: 99, last10: 99, hour: 99, events: [{ code: '<b>陳怡君</b>', n: 9 }, ...codes.map((code) => ({ code, n: 1 }))] }),
    }, T0);
    const { text, items } = planSend(st, T0, 'staging')!;
    expect(items).toHaveLength(4);
    expect(text).not.toMatch(/王小明|陳怡君|@|example|https?:|undefined|null|NaN/);
    expect(text).toContain('等 20 場');
    expect(text.length).toBeLessThan(2000);
  });

  it('網址不會出現在通知內容、日誌、存下來的狀態與回傳的結果', async () => {
    const { desk, box, minutes } = newDesk(GCHAT);
    respond = async () => { throw new TypeError(`request to ${GCHAT} failed`); };
    await minutes(5, DOWN);
    const tested = await desk.test();
    respond = async () => new Response(`echo ${GCHAT}`, { status: 400 });
    await minutes(5, DOWN);
    expect(posts.length).toBeGreaterThan(2);
    const seen = [...posts.map((p) => String(p.init.body)), ...logs, JSON.stringify(box.state), JSON.stringify(tested), JSON.stringify(await desk.status())].join('\n');
    expect(seen).not.toMatch(new RegExp(`${MARK}|googleapis|token=`));
    expect(logs.join()).toContain('alert_send_failed');
  });
});

describe('送一則測試', () => {
  it('次數有限制，過一陣子又可以送；記得結果；沒設定就不送', async () => {
    const { desk, box } = newDesk();
    for (let i = 0; i < TEST_LIMIT; i += 1) expect(await desk.test()).toEqual({ sent: true, result: 'ok' });
    expect(await desk.test()).toEqual({ sent: false, why: 'limited' });
    expect(texts()[0]).toContain('這是一則測試');
    expect(await desk.status()).toEqual({ last: { at: T0, kind: 'test', result: 'ok' }, checkedAt: null });
    box.now += TEST_WINDOW_MS;
    expect((await desk.test()).sent).toBe(true);
    // 測試用完次數不影響真的通知
    await desk.report(DOWN);
    expect(texts().at(-1)).toContain('資料庫連不上');
    posts.length = 0;
    for (const webhook of [undefined, 'https://example.test/x']) {
      const d = new AlertDesk({ get: async () => undefined, put: async () => undefined }, { webhook, deployEnv: 'staging' });
      expect(await d.test()).toEqual({ sent: false, why: 'off' });
      await d.report(DOWN);
    }
    expect(posts).toHaveLength(0);
  });
});

describe('排程這一側（資料庫真的連不上）', () => {
  /** 沒有人在聽的連接埠：連線馬上被拒 */
  const brokenEnv = (over: Partial<Env> = {}) => {
    const { desk, box } = newDesk();
    const env = {
      HYPERDRIVE: { connectionString: 'postgresql://nobody@127.0.0.1:1/none' },
      ALERT_BOX: { idFromName: (n: string) => n, get: () => desk },
      ALERT_WEBHOOK_URL: SLACK, ...over,
    } as unknown as Env;
    return { env, box };
  };

  it('資料庫連不上照樣送出通知；排程本身的失敗不另外通知', async () => {
    const { env, box } = brokenEnv();
    await expect(runScheduled(env, Date.parse('2027-01-01T00:05:00Z'))).resolves.toEqual({ expired: 0, retention: null });
    expect(posts).toHaveLength(0);
    await checkAlerts(env, { retryMs: 1 });
    expect(posts).toHaveLength(1);
    expect(texts()[0]).toContain('資料庫連不上');
    expect(texts()[0]).toContain('查不到有沒有進行中的活動');
    // 第 23 分的資料刪除：照樣往外丟錯，也照樣報告
    box.now += MIN;
    await expect(runScheduled(env, Date.parse('2027-01-01T00:23:00Z'))).rejects.toThrow();
    expect(posts).toHaveLength(1);
  });

  it('連線接上了卻一直沒有回應，也算連不上', async () => {
    const server = createServer(() => undefined);
    await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
    try {
      const { port } = server.address() as AddressInfo;
      const { env } = brokenEnv({ HYPERDRIVE: { connectionString: `postgresql://nobody@127.0.0.1:${port}/none` } as Hyperdrive });
      await checkAlerts(env, { waitMs: 50, retryMs: 1 });
      expect(texts()[0]).toContain('資料庫連不上');
    } finally { server.close(); }
  });

  it('webhook 逾時或回 500、AlertBox 壞掉都不影響排程', async () => {
    respond = async () => new Response(null, { status: 500 });
    await expect(checkAlerts(brokenEnv().env, { retryMs: 1 })).resolves.toBeUndefined();
    respond = async () => { throw new DOMException('timeout', 'TimeoutError'); };
    await expect(checkAlerts(brokenEnv().env, { retryMs: 1 })).resolves.toBeUndefined();
    const { env } = brokenEnv({ ALERT_BOX: { idFromName: () => { throw new Error('down'); } } as unknown as Env['ALERT_BOX'] });
    await expect(checkAlerts(env, { retryMs: 1 })).resolves.toBeUndefined();
    await expect(runScheduled(env, Date.parse('2027-01-01T00:05:00Z'))).resolves.toMatchObject({ expired: 0 });
  });

  it('沒設定或網址不對：什麼都不做，連資料庫與 AlertBox 都不碰', async () => {
    const touched = vi.fn();
    const trap = new Proxy({}, { get: () => { touched(); throw new Error('不該碰'); } });
    for (const ALERT_WEBHOOK_URL of [undefined, '', 'https://example.test/hook']) {
      const env = { HYPERDRIVE: trap, ALERT_BOX: trap, ALERT_WEBHOOK_URL } as unknown as Env;
      await checkAlerts(env, { retryMs: 1 });
      await reportJobs(env, { expire: 'failed' });
    }
    expect(touched).not.toHaveBeenCalled();
    expect(posts).toHaveLength(0);
  });

  it('分得出「連不上」和「資料庫有回答，只是這一句失敗」', () => {
    const e = (code?: string) => Object.assign(new Error('x'), code ? { code } : {});
    for (const down of [e(), e('ECONNREFUSED'), e('EPIPE'), e('08006'), e('28P01'), e('53300'), e('57P01'), e('58000'), e('XX000')]) expect(isDbDown(down)).toBe(true);
    for (const answered of [e('57014'), e('42883'), e('23505'), e('P0001')]) expect(isDbDown(answered)).toBe(false);
  });
});

describe('部署設定', () => {
  it('traces 關著（它會記下對外請求的完整網址）；測試環境的部署會標明環境', () => {
    const wrangler = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
    expect(wrangler).toMatch(/"traces": \{ "enabled": false \}/);
    expect(readFileSync(new URL('../../../scripts/deploy-staging.mjs', import.meta.url), 'utf8')).toContain('DEPLOY_ENV:staging');
  });
});
