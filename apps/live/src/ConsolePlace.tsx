import { useEffect, useRef, useState } from 'react';

/**
 * 控台最上面一條：這是彩排還是正式活動，以及回後台（AC-CON-25、26）。
 * 還不知道是哪一種時先不寫；抽獎轉動中、問答作答中要離開先問一次；沒有網路時後台打不開，留在控台。
 */
export function ConsolePlace({ rehearsal, known, home, online, busy }: { rehearsal: boolean; known: boolean; home: string; online: boolean; /** 現在離開會怎樣；null 是可以直接走 */ busy: string | null }) {
  const [ask, setAsk] = useState<'busy' | 'net' | null>(null);
  const stay = useRef<HTMLButtonElement>(null);
  // 轉完了、連回來了：不用再問
  useEffect(() => { if ((ask === 'busy' && !busy) || (ask === 'net' && online)) setAsk(null); }, [ask, busy, online]);
  useEffect(() => { if (ask) stay.current?.focus(); }, [ask]);
  return (
    <>
      <div className="con-place" data-k={!known ? undefined : rehearsal ? 'rehearsal' : 'real'} data-testid="console-place">
        <strong data-testid={rehearsal ? 'console-rehearsal' : undefined}>{!known ? '' : rehearsal ? '彩排中，不影響正式活動' : '正式活動'}</strong>
        <a href={home} data-testid="console-back" onClick={(e) => {
          // 另開分頁不會離開控台，不用問
          if (e.metaKey || e.ctrlKey || e.shiftKey) return;
          const why = !online ? 'net' : busy ? 'busy' : null;
          if (why) { e.preventDefault(); setAsk(why); }
        }}>回後台</a>
      </div>
      {ask && (
        <div className="warn row con-alert" role="alertdialog" aria-label="確認離開控台" data-testid="console-back-ask">
          <span>{ask === 'net' ? '現在沒有網路，後台打不開。連上之後再回去。' : busy}</span>
          <button type="button" ref={stay} className="primary" onClick={() => setAsk(null)}>留在控台</button>
          {ask === 'busy' && <a className="btn" href={home}>還是離開</a>}
        </div>
      )}
    </>
  );
}
