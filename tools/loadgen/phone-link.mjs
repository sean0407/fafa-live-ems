// 模擬手機斷線後自動重連：做法和真手機（packages/protocol/src/client.ts 的 connectRoom）一樣，並記下每一次斷線。
// 等待時間、ping、換憑證的時機由 scripts/test/loadgen-phone.test.ts 和真手機的程式比對，那邊改了這裡沒跟上，測試會失敗。

/** 每隔多久送一次 ping、多久沒收到任何東西就當作斷線（和真手機一樣）。 */
export const HEARTBEAT_MS = 20_000;
export const SILENCE_LIMIT_MS = 45_000;
/** 憑證到期前多久換新、換不到隔多久再試（和真手機一樣）。憑證只有 10 分鐘，不換的話一場 20 題的後段會被伺服器踢掉。 */
export const REFRESH_BEFORE_MS = 60_000;
export const REFRESH_RETRY_MS = 15_000;
/** 重連時憑證至少還要有這麼久才沿用；沿用的話，連回來之後這段時間內的隨機一刻在背景換新（和真手機一樣）。 */
export const REUSE_MARGIN_MS = 30_000;
export const CATCH_UP_MS = 2000;

const expiryMs = (token) => {
  try { const x = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString()).x; return typeof x === 'number' ? x * 1000 : null; } catch { return null; }
};

/** 伺服器收下憑證（welcome）時記下來：重連時還能不能沿用，用伺服器的時間算。 */
export const accept = (token, serverNow) => { const exp = expiryMs(token); return exp === null ? null : { at: Date.now(), leftMs: exp - serverNow }; };
export const reusable = (accepted) => !!accepted && Date.now() - accepted.at < accepted.leftMs - REUSE_MARGIN_MS;

/**
 * 連上之後維持連線：定時送 ping、太久沒收到東西就當作斷線、憑證到期前在同一條連線換新。
 * - silentMs()：距離上次收到東西多久；onSilent()：判定斷線時呼叫一次（之後不再做任何事）。
 * - renew()：換新的憑證資料 { token }；onRenewed(s)：換到了、已經送給伺服器（收下與否看之後的 welcome）。
 * - onFatal(e)：個人碼已經失效，再換也沒用（之後不再做任何事）。
 * - catchUp：這條連線是沿用舊憑證連回來的，馬上（2 秒內）在背景換新，不等到期前。
 * 回傳停止的函式。
 */
export function keepAlive({ socket, token, silentMs, onSilent, renew, onRenewed, onFatal = () => {}, catchUp = false }) {
  let stopped = false;
  let refreshTimer;
  const heartbeat = setInterval(() => {
    if (silentMs() > SILENCE_LIMIT_MS) { stop(); onSilent(); } else socket.send('ping');
  }, HEARTBEAT_MS);
  function schedule(tk) {
    const exp = expiryMs(tk);
    if (exp !== null) refreshTimer = setTimeout(refresh, Math.max(5000, exp - Date.now() - REFRESH_BEFORE_MS));
  }
  async function refresh() {
    try {
      const s = await renew();
      if (stopped) return;
      socket.send(JSON.stringify({ t: 'hello', v: 1, tk: s.token }));
      onRenewed(s);
      schedule(s.token);
    } catch (e) {
      if (stopped) return;
      if (e?.fatal) { stop(); onFatal(e); } else refreshTimer = setTimeout(refresh, REFRESH_RETRY_MS * (1 + Math.random() * 0.5));
    }
  }
  function stop() {
    stopped = true;
    clearInterval(heartbeat);
    clearTimeout(refreshTimer);
  }
  if (catchUp) refreshTimer = setTimeout(refresh, Math.random() * CATCH_UP_MS); else schedule(token);
  return stop;
}

/** 第 attempt 次重連前要等多久：先 0.5～1.5 秒，之後每次加倍、上限 10 秒，都加抖動。 */
export function retryDelayMs(attempt, random = Math.random) {
  const base = attempt === 0 ? 500 + random() * 1000 : Math.min(10_000, 1000 * 2 ** attempt);
  return base * (0.75 + random() * 0.5);
}

