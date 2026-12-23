import { useCallback, useState } from 'react';
import { whilePressed } from '@fafa/ui/pending';

export function useAsync() {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const run = useCallback(async (fn: () => Promise<void>) => {
    setError('');
    setBusy(true);
    try { await whilePressed(fn()); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }, []);
  return { error, busy, run };
}
