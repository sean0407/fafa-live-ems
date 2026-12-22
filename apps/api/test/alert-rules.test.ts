import { readFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AlertDesk, sendWebhook, TEST_WAIT_MS } from '../src/alert-desk';
import {
  applyReport, COOLDOWN_MS, errorLevel, freshState, HOURLY_MAX, KEEP_MS, MAX_PER_HOUR, parseWebhook, planSend, RECOVER_MS, REMIND_IDLE_MS, REMIND_LIVE_MS,
  RETRY_MS, settleSend, SPIKE_MIN, STREAK_LIVE, TEST_LIMIT, TEST_WINDOW_MS, webhookBody, type AlertState, type JobKey, type Report, type Snapshot,
} from '../src/alert-rules';
import { checkAlerts, jobDone, reportJobs, sendTest } from '../src/alerts';
import { queryWithin } from '../src/db';
import { recordError, resetErrorThrottle } from '../src/errors';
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
/** 一份回報：給時間才產生，觀測時間就是那一刻 */
type Say = (at: number) => Report;
const up = (s: Snapshot = snap()): Say => (at) => ({ from: 'watch', outcomes: { db: { result: 'ok', at }, check: { result: 'ok', at } }, snapshot: s });
const DOWN: Say = (at) => ({ from: 'watch', outcomes: { db: { result: 'failed', at } } });
const CHECK_FAILED: Say = (at) => ({ from: 'watch', outcomes: { db: { result: 'ok', at }, check: { result: 'failed', at } } });
const jobs = (o: Partial<Record<JobKey, 'ok' | 'failed'>>): Say => (at) =>
  ({ from: 'jobs', outcomes: Object.fromEntries(Object.entries(o).map(([k, result]) => [k, { result, at }])) });
const EXPIRE_FAILED = jobs({ expire: 'failed', db: 'ok' });

