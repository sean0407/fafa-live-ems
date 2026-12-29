import { useEffect, useRef, useState, type FormEvent } from 'react';
import { showsQr } from '@fafa/ui/stage-welcome';
import { Qr } from './Qr';
import { useSelfQr, type SelfQr } from './self-qr';
import { saved, stationLogin, StationError } from './station-api';
import { lockedFor, unlock } from './station-lock';

type Call = (path: string, body?: unknown, signal?: AbortSignal) => Promise<Record<string, unknown>>;

// 這台正在給來賓掃（放大的畫面）。記在這台：重新整理之後還是這個畫面，來賓按重新整理看不到名單。
const doorKey = (code: string) => `fafa.station.door.${code}`;
export const atDoor = (code: string): boolean => { try { return localStorage.getItem(doorKey(code)) === '1'; } catch { return false; } };
/** 回傳有沒有真的記住：記不住就不能放大（重新整理會直接回到有名單的畫面） */
export function setAtDoor(code: string, on: boolean): boolean {
  try { if (on) localStorage.setItem(doorKey(code), '1'); else localStorage.removeItem(doorKey(code)); } catch { /* 下面讀回來看 */ }
  return atDoor(code) === on;
}
/** 這台的另一個分頁放大或收起來了。切回這個分頁時也再看一次（iPhone 從背景回來可能漏掉通知） */
export function onDoorChange(code: string, run: () => void): () => void {
  const changed = (e: StorageEvent) => { if (e.key === null || e.key === doorKey(code)) run(); };
  window.addEventListener('storage', changed);
  window.addEventListener('pageshow', run);
  document.addEventListener('visibilitychange', run);
  return () => { window.removeEventListener('storage', changed); window.removeEventListener('pageshow', run); document.removeEventListener('visibilitychange', run); };
}

/** 報到站憑證問活動 QR。憑證失效由 call 處理（回到登入畫面）。 */
const useStationQr = (code: string, call: Call) => useSelfQr(code, true, async (signal) => {
  try {
    return (await call('/self-qr', {}, signal)) as unknown as SelfQr;
  } catch (e) {
    if (e instanceof StationError && e.code !== 'network') return null;
    throw e;
  }
});

/** 現在為什麼沒有 QR。null：有 QR。 */
function whyNot(qr: SelfQr | null | undefined): 'loading' | 'offline' | 'off' | 'before' | 'closed' | null {
  if (qr === undefined) return 'loading';
  if (!qr) return 'offline';
  if (qr.checkin === 'closed') return 'closed';
  if (qr.mode === 'off') return 'off';
  return showsQr(qr) ? null : 'before';
}

/** 報到站「顯示 QR」分頁：給來賓自己掃的活動 QR。放大後要 PIN 才回得來，可以放在門口沒人顧。 */
export function StationQr({ eventCode, call, onDoor }: { eventCode: string; call: Call; onDoor: () => boolean }) {
  const [failed, setFailed] = useState(false);
  const qr = useStationQr(eventCode, call);
  const why = whyNot(qr);
  return (
    <section className="card stack station-qr" data-testid="station-qr" data-why={why ?? 'on'}>
      {why === null && <>
        <Qr text={qr!.url!} label="自助報到的活動 QR" className="station-qr-code" />
        <span>來賓用手機掃，自己輸入資料報到。</span>
        <button className="primary" onClick={() => setFailed(!onDoor())}>放大，放在門口給來賓掃</button>
        {failed && <p className="error" role="alert">這台裝置的瀏覽器存不了設定，不能放大。請關掉無痕模式或清出空間，再試一次。</p>}
        <span className="muted">放大後要輸入 PIN 才回得來，來賓看不到名單。</span>
      </>}
      {why === 'loading' && <p className="muted" role="status">載入中…</p>}
      {why === 'offline' && <p role="status">現在拿不到 QR，連上網路後會自動出現。先用「搜尋」報到。</p>}
      {why === 'off' && <p role="status">自助報到還沒打開。請主辦到後台「現場」的「報到」，把「自助報到」改成固定 QR 或動態 QR，這裡會自動出現。</p>}
      {why === 'before' && <p role="status">開放報到後，QR 會自動出現。</p>}
      {why === 'closed' && <p role="status">活動已經結束，不能再報到。</p>}
    </section>
  );
}

