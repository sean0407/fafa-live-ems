import { useEffect } from 'react';

// 填到一半還沒存的：關分頁、重新整理、離開這場活動之前先問一次。
// 換活動裡的分頁不用問：填到一半的都還在（只是藏起來）。

const open = new Map<symbol, string>();
const onUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };

/** 這一塊有沒有還沒存的內容。name 是畫面上的名稱，問的時候會唸出來。 */
export function useUnsaved(name: string, dirty: boolean): void {
  useEffect(() => {
    if (!dirty) return;
    const key = Symbol(name);
    // 有東西要守的時候才掛：一直掛著的話，瀏覽器不能把這一頁留在上一頁的快取裡
    if (open.size === 0) window.addEventListener('beforeunload', onUnload);
    open.set(key, name);
    return () => {
      open.delete(key);
      if (open.size === 0) window.removeEventListener('beforeunload', onUnload);
    };
  }, [name, dirty]);
}

/** 要離開這場活動了：有還沒存的就先問。true 是可以離開。 */
export function okToLeave(): boolean {
  if (open.size === 0) return true;
  return confirm(`${[...new Set(open.values())].map((n) => `「${n}」`).join('')}還沒儲存，離開後就不見了。確定要離開嗎？`);
}
