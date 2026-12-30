import { reportAsStation } from './report';
import { createContext, createElement, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactElement, type ReactNode } from 'react';
import { CATEGORY_LABELS, type Category } from '@fafa/core';
import type { PublicLook } from '@fafa/core/color';
import { PRIVACY_NOTICE } from '@fafa/core/keep';
import { seatOf, type SeatMap } from '@fafa/core/seats';
import { seatMapWith } from '@fafa/ui/seat-map';
import '@fafa/ui/seat-map.css';
import { Qr } from './Qr';
import { Scanner } from './Scanner';
import { applyStationLook } from './station-theme';
import { StationError, saved, stationCall, stationLogin, stationLogout, takeKeyFromUrl } from './station-api';
import { forgetPin, isUnlocked, lockedFor, markUnlocked, rememberPin, unlock } from './station-lock';
import { LeftoverCard, StationOfflineCard, offlineAttention, fromOtherTab, openNow, stationChannel, tellTabs, useStationOffline, type StationOffline } from './station-offline';
import { clearStation, closeStation, hasStationPack, onlyUnsent, readStation, sweepStations } from './station-store';
import { atDoor, onDoorChange, setAtDoor, StationDoor, StationQr } from './station-qr';
import { walkInLabels, type Attendee, type Result, type ResultKind, type SearchRow } from './station-types';

interface Counts { checkedIn: number; total: number }
interface State {
  station: { id: string; name: string; label: string };
  event: { id: string; code: string; name: string; status: string; opensAt: string | null };
  counts: Counts;
  look: PublicLook;
  /** 座位圖；主辦還沒開給賓客看就是 null */
  seats?: SeatMap | null;
}
const SeatMapView = seatMapWith(createElement as unknown as (type: string, props: Record<string, unknown> | null, ...children: unknown[]) => ReactElement);
/** 結果卡上的座位圖：每一個分頁都用同一份 */
const Seats = createContext<{ map: SeatMap; image: string | null } | null>(null);
type Tab = 'scan' | 'search' | 'qr' | 'walkin' | 'claim';

const time = (iso: string) => new Date(iso).toLocaleTimeString('zh-TW', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hour12: false });
const dateTime = (iso: string) => new Date(iso).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const TITLES: Record<ResultKind, string> = { ok: '報到成功', duplicate: '已經報到過', not_found: '查無此人', not_open: '活動還沒開放報到', cancelled: '已取消報到', error: '沒有完成', pending: '處理中…', same_name: '名單上有同名的人' };
/** 卡片不只靠顏色區分：每種結果有自己的符號。 */
const MARKS: Record<ResultKind, string> = { ok: '✓', duplicate: '!', not_found: '✕', not_open: '!', cancelled: '✓', error: '✕', pending: '…', same_name: '!' };
/** 連續這麼久確認不了權限（連不上伺服器），就把畫面上的個資遮起來。 */
const STALE_AFTER_MS = 60_000;

/** 聲音與震動：工作人員不用一直盯著螢幕。瀏覽器不支援或被靜音就算了。 */
let audio: AudioContext | null = null;
/** iPhone 要在使用者點按的當下啟用聲音，之後才播得出來。 */
function unlockAudio(): void {
  try {
    audio ??= new AudioContext();
    if (audio.state === 'suspended') void audio.resume();
  } catch { /* 沒有聲音 */ }
}
function feedback(kind: ResultKind): void {
  if (kind === 'pending') return;
  const good = kind === 'ok' || kind === 'cancelled';
  try { navigator.vibrate?.(good ? 80 : [120, 80, 120]); } catch { /* 沒有震動 */ }
  try {
    if (!audio || audio.state !== 'running') return;
    const tones = good ? [[880, 0, 0.12]] : kind === 'duplicate' || kind === 'same_name' ? [[440, 0, 0.12], [440, 0.18, 0.12]] : [[220, 0, 0.35]];
    for (const [freq, at, len] of tones as [number, number, number][]) {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.frequency.value = freq;
      gain.gain.value = 0.2;
      osc.connect(gain).connect(audio.destination);
      osc.start(audio.currentTime + at);
      osc.stop(audio.currentTime + at + len);
    }
  } catch { /* 沒有聲音 */ }
}

