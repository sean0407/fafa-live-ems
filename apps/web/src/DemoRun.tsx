import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './supabase';
import { forgetLocalEvent } from './local-data';
import { EventSteps } from './EventHub';
import { Help } from './Help';
import { Qr } from './Qr';

// 示範活動（尾牙test）的總覽：照順序做完就是完整的一場，做完可以重新開始。
// 全部在彩排分身上進行。畫面開著時每幾秒重讀：手機報到了、同事重新開始了，人數、名單、QR 都跟著換。

const EVERY = 5000;
interface Now { id: string; code: string; checkedIn: number; total: number; missing: { employeeNo: string | null; name: string }[] }

export function DemoRun({ id, onResults, onStale }: { id: string; onResults: (clone: string) => void; /** 已經不是示範活動了（換了名單、開通、刪除）：請活動頁重讀 */ onStale: () => void }) {
  /** undefined：還沒讀到；null：彩排被結束了 */
  const [now, setNow] = useState<Now | null | undefined>(undefined);
  const [error, setError] = useState('');
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  /** 每次讀取、重新開始都加一：晚到的舊回應不要蓋掉新的 */
  const turn = useRef(0);
  const working = useRef(false);
  const stale = useRef(onStale);
  stale.current = onStale;

  const load = useCallback(async () => {
    const mine = (turn.current += 1);
    try {
      const r = await api<{ rehearsal: Now | null }>(`/events/${id}/demo`);
      if (turn.current === mine) { setNow(r.rehearsal); setError(''); }
    } catch (e) {
      if (turn.current !== mine) return;
      if ((e as { status?: number }).status === 404) return stale.current();
      setError((e as Error).message);
    }
  }, [id]);
  useEffect(() => {
    const read = () => { if (document.visibilityState === 'visible' && !working.current) void load(); };
    read();
    const timer = setInterval(read, EVERY);
    document.addEventListener('visibilitychange', read);
    return () => { turn.current += 1; clearInterval(timer); document.removeEventListener('visibilitychange', read); };
  }, [load]);

  const restart = async () => {
    if (working.current) return;
    working.current = true;
    turn.current += 1;
    setBusy(true); setNotice(''); setAsking(false);
    const old = now?.id ?? null;
    try {
      const { cleared } = await api<{ cleared: boolean }>(`/events/${id}/demo/restart`, { method: 'POST', body: JSON.stringify({ expect: old }) });
      // 這個瀏覽器開過那一輪的控台：存在這台電腦上的副本也清掉（清不掉不影響新的一輪）
      if (old) await forgetLocalEvent(old).catch(() => undefined);
      if (old) setNotice(`重新開始了，請按「開啟彩排控台」。${cleared ? '' : '上一輪開著的控台與舞台最慢幾分鐘內會停止。'}`);
      await load();
    } catch (e) {
      await load();
      setError((e as Error).message);
    } finally { working.current = false; setBusy(false); }
  };

  const problem = error && <div className="row"><p className="error" role="alert" style={{ margin: 0 }}>{error}</p><button disabled={busy} onClick={() => void load()}>再試一次</button></div>;
  const link = now && `${location.origin}/a/${now.code}?openExternalBrowser=1`;
  return (
    <>
    {/* 和正式活動同一套說法：示範活動已經準備好，現在就是在彩排 */}
    <EventSteps steps={[{ key: 'prepare', state: 'done', text: '都準備好了' }, { key: 'rehearse', state: 'now', text: '照下面跑一場' }, { key: 'live', state: 'todo', text: '換成自己的活動' }]} />
    <section className="card stack" data-testid="demo-run" data-ready={now !== undefined || error ? 'yes' : 'no'}>
      <h2 style={{ margin: 0 }}>跑一場 <Help label="跑一場說明">名單、獎項、題目都是假的，只有你的組織看得到，怎麼試都可以。</Help></h2>
      {problem}
      {notice && <p className="notice" role="status" style={{ margin: 0 }}>{notice}</p>}
      {now === undefined && !error && <p className="muted" role="status" style={{ margin: 0 }}>載入中…</p>}
      {now === null && <div className="row"><button className="primary" disabled={busy} onClick={() => void restart()}>開始</button></div>}
      {now && link && <>
        <ol className="run">
          <li>
            <b>開場</b>
            <div>
              <a className="btn primary" href={`/live/console/${now.id}`} target="_blank" rel="noopener">開啟彩排控台</a>
              <span>按「由這台主控」，再按「開啟舞台視窗」。</span>
            </div>
          </li>
          <li>
            <b>報到</b>
            <div>
              <a href={link} target="_blank" rel="noopener" data-testid="demo-link" aria-label="參加者的手機頁"><Qr className="qr-small" text={link} label="參加者報到的 QR" /></a>
              <div className="run-who">
                {now.missing.length > 0 ? <>
                  <span>手機掃 QR，選一位輸入：</span>
                  <ul aria-label="還沒報到的人">{now.missing.map((p) => <li key={p.employeeNo ?? p.name}><b>{p.employeeNo}</b> {p.name}</li>)}</ul>
                </> : <span>大家都報到了。</span>}
                <span data-testid="demo-count">已報到 <strong>{now.checkedIn}</strong>／{now.total} 人</span>
              </div>
            </div>
          </li>
          <li><b>抽獎</b><div><span>控台按「準備抽」，接著都按最大的按鈕。</span></div></li>
          <li><b>問答</b><div><span>控台切到「問答」，按「開始問答」，用手機作答。</span></div></li>
          <li><b>結果</b><div><button onClick={() => onResults(now.id)}>看得獎清冊</button></div></li>
        </ol>
        {asking ? (
          <div className="warn stack" role="alertdialog" aria-label="確認重新開始">
            <span>這一次的報到、抽獎、問答紀錄會清掉，開著的控台與舞台要重開。</span>
            <div className="row">
              <button className="danger" disabled={busy} onClick={() => void restart()}>確定重新開始</button>
              <button disabled={busy} autoFocus onClick={() => setAsking(false)}>先不要</button>
            </div>
          </div>
        ) : <div className="row"><button disabled={busy} onClick={() => { setNotice(''); setAsking(true); }}>重新開始…</button></div>}
      </>}
    </section>
    </>
  );
}
