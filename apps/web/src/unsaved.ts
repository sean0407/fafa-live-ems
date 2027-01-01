import { useLayoutEffect } from 'react';

// 填到一半還沒存的：關分頁、重新整理、離開這場活動之前先問一次。
// 換活動裡的分頁不用問：填到一半的都還在（只是藏起來）。

const open = new Map<symbol, string>();
const onUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };

/** 這一塊有沒有還沒存的內容。name 是畫面上的名稱，問的時候會唸出來。 */
export function useUnsaved(name: string, dirty: boolean): void {
  // 和畫面同一刻生效：用 useEffect 會晚一步，剛存好就關分頁還會被攔下來問
  useLayoutEffect(() => {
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

/** 要離開這場活動了：有還沒存的就先問。true 是可以離開。只丟掉其中一塊時帶它的名稱，只問那一塊。 */
export function okToLeave(only?: string): boolean {
  const names = [...new Set(open.values())].filter((n) => only === undefined || n === only);
  if (names.length === 0) return true;
  return confirm(`${names.map((n) => `「${n}」`).join('')}還沒儲存，${only === undefined ? '離開後就不見了。確定要離開嗎？' : '改到一半的會不見。確定要放棄嗎？'}`);
}

/** 已經問過、確定要離開這一頁了：瀏覽器自己的那一次不再問 */
export function leaveAnyway(): void { window.removeEventListener('beforeunload', onUnload); }

/** 現在有哪些還沒存的：換場要等一下，這段時間又改了東西的話要再問 */
export function unsavedNow(): string { return [...open.values()].sort().join('、'); }