/** 報到站（design.md 9.5）：連結＋PIN 登入，不用帳號。網址 /live/station/{活動代碼}#k={連結金鑰} */
export function Station({ eventCode }: { eventCode: string }) {
  const [key, setKey] = useState(() => takeKeyFromUrl(eventCode));
  const [token, setToken] = useState(() => saved.token(eventCode));
  const [ended, setEnded] = useState('');
  /** 這台裝置存了這場活動的名單嗎（還沒看是 null）。存了的話，重新開啟瀏覽器要先輸入 PIN（AC-OFF-03）。 */
  const [stored, setStored] = useState<boolean | null>(null);
  /** 這台的儲存空間讀不出來：不知道有沒有名單，不能當成沒有（那樣會跳過 PIN） */
  const [storeError, setStoreError] = useState(false);
  /** 名單清掉了（到期、連結停用），但這台還有幾筆沒上傳：登入前就要看得到，也匯得出來 */
  const [leftover, setLeftover] = useState<{ pending: number; closed: boolean } | null>(null);
  /** 停用或登出時沒清掉：名單可能還在這台，要讓人知道並再清一次 */
  const [uncleared, setUncleared] = useState<{ how: 'close' | 'clear'; said: string } | null>(null);
  const [unlocked, setUnlocked] = useState(() => isUnlocked(eventCode));
  const storedRef = useRef<boolean | null>(null);
  /** 正在放大給來賓掃。這台的每個分頁都一起：不然來賓換到另一個分頁就看得到名單 */
  const [door, setDoor] = useState(() => atDoor(eventCode));
  useEffect(() => onDoorChange(eventCode, () => setDoor(atDoor(eventCode))), [eventCode]);
  const changeDoor = useCallback((on: boolean) => { const kept = setAtDoor(eventCode, on); if (kept) setDoor(on); return kept; }, [eventCode]);
  const look = useCallback(() => {
    setStoreError(false);
    // 活動日過了的名單，開啟時就清掉（PIN 的驗證值一起）
    return sweepStations().then((gone) => { for (const g of gone) forgetPin(g); }, () => undefined)
      .then(() => hasStationPack(eventCode))
      .then(async (has) => {
        const d = has ? await readStation(eventCode) : null;
        const pending = d?.records.filter((r) => !r.sent).length ?? 0;
        setLeftover(d?.local && pending > 0 && onlyUnsent(d.local) ? { pending, closed: d.local.closedAt !== undefined } : null);
        storedRef.current = has;
        setStored(has);
      }).catch(() => setStoreError(true));
  }, [eventCode]);
  useEffect(() => { void look(); }, [look]);
  // 登入、PIN 畫面先用這台上次記下的主題；進到報到畫面後換成伺服器（或離線名單）上的
  useEffect(() => { applyStationLook(eventCode); }, [eventCode]);
  // 這台的另一個分頁登出或清除了：這個分頁也跟著（登入憑證是同一份，名單也是同一份）
  useEffect(() => {
    const ch = stationChannel(eventCode);
    if (!ch) return;
    ch.onmessage = (e: MessageEvent<{ t?: string }>) => {
      if (!fromOtherTab(e)) return;
      if (e.data?.t === 'signed-out' && saved.token(eventCode) === null) {
        setToken(null);
        // 另一個分頁是按「登出」的話連結金鑰也忘了；是連結被停用的話金鑰還在，可以再輸入 PIN
        setKey(takeKeyFromUrl(eventCode));
        setEnded((prev) => prev || '這台裝置已經在另一個分頁登出或被停用。');
      }
      void look();
    };
    return () => ch.close();
  }, [eventCode, look]);
  // 開著報到站時又掃了另一個入口的連結（只有 # 後面變了，頁面不會重新載入）
  useEffect(() => {
    const onHash = () => {
      if (!/(?:^#|&)k=/.test(location.hash)) return;
      setKey(takeKeyFromUrl(eventCode));
      setToken(saved.token(eventCode));
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [eventCode]);
  useEffect(() => { if (token) reportAsStation(token); }, [token]);
  useEffect(() => {
    window.addEventListener('pointerdown', unlockAudio);
    return () => window.removeEventListener('pointerdown', unlockAudio);
  }, []);

  /**
   * 這台不能再用了，清掉存著的東西，再告訴其他分頁。said 是要先說的原因。
   * close：連結被停用，名單馬上清，還沒上傳的紀錄留著；clear：工作人員自己登出（畫面上問過了），全部清掉。
   */
  const clean = useCallback(async (how: 'close' | 'clear', said: string) => {
    setEnded(said);
    forgetPin(eventCode);
    changeDoor(false);
    try {
      await (how === 'close' ? closeStation(eventCode) : clearStation(eventCode));
      setUncleared(null);
      setEnded(`${said}（這台裝置上的名單已經清除。）`);
    } catch { setUncleared({ how, said }); }
    tellTabs(eventCode, { t: 'signed-out' });
    await look();
  }, [eventCode, look, changeDoor]);
  // 伺服器不認這台了。expired：只是登入過期，重新輸入 PIN 就好，名單和還沒上傳的紀錄要留著；
  // 其他（連結被停用）：主辦不讓這台再用，名單馬上清掉。
  const signOut = useCallback((message: string, code?: string) => {
    saved.setToken(eventCode, null);
    setToken(null);
    if (code === 'station_expired') { setEnded(message); void look(); return; }
    void clean('close', message);
  }, [eventCode, clean, look]);
  const forget = useCallback(() => {
    if (token) stationLogout(token);
    saved.forget(eventCode);
    setToken(null);
    setKey(null);
    void clean('clear', '已登出這台裝置。要再使用，請重新開啟主辦提供的報到站連結。');
  }, [eventCode, clean, token]);

  // 報到站開著的時候才下載名單：這次開啟不用再輸入一次 PIN（下次重新開啟瀏覽器才要）
  const onStored = useCallback((has: boolean) => {
    if (has && storedRef.current === false) { markUnlocked(eventCode); setUnlocked(true); }
    storedRef.current = has;
    setStored(has);
  }, [eventCode]);

  /** 登入成功：工作人員就在這台前面，從報到站開始，不停在給來賓掃的畫面 */
  const signedIn = (t: string, pin: string) => { changeDoor(false); void rememberPin(eventCode, pin); setUnlocked(true); saved.setToken(eventCode, t); setEnded(''); setUncleared(null); setToken(t); };

  if (!token) {
    return (
      <Login eventCode={eventCode} linkKey={key} notice={ended} stored={stored === true && !leftover && !uncleared}
        onDone={signedIn}>
        {uncleared && (
          <div className="warn stack" role="alert" data-testid="station-uncleared">
            <strong>這台裝置可能還留著名單，沒有清掉</strong>
            <span>請關掉報到站的其他分頁，再清一次。還是不行，就到瀏覽器設定清除這個網站的資料。</span>
            <div className="row"><button type="button" onClick={() => void clean(uncleared.how, uncleared.said)}>再清一次</button></div>
          </div>
        )}
        {leftover && <LeftoverCard code={eventCode} {...leftover} />}
      </Login>
    );
  }
  if (storeError) {
    return (
      <main className="page station stack" data-testid="station-store-error">
        <h1 style={{ margin: 0 }}>報到站</h1>
        <div className="card stack">
          <p className="error" role="alert" style={{ margin: 0 }}>讀不到這台裝置的儲存空間，沒辦法確認這台有沒有存名單。請關掉其他分頁後再試一次；還是不行就重新開啟瀏覽器。</p>
          <div className="row"><button onClick={() => void look()}>再試一次</button></div>
        </div>
      </main>
    );
  }
  if (stored === null) return <main className="page station stack"><h1 style={{ margin: 0 }}>報到站</h1><p className="muted" role="status">載入中…</p></main>;
  // 正在給來賓掃：不換成 PIN 畫面（那裡有「清除」），QR 留著；要回報到站時一樣要 PIN
  if (stored && !unlocked && !door) {
    return <Lock eventCode={eventCode} token={token} onRevoked={signOut} onUnlocked={() => setUnlocked(true)} onRelogin={() => signOut('請重新輸入 PIN 登入。', 'station_expired')} onClear={forget} />;
  }
  return <Desk key={token} token={token} eventCode={eventCode} door={door} setDoor={changeDoor} onRevoked={signOut} onLogout={forget} onStored={onStored} onUnlocked={() => setUnlocked(true)} onSignedIn={signedIn} />;
}

/**
 * 這台裝置存了名單，重新開啟瀏覽器時先擋在這裡：輸入 PIN 才看得到報到站。
 * 沒有網路也能解鎖（比對登入時記下的驗證值）。這只擋畫面，不是加密。
 */
function Lock({ eventCode, token, onRevoked, onUnlocked, onRelogin, onClear }: { eventCode: string; token: string; onRevoked: (message: string, code?: string) => void; onUnlocked: () => void; onRelogin: () => void; onClear: () => void }) {
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [waiting, setWaiting] = useState(() => lockedFor(eventCode));
  const [pending, setPending] = useState(0);
  useEffect(() => { void readStation(eventCode).then((d) => setPending(d.records.filter((r) => !r.sent).length), () => undefined); }, [eventCode]);
  // 鎖著的時候也要問伺服器這台還能不能用：主辦停用連結後，名單不能等到有人輸對 PIN 才清掉
  useEffect(() => {
    let stop = false;
    const check = () => void stationCall(token, '/state').catch((e: unknown) => {
      if (!stop && e instanceof StationError && (e.code === 'station_revoked' || e.code === 'station_expired')) onRevoked(e.message, e.code);
    });
    check();
    const timer = setInterval(check, 30_000);
    return () => { stop = true; clearInterval(timer); };
  }, [token, onRevoked]);
  useEffect(() => {
    if (waiting <= 0) return;
    const timer = setInterval(() => setWaiting(lockedFor(eventCode)), 1000);
    return () => clearInterval(timer);
  }, [waiting > 0, eventCode]);

  function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    void unlock(eventCode, pin).then((r) => {
      setBusy(false);
      setPin('');
      if (r.status === 'ok') onUnlocked();
      else if (r.status === 'none') onRelogin();
      else if (r.status === 'locked') { setWaiting(r.wait); setError(''); }
      else setError(`PIN 不正確，還可以再試 ${r.left} 次。`);
    }, () => { setBusy(false); setError('沒有驗證成功，請再試一次。'); });
  }
  return (
    <main className="page station stack" data-testid="station-lock">
      <h1 style={{ margin: 0 }}>報到站</h1>
      <form className="card stack" onSubmit={submit}>
        <span>這台裝置存了這場活動的名單。請輸入 PIN 繼續。</span>
        <label>PIN（6 位數字）
          <input required inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} className="pin-input" value={pin} disabled={waiting > 0}
            onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 6))} />
        </label>
        <button className="primary" disabled={busy || pin.length !== 6 || waiting > 0}>{busy ? '確認中…' : '解鎖'}</button>
        {waiting > 0 && <p className="error" role="alert" style={{ margin: 0 }} data-testid="lock-wait">PIN 輸錯太多次，請 {Math.ceil(waiting / 60_000)} 分鐘後再試。</p>}
        {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      </form>
      <footer className="station-foot">
        {clearing ? (
          <div className="warn stack">
            <span>確定清除這台裝置上的名單與報到紀錄，並登出？{pending > 0 && <strong>還有 {pending} 筆報到沒上傳，清除後就找不回來。</strong>}</span>
            <div className="row">
              <button className="danger" onClick={onClear} data-testid="lock-clear-confirm">確定清除並登出</button>
              <button onClick={() => setClearing(false)}>先不要</button>
            </div>
          </div>
        ) : <button onClick={() => setClearing(true)} data-testid="lock-clear">清除這台裝置的資料…</button>}
      </footer>
    </main>
  );
}

