import { maskName } from '@fafa/core';
import type { DrawView, StageBoard } from '@fafa/protocol';

/**
 * 離線時控台給舞台視窗的抽獎與得獎者總覽：選了遮名就先遮好再送，和線上一樣「全名不到舞台」（AC-DRW-12）。
 * 還讀不到設定時當作要遮。控台自己的畫面不經過這裡，照樣看全名。
 */
export function maskForStage<T extends { draw: DrawView | null; board: StageBoard | null }>(local: T, mask: boolean | undefined): T {
  if (mask === false) return local;
  const { draw, board } = local;
  return {
    ...local,
    draw: !draw || draw.phase === 'ready' ? draw
      : draw.phase === 'spinning' ? { ...draw, sample: draw.sample.map(maskName) }
      : { ...draw, winners: draw.winners.map((w) => ({ ...w, n: maskName(w.n) })) },
    board: board && { ...board, winners: board.winners.map((g) => ({ ...g, list: g.list.map((w) => ({ ...w, n: maskName(w.n) })) })) },
  };
}
