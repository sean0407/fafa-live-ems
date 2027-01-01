import { useCallback, useEffect, useRef, useState } from 'react';
import { whilePressed } from '@fafa/ui/pending';

/** 用到才下載的程式沒拿到（網路斷了，或剛換版、舊的檔案不在了）：瀏覽器自己的訊息是英文 */
export const plain = (e: unknown): string => {
  const m = (e as Error).message;
  return /dynamically imported module|importing a module script/i.test(m) ? '這個功能沒有載入成功。請重新整理這一頁再試一次。' : m;
};

export function useAsync() {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const run = useCallback(async (fn: () => Promise<void>) => {
    setError('');
    setBusy(true);
    try { await whilePressed(fn()); } catch (e) { setError(plain(e)); } finally { setBusy(false); }
  }, []);
  return { error, busy, run };
}

/**
 * refresh 換了就安靜地重讀一次：不顯示處理中，填到一半的表單不動。hold 時先不讀，放開才讀。
 * 等回應的時候清單已經被自己改過（剛存檔、剛換順序）：這一份是舊的，不用。
 */
export function useQuietReload<T>(refresh: unknown, data: T, get: () => Promise<T>, apply: (v: T) => void, hold = false): void {
  const now = useRef({ data, get, apply, hold });
  now.current = { data, get, apply, hold };
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    if (hold) return;
    let stop = false;
    const t = setTimeout(() => {
      const before = now.current.data;
      now.current.get().then((v) => { if (!stop && !now.current.hold && now.current.data === before) now.current.apply(v); }, () => undefined);
    }, 800);
    return () => { stop = true; clearTimeout(t); };
  }, [refresh, hold]);
}