function Login({ eventCode, linkKey, notice, stored, onDone, children }: { children?: ReactNode; eventCode: string; linkKey: string | null; notice: string; stored: boolean; onDone: (token: string, pin: string) => void }) {
  const [name, setName] = useState(saved.name);
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  if (!linkKey) {
    return (
      <main className="page station stack">
        <h1 style={{ margin: 0 }}>報到站</h1>
        {notice && <p className="notice" role="status" style={{ margin: 0 }}>{notice}</p>}
        {!notice && <p className="warn" role="alert" style={{ margin: 0 }}>請用主辦提供的報到站連結（或 QR）開啟這個頁面。</p>}
        {children}
      </main>
    );
  }
  function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    const typed = pin;
    stationLogin(eventCode, linkKey!, pin, name.trim())
      .then((r) => { saved.setName(name.trim()); onDone(r.token as string, typed); })
      .catch((err: Error) => { setError(err.message); setPin(''); })
      .finally(() => setBusy(false));
  }
  return (
    <main className="page station stack">
      <h1 style={{ margin: 0 }}>報到站</h1>
      {notice && <p className="warn" role="status" style={{ margin: 0 }}>{notice}</p>}
      {stored && <p className="notice" role="status" style={{ margin: 0 }} data-testid="login-stored">這台裝置上還存著名單與報到紀錄。登入後，還沒上傳的會自動上傳。</p>}
      {children}
      <form className="card stack" onSubmit={submit}>
        <label>這台裝置的名稱
          <input required maxLength={30} placeholder="例如：入口 1 號機" value={name} onChange={(e) => setName(e.target.value)} />
          <span className="muted">會出現在報到明細裡，方便主辦知道是哪一台。</span>
        </label>
        <label>PIN（6 位數字）
          <input required inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} className="pin-input" value={pin}
            onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 6))} />
        </label>
        <button className="primary" disabled={busy || pin.length !== 6}>進入報到站</button>
        {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
        <PrivacyNotice />
      </form>
    </main>
  );
}

/** 要輸入個人資料的地方都放這一行；另開一頁，填到一半的不會不見 */
const PrivacyNotice = () => <p className="muted" style={{ margin: 0 }} data-testid="privacy-notice">{PRIVACY_NOTICE}<a href="/privacy" target="_blank" rel="noopener" style={{ whiteSpace: 'nowrap' }}>隱私權說明</a></p>;

type Call = (path: string, body?: unknown, signal?: AbortSignal) => Promise<Record<string, unknown>>;
/** 送出一個會改資料的動作。id 是這個動作的編號：同一個編號重送，伺服器只會做一次。 */
type Act = (path: string, body: Record<string, unknown>, id?: string) => Promise<Result>;