const posts: { url: string; init: RequestInit }[] = [];
let respond: (init: RequestInit) => Promise<Response>;
const logs: string[] = [];
/** 假的 fetch 收到清單以外的網址：記下來，每個測試結束時確認沒有 */
const strangers: string[] = [];
beforeEach(() => {
  posts.length = 0; logs.length = 0; strangers.length = 0;
  respond = async () => new Response('ok');
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (![SLACK, GCHAT, DISCORD].includes(url)) { strangers.push(url); throw new Error('測試裡不能連到外面'); }
    posts.push({ url, init });
    return respond(init);
  });
  for (const m of ['log', 'error', 'warn'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')); });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); expect(strangers).toEqual([]); });
const texts = () => posts.map((p) => (JSON.parse(p.init.body as string) as { text: string }).text);

/** 一個窗口，時間自己撥 */
function newDesk(webhook: string | undefined = SLACK, deployEnv: string | undefined = 'staging') {
  const box = { state: undefined as AlertState | undefined, now: T0 };
  const store = { get: async () => structuredClone(box.state), put: async (s: AlertState) => { box.state = structuredClone(s); } };
  const make = () => new AlertDesk(store, { webhook, deployEnv }, () => box.now);
  const desk = make();
  const say = (r: Say) => desk.report(r(box.now));
  /** 連續 n 分鐘，每分鐘報這幾份 */
  const minutes = async (n: number, ...rs: Say[]) => { for (let i = 0; i < n; i += 1) { for (const r of rs) await say(r); box.now += MIN; } };
  return { box, desk, make, say, minutes };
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
    const { say, box, minutes } = newDesk();
    await say(up(snap(LIVE)));
    box.now += MIN;
    expect(posts).toHaveLength(0);
    await minutes(10, DOWN);
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toMatch(/^【測試環境】發發互動系統通知\n\n出狀況：資料庫連不上\n開始：01\/22 20:04\n影響：全部活動。進行中的活動代碼：abcd2345（連不上之前的資料）。\n接下來：.*\/app\/platform/);
    await minutes(RECOVER_MS / MIN, up(snap(LIVE)));
    expect(posts).toHaveLength(1);
    await minutes(1, up(snap(LIVE)));
    expect(texts()[1]).toContain('已恢復：資料庫連不上\n時間：01/22 20:04 到 01/22 20:14（10 分鐘）');
    await minutes(30, up(snap(LIVE)));
    expect(posts).toHaveLength(2);
  });

  it('時好時壞：沒有穩定五分鐘就當作同一次，不會一直來回通知', async () => {
    const { minutes } = newDesk();
    for (let i = 0; i < 5; i += 1) { await minutes(1, DOWN); await minutes(3, up(snap(LIVE))); }
    expect(posts).toHaveLength(1);
  });

  it('說過已恢復又壞掉：隔夠久才再送，一直壞著就一定會送', () => {
    const st = freshState();
    const step = (r: Say, now: number) => {
      applyReport(st, r(now), now);
      const plan = planSend(st, now);
      if (plan) settleSend(st, plan, 'ok', now);
      return plan?.items.map((i) => i.kind) ?? [];
    };
    expect(step(DOWN, T0)).toEqual(['new']);
    for (let m = 1; m <= 5; m += 1) expect(step(up(), T0 + m * MIN)).toEqual([]);
    expect(step(up(), T0 + 6 * MIN)).toEqual(['recovered']);
    expect(step(DOWN, T0 + COOLDOWN_MS - MIN)).toEqual([]);
    expect(step(DOWN, T0 + COOLDOWN_MS)).toEqual(['new']);
  });

  it('一直沒好：有活動時每 30 分鐘提醒，平常每 6 小時', async () => {
    const live = newDesk();
    await live.say(up(snap(LIVE)));
    live.box.now += MIN;
    await live.minutes(REMIND_LIVE_MS / MIN + 1, DOWN);
    expect(texts()).toHaveLength(2);
    expect(texts()[1]).toContain('還沒好：資料庫連不上（已經 30 分鐘）');
    posts.length = 0;
    const idle = newDesk();
    await idle.say(up());
    idle.box.now += MIN;
    await idle.minutes(REMIND_IDLE_MS / MIN, DOWN);
    expect(posts).toHaveLength(1);
    await idle.minutes(1, DOWN);
    expect(texts()[1]).toContain('（已經 6 小時）');
  });

  it('每分鐘的排程失敗：平常要連續三次，有活動進行中一次就送', async () => {
    const idle = newDesk();
    await idle.minutes(2, up(), EXPIRE_FAILED);
    expect(posts).toHaveLength(0);
    await idle.minutes(1, up(), EXPIRE_FAILED);
    expect(texts()[0]).toContain('出狀況：每分鐘的排程失敗');
    posts.length = 0;
    const live = newDesk();
    await live.minutes(1, up(snap(LIVE)), EXPIRE_FAILED);
    expect(posts).toHaveLength(1);
  });

  it('每小時的刪除與清房間：同一次的兩件事合成一則；沒有再成功過就不說已恢復；成功一次就說', async () => {
    const { say, minutes } = newDesk();
    await minutes(1, up(snap(LIVE)));
    await say(jobs({ retention: 'failed', wipe: 'failed', db: 'ok' }));
    expect(posts).toHaveLength(1);
    expect(texts()[0]).toMatch(/暫存資料沒有清乾淨[\s\S]*到期的資料沒有刪除完/);
    // 活動結束了，但刪除還沒成功過
    await minutes(59, up(), jobs({ expire: 'ok' }));
    expect(posts).toHaveLength(1);
    await say(jobs({ retention: 'ok', wipe: 'ok' }));
    expect(texts()[1]).toMatch(/已恢復：.*清乾淨[\s\S]*已恢復：.*刪除完/);
  });

  it('錯誤變多：送一則；平靜下來五分鐘後說已恢復；次數介於中間時不算恢復', async () => {
    const { minutes } = newDesk();
    const busy = snap({ ...LIVE, last5: 9, last10: 9, hour: 9, events: [{ code: 'abcd2345', n: 7 }] });
    await minutes(3, up(busy));
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toMatch(/系統錯誤變多[\s\S]*最近 5 分鐘 9 次、最近 1 小時 9 次。出錯的活動代碼：abcd2345（7 次）/);
    await minutes(10, up(snap({ ...LIVE, last5: 2, last10: 4, hour: 13 })));
    expect(posts).toHaveLength(1);
    await minutes(6, up(snap({ ...LIVE, last10: 1, hour: 13 })));
    expect(texts()).toHaveLength(2);
    expect(texts()[1]).toContain('已恢復：系統錯誤變多\n時間：01/22 20:03 到 01/22 20:16（13 分鐘）');
  });

  it('連得上資料庫但一直讀不到錯誤紀錄：說讀不到，不說連不上；讀不到的期間不用舊的次數提醒', async () => {
    const { minutes } = newDesk();
    await minutes(1, up(snap({ ...LIVE, last5: 9, last10: 9, hour: 9 })));
    await minutes(STREAK_LIVE.check - 1, CHECK_FAILED);
    expect(posts).toHaveLength(1);
    await minutes(REMIND_LIVE_MS / MIN, CHECK_FAILED);
    expect(texts()).toHaveLength(2);
    expect(texts()[1]).toContain('讀不到錯誤紀錄');
    expect(texts()[1]).not.toContain('資料庫連不上');
    await minutes(6, up(snap({ ...LIVE, last10: 9 })));
    expect(texts().at(-1)).toContain('已恢復：讀不到錯誤紀錄');
    expect(texts().at(-1)).not.toContain('已恢復：系統錯誤變多');
  });

  it('每小時有上限：最後一則會說明，之後不送；過了一小時沒好的會補送', () => {
    const st = freshState();
    st.sends = Array.from({ length: MAX_PER_HOUR - 1 }, () => T0 - 10 * MIN);
    applyReport(st, DOWN(T0), T0);
    const last = planSend(st, T0)!;
    expect(last.text).toContain('到上限了');
    settleSend(st, last, 'server', T0);
    for (let m = 1; m < 50; m += 1) { applyReport(st, DOWN(T0 + m * MIN), T0 + m * MIN); expect(planSend(st, T0 + m * MIN)).toBeNull(); }
    applyReport(st, DOWN(T0 + 51 * MIN), T0 + 51 * MIN);
    expect(planSend(st, T0 + 51 * MIN)!.items).toEqual([{ key: 'db', kind: 'new' }]);
  });

  it('送失敗：隔幾分鐘再試，越隔越久，不會把每小時上限用完；送成功後照常去重', async () => {
    const { minutes } = newDesk();
    respond = async () => new Response(null, { status: 500 });
    await minutes(RETRY_MS / MIN, DOWN);
    expect(posts).toHaveLength(1);
    await minutes(57, DOWN);
    expect(posts.length).toBeLessThan(MAX_PER_HOUR);
    posts.length = 0;
    respond = async () => new Response('ok');
    await minutes(20, DOWN);
    expect(posts).toHaveLength(1);
  });

  it('同時來的報告、換一個執行個體都不會重複送', async () => {
    const { desk, make } = newDesk();
    await Promise.all(Array.from({ length: 5 }, (_, i) => desk.report(DOWN(T0 + i))));
    await make().report(DOWN(T0 + 9));
    expect(posts).toHaveLength(1);
  });
});

