import { useEffect, useRef, useState } from 'react';
import { later } from '../../web/src/later';
import type { RoundCounts } from './Retreat';
import { hostPost, supabase } from './token';

const Panels = later(async () => {
  const [page, api] = await Promise.all([import('../../web/src/console-end'), import('../../web/src/supabase')]);
  api.shareLogin(supabase);
  return page.EndPanels;
}, '清冊沒有載入成功。請確認網路，再按「重新整理」。紀錄都還在。');

/** 結束後的中間整塊：清冊、成果、對帳（AC-ONE-15） */
export function EndArea({ eventId, online, readOnly }: { eventId: string; online: boolean; readOnly: boolean }) {
  const [used, setUsed] = useState(online);
  if (online && !used) setUsed(true);
  return (
    <section className="con-setup" aria-label="活動結束後" data-testid="end-area">
      {!online && <p className="warn" role="status" style={{ margin: 0 }}>現在沒有連線，連上才看得到最新的清冊。</p>}
      {used && <Panels eventId={eventId} readOnly={readOnly} />}
    </section>
  );
}

/** 結束、重新打開都只確認一次：紀錄都不動，按錯可以改回來。還沒領的獎先說清楚：結束後報到站不能核銷。 */
export function EndAsk({ event, kind, stop, done, close }: { event: string; kind: 'end' | 'reopen'; /** 現在不能按的原因 */ stop: string | null; done: () => Promise<void>; close: () => void }) {
  const [left, setLeft] = useState<number | null | 'wait' | 'fail'>(kind === 'end' && !stop ? 'wait' : null);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const alive = useRef(true);
  const no = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    alive.current = true;
    no.current?.focus({ preventScroll: true });
    box.current?.scrollIntoView({ block: 'nearest' });
    // 讀到之後才能按；讀不到就照實說，不擋
    if (kind === 'end' && !stop) void hostPost<{ counts: RoundCounts }>(`/events/${event}/retreat`, null, 'GET').then((v) => { if (alive.current) setLeft(v.counts.winners - v.counts.claims); }, () => { if (alive.current) setLeft('fail'); });
    return () => { alive.current = false; };
  }, []);
  const go = async () => {
    setSending(true); setError('');
    try { await hostPost(`/events/${event}/${kind}`, {}); await done(); }
    catch (e) { if (alive.current) setError((e as Error).message); }
    finally { if (alive.current) setSending(false); }
  };
  const end = kind === 'end';
  return (
    <div className="card stack start-ask" role="alertdialog" aria-label={end ? '結束活動' : '重新打開'} ref={box} data-testid={`${kind}-ask`}>
      {stop ? <p>{stop}</p> : (
        <div>
          <h2>{end ? '要結束活動嗎？' : '要重新打開嗎？'}</h2>
          <p>{end ? '結束後不能再報到、抽獎、出題和領獎核銷。紀錄都會留著，按錯可以重新打開。' : '打開後可以繼續報到、抽獎和領獎核銷，原本的紀錄不變。'}</p>
          {left === 'wait' && <p className="muted" role="status">正在看還有幾個獎沒領…</p>}
          {left === 'fail' && <p data-testid="end-unclaimed">現在讀不到還有幾個獎沒領，可以先到報到站核對。</p>}
          {typeof left === 'number' && left > 0 && <p data-testid="end-unclaimed"><strong>還有 {left.toLocaleString()} 個獎沒領。</strong></p>}
        </div>
      )}
      {error && <p className="error" role="alert" data-testid={`${kind}-error`}>{error}</p>}
      <div className="row">
        {!stop && <button type="button" className="primary" disabled={sending || left === 'wait'} onClick={() => void go()} data-testid={`${kind}-go`}>{sending ? '處理中…' : end ? '結束活動' : '重新打開'}</button>}
        <button type="button" ref={no} disabled={sending} onClick={close}>{stop ? '知道了' : '先不要'}</button>
      </div>
    </div>
  );
}
