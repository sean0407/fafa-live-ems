import { useCallback, useState } from 'react';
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