function Desk({ door, setDoor, token, eventCode, onRevoked, onLogout, onStored, onUnlocked, onSignedIn }: { door: boolean; /** 記不住（儲存空間不能寫）就回 false，不放大 */ setDoor: (on: boolean) => boolean; onUnlocked: () => void; onSignedIn: (token: string, pin: string) => void; token: string; eventCode: string; onRevoked: (message: string, code?: string) => void; onLogout: () => void; onStored: (stored: boolean) => void }) {
  const [state, setState] = useState<State | null>(null);
  const [loadError, setLoadError] = useState('');
  const [stale, setStale] = useState(false);
  const [tab, setTab] = useState<Tab>('scan');
  const [result, setResult] = useState<Result | null>(null);
  /** 剛現場新增的來賓（含個人 QR）。另外存，切到別的分頁再回來還在。 */
  const [walkIn, setWalkIn] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  // 人數只採用「比較晚送出的請求」帶回來的：晚回來的舊回應不會把數字蓋回去
  const sent = useRef(0);
  const applied = useRef(0);
  const lastOk = useRef(Date.now());
  /** 所有請求共用：連結被停用就回到登入畫面；其他錯誤交給呼叫的地方顯示。 */
  const call = useCallback<Call>(async (path, body, signal) => {
    const mine = ++sent.current;
    try {
      const r = await stationCall(token, path, body, signal);
      lastOk.current = Date.now();
      if (alive.current) {
        setStale(false);
        if (r.counts && mine > applied.current) {
          applied.current = mine;
          setState((s) => (s ? { ...s, counts: r.counts as Counts } : s));
        }
      }
      return r;
    } catch (e) {
      if (e instanceof StationError && (e.code === 'station_revoked' || e.code === 'station_expired')) onRevoked(e.message, e.code);
      throw e;
    }
  }, [token, onRevoked]);

  // 離線名單與離線紀錄（AC-OFF-03）：有名單的話，連不上伺服器時改在這台記，連上後自動補傳
  const off = useStationOffline(eventCode, call);
  const offRef = useRef(off);
  offRef.current = off;
  const hasLocal = off.local !== null;
  useEffect(() => { if (off.loaded) onStored(hasLocal); }, [off.loaded, hasLocal, onStored]);

  // 每 30 秒確認一次：連結被停用時最慢一分鐘內這台就會跳回登入畫面；順便更新人數與開放狀態
  const refresh = useCallback(() => call('/state').then(
    (r) => {
      if (!alive.current) return;
      const next = r as unknown as State;
      // 人數已經在 call 裡依先後處理過了，這裡不再蓋
      setState((s) => (s ? { ...next, counts: s.counts } : next));
      setLoadError('');
      // 連上了：這台有還沒上傳的紀錄、或剛才是離線，馬上補傳
      if (offRef.current.net === 'offline' || offRef.current.pending > 0) offRef.current.cameOnline();
    },
    (e: Error) => {
      if (!alive.current) return;
      setLoadError(e.message);
      if ((e as StationError).code === 'network') offRef.current.wentOffline();
      // 一分鐘以上確認不了這台還能不能用：先把個資遮起來（這台存了離線名單的話不遮——那就是給沒有網路時用的）
      if (Date.now() - lastOk.current >= STALE_AFTER_MS && !offRef.current.usable) setStale(true);
    },
  ), [call]);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 30_000);
    const onVisible = () => { if (document.visibilityState === 'visible') void refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, [refresh]);

  const busyRef = useRef(false);
  const acting = useRef(0);
  const act = useCallback<Act>(async (path, body, id) => {
    const mine = ++acting.current;
    busyRef.current = true;
    setBusy(true);
    // 上一位的結果先收掉：處理中不能還看得到上一位的「報到成功」
    setResult({ kind: 'pending' });
    let next: Result;
    // 這個動作的編號：線上送、連不上改記在這台、之後補傳，都用同一個——伺服器只會記一次
    const rid = id ?? crypto.randomUUID();
    if (offRef.current.localFirst) {
      next = await offRef.current.act(path, body, rid);
    } else {
      try {
        const r = await call(path, { id: rid, ...body });
        next = { kind: r.result as ResultKind, attendee: r.attendee as Attendee | undefined, at: r.at as string | undefined, station: r.station as string | null | undefined, link: r.link as string | undefined, rows: r.rows as SearchRow[] | undefined, more: r.more === true };
        // 這台的名單也馬上記下這一筆：剛報到完就斷線，這台也知道他報到過了（不會再報到一次、同步碼裡也有他）
        if (next.attendee && (next.kind === 'ok' || next.kind === 'duplicate')) offRef.current.noteOnline(next.attendee.id, next.at ?? new Date().toISOString());
        else if (next.kind === 'cancelled') { const who = next.attendee?.id ?? (typeof body.attendee === 'string' ? body.attendee : null); if (who) offRef.current.noteOnline(who, null); }
      } catch (e) {
        const err = e as StationError;
        if (err.code === 'network' && offRef.current.usable) {
          // 連不上，而這台有名單：記在這台
          offRef.current.wentOffline();
          next = await offRef.current.act(path, body, rid);
        } else {
          next = err.code === 'checkin_not_open' ? { kind: 'not_open' } : { kind: 'error', message: err.message };
          if (err.code === 'checkin_not_open') void refresh();
          if (err.code === 'station_revoked' || err.code === 'station_expired') return next;
        }
      }
    }
    if (alive.current && mine === acting.current) {
      busyRef.current = false;
      setBusy(false);
      setResult(next);
      feedback(next.kind);
    }
    return next;
  }, [call, refresh]);

  // 正在處理上一位時先不收（回傳 false：這張 QR 等一下還會再問一次）
  const onScan = useCallback((text: string) => {
    if (busyRef.current) return false;
    void act('/checkin', { code: text });
    return true;
  }, [act]);

  // 沒有網路時重新開啟：伺服器問不到，用這台存的名單把畫面撐起來
  const view: State | null = state ?? (off.usable && off.local ? {
    station: { id: off.local.pack.station.id, name: off.local.pack.station.label, label: off.local.pack.station.label },
    event: { id: off.local.pack.event.id, code: off.local.pack.event.code, name: off.local.pack.event.name, status: off.local.pack.event.status, opensAt: off.local.pack.event.opensAt },
    counts: off.counts ?? { checkedIn: 0, total: 0 },
    look: off.local.pack.look,
    seats: off.local.pack.seats ?? null,
  } : null);
  const seatMap = view?.seats ?? null, seatImage = view?.look.seatmap ?? null;
  const seats = useMemo(() => (seatMap ? { map: seatMap, image: seatImage } : null), [seatMap, seatImage]);
  // 主辦改了座位圖（或收回）：這台存的離線名單也換成新的，不然斷網重開會看到舊圖。同一份只試一次
  const seatsNow = state ? JSON.stringify(state.seats ?? null) : null, seatsKept = off.local ? JSON.stringify(off.local.pack.seats ?? null) : null;
  const seatsAsked = useRef<string | null>(null);
  useEffect(() => {
    if (seatsNow === null || seatsKept === null || seatsNow === seatsKept || seatsAsked.current === seatsNow || off.net !== 'online' || !off.usable) return;
    seatsAsked.current = seatsNow;
    void off.download();
  }, [seatsNow, seatsKept, off.net, off.usable, off.download]);
  // 離線備援面板：平常收起來；有上傳問題或錯誤時自動打開
  // 有要注意的事（新的上傳問題、錯誤、名單過期、瀏覽器不保證保存）就自動打開一次；之後操作者可以自己收起來
  const [offOpen, setOffOpen] = useState(false);
  const attention = offlineAttention(off);
  const seenAttention = useRef('');
  useEffect(() => {
    if (attention && attention !== seenAttention.current) setOffOpen(true);
    seenAttention.current = attention;
  }, [attention]);
  const offShown = offOpen;
  // 掃描結果先蓋在相機上 2 秒（拿手機的人不用往下看），之後落回相機下面（盤點 #14）
  const [onCamera, setOnCamera] = useState(false);
  // 在畫面畫出來之前就定好位置，卡片不會先在相機下面閃一下
  useLayoutEffect(() => {
    if (!result) { setOnCamera(false); return; }
    setOnCamera(true);
    if (result.kind === 'pending') return;
    const t = setTimeout(() => setOnCamera(false), 2000);
    return () => clearTimeout(t);
  }, [result]);
  // 整頁跟著活動的主題與主辦主色（T02d）
  const viewTheme = view?.look.theme;
  const viewPrimary = view?.look.primary;
  useEffect(() => { if (viewTheme !== undefined) applyStationLook(eventCode, { theme: viewTheme, primary: viewPrimary }); }, [eventCode, viewTheme, viewPrimary]);
  // 名單清掉了、只剩沒上傳的：平常在離線備援面板裡；連不上而看不到面板時直接放在畫面上
  const rest = off.local && !off.usable && off.pending > 0 ? <LeftoverCard code={eventCode} pending={off.pending} closed={off.local.closedAt !== undefined} /> : null;
  // 給來賓掃的畫面排在最前面：還沒讀到資料、連不上時也不換成有「登出」的畫面
  if (door) {
    const seen = off.localFirst && off.local && off.counts ? off.counts : view?.counts ?? null;
    return <StationDoor eventCode={eventCode} name={view?.event.name ?? null} counts={seen} call={call} ended={view?.event.status === 'ended' || view?.event.status === 'readonly'} onBack={() => { setDoor(false); onUnlocked(); }} onSignedIn={onSignedIn} />;
  }
  if (!view) {
    return (
      <main className="page station stack">
        <h1 style={{ margin: 0 }}>報到站</h1>
        {loadError && off.loaded
          ? <div className="card stack"><p className="error" role="alert" style={{ margin: 0 }}>{loadError}</p><div className="row"><button onClick={() => void refresh()}>再試一次</button></div></div>
          : <p className="muted" role="status">載入中…</p>}
        {rest}
        {loadError && off.loaded && <LogoutFoot pending={off.pending} onLogout={onLogout} />}
      </main>
    );
  }
  // 離線時照這台最後知道的狀態；連著線時照伺服器的
  const local = off.localFirst && off.local ? off.local : null;
  const gate = local ? openNow(local) : view.event.status === 'draft' ? 'not_open' : view.event.status === 'ended' || view.event.status === 'readonly' ? 'over' : 'open';
  const notOpen = gate === 'not_open';
  const over = gate === 'over';
  const counts = local && off.counts ? off.counts : view.counts;
  return (
    <Seats.Provider value={seats}>
    <main className="page station stack">
      <header className="look-band station-header" data-testid="station-header">
        {/* 沒有網路又沒快取到時載不下來：整個收起來，不留破圖 */}
        {view.look.logo && <img key={view.look.logo} className="logo-chip" src={view.look.logo} alt="" decoding="async" onError={(e) => { e.currentTarget.hidden = true; }} />}
        <div className="station-head-text">
          <h1 style={{ fontSize: 20 }}>{view.event.name}</h1>
          <p>報到站：{view.station.label}</p>
          <p data-testid="station-counts">已報到 <strong>{counts.checkedIn}</strong>／{counts.total} 人{local && '（這台裝置的資料）'}</p>
        </div>
        {off.loaded && !stale && (
          // 離線備援平常收起來（盤點 #14）：狀態鈕顯示連線狀態與待上傳筆數，點了才展開
          <button type="button" className="station-net-toggle" data-testid="station-offline-toggle" aria-expanded={offShown} aria-controls="station-offline-panel"
            data-net={off.net} onClick={() => setOffOpen((v) => !v)}>
            <span>{attention && <span className="net-alert" aria-hidden="true">! </span>}{off.local ? (off.net === 'offline' ? '離線中' : '已連線') : '離線備援'}</span>
            {attention && <span className="sr-only">（有需要注意的事）</span>}
            {off.pending > 0 && <span>{off.pending} 筆待上傳</span>}
          </button>
        )}
      </header>
      {local && (
        <p className="warn" role="status" style={{ margin: 0 }} data-testid="station-offline-banner">
          {off.net === 'offline' ? '現在連不上伺服器：報到先記在這台裝置上，網路恢復後自動上傳。' : '正在把這台記的報到上傳…'}
        </p>
      )}
      {stale ? (
        <section className="card stack" data-testid="station-stale">
          <p className="warn" role="alert" style={{ margin: 0 }}>連不上伺服器超過一分鐘，畫面先收起來。網路恢復後按「重新連線」。</p>
          <div className="row"><button className="primary" onClick={() => void refresh()}>重新連線</button></div>
          {rest}
        </section>
      ) : (
        <>
          {off.loaded && (
            <div id="station-offline-panel" data-testid="station-offline" data-net={off.net} data-ready={off.usable} data-pending={off.pending} hidden={!offShown}>
              <StationOfflineCard off={off} eventCode={eventCode} online={off.net === 'online' && state !== null} />
            </div>
          )}
          {loadError && !local && <p className="warn" role="status" style={{ margin: 0 }}>{loadError}</p>}
          {notOpen && (
            <div className="warn stack" role="status" data-testid="not-open">
              <span>活動還沒開放報到{view.event.opensAt ? `，預計 ${dateTime(view.event.opensAt)} 自動開放` : '，請等主辦開放'}。</span>
              {local && (
                <>
                  <span>這是這台裝置上次連線時的狀態。主辦已經開放、只是這台連不上的話，可以先開始離線報到（主辦還沒開放的話，這些紀錄之後傳不上去）。</span>
                  <div className="row"><button onClick={() => void off.confirmOpened()} data-testid="station-opened">主辦已經開放，開始離線報到</button></div>
                </>
              )}
            </div>
          )}
          {over && <p className="warn" role="status" style={{ margin: 0 }}>活動已經結束，不能再報到。</p>}
          <nav className="tabs" aria-label="報到站功能" data-testid="station-tabs">
            {([['scan', '掃描'], ['search', '搜尋'], ['qr', '顯示 QR'], ['walkin', '現場新增'], ['claim', '領獎']] as const).map(([id, label]) => (
              // 處理中不能切換：結果回來時一定顯示在送出的那一頁
              <button key={id} aria-current={tab === id ? 'page' : undefined} disabled={busy} onClick={() => { setTab(id); setResult(null); }}>{label}</button>
            ))}
          </nav>

          {tab === 'scan' && (
            <>
              <div className="scan-stack" data-over={onCamera && result ? '' : undefined} data-testid="scan-stack">
                <Scanner onScan={onScan} instead={<><button type="button" disabled={busy} onClick={() => { setTab('qr'); setResult(null); }}>改放 QR 給來賓掃</button><button type="button" disabled={busy} onClick={() => { setTab('search'); setResult(null); }}>用姓名搜尋</button></>} />
                {result && <ResultCard result={result} />}
              </div>
              <ManualCode busy={busy} onSubmit={(text) => void act('/checkin', { code: text })} />
            </>
          )}
          {tab === 'search' && <Search call={call} act={act} busy={busy} result={result} off={off} />}
          {tab === 'qr' && <StationQr eventCode={eventCode} call={call} onDoor={() => { setResult(null); setWalkIn(null); return setDoor(true); }} />}
          {tab === 'walkin' && <WalkIn act={act} busy={busy} result={result} done={walkIn} onDone={setWalkIn} />}
          {tab === 'claim' && local && <p className="warn" role="status" style={{ margin: 0 }} data-testid="claim-offline">領獎要連線才能標示。沒有網路時，請到控台核銷。</p>}
          {tab === 'claim' && <Claim call={call} busy={busy} busyRef={busyRef} setBusy={setBusy} />}
        </>
      )}
      <LogoutFoot pending={off.pending} onLogout={onLogout} />
    </main>
    </Seats.Provider>
  );
}

