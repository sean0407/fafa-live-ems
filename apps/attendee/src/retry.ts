/**
 * 第幾次重試要等多久：2 秒起跳、每次加倍、最多 15 秒；伺服器有說要等多久就至少等那麼久；
 * 再往後加最多 50% 的隨機延遲（只加不減），全場的手機才不會同時重試。
 */
export function retryDelayMs(attempt: number, retryAfterMs: number | undefined, random: number): number {
  const backoff = Math.min(15_000, 2000 * 2 ** Math.min(attempt, 10));
  return Math.round(Math.max(backoff, retryAfterMs ?? 0) * (1 + random * 0.5));
}
