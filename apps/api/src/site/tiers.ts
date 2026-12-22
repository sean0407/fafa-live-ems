import type { TierKey } from '@fafa/core';

/**
 * 官網要顯示「哪些級距開放自助下單」。官網的人多，資料庫連線是活動現場在用的，所以：
 * - 同一台主機 keepMs 內只問一次；有人正在問時，其他請求先用上次的結果（不共用同一個 Promise：
 *   Workers 不允許一個請求等另一個請求的連線）。
 * - 最多等 timeoutMs；問不到就沿用上次的結果，從來沒問到過才當成都沒開放（顯示「請洽詢」）。頁面一定打得開。
 * - 問不到也算問過，同樣隔 keepMs 再問，資料庫有狀況時不會每個請求都去連。
 */
export function openTierCache(options: { keepMs?: number; timeoutMs?: number; now?: () => number } = {}) {
  const { keepMs = 10_000, timeoutMs = 2_500, now = Date.now } = options;
  let last: ReadonlySet<TierKey> | null = null;
  let checkedAt = -Infinity;
  let askingUntil = -Infinity;
  return async (ask: () => Promise<ReadonlySet<TierKey>>): Promise<ReadonlySet<TierKey>> => {
    const t = now();
    if (t - checkedAt < keepMs || (last && t < askingUntil)) return last ?? new Set();
    askingUntil = t + timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      last = await Promise.race([
        ask(),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); }),
      ]);
    } catch {
      // 沿用上次的結果
    } finally {
      clearTimeout(timer);
      checkedAt = now();
      askingUntil = -Infinity;
    }
    return last ?? new Set();
  };
}