/** 登出這台裝置：先問，有還沒上傳的寫明幾筆。 */
function LogoutFoot({ pending, onLogout }: { pending: number; onLogout: () => void }) {
  const [leaving, setLeaving] = useState(false);
  return (
    <footer className="station-foot" data-testid="station-foot">
      {leaving ? (
        <div className="warn stack">
          <span>登出後，這台裝置要重新開啟報到站連結、輸入 PIN 才能再用；這台存的名單也會清除。借來的手機用完請登出。{pending > 0 && <strong>還有 {pending} 筆報到沒上傳，登出後就找不回來。</strong>}</span>
          <div className="row">
            <button className="danger" onClick={onLogout}>確定登出</button>
            <button onClick={() => setLeaving(false)}>先不要</button>
          </div>
        </div>
      ) : <button onClick={() => setLeaving(true)}>登出這台裝置</button>}
    </footer>
  );
}

/** 整張大卡片：綠色成功、黃色已報到過、紅色查無此人或沒完成（另外有符號，不只靠顏色）。 */
function ResultCard({ result }: { result: Result }) {
  const a = result.attendee;
  const seats = useContext(Seats);
  // 要帶位的時候才畫：剛報到、或已經報到過又來問
  const guide = a && seats && (result.kind === 'ok' || result.kind === 'duplicate') ? seats : null;
  const mine = guide ? seatOf(guide.map, a!.table) : -1;
  return (
    <section className="result" data-kind={result.kind} data-testid="result" role="status" aria-live="assertive">
      <strong className="result-title"><span className="result-mark" aria-hidden="true">{MARKS[result.kind]}</span>{TITLES[result.kind]}</strong>
      {a && <span className="result-name">{a.name}</span>}
      {a && (a.table || a.diet) && (
        <span className="result-seat">
          {a.table && <>桌次 <strong>{a.table}</strong></>}
          {a.table && a.seat && <>・座位 <strong>{a.seat}</strong></>}
          {a.table && a.diet && '・'}
          {a.diet && <>餐點 <strong>{a.diet}</strong></>}
        </span>
      )}
      {a && <span>{[a.department, a.employeeNo, a.category && a.category !== 'employee' ? CATEGORY_LABELS[a.category] : null].filter(Boolean).join('・')}</span>}
      {a?.note && <span className="result-note">備註：{a.note}</span>}
      {result.offline && <span className="result-note" data-testid="result-offline">記在這台裝置上，網路恢復後自動上傳。</span>}
      {result.kind === 'duplicate' && result.at && <span>先前在 {time(result.at)} 報到{result.station ? `（${result.station}）` : ''}，不用再報到。</span>}
      {guide && mine < 0 && <span className="result-note" data-testid="result-no-seat">{a!.table ? '座位圖上找不到這一桌，請問主辦。' : '名單上沒有桌次，請問主辦。'}</span>}
      {guide && mine >= 0 && <div className="result-map" data-testid="result-map"><SeatMapView map={guide.map} mine={mine} tag="這一桌" image={guide.image} label={`座位圖，亮起的是${a!.table}`} /></div>}
      {result.kind === 'not_found' && <span>這個 QR 無效，或已經重新產生。可以改用「搜尋」找人。</span>}
      {result.kind === 'not_open' && <span>主辦開放報到後才能受理。</span>}
      {result.kind === 'error' && <span>{result.message}</span>}
    </section>
  );
}

