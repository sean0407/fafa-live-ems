import { useCallback, useEffect, useRef, useState, type MouseEvent, type RefObject } from 'react';

/** 焦點換過去之前先等一下：連按兩下 Enter 時，第二下不會按到剛出現的「確定開始」或「揭曉」。 */
export const NEXT_FOCUS_MS = 400;
/** 下一步的按鈕最多等幾次（約 4 秒）：之後才冒出來的不搶焦點 */
const MAX_TRIES = 10;

/** 只用鍵盤時（按 Enter、空白鍵產生的點擊 detail 是 0），按下去的按鈕常常不見或變成不能按，焦點會掉到整頁最上面。 */
const lost = (el: Element | null): boolean => !el || el === document.body || !el.isConnected || (el as HTMLButtonElement).disabled === true;

/**
 * 鍵盤按完一步，焦點接到下一步：box 裡標了 data-focus 的那一格，沒有就是主要按鈕。
 * 兩種都沒有就不接（不能接到「收起」「作廢」這類按鈕：多按一次 Enter 會把得獎者收掉），等一下還是沒有就算了。
 * 只在鍵盤操作、而且焦點真的掉了的時候才動；用滑鼠的、焦點已經在別處的都不動；下一步在畫面外才捲過去。
 * ready：伺服器回應了、按鈕可以按了。Enter 還按著時不動（按著會一直重複觸發）。
 */
export function useNextFocus(box: RefObject<HTMLElement | null>, ready: boolean): (e: MouseEvent) => void {
  const [turn, setTurn] = useState(0);
  const held = useRef(false);
  useEffect(() => {
    const down = (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') held.current = true; };
    const up = () => { held.current = false; };
    window.addEventListener('keydown', down, true);
    window.addEventListener('keyup', up, true);
    window.addEventListener('blur', up);
    return () => { window.removeEventListener('keydown', down, true); window.removeEventListener('keyup', up, true); window.removeEventListener('blur', up); };
  }, []);
  useEffect(() => {
    if (turn === 0 || !ready) return;
    let tries = 0;
    const t = setInterval(() => {
      if (held.current) return;
      if (lost(document.activeElement)) {
        const find = (q: string) => box.current?.querySelector<HTMLElement>(q) ?? null;
        const next = find('[data-focus]:not(:disabled)') ?? find('.next button.primary:not(:disabled)');
        if (!next) { if ((tries += 1) >= MAX_TRIES) setTurn(0); return; }
        next.focus({ preventScroll: true });
        // 手機上下排、右邊自己捲的時候，下一步可能在畫面外：看不到就不能讓人按 Enter
        const at = next.getBoundingClientRect();
        const seen = document.elementFromPoint(at.left + at.width / 2, at.top + at.height / 2);
        if (!seen || !next.contains(seen)) next.scrollIntoView({ block: 'center' });
      }
      setTurn(0);
    }, NEXT_FOCUS_MS);
    return () => clearInterval(t);
  }, [turn, ready, box]);
  return useCallback((e: MouseEvent) => {
    if (e.detail === 0 && (e.target as Element).closest('button')) setTurn((n) => n + 1);
  }, []);
}
