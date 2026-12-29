import { useEffect, useRef, useState } from 'react';

/**
 * 控台最上面一條：這是彩排還是正式活動，以及回後台（AC-CON-25、26）。
 * 還不知道是哪一種時先不寫；抽獎轉動中、問答作答中要離開先問一次；離線中、沒有網路時留在控台。
 */
export function ConsolePlace({ rehearsal, known, home, online, offline, busy }: { rehearsal: boolean; known: boolean; home: string; online: boolean; /** 切到離線了：結果只存在這台，回到線上之前不能走 */ offline: boolean; /** 現在離開會怎樣；null 是可以直接走 */ busy: string | null }) {
  const [ask, setAsk] = useState(false);
  /** 現在不能直接走的原因。每次畫都重算：問到一半斷網，「還是離開」要跟著收掉 */
  const why = offline ? 'offline' : !online ? 'net' : busy ? 'busy' : null;
  const stay = useRef<HTMLButtonElement>(null);
  // 轉完了、連回來了：不用再問
  useEffect(() => { if (!why) setAsk(false); }, [why]);
  useEffect(() => { if (ask) stay.current?.focus(); }, [ask]);
  return (
    <>
      <div className="con-place" data-k={!known ? undefined : rehearsal ? 'rehearsal' : 'real'} data-testid="console-place">
        <strong data-testid={rehearsal ? 'console-rehearsal' : undefined}>{!known ? '' : rehearsal ? '彩排中，不影響正式活動' : '正式活動'}</strong>
        <a href={home} data-testid="console-back" onClick={(e) => {
          // 另開分頁不會離開控台，不用問
          if (e.metaKey || e.ctrlKey || e.shiftKey) return;
          if (why) { e.preventDefault(); setAsk(true); }
        }}>回後台</a>
      </div>
      {ask && why && (
        <div className="warn row con-alert" role="alertdialog" aria-label="確認離開控台" data-testid="console-back-ask">
          <span>{why === 'offline' ? '現在是離線，結果只存在這台電腦。先按「回到線上」，再回後台。' : why === 'net' ? '現在沒有網路，後台打不開。連上之後再回去。' : busy}</span>
          <button type="button" ref={stay} className="primary" onClick={() => setAsk(false)}>留在控台</button>
          {why === 'busy' && <a className="btn" href={home}>還是離開</a>}
        </div>
      )}
    </>
  );
}
