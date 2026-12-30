#!/usr/bin/env node
/**
 * 即時連線探針（T03、T21、AC-SCL-01）：模擬 N 支參加者手機自助報到、加入、收廣播、作答（或真的跑一場問答）、
 * 全部斷線再重連，量出成功率與延遲。
 *
 *   node tools/loadgen/run.mjs --n 300 [--roster 300] [--ramp 30] [--rounds 10] [--questions 0] [--target staging|local] --yes
 *
 * 順序：建測試組織、活動、名單 → 自助報到尖峰 → 控台連線 → 手機加入 → 廣播回合 → 作答 → 重連風暴 → 清理。
 *
 * 自助報到尖峰（AC-SCL-06 的速率：3,000 人 2 分鐘 = 每秒 25 人）：N 支手機用個人碼在 N / 25 秒內報到，
 * 量回應時間，最後到資料庫數報到筆數（不能少）。
 * 加入：N 支手機在 --ramp 秒內平均排開加入；report.join 有成功率（分母 N）與最後一支在第幾秒連上（lastJoinSec）。
 * 作答（--questions 0，預設）：沒有出題時送答案，伺服器回「已截止」（answer.no）；量的是分片收答案、回覆的來回時間。
 * 問答（--questions 1–20）：真的跑一場個人模式問答。題庫直接寫進資料庫（每題 4 個選項、10 秒），
 * 控台用測試成員的主控憑證（Authorization: Room <憑證>）呼叫 /api/live/:eventId/quiz/start 與 /quiz/command：
 * 出題（next）→ 預備 3 秒 → 作答中 → 截止 → 公布答案（next）→ 排行榜（next）→ 下一題 …；
 * 最後一題的排行榜之後 next 進頒獎台，每按一次揭曉一個名次，再按一次結束（頒獎台不接受 end）。
 * 每支手機在作答時間內隨機一刻作答（開始後 0.5 秒到截止前 2 秒，用 welcome 的伺服器時間 now 算時鐘差），
 * 沒收到 ok 或 no 就每 2 秒用同一個編號重送（和手機一樣）。另開一條舞台連線看排行榜。
 * report.quiz（分母一律是「計畫題數 × 加入成功的手機數」，沒跑到的題、沒收到的手機都算失敗）：
 *   signal：送出出題指令（含控台到伺服器的時間）到手機收到這題的預備或作答畫面；
 *   answers：接受率 = 第一次送出早於截止且拿到 answer.ok 的答案數 ÷ 應作答數（sent、notSent 是診斷用）；
 *   board.ready：截止 + 1.5 秒寬限到控台收到「截止」（排行榜已算好），判定用這個（暫定算法）；
 *   board.show：送出進排行榜的指令到舞台收到排行榜（參考）；截止後工具立刻按公布答案、排行榜；
 *   每題 ok 數要等於「截止」畫面的作答數與資料庫 quiz_answers 的筆數，不符算錯誤。
 * errorCount 是整場的錯誤（加入、廣播、舞台、問答、重啟跡象、對帳、伺服器 error_events）。
 * report.verdict 把 AC-SCL-01 每一條和門檻比對；沒過、中途中止或清理失敗都以 exit 1 結束。
 * AC-SCL-01（3,000 支、60 秒內加入、20 題）：
 *   FAFA_LOADGEN_ALLOW_OVER_300=1 node tools/loadgen/run.mjs --n 3000 --ramp 55 --questions 20 --target staging --yes
 * 中途斷線（report.drops）：手機加入之後、重連風暴之前斷線，照真手機的做法自動重連（等 0.5～1.5 秒，憑證還有效就沿用、
 * 連上後 2 秒內在背景換新；失敗就加倍等），重連後接著作答；每 20 秒送 ping，45 秒沒收到任何東西也當作斷線；憑證到期前 1 分鐘換新。每一次都記下時間、分片、第幾題、
 * 關閉代碼、多久連回來。斷線照樣算錯誤；連回來之前錯過的題、沒送出的答案照樣算失敗。
 * --drop K：第 2 題開始作答時故意切斷 K 支手機，用來確認自動重連正常（切斷的也算錯誤）。
 * 遊戲（--games all，或用逗號分開 rps,number,shake,bingo,song,photos；AC-GAM-12）：每個手機遊戲全部手機一起玩一場，
 * 再各傳一張照片；伺服器的人數、名次、賓果、最快搶答和這裡自己算的逐項對，不符算錯誤（games.mjs）。有任何錯誤就以 exit 1 結束。
 * 重連風暴（AC-SCL-05）：所有連線同時切斷，每支手機照真手機的做法重連（同上），量 30 秒內回來的比例（從切斷那一刻算起），
 * 再廣播一次確認回來的都收得到；最後等背景換憑證都完成（最多 240 秒），report.reconnect.stateRefresh 是多久換到、被限流幾次。
 *   node tools/loadgen/run.mjs --cleanup [--target staging|local] --yes   （刪掉上次中斷留下的測試資料）
 *
 * --roster 是資料庫裡的名單人數（決定分片數）；--n 是實際連線的手機數（≤ roster）。
 * --target local：本機 Supabase（npm run db:start）與本機 Worker（npm run dev，http://127.0.0.1:8787）。
 * 測試資料（組織、活動、名單、題庫）跑完一定刪除。只打自己的測試環境或本機。
 * 測試環境的位置與憑證從 repo 以外的設定檔讀（scripts/staging-config.mjs），不印出。
 */
