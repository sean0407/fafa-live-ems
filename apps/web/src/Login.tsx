import { useState, type FormEvent } from 'react';
import { authMessage, NETWORK_MESSAGE } from './auth-problem';
import { supabase } from './supabase';
import { rememberPlace } from './after-login';

export function Login() {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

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
