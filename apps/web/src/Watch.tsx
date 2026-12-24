import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from './supabase';
import { whilePressed } from '@fafa/ui/pending';
import { Help } from './Help';

// 顧場：這場活動的每一台控台、舞台、報到站現在有沒有連著，最近出過什麼錯。要處理的排前面。
// 沒有賓客的任何資料。錯誤只有種類與程式位置（現場的電腦送來時就沒有原始訊息）。

interface Problem { name: string; place: string; count: number; at: string }
type Kind = 'console' | 'stage' | 'station';
interface Device {
  id: string; kind: Kind; name: string | null; where: string | null; os: string | null; holder: boolean; paired: boolean;
  state: 'online' | 'quiet' | 'dropped' | 'closed'; seenAt: string | null; errors: Problem[];
}
interface Watch {
  now: string; status: string; room: boolean; offline: boolean; devices: Device[];
  others: (Problem & { kind: Kind })[];
  server: { path: string; name: string; code: string | null; message: string; count: number; at: string }[];
}

const EVERY_MS = 15_000;
const KIND: Record<Kind, string> = { console: '控台', stage: '舞台', station: '報到' };
const clock = (iso: string) => new Date(iso).toLocaleTimeString('zh-TW', { timeZone: 'Asia/Taipei', hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
const total = (list: { count: number }[]) => list.reduce((n, x) => n + x.count, 0);
const trouble = (d: Device) => d.state === 'quiet' || d.state === 'dropped';

function howLong(from: string | null, now: string): string {
  const min = from ? Math.floor((Date.parse(now) - Date.parse(from)) / 60_000) : 0;
  return min < 1 ? '不到 1 分鐘' : min < 60 ? `${min} 分鐘` : `${Math.floor(min / 60)} 小時`;
}
const stateText = (d: Device, now: string): string => (
  d.state === 'online' ? '連著' : d.state === 'closed' ? '沒開著' : `${d.state === 'dropped' ? '斷線' : '沒回應'} ${howLong(d.seenAt, now)}`);
const title = (d: Device): string => d.name ?? (d.kind === 'console' ? (d.holder ? '主控的控台' : '控台（只能看）') : d.paired ? '配對的舞台' : '舞台');

function Problems({ list, label }: { list: Problem[]; label: string }) {
  if (list.length === 0) return null;
  return (
    <details className="watch-errors" data-testid="watch-errors">
      <summary>{label} {total(list)} 次，最近 {clock(list[0]!.at)}</summary>
      <ul>{list.map((x, i) => <li key={i}><code>{x.name}{x.place && ` ${x.place}`}</code>（{x.count} 次，{clock(x.at)}）</li>)}</ul>
    </details>
  );
}

export function WatchPanel({ eventId, active }: { eventId: string; active: boolean }) {
  const [data, setData] = useState<Watch | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // 上一次還沒回來就不再送（自動更新不會疊起來）；最多等 10 秒，不會卡住讓畫面停在舊的狀況
  const inFlight = useRef(false);
  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      setData(await api<Watch>(`/events/${eventId}/watch`, { signal: AbortSignal.timeout(10_000) }));
      setError('');
    } catch (e) {
      if (e instanceof ApiError && [401, 403, 404].includes(e.status)) setData(null);
      setError(e instanceof ApiError ? e.message : '連不上，會自動再試。');
    } finally { inFlight.current = false; }
  }, [eventId]);
  const press = async () => { setBusy(true); try { await whilePressed(load()); } finally { setBusy(false); } };
  // 看著這一塊時才更新；切回來、分頁回到前景時馬上更新一次
  useEffect(() => {
    if (!active) return;
    void load();
    const look = () => { if (document.visibilityState === 'visible') void load(); };
    const timer = setInterval(look, EVERY_MS);
    document.addEventListener('visibilitychange', look);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', look); };
  }, [active, load]);

  const on = data?.devices.filter((d) => d.state === 'online') ?? [];
  const bad = data?.devices.filter(trouble) ?? [];
  const running = data?.status === 'checkin_open' || data?.status === 'live';
  const missing = data?.room && running && !data.offline ? (['console', 'stage'] as const).filter((k) => !data.devices.some((d) => d.kind === k && d.state !== 'closed')) : [];
  return (
    <section className="card stack watch" data-testid="watch-panel">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0 }}>顧場 <Help label="顧場說明">每 15 秒更新一次。紅字是斷線或沒回應的，先打電話請現場看那一台。錯誤展開後是給平台管理員看的，回報時截圖給他。</Help></h2>
        <button type="button" disabled={busy} onClick={() => void press()}>重新整理</button>
      </div>
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}{data && `下面是 ${clock(data.now)} 的狀況。`}</p>}
      {!data && !error && <p className="muted" role="status" style={{ margin: 0 }}>載入中…</p>}
      {data && <>
        <p className="watch-sum" data-testid="watch-sum" role="status">
          <span><strong>{on.length}</strong> {data.room ? '台連著' : '台報到站連著'}</span>{bad.length > 0 && <span className="watch-bad"><strong>{bad.length}</strong> 台要處理</span>}
        </p>
        {!data.room && <p className="warn" style={{ margin: 0 }} data-testid="watch-room">現在問不到控台與舞台的狀態，會自動再試。急的話先打電話問現場。</p>}
        {data.offline && <p className="warn" style={{ margin: 0 }}>現場是離線進行，控台與舞台可能連不到這裡。</p>}
        {missing.length > 0 && <p className="warn" style={{ margin: 0 }} data-testid="watch-missing">沒有{missing.map((k) => KIND[k]).join('和')}連著，請現場開啟。</p>}
        {data.devices.length === 0 && !data.room ? null : data.devices.length === 0
          ? <p className="muted" style={{ margin: 0 }}>還沒有電腦開過控台、舞台或報到站。</p>
          : (
            <ul className="ev-list watch-list">
              {data.devices.map((d) => (
                <li key={d.id} className="ev-card" data-testid="watch-device" data-kind={d.kind} data-state={d.state}>
                  <span className="watch-dot">{KIND[d.kind]}</span>
                  <span className="ev-text">
                    <strong>{title(d)}</strong>
                    {(d.where || d.os) && <span className="muted">{[d.where, d.os].filter(Boolean).join('・')}</span>}
                  </span>
                  <span className="watch-state" data-testid="watch-state">{stateText(d, data.now)}</span>
                  <Problems list={d.errors} label="程式錯誤" />
                </li>
              ))}
            </ul>
          )}
        <Problems list={data.others} label="沒列在上面的電腦：程式錯誤" />
        {data.server.length > 0 && (
          <details className="watch-errors" data-testid="watch-server">
            <summary>伺服器錯誤 {total(data.server)} 次，最近 {clock(data.server[0]!.at)}</summary>
            <ul>{data.server.map((x, i) => <li key={i}><code>{x.path} {x.name}{x.code && ` ${x.code}`}</code> {x.message}（{x.count} 次，{clock(x.at)}）</li>)}</ul>
          </details>
        )}
      </>}
    </section>
  );
}
