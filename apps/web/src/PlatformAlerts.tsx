import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from './supabase';
import { useAsync } from './hooks';

// 平台後台的「系統通知」：有沒有設定、最近一次送出的結果、送一則測試。
// 通知的網址等於金鑰，只能由部署設定；伺服器不會把它送到這裡。

type Result = 'ok' | 'timeout' | 'network' | 'redirect' | 'refused' | 'server';
type Alerts = { setup: 'none' | 'bad' } | {
  setup: 'ready'; service: string; reachable: boolean; checkedAt: number | null; dbDown: boolean; jobsAt: number | null; waiting: string[];
  last: { at: number; kind: 'alert' | 'test'; result: Result } | null;
};

const time = (ms: number) => new Date(ms).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hourCycle: 'h23', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const RESULT: Record<Result, string> = {
  ok: '成功',
  timeout: '對方太久沒有回應，不確定有沒有送到',
  network: '沒有送到，連不上對方',
  redirect: '沒有送到，網址被轉到別的地方',
  refused: '沒有送到，對方不接受（網址可能已經失效）',
  server: '沒有送到，對方的系統出錯',
};

export function PlatformAlerts() {
  const [data, setData] = useState<Alerts | null>(null);
  const [notice, setNotice] = useState('');
  const [stale, setStale] = useState(false);
  const { error, busy, run } = useAsync();
  // 第幾次讀：先送出的比較晚回來時，不蓋掉後面讀到的
  const turn = useRef(0);
  const fetchAlerts = useCallback(async () => {
    const mine = ++turn.current;
    try {
      const next = await api<Alerts>('/platform/alerts');
      if (mine === turn.current) { setData(next); setStale(false); }
    } catch (e) {
      if (e instanceof ApiError && (e.status === 401 || e.status === 403)) setData(null);
      throw e;
    }
  }, []);
  useEffect(() => { void run(fetchAlerts); }, [run, fetchAlerts]);
  // 開著的時候每 30 秒更新一次，分頁在背景時不更新。安靜地更新：不清掉剛才測試的結果與錯誤
  useEffect(() => {
    const quiet = () => { if (document.visibilityState === 'visible') void fetchAlerts().catch(() => setStale(true)); };
    const t = setInterval(quiet, 30_000);
    document.addEventListener('visibilitychange', quiet);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', quiet); };
  }, [fetchAlerts]);

  const test = () => run(async () => {
    setNotice('');
    const { result } = await api<{ result: Result }>('/platform/alerts/test', { method: 'POST' });
    if (result === 'ok') setNotice('測試已送出，請到聊天室確認有沒有收到。');
    await fetchAlerts();
    if (result !== 'ok') throw new Error(`測試通知：${RESULT[result]}。請檢查部署設定，或過幾分鐘再試。`);
  });

  return (
    <section className="card stack" data-testid="platform-alerts">
      <h2 style={{ margin: 0 }}>系統通知</h2>
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      {notice && <p className="notice" role="status" style={{ margin: 0 }}>{notice}</p>}
      {data?.setup === 'none' && <p className="warn-text" style={{ margin: 0 }}>還沒設定通知。系統出狀況時不會主動通知，要自己看「今日活動」。設定方法在維運手冊「事故處理」第八節。</p>}
      {data?.setup === 'bad' && <p className="error" style={{ margin: 0 }}>通知的網址不能用，現在送不出去。請檢查部署設定；只接受 Slack、Google Chat、Discord 的網址。</p>}
      {data?.setup === 'ready' && (
        <>
          <p style={{ margin: 0 }}>已設定，系統出狀況時會送到 {data.service}。</p>
          {data.reachable ? (
            <>
              <span data-testid="alerts-last">{data.last ? `最近一次送出：${time(data.last.at)}（${data.last.kind === 'test' ? '測試' : '系統狀況'}），${RESULT[data.last.result]}。` : '還沒有送出過通知。'}</span>
              {data.waiting.length > 0 && <span className="warn-text" data-testid="alerts-waiting">還沒送達：{data.waiting.join('；')}。系統會自動再送。</span>}
              <span className={data.dbDown ? 'warn-text' : 'muted'} data-testid="alerts-checked">{data.checkedAt ? `最近一次檢查資料庫：${time(data.checkedAt)}，${data.dbDown ? '連不上' : '連得上'}（每分鐘一次）` : '還沒有檢查過資料庫，部署後要等一兩分鐘。'}</span>
              <span className="muted" data-testid="alerts-jobs">{data.jobsAt ? `最近一次排程工作回報：${time(data.jobsAt)}（每分鐘一次）` : '還沒有收到排程工作的回報。'}</span>
            </>
          ) : <span className="warn-text">讀不到通知的紀錄，請重新整理這一頁。</span>}
        </>
      )}
      {stale && <span className="warn-text">自動更新沒有成功，上面是剛才的資料。</span>}
      {data && <div><button disabled={busy || data.setup !== 'ready'} onClick={() => void test()}>送一則測試</button></div>}
    </section>
  );
}