describe('只有真的看到的才算數（審查回歸）', () => {
  it('恢復滿五分鐘的那一刻又斷線：先到的工作回報不能替資料庫說「已恢復」', async () => {
    const { box, say, minutes } = newDesk();
    await minutes(1, DOWN);
    await minutes(5, up(snap(LIVE)), jobs({ expire: 'ok' }));
    // 滿五分鐘了，但這一分鐘資料庫其實又斷了：工作先報（沒看到資料庫），接著才是資料庫的檢查
    await say(jobs({ expire: 'ok' }));
    await say(DOWN);
    expect(posts).toHaveLength(1);
    expect(box.state!.incidents.db).toMatchObject({ okSince: null, recovered: null });
    // 沒有說過恢復，所以還是同一次；一直沒好會提醒
    await minutes(REMIND_LIVE_MS / MIN, DOWN);
    expect(texts()).toHaveLength(2);
    expect(texts()[1]).toContain('還沒好：資料庫連不上');
  });

  it('晚到的舊結果不收：不會把新的蓋掉，也不會把壞掉的算成好的', async () => {
    const { desk, box, minutes } = newDesk();
    await minutes(3, DOWN);
    // 兩分鐘前看到的「正常」現在才送到
    await desk.report(up()(box.now - 2 * MIN - 1));
    expect(box.state!.streaks.db).toMatchObject({ n: 3 });
    await minutes(8, up());
    const n = posts.length;
    await desk.report(DOWN(box.now - 3 * MIN));
    expect(posts).toHaveLength(n);
    // 工作第一次報，但那是十分鐘前的事
    await desk.report(jobs({ expire: 'failed' })(box.now - 10 * MIN));
    expect(box.state!.streaks.expire).toBeUndefined();
  });

  it('中間有一段沒在看：前後兩次正常不能連起來算「穩定五分鐘」', async () => {
    const { box, minutes } = newDesk();
    await minutes(1, DOWN);
    await minutes(1, up());
    box.now += 20 * MIN;
    await minutes(1, up());
    expect(posts).toHaveLength(1);
    await minutes(5, up());
    expect(texts()[1]).toContain('已恢復');
  });

  it('資料庫連不上的期間：其他狀況不新增、不提醒、不說已恢復（跨過提醒的時間）；連上之後照新的觀測', async () => {
    const { box, minutes } = newDesk();
    const busy = snap({ ...LIVE, last5: 9, last10: 9, hour: 9 });
    await minutes(1, up(busy), EXPIRE_FAILED);
    expect(posts).toHaveLength(2);
    await minutes(REMIND_LIVE_MS / MIN + 15, DOWN, jobs({ expire: 'failed', retention: 'failed', db: 'failed' }));
    const during = texts().slice(2);
    expect(during).toHaveLength(2);
    for (const t of during) { expect(t).toContain('資料庫連不上'); expect(t).not.toMatch(/錯誤變多|排程失敗|刪除完|已恢復/); }
    // 事故還留著
    expect(Object.keys(box.state!.incidents).sort()).toEqual(['db', 'errors', 'expire']);
    // 連上了，錯誤還是多：用新的次數提醒
    await minutes(1, up({ ...busy, last5: 21, hour: 77 }));
    expect(texts().at(-1)).toMatch(/還沒好：系統錯誤變多[\s\S]*最近 5 分鐘 21 次、最近 1 小時 77 次/);
  });

  it('資料庫剛連上：斷線前就平靜了的錯誤，不能把斷線的時間算進「穩定五分鐘」', async () => {
    const { minutes } = newDesk();
    await minutes(1, up(snap({ ...LIVE, last5: 9, last10: 9, hour: 9 })));
    await minutes(2, up(snap(LIVE)));
    await minutes(3, DOWN);
    await minutes(1, up(snap(LIVE)));
    expect(texts().join()).not.toContain('已恢復');
  });
});

