import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from './supabase';
import { useAsync } from './hooks';
import { STATUS_LABELS } from './EventDetail';

// 平台的「今日活動」（AC-OPS-04）：今天（台北時間）的、已開放報到的、進行中的活動，連線人數與近 24 小時的錯誤數；
// 下面列全平台最近的錯誤。錯誤紀錄沒有個資（訊息裡的資料內容在寫入前就換掉了）。

interface TodayEvent {
  id: string; org_name: string; name: string; event_date: string; starts_at: string | null; status: string; trial: boolean;
  errors_24h: number; last_error_at: string | null; connections: { hosts: number; attendees: number; missing: number } | null;
}
interface ErrorRow { at: string; source: string; path: string; name: string; code: string | null; message: string; count: number; event_name: string | null }
interface Today { events: TodayEvent[]; total: number; errors: ErrorRow[] }

const time = (iso: string) => new Date(iso).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hourCycle: 'h23', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const SOURCE: Record<string, string> = { api: '後端', room: '即時連線', scheduled: '排程' };

export function PlatformToday() {
  const [data, setData] = useState<Today | null>(null);
  const [at, setAt] = useState<string | null>(null);
  const { error, busy, run } = useAsync();
  // 上一次還沒回來就不再送（自動更新不會疊起來）
  const inFlight = useRef(false);
  const load = useCallback(() => inFlight.current ? Promise.resolve() : run(async () => {
    inFlight.current = true;
    try {
      setData(await api<Today>('/platform/today'));
      setAt(new Date().toISOString());
    } catch (e) {
      if (e instanceof ApiError && (e.status === 401 || e.status === 403)) setData(null);
      throw e;
    } finally {
      inFlight.current = false;
    }
  }), [run]);
  useEffect(() => { void load(); }, [load]);
  // 開著的時候每 30 秒更新一次（分頁在背景時不更新）
  useEffect(() => {
    const t = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 30_000);
    return () => clearInterval(t);
  }, [load]);

  return (
    <section className="card stack" data-testid="platform-today">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0 }}>今日活動</h2>
        <button disabled={busy} onClick={() => void load()}>重新整理</button>
      </div>
      {at && <span className="muted">更新於 {time(at)}（每 30 秒自動更新）</span>}
      {error && <p className="error" role="alert">{error}</p>}
      {data && (data.events.length === 0 ? <p className="muted" style={{ margin: 0 }}>今天沒有活動，也沒有開放報到或進行中的活動。</p> : (
        <ul className="stack" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {data.total > data.events.length && <li className="warn-text" data-testid="today-more">共 {data.total} 場，只列出前 {data.events.length} 場（進行中、開放報到的排前面）。</li>}
          {data.events.map((e) => (
            <li key={e.id} className="stack" data-testid="today-event" style={{ gap: 2, borderTop: '1px solid var(--line, #ddd)', paddingTop: 8 }}>
              <strong style={{ overflowWrap: 'anywhere' }}>{e.name}</strong>
              <span className="muted" style={{ overflowWrap: 'anywhere' }}>
                {e.org_name}・{e.event_date}{e.starts_at ? ` ${time(e.starts_at).split(' ').pop()}` : ''}・{STATUS_LABELS[e.status] ?? e.status}{e.trial ? '・試用' : ''}
              </span>
              <span data-testid="today-connections">
                {e.connections
                  ? `連線：參加者 ${e.connections.attendees} 人、控台與舞台 ${e.connections.hosts} 個${e.connections.missing ? `（${e.connections.missing} 個分片沒回應）` : ''}`
                  : '連線：房間沒有回應'}
              </span>
              <span className={e.errors_24h > 0 ? 'warn-text' : 'muted'} data-testid="today-errors">
                近 24 小時錯誤 {e.errors_24h} 筆{e.last_error_at ? `（最近 ${time(e.last_error_at)}）` : ''}
              </span>
            </li>
          ))}
        </ul>
      ))}
      {data && (
        <details data-testid="platform-errors">
          <summary>最近的錯誤（{data.errors.length}）</summary>
          {data.errors.length === 0 ? <p className="muted">沒有錯誤紀錄。</p> : (
            <ul style={{ margin: 0, paddingLeft: 20 }}>
              {data.errors.map((x, i) => (
                <li key={i} style={{ overflowWrap: 'anywhere' }}>
                  {time(x.at)}｜{SOURCE[x.source] ?? x.source}｜{x.path}｜{x.name}{x.code ? ` ${x.code}` : ''}｜{x.message}{x.count > 1 ? `（${x.count} 次）` : ''}{x.event_name ? `｜${x.event_name}` : ''}
                </li>
              ))}
            </ul>
          )}
        </details>
      )}
    </section>
  );
}