// 領獎（AC-DRW-09）-----------------------------------------------------------
type ClaimKind = 'claimed' | 'duplicate' | 'void' | 'not_found' | 'unclaimed' | 'cancelled' | 'not_open' | 'error' | 'pending';
interface ClaimResult { kind: ClaimKind; prize?: string; name?: string | null; employeeNo?: string | null; department?: string | null; at?: string | null; station?: string | null; message?: string; personal?: boolean }
interface PrizeRow { winner: string; prize: string; name: string | null; employeeNo: string | null; department: string | null; state: 'won' | 'claimed' | 'void'; at: string | null; station: string | null; claim: string | null }
const CLAIM_TITLES: Record<ClaimKind, string> = {
  claimed: '已領取', duplicate: '已經領過', void: '已作廢，不能領', not_found: '查無此獎', unclaimed: '已取消領取',
  cancelled: '這次領取已被取消', not_open: '活動還沒開放', error: '沒有完成', pending: '處理中…',
};
/** 卡片的顏色、符號、聲音沿用報到的那幾種。 */
const CLAIM_LOOK: Record<ClaimKind, ResultKind> = {
  claimed: 'ok', duplicate: 'duplicate', void: 'error', not_found: 'not_found', unclaimed: 'cancelled',
  cancelled: 'error', not_open: 'not_open', error: 'error', pending: 'pending',
};
/** 得獎者手機上的兌獎 QR 的內容。其他的（座位卡上的個人 QR）拿去找這個人得了什麼獎。 */
const REDEEM = /^P\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{16}$/;

function ClaimCard({ result }: { result: ClaimResult }) {
  const look = CLAIM_LOOK[result.kind];
  return (
    <section className="result" data-kind={look} data-claim={result.kind} data-testid="claim-result" role="status" aria-live="assertive">
      <strong className="result-title"><span className="result-mark" aria-hidden="true">{MARKS[look]}</span>{CLAIM_TITLES[result.kind]}</strong>
      {result.prize && <span className="result-seat">獎項 <strong>{result.prize}</strong></span>}
      {result.name && <span className="result-name">{result.name}</span>}
      {(result.department || result.employeeNo) && <span>{[result.department, result.employeeNo].filter(Boolean).join('・')}</span>}
      {result.kind === 'duplicate' && result.at && <span>先前在 {time(result.at)} 領取{result.station ? `（${result.station}）` : ''}</span>}
      {result.kind === 'void' && <span>這筆得獎已經由主辦作廢。有疑問請洽主辦。</span>}
      {result.kind === 'not_found' && <span>{result.personal ? '查不到這個 QR 的人（可能不是這場活動的，或已經重新產生）。請改用姓名搜尋。' : '這個 QR 不是這場活動的兌獎 QR，或已經失效。可以改用搜尋找得獎者。'}</span>}
      {result.kind === 'cancelled' && <span>請在下面的名單重新標示。</span>}
      {result.kind === 'not_open' && <span>主辦開放報到後才能受理。</span>}
      {result.kind === 'error' && <span>{result.message}</span>}
    </section>
  );
}

/**
 * 領獎：掃得獎者手機上的兌獎 QR 直接標示已領取；或掃座位卡的個人 QR、搜尋姓名找出得獎紀錄再標示。
 * 按錯可以取消領取（原本的紀錄會留著）。
 */
