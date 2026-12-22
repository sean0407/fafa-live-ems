/**
 * 拉霸第 i 格在第 tick 跳要顯示哪個名字。
 * 每一格每一跳都會換（步距不是名字數的倍數）；沒有名字可以跑時回 null，畫面顯示問號。
 * 這些名字和結果無關，只是動畫。
 */
export function rollingName(names: readonly string[], tick: number, i: number): string | null {
  const n = names.length;
  if (n === 0) return null;
  const step = ((i * 2 + 3) % n) || 1;
  return names[(tick * step + i * 7) % n]!;
}