describe('「已恢復」要送到（審查回歸）', () => {
  it('聊天服務壞了好幾個小時：恢復的通知留著，修好之後送到；平台後台看得到還沒送達', async () => {
    const { desk, minutes } = newDesk();
    await minutes(1, DOWN);
    respond = async () => new Response(null, { status: 503 });
    await minutes(180, up());
    expect((await desk.status()).waiting).toEqual(['已恢復：資料庫連不上']);
    posts.length = 0;
    respond = async () => new Response('ok');
    await minutes(11, up());
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toContain('已恢復：資料庫連不上\n時間：01/22 20:03 到 01/22 20:04');
    expect((await desk.status()).waiting).toEqual([]);
  });

  it('還沒送到又發生同一件事：不送過時的「已恢復」；最多留 24 小時', async () => {
    const { desk, minutes } = newDesk();
    await minutes(1, DOWN);
    respond = async () => new Response(null, { status: 503 });
    await minutes(20, up());
    await minutes(1, DOWN);
    expect((await desk.status()).waiting).toEqual([]);
    respond = async () => new Response('ok');
    posts.length = 0;
    await minutes(20, DOWN);
    expect(texts().join()).not.toContain('已恢復');
    respond = async () => new Response(null, { status: 503 });
    await minutes(10, up());
    expect((await desk.status()).waiting).toHaveLength(1);
    await minutes(KEEP_MS / MIN, up());
    expect((await desk.status()).waiting).toEqual([]);
  });

  it('出狀況的通知送不出去也看得到；停用超過一天的舊狀況不算數', async () => {
    const { desk, box, minutes } = newDesk();
    respond = async () => new Response(null, { status: 503 });
    await minutes(2, DOWN);
    expect(await desk.status()).toMatchObject({ dbDown: true, waiting: ['出狀況：資料庫連不上'], last: { kind: 'alert', result: 'server' } });
    respond = async () => new Response('ok');
    await minutes(5, DOWN);
    posts.length = 0;
    box.now += KEEP_MS + MIN;
    await minutes(10, up());
    expect(posts).toHaveLength(0);
  });
});

