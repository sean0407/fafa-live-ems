import { useCallback, useEffect, useRef, useState } from 'react';
import { DEMO_HERE, DEMO_ROSTER } from '@fafa/core';
import { api } from './supabase';
import { Help } from './Help';
import { Qr } from './Qr';

// 示範活動（尾牙test）總覽上的「跑一場」：照順序做完就是完整的一場，做完可以重新開始。
// 全部在彩排分身上進行；分身重開之後代碼會換，QR 跟著換。

const WAITING = DEMO_ROSTER.slice(DEMO_HERE);

export function DemoRun({ rehearsal, busy, onRestart, onResults }: {
  /** 現在的彩排分身；被結束掉時是 null */ rehearsal: string | null; busy: boolean; onRestart: () => void; onResults: () => void;
}) {
  const [now, setNow] = useState<{ of: string; code: string; here: number; total: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const [asking, setAsking] = useState(false);
  /** 現在畫面上的是哪一個分身：晚到的舊回應不要蓋掉新的 */
  const want = useRef<string | null>(null);
  const load = useCallback(async (of: string) => {
    try {
      const r = await api<{ code: string; counts: { checkedIn: number; total: number } }>(`/events/${of}/checkin`);
      if (want.current === of) { setNow({ of, code: r.code, here: r.counts.checkedIn, total: r.counts.total }); setFailed(false); }
    } catch { if (want.current === of) setFailed(true); }
  }, []);
  useEffect(() => {
    if (!rehearsal) return;
    want.current = rehearsal;
    void load(rehearsal);
    // 去控台或手機報到完再回來：人數要是新的
    const back = () => { if (document.visibilityState === 'visible') void load(rehearsal); };
    document.addEventListener('visibilitychange', back);
    return () => { want.current = null; document.removeEventListener('visibilitychange', back); };
  }, [rehearsal, load]);

  if (!rehearsal) {
    return (
      <section className="card stack" data-testid="demo-run" data-ready="yes">
        <h2 style={{ margin: 0 }}>跑一場</h2>
        <div className="row"><button className="primary" disabled={busy} onClick={onRestart}>開始</button></div>
      </section>
    );
  }
  const shown = now?.of === rehearsal ? now : null;
  const link = shown && `${location.origin}/a/${shown.code}?openExternalBrowser=1`;
  return (
    <section className="card stack" data-testid="demo-run" data-ready={shown || failed ? 'yes' : 'no'}>
      <h2 style={{ margin: 0 }}>跑一場 <Help label="跑一場說明">名單、獎項、題目都是假的，只有你的組織看得到，怎麼試都可以。</Help></h2>
      <ol className="run">
        <li>
          <b>開場</b>
          <div>
            <a className="btn primary" href={`/live/console/${rehearsal}`} target="_blank" rel="noopener">開啟彩排控台</a>
            <span>按「開場」，再按「開啟舞台視窗」。</span>
          </div>
        </li>
        <li>
          <b>報到</b>
          <div>
            {link ? <a href={link} target="_blank" rel="noopener" data-testid="demo-link" aria-label="參加者的手機頁"><Qr className="qr-small" text={link} label="參加者報到的 QR" /></a>
              : failed ? <button onClick={() => void load(rehearsal)}>QR 讀不到，再試一次</button> : <span className="muted" role="status">讀取中⋯</span>}
            <div className="run-who">
              <span>手機掃 QR，選一位輸入：</span>
              <ul aria-label="還沒報到的人">{WAITING.map((p) => <li key={p.employeeNo}><b>{p.employeeNo}</b> {p.name}</li>)}</ul>
              {shown && <span data-testid="demo-count">已報到 <strong>{shown.here}</strong>／{shown.total} 人</span>}
            </div>
          </div>
        </li>
        <li><b>抽獎</b><div><span>控台按「準備抽」，接著都按最大的按鈕。</span></div></li>
        <li><b>問答</b><div><span>控台切到「問答」，按「開始問答」，用手機作答。</span></div></li>
        <li><b>結果</b><div><button onClick={onResults}>看得獎清冊</button></div></li>
      </ol>
      {asking ? (
        <div className="warn stack" role="alertdialog" aria-label="確認重新開始">
          <span>這一次的報到、抽獎、問答紀錄會清掉，開著的控台與舞台要重開。</span>
          <div className="row">
            <button className="danger" disabled={busy} onClick={() => { setAsking(false); onRestart(); }}>確定重新開始</button>
            <button disabled={busy} autoFocus onClick={() => setAsking(false)}>先不要</button>
          </div>
        </div>
      ) : <div className="row"><button disabled={busy} onClick={() => setAsking(true)}>重新開始…</button></div>}
    </section>
  );
}