import { createHmac, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { loadStaging } from '../../scripts/staging-config.mjs';
import { parseOutput, wrapQuery } from './local-sql.mjs';
import { accept, dropStats, keepAlive, reconnect } from './phone-link.mjs';
import { GAMES, runGames, TABLE_SIZE } from './games.mjs';
import { answerKind, checkinStats, crossCheck, errorCount, quizStats, restartSign, stormStats, summary, verdict } from './stats.mjs';

// 參數寫錯（例如 --questions -1 被當成另一個選項）一律以 2 結束，和其他參數檢查一樣
let o;
try {
  ({ values: o } = parseArgs({
  options: {
    n: { type: 'string', default: '300' },
    roster: { type: 'string' },
    ramp: { type: 'string', default: '30' },
    rounds: { type: 'string', default: '10' },
    questions: { type: 'string', default: '0' },
    drop: { type: 'string', default: '0' },
    games: { type: 'string', default: '' },
    target: { type: 'string', default: 'staging' },
    label: { type: 'string', default: '' },
    yes: { type: 'boolean', default: false },
    cleanup: { type: 'boolean', default: false },
  },
}));
} catch (e) {
  console.error(`參數不正確：${e.message}`);
  process.exit(2);
}
const TEST_ORG_NAME = '探針測試（會刪除）';
const N = Number(o.n);
/** 截止後還收答案的寬限（和 packages/core 的 GRACE_MS 一樣）。 */
const GRACE_MS = 1500;
const ROSTER = Number(o.roster ?? o.n);
const RAMP_MS = Number(o.ramp) * 1000;
const ROUNDS = Number(o.rounds);
const QUESTIONS = Number(o.questions);
const DROP = Number(o.drop);
const PLAY = o.games === 'all' ? GAMES : o.games.split(',').filter(Boolean);
function stop(message) {
  console.error(message);
  process.exit(2);
}
if (!(Number.isInteger(N) && Number.isInteger(ROSTER) && N > 0 && ROSTER >= N && ROUNDS > 0 && ROUNDS <= 50 && RAMP_MS >= 0 && RAMP_MS <= 600_000 && Number.isInteger(QUESTIONS) && QUESTIONS >= 0 && QUESTIONS <= 20)) {
  stop('參數不正確：n ≤ roster、rounds 1–50、ramp 0–600 秒、questions 0–20。');
}
if (!(Number.isInteger(DROP) && DROP >= 0 && DROP <= N) || (DROP > 0 && QUESTIONS < 2)) stop('參數不正確：drop 0 到 n，而且要有 2 題以上（questions ≥ 2）。');
if (PLAY.some((g) => !GAMES.includes(g)) || (PLAY.length > 0 && QUESTIONS > 0)) stop(`參數不正確：games 是 all 或 ${GAMES.join('、')}，而且不能和 questions 一起用。`);
// T03 的界線：Cloudflare 與 Supabase 沒有明文允許壓測前，同時連線只到 300（U15）。
if (N > 300 && process.env.FAFA_LOADGEN_ALLOW_OVER_300 !== '1') {
  stop('超過 300 支手機要先確認服務商規定（U15），設定 FAFA_LOADGEN_ALLOW_OVER_300=1 才會執行。');
}
// 名單只是資料列（決定分片數），上限是產品的單場上限 4,500。
if (ROSTER > 4500) stop('名單人數最多 4,500（單場上限）。');

const TARGETS = {
  staging: () => {
    const staging = loadStaging();
    return {
    http: staging.url,
    ws: staging.url.replace(/^https/, 'wss'),
    roomSecret: () => staging.secret('roomSecret'),
    async sql(query) {
      const res = await fetch(`https://api.supabase.com/v1/projects/${staging.supabaseRef}/database/query`, {
        method: 'POST',
        headers: { authorization: `Bearer ${staging.secret('supabaseToken')}`, 'content-type': 'application/json' },
        body: JSON.stringify({ query }),
      });
      if (!res.ok) throw new Error(`SQL 失敗 ${res.status} ${(await res.text()).slice(0, 200)}`);
      return res.json();
    },
    };
  },
  local: () => ({
    http: 'http://127.0.0.1:8787',
    ws: 'ws://127.0.0.1:8787',
    // .dev.vars 由 scripts/dev-env.mjs 產生，值有加雙引號
    roomSecret: () => /ROOM_SECRET="?([^"\n]*)"?/.exec(readFileSync(new URL('../../apps/api/.dev.vars', import.meta.url), 'utf8'))[1].trim(),
    async sql(query) {
      const { sql, returnsRows } = wrapQuery(query);
      const out = execFileSync('psql', ['postgresql://postgres:postgres@127.0.0.1:55622/postgres', '-At', '-c', sql], { encoding: 'utf8' });
      return returnsRows ? parseOutput(out) : [];
    },
  }),
};
if (!Object.hasOwn(TARGETS, o.target)) stop('target 只能是 staging 或 local');
if (!o.yes) stop(`目標：${o.target}。確認目標無誤後加上 --yes 再執行。`);
const T = TARGETS[o.target]();
console.log(`目標：${o.target}（${T.http}）`);

async function deleteTestOrgs(where) {
  for (let i = 0; i < 3; i++) {
    try {
      await T.sql(`delete from orgs where ${where}`);
      const [left] = await T.sql(`select count(*)::int as n from orgs where ${where}`);
      if (left.n === 0) return true;
    } catch (e) {
      console.error('清理失敗，重試', String(e.message));
    }
    await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
  }
  return false;
}

