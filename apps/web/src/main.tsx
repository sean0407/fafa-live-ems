import '@fafa/ui/base.css';
import '@fafa/ui/fonts.css';
import '@fafa/ui/stage.css';
import '@fafa/ui/phone.css';
import './admin.css';
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Session } from '@supabase/supabase-js';
import { authMessage, authProblem, NETWORK_MESSAGE } from './auth-problem';
import { resetSupabase, supabase } from './supabase';
import { Login } from './Login';
import { Dashboard } from './Dashboard';
import { Cards } from './Cards';
import { Platform } from './Platform';
import { applyAdminTheme } from './admin-theme';
import { takeReturnProblem } from './after-login';

// 座位卡是另外開的分頁（要列印），用自己的網址
const cards = /^\/app\/cards\/([0-9a-f-]{36})\/?$/.exec(location.pathname)?.[1];
// 平台後台（只有平台管理員能讀到資料，伺服器每個請求都檢查）
const platform = /^\/app\/platform\/?$/.test(location.pathname);

// 登入信或 Google 帶回來的失敗原因：在登入套件讀網址之前先拿
const problem = takeReturnProblem();

function App() {
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  // 第一次就連不上：說清楚並給重試，不停在「載入中」
  const [failed, setFailed] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let stop = false;
    let unsub: (() => void) | undefined;
    setFailed('');
    supabase().then(async (sb) => {
      const { data, error } = await sb.auth.getSession();
      if (stop) return;
      // 登入過、只是憑證要更新時剛好連不上：那不是「沒登入」，不要顯示登入表單（登入資料還在，網路好了就接上）
      if (!data.session && error && authProblem(error) !== 'other') { setFailed(authMessage(error, NETWORK_MESSAGE)); return; }
      setSession(data.session);
      unsub = sb.auth.onAuthStateChange((_e, s) => setSession(s)).data.subscription.unsubscribe;
    }).catch(() => { if (!stop) setFailed(NETWORK_MESSAGE); });
    return () => { stop = true; unsub?.(); };
  }, [attempt]);
  if (failed) {
    return (
      <main className="page"><div className="card stack">
        <p className="error" role="alert" style={{ margin: 0 }}>{failed}</p>
        <div className="row"><button className="primary" onClick={() => { resetSupabase(); setAttempt((n) => n + 1); }}>再試一次</button></div>
      </div></main>
    );
  }
  if (session === undefined) return <main className="page"><p className="muted">載入中…</p></main>;
  if (!session) return <Login problem={problem} />;
  // 換了登入帳號就整個重來，不沿用前一個帳號的活動、名單或平台資料
  if (platform) return <Platform key={session.user.id} />;
  return cards ? <Cards key={session.user.id} eventId={cards} /> : <Dashboard key={session.user.id} email={session.user.email ?? ''} />;
}

// 後台的外觀（這台裝置選的）：畫第一個畫面之前就套上，不會先閃一下預設的樣子。座位卡要列印，不套
if (!cards) applyAdminTheme();
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
