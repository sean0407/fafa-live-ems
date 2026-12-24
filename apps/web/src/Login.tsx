import { useEffect, useState, type FormEvent } from 'react';
import { inAppBrowser } from '@fafa/core';
import { authMessage, NETWORK_MESSAGE } from './auth-problem';
import { googleReady, supabase } from './supabase';
import { rememberPlace } from './after-login';

/** Google 規定按鈕上要用標準配色的 G，不能改色或改形狀（design/ASSETS.md）。 */
const GoogleMark = () => (
  <svg viewBox="0 0 48 48" width="20" height="20" aria-hidden="true">
    <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
    <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
    <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
    <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
  </svg>
);

export function Login({ problem = '' }: { problem?: string }) {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(problem);
  const [google, setGoogle] = useState(false);
  useEffect(() => {
    let stop = false;
    void googleReady().then((on) => { if (!stop) setGoogle(on); });
    // 到了 Google 又按「上一頁」：瀏覽器會把這一頁原樣放回來，按鈕要能再按
    const back = (e: PageTransitionEvent) => { if (e.persisted) setBusy(false); };
    window.addEventListener('pageshow', back);
    return () => { stop = true; window.removeEventListener('pageshow', back); };
  }, []);

  async function withGoogle() {
    setBusy(true); setError('');
    rememberPlace(location.hash);
    try {
      const sb = await supabase();
      const { error } = await sb.auth.signInWithOAuth({
        provider: 'google',
        // 每次都讓人選帳號：共用的電腦不會直接用上一個人的帳號登入
        options: { redirectTo: `${location.origin}/app/`, queryParams: { prompt: 'select_account' } },
      });
      if (error) { setError(authMessage(error, 'Google 登入沒有完成，請再試一次，或改用 Email 登入。')); setBusy(false); }
    } catch {
      setError(NETWORK_MESSAGE);
      setBusy(false);
    }
  }

  async function send(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError('');
    rememberPlace(location.hash);
    try {
      const sb = await supabase();
      const { error } = await sb.auth.signInWithOtp({
        email: email.trim(),
        // 測試環境的信件只有登入連結（免費方案不能改信件範本），點了會回到這裡並自動登入。
        options: { emailRedirectTo: `${location.origin}/app/` },
      });
      if (!error) setSent(true);
      else setError(authMessage(error, '驗證碼寄送失敗，請確認 Email 後再試一次。'));
    } catch {
      setError(NETWORK_MESSAGE);
    } finally {
      setBusy(false);
    }
  }

  async function verify(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      const sb = await supabase();
      const { error } = await sb.auth.verifyOtp({ email: email.trim(), token: code.trim(), type: 'email' });
      if (error) setError(authMessage(error, '驗證碼不對或已過期，請重新輸入，或重寄一次。'));
    } catch {
      setError(NETWORK_MESSAGE);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="page">
      <h1>發發互動 後台登入</h1>
      <div className="card">
        {!sent ? (
          <form className="stack" onSubmit={send}>
            {google && (inAppBrowser(navigator.userAgent)
              ? <p className="notice" style={{ margin: 0 }}>要用 Google 登入，請用 Safari 或 Chrome 打開這一頁。</p>
              : <button type="button" className="google" disabled={busy} onClick={withGoogle}><GoogleMark />使用 Google 帳戶登入</button>)}
            {google && <p className="or">或</p>}
            <label>Email
              <input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
            </label>
            <button className="primary" disabled={busy}>寄驗證碼給我</button>
          </form>
        ) : (
          <form className="stack" onSubmit={verify}>
            <p>登入信已寄到 {email}。信裡有 6 位數驗證碼就在 10 分鐘內輸入；只有登入連結的話，請用這台電腦點連結登入。</p>
            <label>驗證碼
              <input inputMode="numeric" autoComplete="one-time-code" required value={code} onChange={(e) => setCode(e.target.value)} />
            </label>
            <div className="row">
              <button className="primary" disabled={busy}>登入</button>
              <button type="button" onClick={() => { setSent(false); setCode(''); }}>換一個 Email</button>
            </div>
          </form>
        )}
        {error && <p className="error" role="alert">{error}</p>}
      </div>
    </main>
  );
}
