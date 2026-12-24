import type { TierKey } from '@fafa/core';
import { DEFAULT_SITE_STYLE, type SiteStyle } from '@fafa/core/site-style';

/** 官網每一頁要讀資料庫的東西：哪些級距開放自助下單、平台管理員選的風格 */
export interface SiteState { open: ReadonlySet<TierKey>; style: SiteStyle }
export const SITE_FALLBACK: SiteState = { open: new Set(), style: DEFAULT_SITE_STYLE };

/**
 * 官網的人多，資料庫連線是活動現場在用的，所以：
 * - 同一台主機 keepMs 內只問一次；有人正在問時，其他請求先用上次的結果（不共用同一個 Promise：
 *   Workers 不允許一個請求等另一個請求的連線）。
 * - 最多等 timeoutMs；問不到就沿用上次的結果，從來沒問到過才用 fallback（都沒開放、預設風格）。頁面一定打得開。
 * - 問不到也算問過，同樣隔 keepMs 再問，資料庫有狀況時不會每個請求都去連。
 */
export function siteCache(options: { keepMs?: number; timeoutMs?: number; now?: () => number } = {}) {
  const { keepMs = 10_000, timeoutMs = 2_500, now = Date.now } = options;
  let last: SiteState | null = null;
  let checkedAt = -Infinity;
  let askingUntil = -Infinity;
  return async (ask: () => Promise<SiteState>): Promise<SiteState> => {
    const t = now();
    if (t - checkedAt < keepMs || (last && t < askingUntil)) return last ?? SITE_FALLBACK;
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
    return last ?? SITE_FALLBACK;
  };
}
