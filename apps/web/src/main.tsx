import '@fafa/ui/base.css';
import '@fafa/ui/fonts.css';
import '@fafa/ui/stage.css';
import '@fafa/ui/stage-scenes.css';
import '@fafa/ui/phone.css';
import './admin.css';
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Session } from '@fafa/ui/auth-client';
import { authMessage, authProblem, NETWORK_MESSAGE } from './auth-problem';
import { finishLogin, resetSupabase, supabase } from './supabase';
import { Login } from './Login';
import { Dashboard } from './Dashboard';
import { later } from './later';
import { startShell } from './shell';
import { applyAdminTheme } from './admin-theme';
import { LOGIN_FAILED, takeReturn } from './after-login';

// 座位卡是另外開的分頁（要列印），用自己的網址
const cards = /^\/app\/cards\/([0-9a-f-]{36})\/?$/.exec(location.pathname)?.[1];
// 入口張貼的座位圖與姓名索引也是（要列印）
const seatPrint = /^\/app\/seats\/([0-9a-f-]{36})\/?$/.exec(location.pathname)?.[1];
// 活動成果與抽獎說明也是（要列印）
const summary = /^\/app\/summary\/([0-9a-f-]{36})\/?$/.exec(location.pathname)?.[1];
// 平台後台（只有平台管理員能讀到資料，伺服器每個請求都檢查）
const platform = /^\/app\/platform\/?$/.test(location.pathname);

const Cards = later(() => import('./Cards').then((m) => m.Cards));
const SeatPrint = later(() => import('./SeatPrint').then((m) => m.SeatPrint));
const Summary = later(() => import('./Summary').then((m) => m.Summary));
const Platform = later(() => import('./Platform').then((m) => m.Platform));
if (cards) Cards.preload();
if (seatPrint) SeatPrint.preload();
if (summary) Summary.preload();
if (platform) Platform.preload();

// 從 Google 或登入信回來：畫任何東西之前先把網址上的憑證或原因拿走
const back = takeReturn();
let finishing: Promise<string> | undefined;
/** 代碼只能用一次，所以整頁只做一次。回傳沒成功的原因 */
const finish = (): Promise<string> => finishing ??= finishLogin(back)
  .then((e) => (e ? authMessage(e, LOGIN_FAILED) : ''), () => NETWORK_MESSAGE);

function App() {
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  // 第一次就連不上：說清楚並給重試，不停在「載入中」
  const [failed, setFailed] = useState('');
  const [attempt, setAttempt] = useState(0);
  /** 登入頁一開始要說的話；登入成功就清掉，之後登出不會再看到 */
  const [problem, setProblem] = useState(back.problem);
  useEffect(() => {
    let stop = false;
    let unsub: (() => void) | undefined;
    setFailed('');
    const show = (s: Session | null) => { setSession(s); if (s) setProblem(''); };
    supabase().then(async (sb) => {
      const why = await finish();
      if (stop) return;
      if (why) setProblem(why);
      const { data, error } = await sb.auth.getSession();
      if (stop) return;
      // 登入過、只是憑證要更新時剛好連不上：那不是「沒登入」，不要顯示登入表單（登入資料還在，網路好了就接上）
      if (!data.session && error && authProblem(error) !== 'other') { setFailed(authMessage(error, NETWORK_MESSAGE)); return; }
      show(data.session);
      unsub = sb.auth.onAuthStateChange((_e, s) => show(s)).data.subscription.unsubscribe;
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
  if (seatPrint) return <SeatPrint key={session.user.id} eventId={seatPrint} />;
  if (summary) return <Summary key={session.user.id} eventId={summary} />;
  return cards ? <Cards key={session.user.id} eventId={cards} /> : <Dashboard key={session.user.id} email={session.user.email ?? ''} />;
}

// 後台的外觀（這台裝置選的）：畫第一個畫面之前就套上，不會先閃一下預設的樣子。要列印的頁面不套
if (!cards && !summary) applyAdminTheme();
// 正在換登入憑證、或要說明登入為什麼沒成功時，不能被重新載入打斷
startShell(!!(back.code || back.tokens || back.problem));
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
