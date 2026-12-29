import { useEffect, useRef, useState, type FormEvent } from 'react';
import { showsQr } from '@fafa/ui/stage-welcome';
import { Qr } from './Qr';
import { useSelfQr, type SelfQr } from './self-qr';
import { StationError } from './station-api';
import { hasPin, lockedFor, unlock } from './station-lock';

type Call = (path: string, body?: unknown) => Promise<Record<string, unknown>>;

// 這台正在給來賓掃（放大的畫面）。記在這台：重新整理之後還是這個畫面，來賓按重新整理看不到名單。
const doorKey = (code: string) => `fafa.station.door.${code}`;
export const atDoor = (code: string): boolean => { try { return localStorage.getItem(doorKey(code)) === '1'; } catch { return false; } };
export function setAtDoor(code: string, on: boolean): void {
  try { if (on) localStorage.setItem(doorKey(code), '1'); else localStorage.removeItem(doorKey(code)); } catch { /* 存不了：這次開著的期間照常用 */ }
}

/** 報到站憑證問活動 QR。憑證失效由 call 處理（回到登入畫面）。 */
const useStationQr = (code: string, call: Call) => useSelfQr(code, true, async () => {
  try {
    return (await call('/self-qr', {})) as unknown as SelfQr;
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
export function StationQr({ eventCode, call, onDoor }: { eventCode: string; call: Call; onDoor: () => void }) {
  const qr = useStationQr(eventCode, call);
  const why = whyNot(qr);
  return (
    <section className="card stack station-qr" data-testid="station-qr" data-why={why ?? 'on'}>
      {why === null && <>
        <Qr text={qr!.url!} label="自助報到的活動 QR" className="station-qr-code" />
        <span>來賓用手機掃，自己輸入資料報到。</span>
        <button className="primary" onClick={onDoor}>放大，放在門口給來賓掃</button>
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
export function StationDoor({ eventCode, name, counts, call, onBack, onRelogin }: {
  eventCode: string; name: string; counts: { checkedIn: number; total: number }; call: Call; onBack: () => void; /** 這台沒有 PIN 的驗證值：重新登入 */ onRelogin: () => void;
}) {
  const qr = useStationQr(eventCode, call);
  const why = whyNot(qr);
  const [asking, setAsking] = useState(false);
  return (
    <main className="station-door" data-testid="station-door" data-why={why ?? 'on'}>
      <h1>{name}</h1>
      {why === null ? <>
        <Qr text={qr!.url!} label="報到用的活動 QR" className="station-door-qr" />
        <p className="station-door-text">手機掃這裡報到</p>
      </> : (
        <p className="station-door-text" role="status">{why === 'loading' ? '載入中…' : why === 'before' ? '報到即將開始' : why === 'closed' ? '活動已經結束' : '請找工作人員報到'}</p>
      )}
      <p>已報到 <strong>{counts.checkedIn}</strong>／{counts.total} 人</p>
      {asking ? <PinForm eventCode={eventCode} onOk={onBack} onNone={onRelogin} onCancel={() => setAsking(false)} />
        : <button onClick={() => { if (hasPin(eventCode)) setAsking(true); else onRelogin(); }}>工作人員</button>}
    </main>
  );
}

function PinForm({ eventCode, onOk, onNone, onCancel }: { eventCode: string; onOk: () => void; onNone: () => void; onCancel: () => void }) {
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
    void unlock(eventCode, pin).then((r) => {
      setBusy(false); setPin('');
      if (r.status === 'ok') onOk();
      else if (r.status === 'none') onNone();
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
        <button type="button" onClick={onCancel}>先不要</button>
      </div>
    </form>
  );
}