function Claim({ call, busy, busyRef, setBusy }: { call: Call; busy: boolean; busyRef: { current: boolean }; setBusy: (b: boolean) => void }) {
  const [q, setQ] = useState('');
  const [result, setResult] = useState<ClaimResult | null>(null);
  const [found, setFound] = useState<{ rows: PrizeRow[]; more: boolean; label: string } | null>(null);
  const [error, setError] = useState('');
  const [undoing, setUndoing] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const latest = useRef(0);
  /** 畫面上的名單是怎麼找出來的（重新整理名單時用同一個條件）。 */
  const current = useRef<{ body: Record<string, unknown>; label: string } | null>(null);

  const lookup = useCallback(async (body: Record<string, unknown>, label: string, keep = false) => {
    const mine = ++latest.current;
    current.current = { body, label };
    setError('');
    setUndoing(null);
    if (!keep) setFound(null);
    setSearching(true);
    try {
      const r = await call('/prizes', body);
      if (!alive.current || mine !== latest.current) return;
      if (r.result === 'not_found') { setFound(null); setResult({ kind: 'not_found', personal: true }); feedback('not_found'); return; }
      setFound({ rows: r.rows as PrizeRow[], more: r.more === true, label });
    } catch (e) {
      if (alive.current && mine === latest.current) { setError((e as Error).message); setFound(null); }
    } finally {
      if (alive.current && mine === latest.current) setSearching(false);
    }
  }, [call]);

  /** 標示已領取或取消領取。每按一次是一個新編號；網路重送會帶同一個，伺服器只做一次。 */
  const act = useCallback(async (path: string, body: Record<string, unknown>) => {
    // 同一瞬間連按兩下：只送一次（按鈕要等重新畫才會鎖住）
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setUndoing(null);
    setResult({ kind: 'pending' });
    let next: ClaimResult;
    try {
      const r = await call(path, { id: crypto.randomUUID(), ...body });
      next = { kind: r.result as ClaimKind, prize: r.prize as string | undefined, name: r.name as string | null, employeeNo: r.employeeNo as string | null, department: r.department as string | null, at: r.at as string | null, station: r.station as string | null };
    } catch (e) {
      const err = e as StationError;
      next = err.code === 'checkin_not_open' ? { kind: 'not_open' } : { kind: 'error', message: err.message };
      if (err.code === 'station_revoked') next = { kind: 'pending' };
    }
    // 「處理中」是整個報到站共用的：這個分頁就算已經被收起來（斷線遮蔽畫面時），也一定要解開，不然回來之後全部按鈕都按不了
    busyRef.current = false;
    setBusy(false);
    if (!alive.current || next.kind === 'pending') return;
    setResult(next);
    feedback(CLAIM_LOOK[next.kind]);
    // 名單上的狀態跟著更新
    if (current.current) void lookup(current.current.body, current.current.label, true);
  }, [call, lookup, busyRef, setBusy]);

  /** 掃到或輸入的內容：兌獎 QR 直接領；其他的當成個人 QR，找這個人的得獎紀錄。 */
  const take = useCallback((text: string) => {
    if (busyRef.current) return false;
    const t = text.trim();
    // 直接領取：先前還沒回來的查詢一律作廢，不然晚到的「查無此人」會蓋掉這一位的結果
    if (REDEEM.test(t)) { latest.current += 1; current.current = null; setFound(null); setError(''); setSearching(false); void act('/claim', { code: t }); } else { setResult(null); void lookup({ code: t }, '這張 QR 的人'); }
    return true;
  }, [act, lookup, busyRef]);

  function submit(e: FormEvent) {
    e.preventDefault();
    const t = q.trim();
    if (!t || busy) return;
    // 掃碼槍會把 QR 的內容打進這一格
    if (REDEEM.test(t) || /#t=|^[0-9a-z]+-[A-Za-z0-9_-]{12}$/.test(t)) { take(t); setQ(''); return; }
    setResult(null);
    void lookup({ q: t }, `「${t}」`);
  }

  return (
    <>
      <Scanner onScan={take} />
      {result && <ClaimCard result={result} />}
      <form className="row" role="search" aria-label="找得獎者" onSubmit={submit}>
        <label style={{ flex: '1 1 180px' }}>得獎者的姓名、員工編號或部門（也可以用掃碼槍掃 QR）
          <input type="search" value={q} maxLength={500} autoComplete="off" autoCapitalize="off" spellCheck={false} onChange={(e) => setQ(e.target.value)} />
        </label>
        <button className="primary" style={{ alignSelf: 'end' }} disabled={busy || !q.trim()}>搜尋</button>
      </form>
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      {searching && !found && <p className="muted" role="status" style={{ margin: 0 }}>搜尋中…</p>}
      {found && (found.rows.length === 0 ? <p className="muted" style={{ margin: 0 }} data-testid="claim-empty">{found.label}沒有得獎紀錄（還沒揭曉的不會出現）。</p> : (
        <ul className="list card" style={{ paddingBlock: 4 }}>
          {found.rows.map((r) => (
            <li key={r.winner} data-testid="claim-row" data-state={r.state}>
              <div className="list-main">
                <strong>{r.prize}
                  {r.state === 'claimed' && <span className="tag">已領取{r.at ? ` ${time(r.at)}` : ''}</span>}
                  {r.state === 'void' && <span className="tag">已作廢</span>}
                </strong>
                <span>{r.name ?? '（姓名已刪除）'}</span>
                <span className="muted">{[r.employeeNo, r.department, r.state === 'claimed' ? r.station : null].filter(Boolean).join('・') || '—'}</span>
              </div>
              {r.state === 'won' && <button className="primary" disabled={busy} aria-label={`標示已領取：${r.name ?? '這位得獎者'}的「${r.prize}」`} onClick={() => void act('/claim', { winner: r.winner })}>標示已領取</button>}
              {r.state === 'claimed' && undoing !== r.winner && <button disabled={busy} aria-label={`取消領取：${r.name ?? '這位得獎者'}的「${r.prize}」`} onClick={() => setUndoing(r.winner)}>取消領取</button>}
              {undoing === r.winner && (
                <div className="warn stack" style={{ flex: '1 1 100%' }}>
                  <span>確定要取消 {r.name ?? '這位得獎者'} 的「{r.prize}」領取紀錄嗎？（原本的紀錄會留著）</span>
                  <div className="row">
                    <button className="danger" disabled={busy} onClick={() => void act('/claim/cancel', { winner: r.winner, claim: r.claim })}>確定取消領取</button>
                    <button disabled={busy} onClick={() => setUndoing(null)}>先不要</button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      ))}
      {found?.more && <p className="muted" style={{ margin: 0 }}>符合的超過 20 筆，請多打幾個字。</p>}
    </>
  );
}

/** 相機不能用、或接了掃碼槍時：把 QR 的內容打（或掃）進來。 */
function ManualCode({ busy, onSubmit }: { busy: boolean; onSubmit: (text: string) => void }) {
  const [text, setText] = useState('');
  return (
    <form className="row" aria-label="輸入 QR 內容" data-testid="station-manual" onSubmit={(e) => { e.preventDefault(); if (text.trim() && !busy) { onSubmit(text.trim()); setText(''); } }}>
      <label style={{ flex: '1 1 180px' }}>用掃碼槍，或貼上個人連結
        <input value={text} maxLength={500} autoComplete="off" autoCapitalize="off" spellCheck={false} onChange={(e) => setText(e.target.value)} />
      </label>
      <button style={{ alignSelf: 'end' }} disabled={busy || !text.trim()}>報到</button>
    </form>
  );
}

/** 清單上名字下面那一行。extra：同名的現場新增要多寫的時間 */
const about = (r: SearchRow, extra?: string): string =>
  [r.employeeNo, r.department, r.table ? `桌次 ${r.table}${r.seat ? ` 座位 ${r.seat}` : ''}` : null, r.diet, r.category && r.category !== 'employee' ? CATEGORY_LABELS[r.category] : null, extra].filter(Boolean).join('・') || '—';

function Search({ call, act, busy, result, off }: { call: Call; act: Act; busy: boolean; result: Result | null; off: StationOffline }) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState<{ rows: SearchRow[]; more: boolean; q: string } | null>(null);
  const [error, setError] = useState('');
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const latest = useRef(0);
  /** 畫面上的名單是搜尋什麼得到的（最近一次送出的搜尋）。 */
  const current = useRef('');
  const offRef = useRef(off);
  offRef.current = off;

  const search = useCallback(async (text: string, keep = false) => {
    const mine = ++latest.current;
    current.current = text;
    setError('');
    setSearching(true);
    setCancelling(null);
    // 換了搜尋的字：舊名單先收掉，不會按到上一次搜尋的人
    if (!keep) setFound(null);
    try {
      // 離線中：在這台存的名單裡找（只有必要欄位，沒有備註）
      const r = offRef.current.localFirst ? offRef.current.search(text) : await call('/search', { q: text });
      if (mine === latest.current) setFound({ rows: r.rows as SearchRow[], more: r.more === true, q: text });
    } catch (e) {
      if ((e as StationError).code === 'network' && offRef.current.usable) {
        offRef.current.wentOffline();
        if (mine === latest.current) setFound({ ...offRef.current.search(text), q: text });
      } else if (mine === latest.current) { setError((e as Error).message); setFound(null); }
    } finally {
      if (mine === latest.current) setSearching(false);
    }
  }, [call]);

  const run = async (path: string, attendee: string, q: string) => {
    setCancelling(null);
    await act(path, { attendee });
    // 這段時間沒有搜尋別的，才更新這份名單
    if (current.current === q) await search(q, true);
  };

  const labels = walkInLabels(found?.rows ?? []);
  return (
    <>
      <form className="row" role="search" onSubmit={(e) => { e.preventDefault(); if (q.trim()) void search(q.trim()); }}>
        <label style={{ flex: '1 1 180px' }}>姓名、員工編號或部門
          <input type="search" value={q} maxLength={50} onChange={(e) => setQ(e.target.value)} />
        </label>
        <button className="primary" style={{ alignSelf: 'end' }} disabled={searching || busy || !q.trim()}>搜尋</button>
      </form>
      {result && <ResultCard result={result} />}
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      {searching && !found && <p className="muted" role="status" style={{ margin: 0 }}>搜尋中…</p>}
      {found && (found.rows.length === 0 ? <p className="muted" style={{ margin: 0 }} data-testid="search-empty">找不到「{found.q}」。名單上沒有的來賓可以用「現場新增」。</p> : (
        <ul className="list card" style={{ paddingBlock: 4 }}>
          {found.rows.map((r) => (
            <li key={r.id} data-testid="search-row">
              <div className="list-main">
                <strong>{r.name}{r.checkedInAt && <span className="tag">已報到 {time(r.checkedInAt)}</span>}</strong>
                <span className="muted">{about(r, labels.get(r.id))}</span>
                {r.note && <span className="muted">備註：{r.note}</span>}
              </div>
              {!r.checkedInAt && <button className="primary" disabled={busy || searching} onClick={() => void run('/checkin', r.id, found.q)}>報到</button>}
              {r.checkedInAt && cancelling !== r.id && <button disabled={busy || searching} onClick={() => setCancelling(r.id)}>取消報到</button>}
              {cancelling === r.id && (
                <div className="warn stack" style={{ flex: '1 1 100%' }}>
                  <span>確定要取消 {r.name} 的報到嗎？（原本的紀錄會留著）</span>
                  <div className="row">
                    <button className="danger" disabled={busy || searching} onClick={() => void run('/cancel', r.id, found.q)}>確定取消報到</button>
                    <button disabled={busy} onClick={() => setCancelling(null)}>先不要</button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      ))}
      {found?.more && <p className="muted" style={{ margin: 0 }}>符合的人超過 20 位，請多打幾個字。</p>}
    </>
  );
}

/** 現場新增送出的內容 */
type Guest = { name: string; category: Category; table: string | null };

function WalkIn({ act, busy, result, done, onDone }: { act: Act; busy: boolean; result: Result | null; done: Result | null; onDone: (r: Result | null) => void }) {
  const empty = { name: '', category: 'guest' as Category, table: '' };
  const [v, setV] = useState(empty);
  /**
   * 這一位來賓的請求編號：內容沒改就一直用同一個。
   * 斷線時不知道伺服器新增了沒，再按一次也只會有一位（伺服器認得這個編號）。
   */
  const pending = useRef<{ form: string; id: string } | null>(null);
  /**
   * 送出後名單上有同名的人：先選是不是同一位，還沒新增。body 是當時送出的那一份，「另外新增」就送這一份；
   * 改了任何一欄就收起來，重新送出再問。
   */
  const [asked, setAsked] = useState<{ body: Guest; rows: SearchRow[]; more: boolean } | null>(null);
  const edit = (next: Partial<typeof empty>) => { setV({ ...v, ...next }); setAsked(null); };
  const typed: Guest = { name: v.name.trim(), category: v.category, table: v.table.trim() || null };
  /** 現在畫面上填的；回應回來時用來對照 */
  const now = useRef('');
  now.current = JSON.stringify(typed);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { if (asked) { panel.current?.scrollIntoView({ block: 'nearest' }); panel.current?.focus({ preventScroll: true }); } }, [asked]);

  if (done) {
    return (
      <>
        <ResultCard result={done} />
        <section className="card stack" style={{ justifyItems: 'center', textAlign: 'center' }}>
          {done.link ? (
            <>
              <strong>請來賓用手機掃這個 QR</strong>
              <Qr className="qr-big" text={done.link} label={`${done.attendee?.name ?? '來賓'} 的個人 QR`} />
              <span className="muted">掃了之後就能在手機上參加問答、收到中獎通知。這個 QR 只在這裡顯示，請等來賓掃完再按下一位。</span>
            </>
          ) : (
            <span className="muted" data-testid="walkin-offline">現在沒有網路，這位來賓先記在這台裝置上，還沒有個人 QR（網路恢復上傳後，請主辦從後台提供）。</span>
          )}
          <button className="primary" onClick={() => { setV(empty); onDone(null); }}>新增下一位</button>
        </section>
      </>
    );
  }
  /** same：ask 是有同名的先問；new 是工作人員看過了，確定另外新增 */
  function send(same: 'ask' | 'new', body: Guest) {
    if (busy) return;
    const form = JSON.stringify(body);
    if (pending.current?.form !== form) pending.current = { form, id: crypto.randomUUID() };
    void act('/walk-in', { ...body, same }, pending.current.id).then((r) => {
      if (r.kind === 'same_name' && now.current === form) setAsked({ body, rows: r.rows ?? [], more: r.more === true });
      if (r.kind === 'ok' && (r.link || r.offline)) { pending.current = null; setAsked(null); onDone(r); }
    });
  }
  function itsThem(attendee: string) {
    if (busy) return;
    void act('/checkin', { attendee }).then((r) => {
      if (r.kind === 'ok' || r.kind === 'duplicate') { pending.current = null; setAsked(null); setV(empty); }
    });
  }
  const labels = walkInLabels(asked?.rows ?? [], true);
  return (
    <>
      <form className="card stack" aria-label="現場新增來賓" onSubmit={(e) => { e.preventDefault(); send('ask', typed); }}>
        <span className="muted">名單上沒有的人才用這裡。新增後會直接報到。</span>
        {/* 送出期間鎖住：回來的結果一定是畫面上這一份 */}
        <fieldset className="plain stack" disabled={busy}>
          <label>姓名<input required maxLength={100} value={v.name} onChange={(e) => edit({ name: e.target.value })} /></label>
          <label>身分類別
            <select value={v.category} onChange={(e) => edit({ category: e.target.value as Category })}>
              {(Object.keys(CATEGORY_LABELS) as Category[]).map((c) => <option key={c} value={c}>{CATEGORY_LABELS[c]}</option>)}
            </select>
          </label>
          <label>桌次（選填）<input maxLength={20} value={v.table} onChange={(e) => edit({ table: e.target.value })} /></label>
        </fieldset>
        {!asked && <button className="primary" disabled={busy || !v.name.trim()}>新增並報到</button>}
        <PrivacyNotice />
      </form>
      {result && result.kind !== 'same_name' && <ResultCard result={result} />}
      {asked && (
        <section className="card stack" ref={panel} tabIndex={-1} aria-label="名單上有同名的人" data-testid="same-name">
          <strong role="status">名單上有同名的「{asked.body.name}」，還沒新增。是這位嗎？</strong>
          <ul className="list">
            {asked.rows.map((r) => (
              <li key={r.id} data-testid="same-name-row">
                <div className="list-main">
                  <strong>{r.name}{r.checkedInAt && <span className="tag">已報到 {time(r.checkedInAt)}</span>}</strong>
                  <span className="muted">{about(r, labels.get(r.id))}</span>
                </div>
                <button type="button" className={r.checkedInAt ? undefined : 'primary'} disabled={busy} onClick={() => itsThem(r.id)}>{r.checkedInAt ? '就是這位' : '就是這位，幫他報到'}</button>
              </li>
            ))}
          </ul>
          {asked.more && <p className="muted" style={{ margin: 0 }}>同名的人超過 20 位，其他的請用「搜尋」加上部門或編號找。</p>}
          <button type="button" disabled={busy} onClick={() => send('new', asked.body)}>不是同一人，另外新增</button>
        </section>
      )}
      {result?.kind === 'error' && <p className="muted" style={{ margin: 0 }}>不確定有沒有成功時，直接再按一次剛才的按鈕：同一位來賓不會被新增兩次。</p>}
    </>
  );
}
