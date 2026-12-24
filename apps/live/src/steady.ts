import { useEffect, useState } from 'react';

/** 這段字維持一陣子沒變才拿出來用；變成空的馬上收掉 */
export function useSteady(text: string, ms: number): string {
  const [shown, setShown] = useState('');
  useEffect(() => {
    if (!text) { setShown(''); return; }
    const t = setTimeout(() => setShown(text), ms);
    return () => clearTimeout(t);
  }, [text, ms]);
  return text === shown ? shown : '';
}