describe('內容', () => {
  it('標明環境；正式環境不標', async () => {
    for (const [deployEnv, start] of [['staging', '【測試環境】發發互動'], ['production', '發發互動'], [undefined, '【沒有標明環境】發發互動']] as const) {
      const box: { s?: AlertState } = {};
      await new AlertDesk({ get: async () => box.s, put: async (s) => { box.s = s; } }, { webhook: SLACK, deployEnv }).report(DOWN(Date.now()));
      expect(texts().at(-1)!.startsWith(start)).toBe(true);
    }
  });

  it('不像活動代碼的內容（姓名、Email、網址）不會進到通知；多場只列幾場；長度在 Discord 的限制內', async () => {
    const st = freshState();
    const codes = Array.from({ length: 20 }, (_, i) => `code${i}`);
    applyReport(st, {
      ...up()(T0),
      snapshot: snap({ live: ['王小明的尾牙', 'a@example.test', ...codes], liveTotal: 22, last5: 99, last10: 99, hour: 99, events: [{ code: '<b>陳怡君</b>', n: 9 }, ...codes.map((code) => ({ code, n: 1 }))] }),
    }, T0);
    applyReport(st, jobs({ open: 'failed', expire: 'failed', retention: 'failed', wipe: 'failed', db: 'ok' })(T0 + 1), T0 + 1);
    const { text, items } = planSend(st, T0 + 1, 'staging')!;
    expect(items).toHaveLength(5);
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
    const { desk, box, say } = newDesk();
    for (let i = 0; i < TEST_LIMIT; i += 1) expect(await desk.test()).toEqual({ sent: true, result: 'ok' });
    expect(await desk.test()).toEqual({ sent: false, why: 'limited' });
    expect(texts()[0]).toContain('這是一則測試');
    expect(await desk.status()).toEqual({ last: { at: T0, kind: 'test', result: 'ok' }, checkedAt: null, dbDown: false, jobsAt: null, waiting: [] });
    box.now += TEST_WINDOW_MS;
    expect((await desk.test()).sent).toBe(true);
    // 測試用完次數不影響真的通知
    await say(DOWN);
    expect(texts().at(-1)).toContain('資料庫連不上');
    posts.length = 0;
    for (const [webhook, why] of [[undefined, 'none'], ['https://example.test/x', 'bad']] as const) {
      const d = new AlertDesk({ get: async () => undefined, put: async () => undefined }, { webhook, deployEnv: 'staging' });
      expect(await d.test()).toEqual({ sent: false, why });
      await d.report(DOWN(Date.now()));
    }
    expect(posts).toHaveLength(0);
  });

  it('正式的通知優先：測試在等聊天服務回應時，正式的照樣馬上送；測試排太久就不送了（審查回歸）', async () => {
    const { desk, box, say } = newDesk();
    let answer!: () => void;
    respond = () => new Promise((r) => { answer = () => r(new Response('ok')); });
    const testing = desk.test();
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    respond = async () => new Response('ok');
    await say(DOWN);
    expect(texts()[1]).toContain('資料庫連不上');
    answer();
    expect(await testing).toEqual({ sent: true, result: 'ok' });
    // 前面有一則正式的卡住，輪到測試時已經過太久
    respond = () => new Promise((r) => { answer = () => r(new Response('ok')); });
    box.now += COOLDOWN_MS + REMIND_IDLE_MS;
    const formal = say(DOWN);
    await vi.waitFor(() => expect(posts).toHaveLength(3));
    const late = desk.test();
    box.now += TEST_WAIT_MS + 1;
    answer();
    await formal;
    expect(await late).toEqual({ sent: false, why: 'busy' });
    expect(posts).toHaveLength(3);
  });

  it('AlertBox 一直不回：送測試有總時限，會回來', async () => {
    const env = { ALERT_WEBHOOK_URL: SLACK, ALERT_BOX: { idFromName: (n: string) => n, get: () => ({ test: () => new Promise(() => undefined) }) } } as unknown as Env;
    expect(await sendTest(env, 20)).toEqual({ sent: false, why: 'busy' });
  });
});