/**
 * 重連到成功為止，和真手機一樣：手上的憑證（phone.accepted）還能沿用就直接連，不能才先換新（renew）。
 * - renew(phone)：回傳新的憑證資料；丟出 { fatal: true } 的錯誤表示不必再試（個人碼失效）。
 * - connect(phone, reused)：回傳 { ok, why, fatal }；伺服器不收憑證時由它把 phone.accepted 清掉；fatal 表示伺服器要它別再連（別支手機已開啟、版本太舊）。
 * - active()：這一段測試還在跑嗎；不是就停手，不碰手機的連線（重連風暴、收尾會接手）。
 * 回傳 { ok, attempts, why }；停手時 ok 是 false、why 是 'stopped'。
 */
export async function reconnect(phone, { renew, connect, active, sleep, random = Math.random }) {
  for (let attempt = 0; ; attempt++) {
    await sleep(retryDelayMs(attempt, random));
    if (!active()) return { ok: false, attempts: attempt, why: 'stopped' };
    const reused = reusable(phone.accepted);
    if (!reused) {
      let s;
      try {
        s = await renew(phone);
      } catch (e) {
        if (e?.fatal) return { ok: false, attempts: attempt + 1, why: String(e.message) };
        continue;
      }
      if (!active()) return { ok: false, attempts: attempt + 1, why: 'stopped' };
      phone.s = s;
    }
    const r = await connect(phone, reused);
    if (r.ok) return { ok: true, attempts: attempt + 1 };
    if (!active()) return { ok: false, attempts: attempt + 1, why: 'stopped' };
    if (r.fatal) return { ok: false, attempts: attempt + 1, why: r.why };
  }
}

const tally = (list, key) => {
  const out = {};
  for (const x of list) { const k = key(x); if (k !== null && k !== undefined) out[k] = (out[k] ?? 0) + 1; }
  return out;
};

/**
 * 斷線紀錄的統計。drops 每一筆：
 *   { at: ISO 時間, sec: 工具開始後幾秒, phone: 名單編號, shard, section, question: 第幾題（不在問答時是 null）, phase,
 *     code: 關閉代碼, openSec: 這條連線開了多久, quietMs: 最後一次收到東西到斷線隔多久,
 *     backMs: 多久後連回來（沒回來是 null）, attempts, why: 沒回來的原因 }
 * interrupted 是還在重連時這一段測試就結束的（why 是 'stopped'，接著由重連風暴重新連線），不算沒連回來。
 * bursts 把相隔不到 5 秒的斷線併成一批：一批很多支，比較像網路或入口出問題；零星分散，比較像單一連線的問題。
 */
export function dropStats(drops, summary) {
  const list = [...drops].sort((a, b) => a.sec - b.sec);
  const bursts = [];
  for (const d of list) {
    const last = bursts.at(-1);
    if (last && d.sec - last.toSec < 5) { last.toSec = d.sec; last.count += 1; last.shardSet.add(d.shard); }
    else bursts.push({ at: d.at, fromSec: d.sec, toSec: d.sec, count: 1, shardSet: new Set([d.shard]) });
  }
  const back = list.filter((d) => d.backMs != null);
  const interrupted = list.filter((d) => d.backMs == null && d.why === 'stopped').length;
  return {
    count: list.length, phones: new Set(list.map((d) => d.phone)).size,
    back: back.length, interrupted, notBack: list.length - back.length - interrupted, backMs: summary(back.map((d) => d.backMs)),
    byCode: tally(list, (d) => d.code), bySection: tally(list, (d) => d.section), byShard: tally(list, (d) => d.shard),
    byQuestion: tally(list, (d) => d.question),
    bursts: bursts.map(({ shardSet, ...b }) => ({ ...b, shards: shardSet.size })),
    list,
  };
}
