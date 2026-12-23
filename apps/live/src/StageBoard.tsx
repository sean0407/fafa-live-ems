import { useEffect, useState } from 'react';
import type { StageBoard } from '@fafa/protocol';
import { titleSize } from '@fafa/core/color';
import { winnerLine, type WinnerDisplay } from '@fafa/core/winner';
import { columns, nameUnits } from '@fafa/ui/stage-fit';
import { ReelSub, WINNERS_PER_PAGE } from '@fafa/ui/stage-draw';

/** 得獎者總覽一頁停幾秒。 */
const PAGE_MS = 8_000;
/** 得獎者總覽開著時多久重新讀一次（控台作廢了誰、或剛揭曉新的一輪）。 */
const BOARD_REFRESH_MS = 15_000;
const BOARD_FETCH_TIMEOUT_MS = 8_000;

/**
 * 舞台讀「抽獎規則」與「得獎者總覽」的資料（AC-DRW-13）。active 是 false 時不讀。
 * 讀不到時留著上一次的（網路閃一下，畫面不要變空的）。
 */
export function useStageBoard(eventId: string, active: boolean, token: () => Promise<string>): StageBoard | null {
  const [board, setBoard] = useState<StageBoard | null>(null);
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
          if (!stop) setBoard(v);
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
  }, [eventId, active]);
  return board;
}

/** 字多（或行多）時字小一點：每行至少算 30 個字的高度。 */
export const rulesSize = (lines: string[]): 'm' | 's' | undefined => {
  const load = lines.reduce((n, l) => n + Math.max(30, [...l].length), 0);
  return load > 260 ? 's' : load > 170 ? 'm' : undefined;
};

/** 抽獎規則：依活動設定自動產生（要不要在場、能不能重複中獎、怎麼領獎），主辦可以改文字。 */
export function StageRules({ lines }: { lines: string[] | null }) {
  return (
    <div className="stage-panel rules" data-testid="stage-rules">
      <div className="stage-card" data-band="規則" data-stub="none">
        <div className="card-body rules-body">
          {/* 字多時收起大標題（刊頭已經寫「規則」），把空間留給規則 */}
          {(!lines || rulesSize(lines) !== 's') && <p className="stage-title" data-size={lines && rulesSize(lines) ? 'l' : 'm'}>抽獎規則</p>}
          {lines && (
            <ol className="rules-list" data-testid="rules-list" data-n={lines.length} data-size={rulesSize(lines)}>
              {lines.map((l, i) => <li key={i}>{l}</li>)}
            </ol>
          )}
        </div>
      </div>
    </div>
  );
}

interface WinnersPage { prize: string; total: number; list: StageBoard['winners'][number]['list']; part: number; parts: number }

/** 每個獎項的得獎者切成一頁一頁（一頁最多 WINNERS_PER_PAGE 位，和揭曉畫面一樣）。 */
export function winnersPages(board: StageBoard): WinnersPage[] {
  return board.winners.flatMap((g) => {
    const parts = Math.max(1, Math.ceil(g.list.length / WINNERS_PER_PAGE));
    return Array.from({ length: parts }, (_, i) => ({
      prize: g.prize, total: g.list.length, list: g.list.slice(i * WINNERS_PER_PAGE, (i + 1) * WINNERS_PER_PAGE), part: i + 1, parts,
    }));
  });
}

/** 得獎者總覽：依獎項列出已揭曉、沒作廢的得獎者，超過一頁自動輪播。顯示格式（遮名、部門、末三碼）跟揭曉畫面一樣。 */
export function StageWinners({ board, display }: { board: StageBoard | null; display: WinnerDisplay }) {
  const pages = board ? winnersPages(board) : [];
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (pages.length <= 1) return;
    const t = setInterval(() => setTick((x) => x + 1), PAGE_MS);
    return () => clearInterval(t);
  }, [pages.length]);
  const page = pages.length > 0 ? pages[tick % pages.length]! : null;
  const n = page?.list.length ?? 0;
  return (
    <div className="stage-panel draw board-winners" data-testid="stage-winners" data-phase="revealed" data-settled="true"
      data-dense={n > 20} data-few={n > 0 && n <= 3 ? '' : undefined} data-wide={page ? '' : undefined} data-pages={pages.length}>
      <div className="stage-card" data-band="得獎" data-stub={page ? undefined : 'none'}>
        {page ? (
          <>
            <div className="card-stub" data-backdrop="--stub-bg">
              <p className="draw-prize" data-testid="winners-prize" data-size={titleSize(page.prize)}>{page.prize}</p>
              <p className="stage-sub">
                得獎者 <strong>{page.total}</strong> 位{page.parts > 1 && `（${page.part}／${page.parts}）`}
                {pages.length > 1 && <span data-testid="winners-page">・第 {(tick % pages.length) + 1}／{pages.length} 頁</span>}
              </p>
            </div>
            <div className="card-body">
              <ul key={tick} className="draw-grid" data-cols={columns(n)} data-few={n <= 3 ? '' : undefined} data-testid="winners-list">
                {page.list.map((w, i) => {
                  const line = winnerLine(w, display);
                  return (
                    <li key={i} className="reel" data-testid="board-winner">
                      <span style={n <= 3 ? ({ '--u': nameUnits(line.name) } as React.CSSProperties) : undefined}>{line.name}</span>
                      <ReelSub line={line} showDept={n <= 20} />
                    </li>
                  );
                })}
              </ul>
            </div>
          </>
        ) : (
          <div className="card-body">
            <p className="stage-title" data-size="m">得獎者總覽</p>
            <p className="stage-sub" data-testid="winners-empty">{board ? '還沒有揭曉的得獎者' : '\u00a0'}</p>
          </div>
        )}
      </div>
    </div>
  );
}