/** 給來賓掃的整個畫面：沒有名單、沒有其他功能。工作人員輸入 PIN 才回到報到站。 */
export function StationDoor({ eventCode, name, counts, ended, call, onBack, onSignedIn }: {
  eventCode: string; /** 還沒讀到是 null */ name: string | null; counts: { checkedIn: number; total: number } | null; /** 已經知道活動結束了：拿不到新的 QR 時也不留舊的 */ ended: boolean; call: Call; onBack: () => void; /** 這台沒有 PIN 的驗證值，改由伺服器核對過 */ onSignedIn: (token: string, pin: string) => void;
}) {
  const qr = useStationQr(eventCode, call);
  const why = ended ? 'closed' : whyNot(qr);
  const [asking, setAsking] = useState(false);
  return (
    <main className="station-door" data-testid="station-door" data-why={why ?? 'on'}>
      {name && <h1>{name}</h1>}
      {why === null ? <>
        <Qr text={qr!.url!} label="報到用的活動 QR" className="station-door-qr" />
        <p className="station-door-text">手機掃這裡報到</p>
      </> : (
        <p className="station-door-text" role="status">{why === 'loading' ? '載入中…' : why === 'before' ? '報到即將開始' : why === 'closed' ? '活動已經結束' : '請找工作人員報到'}</p>
      )}
      {counts && <p>已報到 <strong>{counts.checkedIn}</strong>／{counts.total} 人</p>}
      {asking ? <PinForm eventCode={eventCode} onOk={onBack} onSignedIn={onSignedIn} onCancel={() => setAsking(false)} />
        : <button onClick={() => setAsking(true)}>工作人員</button>}
    </main>
  );
}

function PinForm({ eventCode, onOk, onSignedIn, onCancel }: { eventCode: string; onOk: () => void; onSignedIn: (token: string, pin: string) => void; onCancel: () => void }) {
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(() => lockedFor(eventCode));
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => {
    if (waiting <= 0) return;
    const timer = setInterval(() => setWaiting(lockedFor(eventCode)), 1000);
    return () => clearInterval(timer);
  }, [waiting > 0, eventCode]);
  function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true); setError('');
    void unlock(eventCode, pin).then(async (r) => {
      if (r.status === 'none') {
        // 這台沒有記下 PIN（清過名單）：問伺服器。不直接登出，不然來賓按一下 QR 就不見了
        const key = saved.key(eventCode);
        if (!key) { setBusy(false); setError('請重新開啟主辦提供的報到站連結。'); return; }
        try { onSignedIn((await stationLogin(eventCode, key, pin, saved.name())).token as string, pin); }
        catch (x) { setBusy(false); setPin(''); setError((x as Error).message); }
        return;
      }
      setBusy(false); setPin('');
      if (r.status === 'ok') onOk();
      else if (r.status === 'locked') setWaiting(r.wait);
      else setError(`PIN 不正確，還可以再試 ${r.left} 次。`);
    }, () => { setBusy(false); setError('沒有驗證成功，請再試一次。'); });
  }
  return (
    <form className="card stack station-door-pin" aria-label="回報到站" onSubmit={submit}>
      <label>PIN（6 位數字）
        <input ref={input} required inputMode="numeric" autoComplete="off" pattern="[0-9]{6}" maxLength={6} className="pin-input" value={pin} disabled={waiting > 0}
          onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 6))} />
      </label>
      {waiting > 0 && <p className="error" role="alert" style={{ margin: 0 }}>PIN 輸錯太多次，請 {Math.ceil(waiting / 60_000)} 分鐘後再試。</p>}
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      <div className="row">
        <button className="primary" disabled={busy || pin.length !== 6 || waiting > 0}>{busy ? '確認中…' : '回報到站'}</button>
        <button type="button" disabled={busy} onClick={onCancel}>先不要</button>
      </div>
    </form>
  );
}