/** 假的 PostgreSQL：接受連線，每一句照 answer 決定怎麼回。用來分開測「慢」「壞」「斷線」。 */
type Answer = 'ok' | 'hang' | { code: string };
/** 一句帶參數的查詢送來的值 */
function boundValues(body: Buffer): (string | null)[] {
  let i = body.indexOf(0, body.indexOf(0) + 1) + 1;
  i += 2 + 2 * body.readInt16BE(i);
  const n = body.readInt16BE(i); i += 2;
  return Array.from({ length: n }, () => { const len = body.readInt32BE(i); i += 4; if (len < 0) return null; const v = body.toString('utf8', i, i + len); i += len; return v; });
}
async function fakePg(answer: (sql: string) => Answer) {
  const seen: string[] = [];
  /** 帶參數的查詢：文字與值 */
  const calls: { sql: string; values: (string | null)[] }[] = [];
  const sockets = new Set<Socket>();
  const msg = (type: string, body: Buffer = Buffer.alloc(0)) => { const h = Buffer.alloc(5); h.write(type, 0); h.writeInt32BE(body.length + 4, 1); return Buffer.concat([h, body]); };
  const READY = msg('Z', Buffer.from('I'));
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    let started = false;
    let buf = Buffer.alloc(0);
    socket.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (!started) {
        if (buf.length < 4 || buf.length < buf.readInt32BE(0)) return;
        buf = buf.subarray(buf.readInt32BE(0));
        started = true;
        if (answer('連線') === 'hang') return;
        socket.write(Buffer.concat([msg('R', Buffer.from([0, 0, 0, 0])), READY]));
      }
      while (buf.length >= 5 && buf.length >= buf.readInt32BE(1) + 1) {
        const type = String.fromCharCode(buf[0]!);
        const body = buf.subarray(5, buf.readInt32BE(1) + 1);
        buf = buf.subarray(buf.readInt32BE(1) + 1);
        // 帶參數的查詢（錯誤紀錄用）：一律當作成功
        if (type === 'P') calls.push({ sql: body.toString('utf8').split('\0')[1]!, values: [] });
        if (type === 'B') calls.at(-1)!.values = boundValues(body);
        const reply = { P: msg('1'), B: msg('2'), D: msg('n'), E: msg('C', Buffer.from('SELECT 0\0')), S: READY }[type];
        if (reply && answer('') !== 'hang') socket.write(reply);
        if (type !== 'Q') continue;
        const sql = body.toString('utf8').replace(/\0$/, '');
        seen.push(sql);
        const a = answer(sql);
        if (a === 'hang') return;
        if (a === 'ok') socket.write(Buffer.concat([msg('C', Buffer.from('SELECT 0\0')), READY]));
        else socket.write(Buffer.concat([msg('E', Buffer.from(`SERROR\0C${a.code}\0Mx\0\0`)), READY]));
      }
    });
  });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  const { port } = server.address() as AddressInfo;
  return { seen, calls, sockets, hyperdrive: { connectionString: `postgresql://nobody@127.0.0.1:${port}/none` } as Hyperdrive, close: () => { for (const x of sockets) x.destroy(); server.close(); } };
}
const isSnapshot = (sql: string) => sql.includes('alert_snapshot');

