import '@fafa/ui/base.css';
import '@fafa/ui/fonts.css';
import '@fafa/ui/stage.css';
import '@fafa/ui/phone.css';
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Session } from '@supabase/supabase-js';
import { supabase } from './supabase';
import { Login } from './Login';
import { Dashboard } from './Dashboard';
import { Cards } from './Cards';
import { Platform } from './Platform';
import { applyAdminTheme } from './admin-theme';

// 座位卡是另外開的分頁（要列印），用自己的網址
const cards = /^\/app\/cards\/([0-9a-f-]{36})\/?$/.exec(location.pathname)?.[1];
// 平台後台（只有平台管理員能讀到資料，伺服器每個請求都檢查）
const platform = /^\/app\/platform\/?$/.test(location.pathname);

function App() {
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  useEffect(() => {
    let unsub: (() => void) | undefined;
    void supabase().then(async (sb) => {
      setSession((await sb.auth.getSession()).data.session);
      unsub = sb.auth.onAuthStateChange((_e, s) => setSession(s)).data.subscription.unsubscribe;
    });
    return () => unsub?.();
  }, []);
  if (session === undefined) return <main className="page"><p className="muted">載入中…</p></main>;
  if (!session) return <Login />;
  // 換了登入帳號就整個重來，不沿用前一個帳號的平台資料
  if (platform) return <Platform key={session.user.id} />;
  return cards ? <Cards eventId={cards} /> : <Dashboard email={session.user.email ?? ''} />;
}

// 後台的外觀（這台裝置選的）：畫第一個畫面之前就套上，不會先閃一下預設的樣子。座位卡要列印，不套
if (!cards) applyAdminTheme();
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