if (o.cleanup) {
  const ok = await deleteTestOrgs(`name = '${TEST_ORG_NAME}'`);
  console.log(ok ? '已刪除所有探針測試資料。' : '還有探針測試資料刪不掉，請再執行一次。');
  process.exit(ok ? 0 : 1);
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');
function roomToken(secret, payload) {
  const body = b64url(Buffer.from(JSON.stringify(payload)));
  return `${body}.${b64url(createHmac('sha256', Buffer.from(secret)).update(body).digest())}`;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
const tStart0 = now();

// ---------------------------------------------------------------- 準備測試資料
const code = `ld${randomBytes(4).toString('hex').slice(0, 8)}`;
const [org] = await T.sql(`insert into orgs (name) values ('${TEST_ORG_NAME}') returning id`);
let cleaning = null;
async function cleanup() {
  cleaning ??= deleteTestOrgs(`id = '${org.id}'`);
  return cleaning;
}
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    console.error(`收到 ${sig}，清理測試資料…`);
    const ok = await cleanup();
    if (!ok) console.error(`沒刪乾淨：組織 ${org.id}。之後執行 --cleanup --yes 補刪。`);
    process.exit(130);
  });
}
// 整場的錯誤計數與目前在哪一段：要在任何連線、回呼之前宣告（回呼裡讀到還沒宣告的變數會讓程序當掉、測試資料留下）
let section = 'setup';
const errors = {};
const addErr = (k, n = 1) => { errors[k] = (errors[k] ?? 0) + n; };
const drops = []; // 中途斷線的紀錄（phone-link.mjs 的 dropStats）
let finishing = null; // 收尾只做一次（finally 與沒接住的例外都可能呼叫）
/** 事件回呼裡的例外一律接住、記成錯誤，不讓程序當掉。 */
const guard = (where, fn) => (...args) => {
  try { return fn(...args); } catch (e) { addErr(`程式例外 ${where}：${String(e?.message ?? e).slice(0, 60)}`); }
};
const report = { label: o.label, target: o.target, n: N, roster: ROSTER, rampSec: RAMP_MS / 1000, rounds: ROUNDS, questions: QUESTIONS, ...(DROP ? { drop: DROP } : {}), startedAt: new Date().toISOString() };
const sockets = []; // { short: 名單編號, s: 換到的憑證, ws, sent, device }
// 沒接住的例外：照樣清理、寫報告，以 exit 1 結束
for (const kind of ['uncaughtException', 'unhandledRejection']) {
  process.on(kind, (e) => {
    console.error(kind, e);
    addErr(`程式例外 ${kind}：${String(e?.message ?? e).slice(0, 60)}`);
    section = 'done';
    finish().catch(() => process.exit(1));
  });
}
try {
  const [ev] = await T.sql(`insert into events (org_id, code, name, event_date, activated_at, attendee_limit) values ('${org.id}', '${code}', '探針測試', '2030-01-01', now(), ${ROSTER}) returning id`);
  await T.sql(`insert into attendees (org_id, event_id, short_id, name, table_label) select '${org.id}', '${ev.id}', g, '測試' || g, ((g - 1) / ${TABLE_SIZE} + 1)::text from generate_series(1, ${ROSTER}) g`);
  if (PLAY.length) await T.sql(`update events set party_on = true where id = '${ev.id}'`);
  // 開放報到、可以自助報到（個人碼）
  await T.sql(`update events set status = 'checkin_open', self_checkin = 'static', shard_count = app.checkin_shards(id), checkin_opened_at = now() where id = '${ev.id}'`);
  const [sec] = await T.sql(`select encode(secret, 'hex') as s from event_secrets where event_id = '${ev.id}'`);
  const eventSecret = Buffer.from(sec.s, 'hex');
  const personal = (short) => `${short.toString(36)}-${createHmac('sha256', eventSecret).update(`${short}.1`).digest('base64url').slice(0, 12)}`;

  // ---------------------------------------------------------------- 自助報到尖峰
  {
    const windowMs = (N / 25) * 1000;
    const attempts = [];
    const tStart = now();
    await Promise.all(Array.from({ length: N }, (_, i) => sleep((windowMs * i) / N).then(async () => {
      const t0 = now();
      try {
        const res = await fetch(`${T.http}/api/a/${code}/self-checkin`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: crypto.randomUUID(), code: personal(i + 1), device: `loadgen${randomBytes(8).toString('hex')}` }),
          signal: AbortSignal.timeout(10_000),
        });
        const body = await res.json().catch(() => ({}));
        attempts.push({ result: res.ok ? String(body.result) : `http ${res.status}${body.code ? ` ${body.code}` : ''}`, ms: now() - t0 });
      } catch (e) {
        attempts.push({ result: e.name === 'TimeoutError' ? '逾時 10 秒' : String(e.message).slice(0, 40), ms: null });
      }
    })));
    const [db] = await T.sql(`select count(distinct attendee_id)::int as n from checkin_events where event_id = '${ev.id}' and kind = 'checkin'`);
    report.selfCheckin = {
      windowSec: Math.round(windowMs / 100) / 10, durationSec: Math.round((now() - tStart) / 100) / 10,
      ...checkinStats(attempts, db.n),
    };
    console.log('自助報到', JSON.stringify(report.selfCheckin));
  }

  // ---------------------------------------------------------------- 控台連線
  section = 'console';
  const secret = T.roomSecret();
  // 控台的憑證要是組織成員（T04 起）：測試組織加一個成員（隨機編號，不是真的帳號，跟著組織一起刪）
  const consoleUser = crypto.randomUUID();
  await T.sql(`insert into org_members (org_id, user_id, role) values ('${org.id}', '${consoleUser}', 'owner')`);
  // 只有主控的那台能切換場景：這台控台的裝置編號設成主控
  const consoleDevice = randomBytes(16).toString('hex');
  await T.sql(`update events set control_epoch = 1, control_device_hash = app.device_hash('${consoleDevice}'), control_user = '${consoleUser}', control_at = now() where id = '${ev.id}'`);
  const issued = Math.floor(Date.now() / 1000);
  const consoleTk = roomToken(secret, { e: ev.id, r: 'console', u: consoleUser, i: issued, d: consoleDevice, x: issued + 3600 });
  let consoleOffset = 0; // 伺服器時間 − 這台電腦的時間（用控台 welcome 的 now 估）
  const consoleWs = new WebSocket(`${T.ws}/ws/r/${ev.id}`);
  await new Promise((resolve, reject) => {
    consoleWs.onopen = () => consoleWs.send(JSON.stringify({ t: 'hello', v: 1, tk: consoleTk }));
    consoleWs.onmessage = guard('控台', (e) => {
      const m = JSON.parse(e.data);
      if (m.t === 'welcome') { consoleOffset = m.now - Date.now(); resolve(); }
      else if (m.t === 'error') reject(new Error(`控台被拒：${m.code}`));
    });
    consoleWs.onerror = () => reject(new Error('控台連不上'));
    consoleWs.onclose = (e) => reject(new Error(`控台連線關閉 ${e.code} ${e.reason}`));
    setTimeout(() => reject(new Error('控台連線逾時')), 15000);
  });

  // ---------------------------------------------------------------- 問答準備（--questions）：題庫、舞台連線、畫面等待
  // 控台與舞台收到的問答畫面（{ t: 'quiz', v }）都經過這裡；wait 等到符合條件的畫面（逾時回 null）。
  // step 是控台目前看到的步驟編號（ws 與指令回應取大的），下一個指令要帶它。
  // 控台的 ws 畫面步驟或回合倒退，表示房間重啟過（狀態回到舊的），算錯誤。
  const quizWatch = {
    waiters: [], last: {}, step: 0,
    seen(who, v, t) {
      if (!v) return;
      if (who === 'console') {
        const sign = this.last.console?.game === v.game ? restartSign(this.last.console, v) : null;
        if (sign) addErr(`重啟跡象：控台問答${sign}`);
      }
      if (who !== 'stage' && who !== 'party' && v.step >= this.step) this.step = v.step;
      this.last[who] = v;
      this.waiters = this.waiters.filter((w) => {
        if (w.who !== who || !w.pred(v)) return true;
        w.resolve({ v, t, wall: Date.now() });
        return false;
      });
    },
    wait(who, pred, ms) {
      return new Promise((resolve) => {
        const w = { who, pred, resolve };
        this.waiters.push(w);
        setTimeout(() => { if (this.waiters.includes(w)) { this.waiters = this.waiters.filter((x) => x !== w); resolve(null); } }, ms);
      });
    },
  };
  let quizId = null;
  let stageWs = null;
  let onPhotos = () => {};
  const SONGS = ['my-0000000a', 'my-0000000b', 'my-0000000c'];
  if (QUESTIONS > 0) {
    // 題庫：每題 4 個選項、10 秒、標準計分（跟著測試組織一起刪）
    const [qz] = await T.sql(`insert into quizzes (org_id, event_id, name) values ('${org.id}', '${ev.id}', '探針問答') returning id`);
    quizId = qz.id;
    await T.sql(`insert into questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points)
      select '${org.id}', '${ev.id}', '${quizId}', g - 1, 'single', '探針第 ' || g || ' 題', '["甲","乙","丙","丁"]'::jsonb, g % 4, 10, 'standard'
      from generate_series(1, ${QUESTIONS}) g`);
  }
  if (QUESTIONS > 0 || PLAY.length) {
    // 舞台（同一個測試成員的舞台憑證）：量「舞台出現排行榜」。連不上算錯誤，但照樣跑完（排行榜出現時間會缺）。
    const stageTk = roomToken(secret, { e: ev.id, r: 'stage', u: consoleUser, i: issued, x: issued + 3600 });
    stageWs = await new Promise((resolve) => {
      const ws = new WebSocket(`${T.ws}/ws/r/${ev.id}`);
      let welcomed = false;
      const give = (v, why) => {
        clearTimeout(timer);
        if (!v && !welcomed && why) addErr(`舞台連不上：${why}`);
        resolve(v);
      };
      const timer = setTimeout(() => give(null, '逾時'), 15000);
      ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', v: 1, tk: stageTk }));
      ws.onmessage = guard('舞台', (e) => {
        const m = JSON.parse(e.data);
        if (m.t === 'welcome') {
          welcomed = true;
          // 和真的舞台一樣：回報畫面版本與這台電腦上有哪些歌
          if (PLAY.length) { ws.send(JSON.stringify({ t: 'shown', on: { s: 'standby', p: 1 } })); ws.send(JSON.stringify({ t: 'songs', v: SONGS.map((id, i) => [id, `探針第 ${i + 1} 首`]) })); }
          give(ws);
        }
        else if (m.t === 'photos') onPhotos(m.v);
        else if (m.t === 'quiz') quizWatch.seen('stage', m.v, now());
        else if (m.t === 'error') { if (welcomed) addErr(`舞台 error:${m.code}`); else give(null, `被拒 ${m.code}`); }
      });
      ws.onclose = guard('舞台', (e) => {
        if (welcomed && section !== 'done') addErr(`舞台斷線 ${e.code}`);
        give(null, `關閉 ${e.code}`);
      });
    });
  }

  // ---------------------------------------------------------------- 加入
  section = 'join';
  const join = { sessionMs: [], welcomeMs: [], joinMs: [], ok: 0, sessionFail: 0, wsFail: 0, errors: {} };
  const recv = new Map(); // seq -> [接收時間]
  const recvBy = new Map(); // seq -> 收到的手機（重連後的確認廣播用來數不同手機）
  const acks = []; // 作答回覆延遲
  let ackCount = 0;
  const ackKinds = {};
  const shardsUsed = new Set();
  let renewed = 0; // 連線中換新憑證的次數
  let limited = 0; // 換憑證被限流（429）的次數
  const countErr = (k) => { join.errors[k] = (join.errors[k] ?? 0) + 1; addErr(`加入 ${k}`); };
  let qs = null; // 目前這一題：{ idx, t0: 送出出題指令的時間, got: Map(手機 → 延遲), answers: [] }

  /** 用個人碼換連線憑證。429 與 5xx 之外的拒絕（個人碼失效）再試也沒用，和真手機一樣標成 fatal。 */
  async function getSession(short) {
    const res = await fetch(`${T.http}/api/a/${code}/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: personal(short) }), signal: AbortSignal.timeout(15_000) });
    if (res.status === 429) limited += 1;
    if (!res.ok) throw Object.assign(new Error(`session ${res.status}`), { fatal: res.status !== 429 && res.status < 500 });
    return res.json();
  }

  async function joinOne(short) {
    const t0 = now();
    let s;
    try {
      s = await getSession(short);
    } catch (e) {
      join.sessionFail += 1;
      countErr(String(e.message).slice(0, 40));
      return;
    }
    const t1 = now();
    join.sessionMs.push(t1 - t0);
    shardsUsed.add(s.shard);
    const phone = { short, s, ws: null, sent: new Map(), device: randomBytes(12).toString('hex'), seq: undefined,
      party: null, photo: 0, waits: [], replyWaits: new Map(),
      say(m) { if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m)); },
      seen() { this.waits = this.waits.filter((w) => !w()); },
      until(pred, ms) {
        return new Promise((resolve) => {
          const v = pred();
          if (v) { resolve(v); return; }
          const w = () => { const x = pred(); if (x) { clearTimeout(t); resolve(x); } return !!x; };
          const t = setTimeout(() => { this.waits = this.waits.filter((x) => x !== w); resolve(null); }, ms);
          this.waits.push(w);
        });
      },
      waitParty(pred, ms) { return this.until(() => (this.party && pred(this.party) ? this.party : null), ms); },
      waitPhoto(n, ms) { return this.until(() => this.photo === n, ms).then((x) => x === true); },
      waitReply(id, ms) { return new Promise((resolve) => { const t = setTimeout(() => { this.replyWaits.delete(id); resolve(null); }, ms); this.replyWaits.set(id, (k) => { clearTimeout(t); this.replyWaits.delete(id); resolve(k); }); }); },
    };
    const r = await connect(phone, 20000);
    if (r.ok) {
      // 每支手機各自：出發（要憑證）到收到 welcome
      join.welcomeMs.push(r.ms); join.joinMs.push(now() - t0); join.ok += 1; sockets.push(phone);
      lastJoinAt = Math.max(lastJoinAt, now());
    } else { join.wsFail += 1; countErr(r.why); }
  }

  /** 手機該不該自動重連：加入之後到重連風暴之前。 */
  const live = () => section === 'join' || section === 'broadcast' || section === 'quiz' || section === 'answers' || section === 'games';

  /** 已經連上的手機斷線了：算錯誤、記下來，照真手機的做法自動重連。 */
  function dropped(phone, codeWhy) {
    phone.stopAlive?.();
    if (!live()) return;
    addErr(`手機斷線 ${codeWhy}`);
    const t = now();
    const inQuiz = section === 'quiz' && qs;
    const d = {
      at: new Date().toISOString(), sec: Math.round((t - tStart0) / 100) / 10, phone: phone.short, shard: phone.s.shard,
      section, question: inQuiz ? qs.idx + 1 : null, phase: inQuiz ? phone.phase ?? null : null, code: codeWhy,
      openSec: Math.round((t - phone.openedAt) / 100) / 10, quietMs: Math.round(t - phone.lastSeen), backMs: null, attempts: 0,
    };
    drops.push(d);
    reconnect(phone, { renew: (p) => getSession(p.short), connect: (p, reused) => connect(p, 20000, reused), active: live, sleep }).then((r) => {
      d.attempts = r.attempts;
      if (r.ok) d.backMs = Math.round(now() - t); else d.why = r.why;
    }).catch((e) => addErr(`程式例外 重連：${String(e?.message ?? e).slice(0, 60)}`));
  }

  /** 連上分片、送 hello、等 welcome。重連用同一個裝置編號，憑證用 phone.s 目前那一張。 */
  function connect(phone, timeoutMs, reused = false) {
    const t0 = now();
    return new Promise((resolve) => {
      const ws = new WebSocket(`${T.ws}/ws/a/${phone.s.eventId}/${phone.s.shard}`);
      phone.ws = ws;
      phone.pending = null;
      let done = false;
      const finish = (ok, why, fatal = false) => {
        if (done) return;
        done = true;
        // 沒連成的這一條不再用：關掉，也不讓它之後的關閉被當成斷線
        if (!ok) { ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null; try { ws.close(); } catch {} }
        resolve({ ok, why, fatal, ms: now() - t0 });
      };
      const seenSeq = (seq) => { if (typeof seq === 'number' && !(phone.seq > seq)) phone.seq = seq; };
      ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', v: 1, tk: phone.s.token, d: phone.device }));
      ws.onmessage = guard('手機', (e) => {
        if (phone.ws !== ws) return; // 已經被新的連線取代
        const t = now();
        phone.lastSeen = t;
        if (e.data === 'pong') return;
        const m = JSON.parse(e.data);
        // 手機版的遊戲訊息和 welcome 都帶完整的畫面；照片牆的 photo 只有數字
        if (m.t === 'party' || (m.t === 'welcome' && 'party' in m)) { phone.party = m.t === 'party' ? m.v : m.party; phone.seen(); }
        if (m.t === 'photo' || (m.t === 'welcome' && m.photo !== undefined)) { phone.photo = m.t === 'photo' ? m.n : m.photo; phone.seen(); }
        if (typeof m.t === 'string' && m.t.startsWith('answer.')) phone.replyWaits.get(m.id)?.(m.t);
        if (m.t === 'welcome') {
          // 重連時 welcome 的 seq 比之前看過的小：房間的狀態回到舊的（重啟過）
          if (restartSign({ seq: phone.seq }, { seq: m.seq })) addErr('重啟跡象：手機 welcome 的 seq 倒退');
          seenSeq(m.seq);
          phone.offset = m.now - Date.now();
          // 伺服器收下了：連線中換的那一張，或重連前先換的那一張
          if (phone.pending) { phone.s = phone.pending; phone.pending = null; renewed += 1; phone.renewedAt = now(); }
          else if (!done && !reused) phone.renewedAt = now();
          phone.accepted = accept(phone.s.token, m.now);
          if (done) return; // 同一條連線換新憑證後的 welcome
          phone.openedAt = t;
          phone.stopAlive?.();
          phone.stopAlive = keepAlive({
            socket: ws, token: phone.s.token, catchUp: reused,
            silentMs: () => now() - phone.lastSeen,
            onSilent: guard('ping', () => {
              ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
              try { ws.close(); } catch {}
              dropped(phone, '45 秒沒有回應');
            }),
            renew: () => getSession(phone.short),
            onRenewed: (s) => { phone.pending = s; },
            // 真手機會關掉連線、回到重新報到：不再重連，這支算錯誤
            onFatal: guard('換憑證', (e) => { addErr(`手機的個人碼失效 ${e.message}`); phone.accepted = null; ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null; try { ws.close(); } catch {} }),
          });
          finish(true);
          // 重連回來：從目前的問答畫面接著作答
          if (m.quiz) onPhoneQuiz(phone, m.quiz, t);
          // 還沒確認的答案：連上就馬上再送，不等下一個 2 秒（和真手機一樣）
          if (m.quiz && phone.ans?.q === m.quiz.round) phone.ans.send();
        }
        else if (m.t === 'you.answer') { if (phone.ans?.q === m.round) phone.ans.restored = true; }
        else if (m.t === 'quiz') { seenSeq(m.seq); onPhoneQuiz(phone, m.v, t); }
        else if ((m.t === 'answer.ok' || m.t === 'answer.no' || m.t === 'answer.retry') && phone.ans?.id === m.id) onQuizReply(phone, m);
        else if (m.t === 'scene') {
          seenSeq(m.seq);
          if (!recv.has(m.seq)) recv.set(m.seq, []);
          recv.get(m.seq).push(t);
          if (!recvBy.has(m.seq)) recvBy.set(m.seq, new Set());
          recvBy.get(m.seq).add(phone);
        }
        else if (m.t === 'answer.ok' || m.t === 'answer.no' || m.t === 'answer.retry') {
          const st = phone.sent.get(m.id);
          if (st !== undefined) { phone.sent.delete(m.id); acks.push(t - st); ackCount += 1; ackKinds[m.t] = (ackKinds[m.t] ?? 0) + 1; }
        }
        else if (m.t === 'error') { if (m.code !== 'hello_timeout' && m.code !== 'rate_limited') phone.accepted = null; addErr(`手機 error:${m.code}`); finish(false, `error ${m.code}`, m.code === 'elsewhere' || m.code === 'old_version'); }
      });
      ws.onerror = () => finish(false, 'ws error');
      ws.onclose = guard('手機', (e) => {
        if (phone.ws !== ws) return;
        if (e.code === 1008 && e.reason !== 'hello_timeout' && e.reason !== 'rate_limited') phone.accepted = null;
        if (done) dropped(phone, e.code); // 連上過（沒連成的已經拿掉 onclose）
        else finish(false, `close ${e.code}`);
      });
      setTimeout(() => finish(false, 'welcome timeout'), timeoutMs);
    });
  }

  /** 手機收到問答畫面：記出題訊號延遲；作答中就排定在作答時間內隨機一刻作答（照手機的做法用伺服器時間）。 */
  function onPhoneQuiz(phone, v, t) {
    if (!v) return;
    phone.phase = v.phase;
    if (qs && v.idx === qs.idx && (v.phase === 'ready' || v.phase === 'open') && !qs.got.has(phone)) qs.got.set(phone, t - qs.t0);
    if (v.phase !== 'open' || !qs || v.idx !== qs.idx || phone.answeredRound === v.round || !v.q || v.at === undefined || v.end === undefined) return;
    phone.answeredRound = v.round;
    const span = Math.max(0, v.end - v.at - 2500);
    const target = v.at + 500 + Math.random() * span; // 開始後 0.5 秒到截止前 2 秒
    const delay = Math.max(0, target - (Date.now() + (phone.offset ?? 0)));
    const answers = qs.answers;
    setTimeout(guard('作答', () => {
      const first = Date.now() + (phone.offset ?? 0); // 按下答案的伺服器時間（估）
      const ans = { id: crypto.randomUUID(), q: v.round, c: Math.floor(Math.random() * v.q.options.length), ms: Math.max(0, Math.round(first - v.at)),
        inTime: false, tx: false, restored: false, outcome: null, last: null, msgs: {}, timer: null, send: () => {} };
      phone.ans = ans;
      answers.push(ans);
      // 還沒收到確認：每 2 秒用同一個編號再送（照手機的做法），收到 ok 或 no 就停
      const send = () => {
        if (ans.outcome || (phone.phase !== 'open' && phone.phase !== 'closing')) return;
        if (phone.ws.readyState !== WebSocket.OPEN) return; // 斷線中：連回來後的下一次重送補上
        phone.ws.send(JSON.stringify({ t: 'answer', q: ans.q, c: ans.c, id: ans.id, ms: ans.ms }));
        if (!ans.tx) { ans.tx = true; ans.inTime = Date.now() + (phone.offset ?? 0) < v.end; } // 第一次真的送出去的時間（斷線中按的，連回來才送）
      };
      ans.send = send;
      send();
      ans.timer = setInterval(guard('重送', send), 2000);
    }), delay);
  }
  function onQuizReply(phone, m) {
    const ans = phone.ans;
    ans.msgs[m.t] = (ans.msgs[m.t] ?? 0) + 1;
    ans.last = m.t;
    if (ans.outcome) return; // 已經有結果（ok 之後重複的回覆只計則數）
    if (m.t === 'answer.ok') ans.outcome = 'ok';
    else if (m.t === 'answer.no') ans.outcome = `no:${m.why}`;
    if (ans.outcome) clearInterval(ans.timer);
  }

  /** 跑一場問答：開始 → 每題（出題、等截止、立刻公布答案、立刻進排行榜）→ 頒獎台逐一揭曉 → 結束。 */
  async function runQuiz() {
    const perQuestion = [];
    const headers = { authorization: `Room ${consoleTk}`, 'content-type': 'application/json' };
    let game = null;
    async function post(path, body) {
      const res = await fetch(`${T.http}/api/live/${ev.id}/quiz/${path}`, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
      const j = await res.json().catch(() => ({}));
      if (j.view) quizWatch.seen('http', j.view, now());
      if (!res.ok) {
        const what = `${path === 'start' ? 'start' : body.cmd} http ${res.status}${j.code ? ` ${j.code}` : ''}`;
        throw new Error(`指令失敗：${what}`);
      }
      return j;
    }
    const cmd = (c) => post('command', { game, cmd: c, step: quizWatch.step, epoch: 1 });
    const ofGame = (pred) => (v) => v.game === game && pred(v);
    /** 這一題的答案收尾：還沒拿到 ok / no 的停止重送，依最後的狀態分類。 */
    function finalize(rec) {
      if (rec.finalized) return;
      rec.finalized = true;
      rec.signalMs = [...qs.got.values()];
      for (const a of qs.answers) {
        clearInterval(a.timer);
        const k = answerKind(a);
        if (k === null) continue; // 沒真的送出去：不算送出，仍留在分母
        rec.sent += 1;
        rec.outcomes[k] = (rec.outcomes[k] ?? 0) + 1;
        if (k === 'ok' && a.inTime) rec.okInTime += 1;
        for (const [kind, n] of Object.entries(a.msgs)) rec.replyMessages[kind] = (rec.replyMessages[kind] ?? 0) + n;
      }
    }
    let aborted = null;
    let rec = null;
    try {
      const lobby = quizWatch.wait('console', (v) => v.phase === 'lobby', 15000);
      game = (await post('start', { quiz: quizId, request: crypto.randomUUID(), epoch: 1, mode: 'solo', top: 5 })).game;
      if (!(await lobby)) throw new Error('控台沒收到問答大廳');
      for (let idx = 0; idx < QUESTIONS; idx++) {
        // 出題時就放進統計：中途失敗的這一題也會留在分母裡
        rec = { idx, phones: sockets.length, signalMs: [], sent: 0, okInTime: 0, outcomes: {}, replyMessages: {}, boardReadyMs: null, boardShowMs: null, done: false };
        perQuestion.push(rec);
        qs = { idx, t0: 0, got: new Map(), answers: [] };
        // 出題訊號：從送出指令起算（含控台到伺服器的時間），到每支手機收到這一題的預備或作答畫面
        const open = quizWatch.wait('console', ofGame((v) => v.idx === idx && v.phase === 'open'), 15000);
        qs.t0 = now();
        await cmd('next');
        const o = await open;
        if (!o) throw new Error(`第 ${idx + 1} 題沒有開始作答`);
        if (idx === 1) for (const p of sockets.slice(0, DROP)) p.ws.close();
        const closed = await quizWatch.wait('console', ofGame((v) => v.idx === idx && v.phase === 'closed'), o.v.end - o.v.at + 20000);
        if (!closed) throw new Error(`第 ${idx + 1} 題沒有截止`);
        // 排行榜算好：截止 + 寬限之後，到控台收到「截止」（計分完成、排行榜已算好）
        rec.boardReadyMs = closed.wall + consoleOffset - (closed.v.end + GRACE_MS);
        rec.serverCount = closed.v.count ?? 0;
        rec.missing = closed.v.missing ?? 0;
        // 伺服器自己量的各段毫秒數：late 晚開始、collect 收答案、record 寫資料庫、standings 算排名
        rec.took = closed.v.took ?? null;
        // 截止後立刻公布答案、立刻進排行榜
        const reveal = quizWatch.wait('console', ofGame((v) => v.idx === idx && v.phase === 'reveal'), 10000);
        await cmd('next');
        if (!(await reveal)) throw new Error(`第 ${idx + 1} 題沒有公布答案`);
        const isBoard = ofGame((v) => v.idx === idx && v.phase === 'board' && Array.isArray(v.board));
        const board = quizWatch.wait('console', isBoard, 10000);
        const stageBoard = stageWs ? quizWatch.wait('stage', isBoard, 10000) : Promise.resolve(null);
        const tb = now();
        await cmd('next');
        const [b, sb] = await Promise.all([board, stageBoard]);
        rec.boardShowMs = sb ? sb.t - tb : null;
        if (!b) throw new Error(`第 ${idx + 1} 題控台沒有排行榜`);
        if (stageWs && !sb) addErr('舞台沒收到排行榜');
        finalize(rec);
        rec.done = true;
        await sleep(1000);
      }
      // 頒獎台：每按一次揭曉一個名次，都揭曉了再按一次結束（頒獎台不能用 end）
      for (let k = 0; k < 6 && quizWatch.last.console?.phase !== 'ended'; k++) {
        const s0 = quizWatch.step;
        const next = quizWatch.wait('console', ofGame((v) => v.step > s0), 10000);
        await cmd('next');
        if (!(await next)) throw new Error('頒獎台沒有前進');
        await sleep(500);
      }
      if (quizWatch.last.console?.phase !== 'ended') throw new Error('問答沒有結束');
    } catch (e) {
      aborted = String(e?.message ?? e).slice(0, 120);
      addErr(`問答中止：${aborted}`);
      if (rec && qs) finalize(rec);
      // 盡量收尾：能結束就結束（作答中、頒獎台不能 end）
      if (game) await cmd('end').catch(() => {});
    }
    qs = null;
    await sleep(1000);
    // 對帳：每題 ok 數 = 伺服器的作答數 = 資料庫的筆數
    let db = null;
    if (game) {
      try {
        db = {};
        for (const r of await T.sql(`select idx, count(*)::int as n from quiz_answers where game_id = '${game}' group by idx`)) db[r.idx] = r.n;
      } catch (e) { addErr(`資料庫對帳失敗：${String(e.message).slice(0, 60)}`); db = null; }
    }
    for (const m of crossCheck(perQuestion, db)) addErr(m);
    return { ...quizStats({ planned: QUESTIONS, phones: sockets.length, perQuestion }), ended: quizWatch.last.console?.phase === 'ended', dbAnswers: db, ...(aborted ? { aborted } : {}) };
  }

  const tJoin = now();
  let lastJoinAt = tJoin;
  await Promise.all(Array.from({ length: N }, (_, i) => sleep((RAMP_MS * i) / N).then(() => joinOne(i + 1))));
  report.join = {
    durationSec: Math.round((now() - tJoin) / 100) / 10,
    lastJoinSec: Math.round((lastJoinAt - tJoin) / 100) / 10, // 最後一支成功加入的手機在開始後幾秒收到 welcome
    successRate: join.ok / N,
    ok: join.ok, sessionFail: join.sessionFail, wsFail: join.wsFail, errors: join.errors,
    joinMs: summary(join.joinMs), // 每支手機：出發到收到 welcome
    sessionMs: summary(join.sessionMs), welcomeMs: summary(join.welcomeMs),
    shards: shardsUsed.size,
  };
  console.log('加入', JSON.stringify(report.join));

  // ---------------------------------------------------------------- 廣播
  section = 'broadcast';
  const consoleSeq = new Map(); // seq -> 送出時間
  let lastSeq = 0;
  let lastScene = null;
  consoleWs.onmessage = guard('控台', (e) => {
    const m = JSON.parse(e.data);
    if (m.t === 'scene') { consoleSeq.set(m.seq, sendAt); lastSeq = m.seq; }
    else if (m.t === 'quiz') quizWatch.seen('console', m.v, now());
    else if (m.t === 'party') quizWatch.seen('party', m.v, now());
    else if (m.t === 'error') addErr(`控台 error:${m.code}`);
  });
  consoleWs.onclose = guard('控台', (e) => { if (section !== 'done') addErr(`控台斷線 ${e.code}`); });
  let sendAt = 0;
  for (let r = 0; r < ROUNDS; r++) {
    sendAt = now();
    lastScene = r % 2 === 0 ? 'welcome' : 'standby';
    consoleWs.send(JSON.stringify({ t: 'scene', s: lastScene }));
    await sleep(2000);
  }
  const bLat = [];
  let delivered = 0;
  for (const [seq, t0] of consoleSeq) for (const t of recv.get(seq) ?? []) { bLat.push(t - t0); delivered += 1; }
  report.broadcast = { rounds: consoleSeq.size, expected: consoleSeq.size * join.ok, delivered, deliveryRate: delivered / (consoleSeq.size * join.ok || 1), latencyMs: summary(bLat) };
  if (consoleSeq.size < ROUNDS) addErr(`廣播：控台只收到 ${consoleSeq.size}/${ROUNDS} 回合`);
  if (report.broadcast.expected > delivered) addErr('廣播沒送到', report.broadcast.expected - delivered);
  console.log('廣播', JSON.stringify(report.broadcast));

  if (QUESTIONS > 0) {
    // ---------------------------------------------------------------- 真的跑一場問答（AC-SCL-01）
    section = 'quiz';
    report.quiz = await runQuiz();
    console.log('問答', JSON.stringify({ ...report.quiz, perQuestion: undefined }));
    for (const q of report.quiz.perQuestion) console.log('  第', q.i, '題', JSON.stringify(q));
  } else if (PLAY.length) {
    section = 'games';
    report.games = await runGames(PLAY, {
      http: T.http, eventId: ev.id, headers: { authorization: `Room ${consoleTk}`, 'content-type': 'application/json' }, phones: sockets, songs: SONGS, addErr,
      watch: async (pred, ms) => (quizWatch.last.party && pred(quizWatch.last.party) ? quizWatch.last.party : (await quizWatch.wait('party', pred, ms))?.v ?? null),
      onPhotos: (f) => { onPhotos = f; }, tableOf: (p) => Math.floor((p.short - 1) / TABLE_SIZE) + 1,
    });
    for (const [k, v] of Object.entries(report.games)) console.log('遊戲', k, JSON.stringify({ ...v, perRound: undefined }));
  } else {
    // ---------------------------------------------------------------- 假作答（沒有出題，伺服器回「已截止」；量分片收答案、回覆的來回時間）
    section = 'answers';
    let answersSent = 0;
    for (let r = 0; r < ROUNDS; r++) {
      for (const s of sockets) {
        const id = randomBytes(6).toString('hex');
        setTimeout(() => {
          try { s.sent.set(id, now()); s.ws.send(JSON.stringify({ t: 'answer', q: r, c: r % 4, id })); answersSent += 1; } catch {}
        }, (randomBytes(2).readUInt16BE(0) / 65536) * 1000);
      }
      await sleep(3000);
    }
    await sleep(2000);
    report.answers = { sent: answersSent, replied: ackCount, replyRate: ackCount / (answersSent || 1), replyMessages: ackKinds, replyMs: summary(acks) };
    console.log('作答', JSON.stringify(report.answers));
  }

  // ---------------------------------------------------------------- 重連風暴：同時切斷，立刻重連
  {
    section = 'storm';
    // 分母是加入成功的每一支手機；風暴前就斷掉的也要重連，連不回來算失敗
    const deadBefore = sockets.filter((p) => p.ws.readyState !== WebSocket.OPEN).length;
    for (const p of sockets) { p.stopAlive?.(); p.ws.onclose = null; p.ws.onerror = null; try { p.ws.close(); } catch {} }
    const tStorm = now();
    const limitedBefore = limited;
    const inTime = () => now() - tStorm < 30_000;
    const results = await Promise.all(sockets.map(async (p) => {
      const r = await reconnect(p, { renew: (x) => getSession(x.short), connect: (x, reused) => connect(x, 20000, reused), active: inTime, sleep });
      const ms = now() - tStorm;
      return { ok: r.ok && ms <= 30_000, why: r.why === 'stopped' || r.ok ? '30 秒內沒連回來' : r.why, ms };
    }));
    // 回來的都收得到下一次廣播：送一個和目前不同的場景，數收到的不同手機
    const seqBefore = lastSeq;
    sendAt = now();
    consoleWs.send(JSON.stringify({ t: 'scene', s: lastScene === 'welcome' ? 'standby' : 'welcome' }));
    await sleep(3000);
    const after = [...consoleSeq.keys()].filter((q) => q > seqBefore);
    const gotPhones = after.length ? (recvBy.get(after[0])?.size ?? 0) : 0;
    const durationSec = Math.round((now() - tStorm) / 100) / 10;
    // 背景換新憑證（得獎、報到狀態跟著更新）：等到全部換完，最多 150 秒
    const back = sockets.filter((_, i) => results[i].ok); // 只看 30 秒內連回來的那一批
    const refreshed = () => back.filter((p) => p.renewedAt > tStorm);
    while (refreshed().length < back.length && now() - tStorm < 240_000) await sleep(500);
    report.reconnect = {
      ...stormStats({ joined: sockets.length, deadBefore, results, gotPhones }),
      stateRefresh: { note: '參考：連回來之後多久換到新憑證、補齊得獎與報到狀態', expected: back.length, done: refreshed().length, limited: limited - limitedBefore, ms: summary(refreshed().map((p) => p.renewedAt - tStorm)) },
      durationSec,
      note: '時間從切斷那一刻算起，含重連前的等待與這台電腦同時建立所有連線的處理時間；風暴的失敗不算進 errorCount（另見 AC-SCL-05）',
    };
    console.log('重連風暴', JSON.stringify(report.reconnect));
  }
  section = 'done';
  report.tokensRenewed = renewed;
  report.sessionLimited = limited;
  // 伺服器記下的錯誤（error_events）：這場活動有任何一筆都算錯誤
  try {
    for (const r of await T.sql(`select source, path, name, sum(count)::int as n from error_events where event_id = '${ev.id}' group by 1, 2, 3`)) {
      addErr(`伺服器錯誤 ${r.source} ${r.path} ${r.name}`, r.n);
    }
  } catch (e) { addErr(`查伺服器錯誤失敗：${String(e.message).slice(0, 60)}`); }
  consoleWs.close();
  stageWs?.close();
} catch (e) {
  addErr(`程式中止：${String(e?.message ?? e).slice(0, 100)}`);
  console.error('程式中止：', e?.message ?? e);
} finally {
  section = 'done';
  await finish();
}

/** 收尾：關連線、刪測試資料、算判定、寫報告。exit 1：判定沒過、中途中止或清理失敗。 */
function finish() {
  finishing ??= finishReport();
  return finishing;
}
async function finishReport() {
  for (const s of sockets) try { s.stopAlive?.(); s.ws.onclose = null; s.ws.close(); } catch {}
  report.drops = dropStats(structuredClone(drops), summary);
  report.cleanedUp = await cleanup();
  if (!report.cleanedUp) {
    report.leftover = { orgId: org.id, eventCode: code };
    console.error(`沒刪乾淨：組織 ${org.id}。之後執行 --cleanup --yes 補刪。`);
  }
  // 房間物件（EventRoom、RoomShard）裡的暫存（狀態、答案批次）不會跟著刪，量很小；T19 的資料到期清除會處理。
  report.errors = errors;
  report.errorCount = errorCount(errors);
  report.errorNote = '整場的錯誤：加入失敗、廣播沒送到、舞台連不上、加入後到重連風暴前的手機斷線（連回來也算）、問答期間的錯誤訊息、重啟跡象、對帳不符、伺服器 error_events；不含自助報到與重連風暴（各自另有統計）';
  if (QUESTIONS > 0) report.verdict = verdict(report);
  report.finishedAt = new Date().toISOString();
  mkdirSync(new URL('./reports/', import.meta.url), { recursive: true });
  const file = new URL(`./reports/${report.startedAt.replace(/[:.]/g, '-')}-${o.target}-n${N}-r${ROSTER}.json`, import.meta.url);
  writeFileSync(file, JSON.stringify(report, null, 2) + '\n');
  console.log('中途斷線', JSON.stringify({ ...report.drops, list: undefined }));
  console.log('錯誤', report.errorCount, JSON.stringify(errors));
  if (report.verdict) {
    console.log(`判定 ${report.verdict.ac}：${report.verdict.pass ? '通過' : '沒過'}`);
    for (const c of report.verdict.checks) console.log(`  ${c.pass ? '✓' : c.gate === false ? '·' : '✗'} ${c.name}：${JSON.stringify(c.value)}（${c.target}）`);
  }
  console.log('測試資料已刪除：', report.cleanedUp, '報告：', file.pathname.split('/').slice(-3).join('/'));
  const failed = !report.cleanedUp || (PLAY.length > 0 && report.errorCount > 0) || (report.verdict && !report.verdict.pass) || Object.keys(errors).some((k) => k.startsWith('程式'));
  process.exit(failed ? 1 : 0);
}