describe('排程這一側（資料庫真的連不上）', () => {
  // 只有時刻是假的，計時器照常跑
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: T0 }); });
  afterEach(() => { vi.useRealTimers(); });
  const pass = (ms: number) => { vi.setSystemTime(Date.now() + ms); };
  /** 沒有人在聽的連接埠：連線馬上被拒 */
  const brokenEnv = (over: Partial<Env> = {}) => {
    const box = { state: undefined as AlertState | undefined };
    const desk = new AlertDesk({ get: async () => structuredClone(box.state), put: async (s) => { box.state = structuredClone(s); } }, { webhook: SLACK, deployEnv: 'staging' });
    const env = {
      HYPERDRIVE: { connectionString: 'postgresql://nobody@127.0.0.1:1/none' },
      ALERT_BOX: { idFromName: (n: string) => n, get: () => desk },
      ALERT_WEBHOOK_URL: SLACK, ...over,
    } as unknown as Env;
    return { env, box };
  };

  it('資料庫連不上照樣送出通知；排程本身的失敗不另外通知', async () => {
    const { env } = brokenEnv();
    await expect(runScheduled(env, Date.parse('2027-01-01T00:05:00Z'))).resolves.toEqual({ expired: 0, opened: 0, retention: null });
    // 工作先發現的：確認過真的連不上，就說資料庫連不上，不說排程壞了
    expect(texts()).toHaveLength(1);
    pass(1);
    await checkAlerts(env, FAST);
    expect(posts).toHaveLength(1);
    expect(texts()[0]).toContain('資料庫連不上');
    expect(texts()[0]).toContain('查不到有沒有進行中的活動');
    // 第 23 分的資料刪除：照樣往外丟錯，也照樣報告
    pass(MIN);
    await expect(runScheduled(env, Date.parse('2027-01-01T00:23:00Z'))).rejects.toThrow();
    expect(posts).toHaveLength(1);
  }, 20_000);

  const FAST = { snapshotMs: 40, pingMs: 40, graceMs: 40, retryMs: 1 };

  it('連線接上了卻一直沒有回應，也算連不上；不留著沒關的連線（審查回歸）', async () => {
    // 登入就卡住，或登入之後才卡住
    for (const answer of [() => 'hang', (sql: string) => (sql === '連線' ? 'ok' : 'hang')] as const) {
      posts.length = 0;
      const db = await fakePg(answer);
      try {
        await checkAlerts(brokenEnv({ HYPERDRIVE: db.hyperdrive }).env, FAST);
        expect(texts()[0]).toContain('資料庫連不上');
        await vi.waitFor(() => expect(db.sockets.size).toBe(0));
      } finally { db.close(); }
    }
  });

  it('讀錯誤筆數太慢或壞掉，但資料庫有在回答：算「讀不到錯誤紀錄」，不說資料庫連不上（審查回歸）', async () => {
    for (const bad of ['hang', { code: '57014' }, { code: '42883' }] as const) {
      const db = await fakePg((sql) => (isSnapshot(sql) ? bad : 'ok'));
      try {
        const { env, box } = brokenEnv({ HYPERDRIVE: db.hyperdrive });
        await checkAlerts(env, FAST);
        expect(posts).toHaveLength(0);
        expect(box.state!.streaks).toMatchObject({ check: { n: 1 } });
        expect(box.state!.streaks.db).toBeUndefined();
        // 資料庫端也有時限，而且只問一次，不疊第二次
        const i = db.seen.findIndex(isSnapshot);
        expect(db.seen.slice(0, i)).toEqual(['begin read only', 'set local statement_timeout = 40']);
        expect(db.seen.filter(isSnapshot)).toHaveLength(1);
      } finally { db.close(); }
    }
  });

  it('資料庫正常但工作自己壞了（不是資料庫的錯）：連續幾次就通知；資料庫整個斷線時才不說工作（審查回歸）', async () => {
    const db = await fakePg(() => 'ok');
    try {
      const { env } = brokenEnv({ HYPERDRIVE: db.hyperdrive });
      for (let i = 0; i < 2; i += 1) { await reportJobs(env, { retention: jobDone(false) }, FAST); pass(60 * MIN); }
      expect(texts()).toHaveLength(1);
      expect(texts()[0]).toContain('到期的資料沒有刪除完');
      expect(texts()[0]).not.toContain('資料庫連不上');
      expect(db.seen).toContain('select 1');
    } finally { db.close(); }
    posts.length = 0;
    const { env } = brokenEnv();
    await reportJobs(env, { retention: jobDone(false) }, FAST);
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toContain('出狀況：資料庫連不上');
    expect(texts()[0]).not.toContain('沒有刪除完');
  });

  it('AlertBox 一直不回：不會卡住排程', async () => {
    const { env } = brokenEnv({ ALERT_BOX: { idFromName: (n: string) => n, get: () => ({ report: () => new Promise(() => undefined) }) } as unknown as Env['ALERT_BOX'] });
    await expect(checkAlerts(env, { ...FAST, boxMs: 20 })).resolves.toBeUndefined();
    expect(logs.join()).toContain('AlertBoxFailed');
  });

  it('有時限的查詢：做完會交回結果並結束交易', async () => {
    const db = await fakePg(() => 'ok');
    try {
      expect(await queryWithin({ HYPERDRIVE: db.hyperdrive } as Env, 'select 1', [], 1000)).toEqual([]);
      expect(db.seen).toEqual(['begin read only', 'set local statement_timeout = 1000', 'select 1', 'commit']);
    } finally { db.close(); }
  });

  it('定時開放報到的排程自己壞了（資料庫正常）：連續三次就通知，寫清楚請主辦自己開放；其他工作照做', async () => {
    const db = await fakePg((sql) => (sql.includes('opened_recently') ? { code: '42883' } : 'ok'));
    try {
      const { env } = brokenEnv({ HYPERDRIVE: db.hyperdrive });
      for (let i = 0; i < 3; i += 1) {
        expect(posts).toHaveLength(0);
        await expect(runScheduled(env, Date.parse('2027-01-01T00:05:00Z'))).resolves.toMatchObject({ opened: 0 });
        pass(MIN);
      }
      expect(texts()).toHaveLength(1);
      expect(texts()[0]).toContain('定時開放報到的排程失敗');
      expect(texts()[0]).toContain('請主辦到活動頁按「開放報到」');
      expect(texts()[0]).not.toContain('活動到期轉成唯讀');
    } finally { db.close(); }
  }, 20_000);

  it('webhook 逾時或回 500、AlertBox 壞掉都不影響排程', async () => {
    respond = async () => new Response(null, { status: 500 });
    await expect(checkAlerts(brokenEnv().env, FAST)).resolves.toBeUndefined();
    respond = async () => { throw new DOMException('timeout', 'TimeoutError'); };
    await expect(checkAlerts(brokenEnv().env, FAST)).resolves.toBeUndefined();
    const { env } = brokenEnv({ ALERT_BOX: { idFromName: () => { throw new Error('down'); } } as unknown as Env['ALERT_BOX'] });
    await expect(checkAlerts(env, FAST)).resolves.toBeUndefined();
    await expect(runScheduled(env, Date.parse('2027-01-01T00:05:00Z'))).resolves.toMatchObject({ expired: 0 });
  }, 20_000);

  it('沒設定或網址不對：什麼都不做，連資料庫與 AlertBox 都不碰', async () => {
    const touched = vi.fn();
    const trap = new Proxy({}, { get: () => { touched(); throw new Error('不該碰'); } });
    for (const ALERT_WEBHOOK_URL of [undefined, '', 'https://example.test/hook']) {
      const env = { HYPERDRIVE: trap, ALERT_BOX: trap, ALERT_WEBHOOK_URL } as unknown as Env;
      await checkAlerts(env, FAST);
      await reportJobs(env, { expire: jobDone(false) });
    }
    expect(touched).not.toHaveBeenCalled();
    expect(posts).toHaveLength(0);
  });
});

