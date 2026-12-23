// 模擬手機斷線後自動重連：做法和真手機（packages/protocol/src/client.ts 的 connectRoom）一樣，並記下每一次斷線。
// 等待時間由 scripts/test/loadgen-phone.test.ts 和真手機的程式比對，那邊改了這裡沒跟上，測試會失敗。

/** 每隔多久送一次 ping、多久沒收到任何東西就當作斷線（和真手機一樣）。 */
export const HEARTBEAT_MS = 20_000;
export const SILENCE_LIMIT_MS = 45_000;

/** 第 attempt 次重連前要等多久：先 0.5～1.5 秒，之後每次加倍、上限 10 秒，都加抖動。 */
export function retryDelayMs(attempt, random = Math.random) {
  const base = attempt === 0 ? 500 + random() * 1000 : Math.min(10_000, 1000 * 2 ** attempt);
  return base * (0.75 + random() * 0.5);
}

/**
 * 重連到成功為止。每一次都先換新憑證（renew）再連線（connect），和真手機一樣。
 * - renew(phone)：回傳新的憑證資料；丟出 { fatal: true } 的錯誤表示不必再試（個人碼失效）。
 * - connect(phone)：回傳 { ok, why, fatal }；fatal 表示伺服器要它別再連（別支手機已開啟、版本太舊）。
 * - active()：這一段測試還在跑嗎；不是就停手，不碰手機的連線（重連風暴、收尾會接手）。
 * 回傳 { ok, attempts, why }；停手時 ok 是 false、why 是 'stopped'。
 */
export async function reconnect(phone, { renew, connect, active, sleep, random = Math.random }) {
  for (let attempt = 0; ; attempt++) {
    await sleep(retryDelayMs(attempt, random));
    if (!active()) return { ok: false, attempts: attempt, why: 'stopped' };
    let s;
    try {
      s = await renew(phone);
    } catch (e) {
      if (e?.fatal) return { ok: false, attempts: attempt + 1, why: String(e.message) };
      continue;
    }
    if (!active()) return { ok: false, attempts: attempt + 1, why: 'stopped' };
    phone.s = s;
    const r = await connect(phone);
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
  return {
    count: list.length, phones: new Set(list.map((d) => d.phone)).size,
    back: back.length, notBack: list.length - back.length, backMs: summary(back.map((d) => d.backMs)),
    byCode: tally(list, (d) => d.code), bySection: tally(list, (d) => d.section), byShard: tally(list, (d) => d.shard),
    byQuestion: tally(list, (d) => d.question),
    bursts: bursts.map(({ shardSet, ...b }) => ({ ...b, shards: shardSet.size })),
    list,
  };
}
