import { STAGE_TEXTS } from '@fafa/core/stage-custom';
import { useEffect, useRef, useState } from 'react';
import type { StageBoard } from '@fafa/protocol';
import { titleSize } from '@fafa/core/color';
import { prizeSource, winnerLine, type WinnerDisplay } from '@fafa/core/winner';
import { columns, nameUnits } from '@fafa/ui/stage-fit';
export { StageRules } from '@fafa/ui/stage-rules';
import { prizeUnits, reelFit, ReelSub, useNameCell } from '@fafa/ui/stage-draw';
import { FitName } from '@fafa/ui/stage-name';
import type { EventLook } from './look';

/** 得獎者總覽一頁幾位：比揭曉畫面少，放得下完整的名字與部門（反正會輪播）。 */
export const BOARD_PER_PAGE = 20;
/** 得獎者總覽一頁停幾秒。 */
const PAGE_MS = 8_000;
/** 得獎者總覽開著時多久重新讀一次（控台作廢了誰、或剛揭曉新的一輪）。 */
const BOARD_REFRESH_MS = 15_000;
const BOARD_FETCH_TIMEOUT_MS = 8_000;

/** old：規則改過了，畫面上還是原本的 */
export interface HeldBoard extends StageBoard { old?: boolean }
/**
 * 舞台讀「抽獎規則」與「得獎者總覽」的資料（AC-DRW-13）。active 是 false 時不讀。
 * 讀不到時留著上一次的（網路閃一下，畫面不要變空的）。
 */
export function useStageBoard(eventId: string, active: boolean, token: () => Promise<string>, look: Pick<EventLook, 'running' | 'puts'>, /** 救場中：收起來還是同一個畫面 */ rescue: boolean): HeldBoard | null {
  const [board, setBoard] = useState<HeldBoard | null>(null);
  // 規則文字也是外觀的一部分（AC-ONE-09）：正式進行中改了，按「更新大螢幕」或換畫面才換。得獎者照常更新
  const rules = useRef<{ lines: string[]; puts: number | undefined } | null>(null);
  const running = useRef(look.running);
  running.current = look.running;
  useEffect(() => { if (!active && !rescue) rules.current = null; }, [active, rescue]);
  useEffect(() => {
    // 收起來就清掉：下次打開不會先閃出舊名單（之後可能有人被作廢）
    if (!active) { setBoard(null); return; }
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    let abort: AbortController | null = null;
    const load = async () => {
      abort = new AbortController();
      const giveUp = setTimeout(() => abort?.abort(), BOARD_FETCH_TIMEOUT_MS);
      try {
        const res = await fetch(`/api/live/${eventId}/stage/board`, { method: 'POST', headers: { authorization: `Room ${await token()}` }, signal: abort.signal });
        if (res.ok) {
          const v = (await res.json()) as StageBoard;
          if (!stop) {
            const kept = rules.current;
            if (!kept || !running.current || kept.puts !== look.puts) rules.current = { lines: v.rules, puts: look.puts };
            const lines = rules.current!.lines;
            setBoard({ ...v, rules: lines, old: JSON.stringify(lines) !== JSON.stringify(v.rules) });
          }
        } else if (res.status === 401 && !stop) {
          // 沒有權限了（配對解除、被移除）：不留舊名單
          setBoard(null);
        }
      } catch { /* 下一次再讀 */ } finally {
        clearTimeout(giveUp);
      }
      if (!stop) timer = setTimeout(() => void load(), BOARD_REFRESH_MS);
    };
    void load();
    return () => { stop = true; clearTimeout(timer); abort?.abort(); };
  }, [eventId, active, look.puts]);
  return board;
}

interface WinnersPage { prize: string; source: string | null; total: number; list: StageBoard['winners'][number]['list']; part: number; parts: number }

/** 每個獎項的得獎者切成一頁一頁（一頁最多 BOARD_PER_PAGE 位）。 */
export function winnersPages(board: StageBoard): WinnersPage[] {
  return board.winners.flatMap((g) => {
    const parts = Math.max(1, Math.ceil(g.list.length / BOARD_PER_PAGE));
    return Array.from({ length: parts }, (_, i) => ({
      prize: g.prize, source: prizeSource(g.kind), total: g.list.length, list: g.list.slice(i * BOARD_PER_PAGE, (i + 1) * BOARD_PER_PAGE), part: i + 1, parts,
    }));
  });
}

/** 得獎者總覽：依獎項列出已揭曉、沒作廢的得獎者，超過一頁自動輪播。顯示格式（遮名、部門、末三碼）跟揭曉畫面一樣。 */
export function StageWinners({ board, display, title = STAGE_TEXTS.winners.was }: { /** 主辦自己改的標題 */ title?: string | undefined; board: StageBoard | null; display: WinnerDisplay }) {
  const pages = board ? winnersPages(board) : [];
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (pages.length <= 1) return;
    const t = setInterval(() => setTick((x) => x + 1), PAGE_MS);
    return () => clearInterval(t);
  }, [pages.length]);
  const page = pages.length > 0 ? pages[tick % pages.length]! : null;
  const n = page?.list.length ?? 0;
  const [grid, cell] = useNameCell(n);
  return (
    <div className="stage-panel draw board-winners" data-testid="stage-winners" data-phase="revealed" data-settled="true"
      data-dense={n > 20} data-few={n > 0 && n <= 3 ? '' : undefined} data-wide={page ? '' : undefined} data-pages={pages.length}>
      <div className="stage-card" data-band="得獎" data-stub={page ? undefined : 'none'}>
        {page ? (
          <>
            <div className="card-stub" data-backdrop="--stub-bg">
              {page.source && <span className="draw-label" data-testid="winners-source">{page.source}</span>}
              <p className="draw-prize" data-testid="winners-prize" data-size={titleSize(page.prize)} style={prizeUnits(page.prize)}>{page.prize}</p>
              <p className="stage-sub">
                得獎者 <strong>{page.total}</strong> 位{page.parts > 1 && `（${page.part}／${page.parts}）`}
                {pages.length > 1 && <span data-testid="winners-page">・第 {(tick % pages.length) + 1}／{pages.length} 頁</span>}
              </p>
            </div>
            <div className="card-body">
              <ul key={tick} className="draw-grid" data-cols={columns(n)} data-few={n <= 3 ? '' : undefined} ref={grid} data-testid="winners-list">
                {page.list.map((w, i) => {
                  const line = winnerLine(w, display);
                  const fit = n <= 3 ? null : reelFit(line.name, cell, line.no ? 'no' : line.dept && n <= 10 ? 'dept' : null);
                  return (
                    <li key={i} className="reel" data-testid="board-winner" data-split={fit?.rest ? '' : undefined}>
                      {fit ? <FitName fit={fit} cell={cell} /> : <span style={{ '--u': nameUnits(line.name) } as React.CSSProperties}>{line.name}</span>}
                      <ReelSub line={line} count={n} />
                    </li>
                  );
                })}
              </ul>
            </div>
          </>
        ) : (
          <div className="card-body">
            <p className="stage-title" data-size="m">{title}</p>
            <p className="stage-sub" data-testid="winners-empty">{board ? '還沒有揭曉的得獎者' : '\u00a0'}</p>
          </div>
        )}
      </div>
    </div>
  );
}