describe('節流時略過的錯誤也要算（審查回歸）', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: T0 }); resetErrorThrottle(); });
  afterEach(() => { vi.useRealTimers(); resetErrorThrottle(); });
  const EVENT = '11111111-1111-4111-8111-111111111111';
  const counts = (calls: { sql: string; values: (string | null)[] }[]) => calls.filter((c) => c.sql.includes('error_count')).map((c) => c.values);

  it('只有一條路由一直出錯：每分鐘的筆數是真的次數；先記筆數再寫紀錄，兩句不在同一筆交易', async () => {
    const db = await fakePg(() => 'ok');
    try {
      const env = { HYPERDRIVE: db.hyperdrive } as Env;
      const boom = (n: number) => Promise.all(Array.from({ length: n }, () => recordError(env, 'api', '/api/live/:eventId/quiz/board', new TypeError('x'), EVENT)));
      await boom(40);
      expect(counts(db.calls)).toEqual([[EVENT, '1']]);
      vi.setSystemTime(T0 + 61_000);
      await boom(3);
      // 第一分鐘略過的 39 次，加上這一次；剩下 2 次等下一次
      expect(counts(db.calls)).toEqual([[EVENT, '1'], [EVENT, '40']]);
      vi.setSystemTime(T0 + 122_000);
      await boom(1);
      expect(counts(db.calls).at(-1)).toEqual([EVENT, '3']);
      expect(db.calls.slice(0, 2).map((c) => /app\.\w+/.exec(c.sql)![0])).toEqual(['app.error_count', 'app.error_record']);
      expect(db.seen).toEqual([]);
      // 排程的失敗另外通知，不算進筆數
      const n = counts(db.calls).length;
      await recordError(env, 'scheduled', 'scheduled/expire', new TypeError('x'));
      expect(counts(db.calls)).toHaveLength(n);
      expect(db.calls.at(-1)!.sql).toContain('error_record');
    } finally { db.close(); }
  });

  it('種類太多被擋下的、寫入失敗的也留著，下一次一起寫', async () => {
    const down = { HYPERDRIVE: { connectionString: 'postgresql://nobody@127.0.0.1:1/none' } } as Env;
    for (let i = 0; i < 35; i += 1) await recordError(down, 'api', `/api/x${i}`, new TypeError('x'), EVENT);
    const db = await fakePg(() => 'ok');
    try {
      vi.setSystemTime(T0 + 61_000);
      await recordError({ HYPERDRIVE: db.hyperdrive } as Env, 'room', 'room/feed', new TypeError('x'), EVENT);
      expect(counts(db.calls)).toEqual([[EVENT, '36']]);
    } finally { db.close(); }
  });
});

describe('部署設定', () => {
  it('traces 關著（它會記下對外請求的完整網址）；測試環境的部署會標明環境', () => {
    const wrangler = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
    expect(wrangler).toMatch(/"traces": \{ "enabled": false \}/);
    expect(readFileSync(new URL('../../../scripts/deploy-staging.mjs', import.meta.url), 'utf8')).toContain('DEPLOY_ENV:staging');
  });
});
