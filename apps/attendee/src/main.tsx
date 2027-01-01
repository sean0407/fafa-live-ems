import '@fafa/ui/base.css';
import '@fafa/ui/phone.css';
import '@fafa/ui/seat-map.css';
import './attendee.css';
import { h, render, type VNode } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ClientMessage, PartyView, QuizResult, QuizView, Scene } from '@fafa/protocol';
import { connectRoom, ElsewhereError, FatalConnectError, shardUrl, tokenAttendee, type ConnectionStatus } from '@fafa/protocol/client';
import { normalizeTheme, type PublicLook } from '@fafa/core/color';
import { showVars, themeMark } from '@fafa/core/theme';
import { seatOf, type SeatMap } from '@fafa/core/seats';
import { seatMapWith } from '@fafa/ui/seat-map';
import { PRIVACY_NOTICE } from '@fafa/core/keep';
import { prizeSource } from '@fafa/core/winner';
import { retryDelayMs } from './retry';
import { tableUnits } from './fit';
import { PartyCard } from './party';
import { PARTY_NAMES } from '@fafa/core/party';
import { SongCard } from './song';
import { PhotoCard } from './photo';
import { BingoCard } from './bingo';
import { ShakeCard } from './shake';
import { QuizCard, useClockSync, type AnswerAck, type Restored } from './quiz';

type Phase = 'before' | 'open' | 'closed';
type SelfMode = 'off' | 'static' | 'dynamic';
interface Session {
  token: string; eventId: string; shard: number; eventName: string; you: { name: string; table: string | null; /** 同一桌的第幾個位子 */ seat?: string }; look?: PublicLook; /** 座位圖；主辦還沒給賓客看就沒有 */ seats?: SeatMap | null;
  /** 第幾輪：主辦退回並清除後會變 */ round?: number;
  checkedIn?: boolean; selfCheckin?: SelfMode; checkin?: Phase; prizes?: Prize[];
}
/** 我得的獎。won：還沒領（code 是兌獎碼）；claimed：已領取；void：主辦作廢了。kind：不是一般抽獎時才有，會標出怎麼得的。 */
interface Prize { id: string; prize: string; kind?: string; state: 'won' | 'claimed' | 'void'; claimedAt: string | null; code: string | null }
interface Gate { eventName: string; mode: SelfMode; checkin: Phase; look?: PublicLook; pass?: string; /** 這場有人設了驗證碼 */ verify?: boolean }

const eventCode = /^\/a\/([a-z0-9]{6,12})\/?$/.exec(location.pathname)?.[1] ?? null;
const STORAGE_KEY = `fafa:pc:${eventCode}`;

/** 無痕模式或部分 App 內建瀏覽器不能存，失敗時照常使用這次讀到的值。 */
const store = {
  get(): string | null {
    try { return localStorage.getItem(STORAGE_KEY); } catch { return null; }
  },
  set(v: string) {
    try { localStorage.setItem(STORAGE_KEY, v); } catch { /* 不能存就算了 */ }
  },
  clear() {
    try { localStorage.removeItem(STORAGE_KEY); } catch { /* 不能存就算了 */ }
  },
};

/** 網址 # 之後帶的東西：t 是個人碼（座位卡），k 是大螢幕上動態 QR 的短碼。讀進來就從網址拿掉。 */
const hash = new URLSearchParams(location.hash.slice(1));
const dynamicCode = hash.get('k');

// 同一個分頁又掃了一次 QR（瀏覽器只換了 # 之後的部分，不會重新載入）：重新載入，照新的 QR 從頭來
window.addEventListener('hashchange', () => {
  const next = new URLSearchParams(location.hash.slice(1));
  if (next.has('t') || next.has('k')) location.reload();
});

/** 個人碼存到這支手機，重新整理不必再掃。 */
function takePersonalCode(): string | null {
  const fromHash = hash.get('t');
  if (fromHash) store.set(fromHash);
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  return fromHash ?? store.get();
}

/** 這支手機的隨機識別碼：自助報到的失敗次數用它算（不是用網路位址，全場常常共用同一個）。存不了就每次重新產生。 */
function deviceId(): string {
  const KEY = 'fafa:dev';
  const make = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  try {
    let id = localStorage.getItem(KEY);
    if (!id || !/^[0-9a-f]{32}$/.test(id)) { id = make(); localStorage.setItem(KEY, id); }
    return id;
  } catch { return make(); }
}
const device = deviceId();

function newId(): string {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40; b[8] = (b[8]! & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, readonly retryAfter?: number) { super(message); }
}
/** 送一個請求到這場活動；連不上或讀不到回應時 status 是 0。 */
async function post<T>(path: string, body: unknown): Promise<T> {
  let res: Response;
  let json: (T & { error?: string; code?: string; retryAfter?: number }) | null;
  try {
    res = await fetch(`/api/a/${eventCode}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    json = (await res.json()) as typeof json;
  } catch {
    throw new ApiError('連不上網路，請再試一次。', 0);
  }
  if (!res.ok) throw new ApiError(json?.error ?? '現在沒辦法處理，請再試一次。', res.status, json?.code, json?.retryAfter);
  return json as T;
}

/** 動態 QR 換來的通行證（10 分鐘）；只放記憶體，重新整理就要再掃一次大螢幕。 */
let pass: string | undefined;
/** 還沒過期的通行證（開頭是到期時間）；過期或被伺服器退回就當作沒有。 */
function validPass(): string | undefined {
  if (pass && Number(pass.split('.')[0]) * 1000 <= Date.now()) pass = undefined;
  return pass;
}
let gateOnce: Promise<Gate> | null = null;
function gate(fresh = false): Promise<Gate> {
  if (fresh) gateOnce = null;
  gateOnce ??= post<Gate>('gate', { device, ...(dynamicCode ? { k: dynamicCode } : {}) }).then(
    (g) => { if (g.pass) pass = g.pass; return g; },
    (e) => { gateOnce = null; throw e; },
  );
  return gateOnce;
}

async function getSession(code: string): Promise<Session> {
  const res = await fetch(`/api/a/${eventCode}/session`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }),
  }).catch(() => { throw new Error('網路不穩，正在重新連線，請稍候。'); });
  const body = (await res.json().catch(() => ({}))) as Session & { error?: string };
  if (res.status === 400 || res.status === 404) {
    // QR 無效或已重新產生：重試也不會成功，清掉這支手機存的舊碼。
    store.clear();
    throw new InvalidCodeError(body.error ?? '這個 QR 無效，請到報到站請工作人員協助。');
  }
  // 只有「人數較多」與伺服器暫時出錯值得重試；其他 4xx 重試也不會好
  if (!res.ok && res.status !== 429 && res.status < 500) throw new FatalConnectError(body.error ?? '連不上活動，請到報到站請工作人員協助。');
  if (!res.ok) {
    const e = new Error(body.error ?? '連不上活動，請稍後再試。') as Error & { retryAfterMs?: number };
    const wait = Number(res.headers.get('retry-after'));
    if (Number.isFinite(wait) && wait > 0) e.retryAfterMs = Math.min(wait, 30) * 1000;
    throw e;
  }
  return body;
}

class InvalidCodeError extends FatalConnectError {}

/** 重讀我得的獎，與主辦最新的領獎說明。憑證過期回 null（呼叫的人改用個人碼重新換身分）；連不上就丟錯。 */
async function getPrizes(token: string): Promise<{ prizes: Prize[]; claim: string | null } | null> {
  const res = await fetch('/api/a/prizes', { method: 'POST', headers: { authorization: `Room ${token}` } });
  if (res.status === 401) return null;
  if (!res.ok) throw new Error('prizes');
  const v = (await res.json()) as { prizes: Prize[]; claim?: string | null };
  return { prizes: v.prizes, claim: v.claim ?? null };
}

/** 兌獎 QR。產生 QR 的程式只有得獎的人需要，中獎時才下載。note：主辦自訂了領獎說明（顯示在下面），這裡就不再說去哪裡領。 */
function RedeemQr({ text, note }: { text: string; note: boolean }) {
  const [qr, setQr] = useState<{ size: number; path: string } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let on = true;
    setQr(null);
    setFailed(false);
    // 下載失敗、或內容畫不成 QR：都改請他報姓名
    import('@fafa/ui/qr').then((m) => m.qrPath(text)).then((q) => { if (on) setQr(q); }, () => { if (on) setFailed(true); });
    return () => { on = false; };
  }, [text]);
  if (failed) return <p class="muted" style="margin:0" data-testid="redeem-qr-failed">QR 顯示不出來。{note ? '領獎時報上姓名也可以。' : '到領獎處報上姓名也可以領獎。'}</p>;
  if (!qr) return <p class="muted" style="margin:0" role="status">兌獎 QR 載入中…</p>;
  const quiet = 4;
  const box = qr.size + quiet * 2;
  return (
    <>
      <svg class="redeem-qr" viewBox={`${-quiet} ${-quiet} ${box} ${box}`} role="img" aria-label="兌獎 QR" shape-rendering="crispEdges" data-testid="redeem-qr">
        <rect x={-quiet} y={-quiet} width={box} height={box} fill="#fff" />
        <path d={qr.path} fill="#000" />
      </svg>
      <p style="margin:0">{note ? '領獎時請出示這個 QR。' : '請到領獎處出示這個 QR 領獎。'}</p>
    </>
  );
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString('zh-TW', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hour12: false });

/** 加碼、指定頒獎、問答頒獎標出來；一般抽獎抽中的不標。 */
function Source({ kind }: { kind?: string }) {
  const tag = prizeSource(kind);
  return tag ? <span class="prize-source" data-testid="prize-source">{tag}</span> : null;
}

/**
 * 還沒領的獎：獎項名稱與兌獎 QR。正在作答時（compact）收成一條，點了才展開，不擋到答案鈕。
 * 展開與收起是同一顆按鈕（按了之後焦點還在它身上）；展開過的，下一題開始時還是展開的（可能正拿著 QR 給工作人員掃）。
 */
function WonPrize({ p, claim, compact, open, onToggle }: { p: Prize; claim: string | null; compact: boolean; open: boolean; onToggle: (open: boolean) => void }) {
  const strip = useRef<HTMLButtonElement>(null);
  const card = (
    <section class="card stack prize-won" id={`prize-${p.id}`} data-testid={compact ? 'prize-card' : 'attendee-prize'} data-state="won" role="status">
      <p class="prize-hello">恭喜中獎</p>
      <Source kind={p.kind} />
      <p class="big prize-name">{p.prize}</p>
      {p.code ? <RedeemQr text={p.code} note={claim !== null} /> : <p style="margin:0">{claim ? '領獎時請報上姓名。' : '請到領獎處報上姓名領獎。'}</p>}
      {claim && <p class="prize-claim" data-testid="prize-claim">{claim}</p>}
      {compact && <button type="button" onClick={() => { onToggle(false); strip.current?.focus(); }}>收起來，回到作答</button>}
    </section>
  );
  if (!compact) return card;
  return (
    <div class="prize-fold" data-testid="attendee-prize" data-state="won">
      <button ref={strip} type="button" class="prize-strip" data-testid="prize-strip" aria-expanded={open} aria-controls={open ? `prize-${p.id}` : undefined} onClick={() => onToggle(!open)}>
        <span class="prize-lines" data-tagged={prizeSource(p.kind) !== null || undefined}>
          <span class="prize-top"><strong>恭喜中獎</strong><Source kind={p.kind} /></span><span class="prize-name">{p.prize}</span>
        </span>
        <span class="prize-more">{open ? '收起來' : '看兌獎 QR'}</span>
      </button>
      {open && card}
    </div>
  );
}

/** 我得的獎：還沒領的放最上面、顯示兌獎 QR 與領獎說明；領過的、作廢的只留一行（作答時先不顯示）。 */
function Prizes({ list, claim, compact, open = null, onToggle }: { list: Prize[]; claim: string | null; compact: boolean; open?: string | null; onToggle?: (id: string | null) => void }) {
  if (list.length === 0) return null;
  const order = { won: 0, claimed: 1, void: 2 } as const;
  const sorted = [...list].sort((a, b) => order[a.state] - order[b.state]).filter((p) => !compact || p.state === 'won');
  return (
    <>
      {sorted.map((p) => p.state === 'won' ? <WonPrize key={p.id} p={p} claim={claim} compact={compact} open={open === p.id} onToggle={(on) => onToggle?.(on ? p.id : null)} /> : (
        <section key={p.id} class="card" data-testid="attendee-prize" data-state={p.state}>
          <p style="margin:0" class="prize-line">
            <Source kind={p.kind} />
            <strong class="prize-name">{p.prize}</strong>
            {p.state === 'claimed'
              ? <span class="checked-small"><span aria-hidden="true">✓ </span>已領取{p.claimedAt ? `（${clock(p.claimedAt)}）` : ''}</span>
              : <span class="muted">這個獎已由主辦作廢，如有疑問請洽工作人員。</span>}
          </p>
        </section>
      ))}
    </>
  );
}

/**
 * 第一次換憑證：遇到「人數較多」、伺服器忙或網路不穩就自動再試，不讓手機停在錯誤畫面。
 * 等待時間照伺服器說的（沒說就 2 秒起跳、每次加倍、最多 15 秒），再加隨機延遲，免得全場同時重試。
 * QR 無效這種重試也沒用的錯誤（FatalConnectError）直接往外丟。
 */
async function firstSession(code: string, onWaiting: (message: string) => void, cancelled: () => boolean): Promise<Session> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await getSession(code);
    } catch (e) {
      if (e instanceof FatalConnectError || cancelled()) throw e;
      onWaiting((e as Error).message);
      await new Promise((r) => setTimeout(r, retryDelayMs(attempt, (e as { retryAfterMs?: number }).retryAfterMs, Math.random())));
      if (cancelled()) throw e;
    }
  }
}

const SCENE_TEXT: Record<Scene, string> = {
  standby: '活動即將開始，請稍候。',
  welcome: '歡迎！請看大螢幕。',
  draw: '抽獎進行中，請看大螢幕。',
  quiz: '問答準備中，請看大螢幕。',
  party: '遊戲進行中，請看大螢幕。',
  photos: '請看大螢幕上的照片牆。',
  rules: '請看大螢幕上的抽獎規則。',
  winners: '請看大螢幕上的得獎名單。',
  image: '請看大螢幕。',
  intro: '請看大螢幕。',
  blackout: '請看大螢幕。',
  hold: '請稍候，節目馬上繼續。',
};

/** 這場活動的主題顏色（主題加主辦主色算出來的，對比都檢查過）。舊資料沒有主題時用預設的圓桌。 */
function lookVars(look: PublicLook | undefined) {
  return { ...showVars(look?.theme, look?.primary), ...(look ? { '--primary': look.primary, '--primary-text': look.onPrimary } : {}) };
}

/** 背景圖（縮小過、60 KB 以內）等主要內容畫出來之後才抓，不拖慢第一個畫面；抓不到就維持素色背景。 */
function useBackground(background: string | null) {
  useEffect(() => {
    if (!background) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      const img = new Image();
      img.onload = () => { if (!cancelled) document.body.style.backgroundImage = `url("${background}")`; };
      img.src = background;
    }, 300);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [background]);
}

/** 整頁的底色跟著主題走（沒有背景圖、或背景圖還沒到時看到的就是它）。 */
function useGround(known: boolean, look: PublicLook | undefined): string {
  // 已經知道是哪場活動：舊資料沒有主題時用預設的圓桌，底色也照圓桌（跟卡片的顏色才是同一組）
  const ground = known ? showVars(look?.theme, look?.primary)['--ground'] ?? '' : '';
  // 還不知道（載入中、出錯的畫面）時用原本的底色，那些畫面的字才看得清楚。畫出來之前就換好，不會先閃一格原本的底色
  useLayoutEffect(() => { document.body.style.backgroundColor = ground; return () => { document.body.style.backgroundColor = ''; }; }, [ground]);
  return ground;
}

/**
 * 作答畫面要剛好一個螢幕高。新的瀏覽器用 100svh（扣掉網址列與工具列）；比較舊的（Safari 15.0～15.3、Chrome 100～107）
 * 沒有這個單位，100vh 會比看得到的範圍高、下排按鈕被工具列蓋住，所以另外把看得到的高度量給樣式用。
 */
function useVisibleHeight(on: boolean) {
  useEffect(() => {
    if (!on) return;
    const set = () => document.documentElement.style.setProperty('--seen-h', `${window.innerHeight}px`);
    set();
    window.addEventListener('resize', set);
    return () => { window.removeEventListener('resize', set); document.documentElement.style.removeProperty('--seen-h'); };
  }, [on]);
}

/** 最上面一條：logo 與活動名稱。自助報到頁另外有標題；已經有身分的頁面，姓名在報到卡上。 */
function Band({ look, eventName, title }: { look?: PublicLook; eventName: string; title?: string }) {
  return (
    <header class="look-band" data-testid="look-band">
      {look?.logo && <img class="logo-chip" src={look.logo} alt="" decoding="async" />}
      <p>{eventName}</p>
      {title && <h1>{title}</h1>}
    </header>
  );
}


/** 暫停中的倒數：到了就把按鈕還給他。 */
function useLock(): [number, (seconds: number) => void] {
  // 記到期的時間點，不是每秒減一：手機鎖屏、切到別的 App 時計時器會停，回來要馬上是對的
  const [until, setUntil] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (until <= Date.now()) return;
    const tick = () => setNow(Date.now());
    const t = setInterval(tick, 500);
    document.addEventListener('visibilitychange', tick);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', tick); };
  }, [until]);
  return [Math.max(0, Math.ceil((until - now) / 1000)), (seconds) => { setNow(Date.now()); setUntil(Date.now() + seconds * 1000); }];
}

/** 還沒有身分的手機：輸入員工編號＋姓名自助報到；這場有人設了驗證碼時，也可以用驗證碼代替其中一項（AC-CHK-04）。成功後拿到個人碼，之後就和掃座位卡的人一樣。 */
function SelfCheckin({ notice, onDone }: { notice: string; onDone: (code: string) => void }) {
  const [info, setInfo] = useState<Gate | null>(null);
  const [loadError, setLoadError] = useState('');
  const [employeeNo, setEmployeeNo] = useState('');
  const [name, setName] = useState('');
  /** 用驗證碼報到；null 是員工編號＋姓名 */
  const [verifyCode, setVerifyCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [locked, setLocked] = useLock();
  // 同一份內容重送（斷線、按兩次）用同一個編號，伺服器只會記一筆
  const pending = useRef<{ key: string; id: string } | null>(null);

  const load = (fresh = false) => {
    setLoadError('');
    gate(fresh).then(setInfo, (e: ApiError) => setLoadError(e.status === 404 ? '網址不正確，請重新掃描 QR。' : e.message));
  };
  useEffect(() => load(), []);
  useBackground(info?.look?.bgSmall ?? null);
  useGround(!!info, info?.look);

  async function submit(e: Event) {
    e.preventDefault();
    if (busy || locked > 0) return;
    const key = `${employeeNo}\n${name}\n${verifyCode ?? ''}`;
    if (pending.current?.key !== key) pending.current = { key, id: newId() };
    setBusy(true);
    setError('');
    try {
      const held = validPass();
      const r = await post<{ result: string; code: string }>('self-checkin', { id: pending.current.id, device, employeeNo, name, ...(verifyCode === null ? {} : { verifyCode }), ...(held ? { pass: held } : {}) });
      store.set(r.code);
      onDone(r.code);
    } catch (err) {
      const e2 = err as ApiError;
      // 伺服器有回答（不是斷線）：這次送出結束了，下次是新的一次
      if (e2.status !== 0 && e2.status < 500) pending.current = null;
      if (e2.code === 'locked') setLocked(e2.retryAfter ?? 60);
      if (e2.code === 'need_qr') pass = undefined;
      if (e2.code === 'need_qr' || e2.code === 'self_off' || e2.code === 'checkin_not_open' || e2.code === 'event_closed') load(true);
      setError(e2.message);
      setBusy(false);
    }
  }

  if (loadError) {
    return (
      <main class="page stack"><div class="card stack">
        <p class="error" role="alert" style="margin:0">{loadError}</p>
        <button onClick={() => load(true)}>再試一次</button>
      </div></main>
    );
  }
  if (!info) return <main class="page"><p class="muted" role="status" data-testid="attendee-waiting">載入中…</p></main>;

  const blocked =
    info.checkin === 'closed' ? '活動已經結束，不能再報到。有問題請洽現場工作人員。'
    : info.mode === 'off' ? '請掃描座位卡上的個人 QR，或到報到站請工作人員協助。'
    : info.checkin === 'before' ? '活動還沒開放報到，請稍後再試。'
    : info.mode === 'dynamic' && !validPass() ? '請用手機的相機掃描現場大螢幕上的 QR 再報到（截圖或舊的 QR 不能用）。'
    : '';
  return (
    <main class="page att" {...themeMark(info.look?.theme)} data-testid="attendee-page" style={lookVars(info.look)}>
      <Band look={info.look} eventName={info.eventName} title="報到" />
      {notice && <section class="card" role="status"><p style="margin:0">{notice}</p></section>}
      {blocked ? (
        <section class="card stack" data-testid="self-blocked">
          <p style="margin:0">{blocked}</p>
          {info.checkin !== 'closed' && <button onClick={() => { setInfo(null); load(true); }}>重新整理</button>}
        </section>
      ) : (
        <form class="card stack" onSubmit={(e) => void submit(e)} data-testid="self-form">
          {verifyCode !== null && <p style="margin:0">員工編號和姓名填其中一項就可以；兩項都填的話，兩項都要對。</p>}
          <label>員工編號
            <input value={employeeNo} onInput={(e) => setEmployeeNo((e.target as HTMLInputElement).value)} required={verifyCode === null || !name.trim()} maxLength={40}
              autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck={false} enterkeyhint="next" />
          </label>
          <label>姓名
            <input value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} required={verifyCode === null || !employeeNo.trim()} maxLength={100} autocomplete="name" enterkeyhint={verifyCode === null ? 'done' : 'next'} />
          </label>
          {verifyCode !== null && (
            <label>驗證碼
              <input value={verifyCode} onInput={(e) => setVerifyCode((e.target as HTMLInputElement).value)} required maxLength={40}
                autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck={false} enterkeyhint="done" />
            </label>
          )}
          {error && <p class="error" role="alert" style="margin:0">{error}</p>}
          <button class="primary" type="submit" disabled={busy || locked > 0} style="min-height:56px">
            {locked > 0 ? `請等 ${locked} 秒` : busy ? '報到中…' : '報到'}
          </button>
          {info.verify && (
            <button type="button" disabled={busy} onClick={() => { setError(''); setVerifyCode(verifyCode === null ? '' : null); }}>
              {verifyCode === null ? '用驗證碼報到' : '用員工編號＋姓名報到'}
            </button>
          )}
          <p class="muted" style="margin:0">{verifyCode === null ? '沒有員工編號' : '不知道驗證碼'}，或一直不成功？請到報到站請工作人員協助。</p>
          <p class="muted" style="margin:0" data-testid="privacy-notice">{PRIVACY_NOTICE}<a href="/privacy" target="_blank" rel="noopener" style="color:inherit;white-space:nowrap">隱私權說明</a></p>
        </form>
      )}
    </main>
  );
}

/** 已經有身分的手機：顯示姓名、桌次、報到狀態，跟著活動進行。 */
function Joined({ code, onInvalid }: { code: string; onInvalid: (message: string) => void }) {
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState('');
  const [waiting, setWaiting] = useState('');
  const [scene, setScene] = useState<Scene | null>(null);
  /** 現場改成離線進行了：手機這邊先不會更新，請看大螢幕 */
  const [offline, setOffline] = useState(false);
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [quiz, setQuiz] = useState<QuizView | null>(null);
  const [party, setParty] = useState<PartyView | null>(null);
  const [photoPer, setPhotoPer] = useState<number | null>(null);
  const [picked, setPicked] = useState<Restored | null>(null);
  const [quizResult, setQuizResult] = useState<QuizResult | null>(null);
  const [ack, setAck] = useState<AnswerAck | null>(null);
  // 重新連上時伺服器告訴我這一題已經選了什麼（換了手機也看得到）
  const [restored, setRestored] = useState<Restored | null>(null);
  // 同一個 QR 在另一支手機開啟了：這支停止更新，按了才改回用這支
  const [elsewhere, setElsewhere] = useState(false);
  const clientRef = useRef<ReturnType<typeof connectRoom> | null>(null);
  const sendRef = useRef((m: ClientMessage) => clientRef.current?.send(m));
  const clock = useClockSync(sendRef.current, status === 'online');
  const onTime = useRef(clock.onTime);
  onTime.current = clock.onTime;
  const [checkedIn, setCheckedIn] = useState(false);
  const [hasPass, setHasPass] = useState(!!validPass());
  const [busy, setBusy] = useState(false);
  const [checkinError, setCheckinError] = useState('');
  const pendingId = useRef<string | null>(null);
  // 我得的獎：換身分的回應會帶；房間通知有變時再單獨重讀。比較晚送出的請求才算數，晚回來的舊回應不能蓋掉新的
  const [prizes, setPrizes] = useState<Prize[]>([]);
  const toClaim = prizes.some((p) => p.state === 'won');
  /** 主辦自訂的領獎說明；null 是沒寫 */
  const [claim, setClaim] = useState<string | null>(null);
  const tokenRef = useRef('');
  const prizeSent = useRef(0);
  const prizeApplied = useRef(0);
  const applyPrizes = (mine: number, list: Prize[], note: string | null) => {
    if (mine < prizeApplied.current) return;
    prizeApplied.current = mine;
    setClaim(note);
    setPrizes((old) => {
      // 多了一個還沒領的獎：震動一下、捲回最上面，讓人一眼看到
      if (list.some((p) => p.state === 'won' && !old.some((o) => o.id === p.id && o.state === 'won'))) {
        try { navigator.vibrate?.([200, 100, 200]); } catch { /* 不支援就算了 */ }
        try { window.scrollTo(0, 0); } catch { /* 不支援就算了 */ }
      }
      return list;
    });
  };
  // 報到狀態有三個來源（換身分的回應、即時通知、自己按報到的回應）：後兩個每次更新就加一，比它們早送出、比較晚回來的換身分回應不能蓋掉
  const version = useRef(0);
  const sessionApplied = useRef(0);
  // 試了幾次都讀不到：記著「畫面可能是舊的」，網路回來、手機回到畫面上時再讀，也讓使用者自己按
  const prizeStale = useRef(false);
  const [prizeNote, setPrizeNote] = useState(false);
  const setChecked = (on: boolean) => { version.current += 1; setCheckedIn(on); };
  /** 第 mine 次讀取失敗：畫面可能是舊的。更晚送出的已經讀到了就不用提示。 */
  const markStale = (mine: number) => {
    if (mine < prizeApplied.current) return;
    prizeStale.current = true;
    setPrizeNote(true);
  };
  /** 重新問一次這場活動現在的狀態（開放了沒、報到了沒、桌次有沒有改）。 */
  /** 打開這一頁時是第幾輪 */
  const round = useRef<number | null>(null);
  const refresh = useRef(async (): Promise<Session> => {
    const seen = version.current;
    const mine = ++prizeSent.current;
    const next = await getSession(code);
    // 主辦退回並清除了：報到、得獎、答案都不算了，整頁重新來過，不必一樣一樣收
    if (round.current !== null && round.current !== (next.round ?? 0)) { location.reload(); return new Promise(() => undefined); }
    // 更晚送出的那一次已經回來了（例如斷線前送的這一次卡住）：內容比較舊，只用它的憑證
    if (mine < sessionApplied.current) return next;
    sessionApplied.current = mine;
    // 之後沒有更新的讀取在進行（有的話，要不要收起提示由那一次決定）
    if (mine === prizeSent.current) { prizeStale.current = false; setPrizeNote(false); }
    setSession(next);
    tokenRef.current = next.token;
    applyPrizes(mine, next.prizes ?? [], next.look?.claim ?? null);
    if (seen === version.current) setCheckedIn(!!next.checkedIn);
    return next;
  });
  /** 房間說我的得獎狀態有變：重讀。連不上就隔一下再試幾次；憑證過期就重新換身分（回應裡會帶）。 */
  const invalid = useRef(onInvalid);
  invalid.current = onInvalid;
  const reloadPrizes = useRef(async () => {
    let mine = 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      mine = ++prizeSent.current;
      try {
        const got = await getPrizes(tokenRef.current);
        if (got) applyPrizes(mine, got.prizes, got.claim); else await refresh.current();
        prizeStale.current = false;
        setPrizeNote(false);
        return;
      } catch (e) {
        // 個人碼已經失效（主辦重新產生了）：這支手機不能再顯示原本的得獎與兌獎 QR，回到重新報到
        if (e instanceof InvalidCodeError) { invalid.current('這支手機原本的 QR 已經失效，請重新報到。'); return; }
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
      }
    }
    markStale(mine);
  });

  useEffect(() => {
    let first: Session | null = null;
    let client: ReturnType<typeof connectRoom> | null = null;
    let cancelled = false;
    let online = false;
    firstSession(code, setWaiting, () => cancelled).then((s) => {
      if (cancelled) return;
      first = s;
      round.current = s.round ?? 0;
      setWaiting('');
      setSession(s);
      setChecked(!!s.checkedIn);
      tokenRef.current = s.token;
      applyPrizes(++prizeSent.current, s.prizes ?? [], s.look?.claim ?? null);
      // 動態 QR：剛掃了大螢幕進來的，先換通行證，按「我到了」時才有得用
      if (!s.checkedIn && s.selfCheckin === 'dynamic' && dynamicCode && !validPass()) gate().then(() => { if (!cancelled) setHasPass(!!validPass()); }, () => undefined);
      client = connectRoom({
        url: shardUrl(s.eventId, s.shard),
        reuseToken: true,
        getToken: async () => {
          if (first) { const t = first.token; first = null; return t; }
          const mine = prizeSent.current + 1; // refresh 一開始就會用掉這個序號
          try {
            return (await refresh.current()).token;
          } catch (e) {
            // 已經連回來、但個人的狀態還換不到（人數較多）：照實說領獎狀態可能不是最新的，換到了自動收起來
            if (online && !(e instanceof FatalConnectError)) markStale(mine);
            throw e;
          }
        },
        onStatus: (s) => { online = s === 'online'; setStatus(s); },
        // 個人碼中途失效（主辦重新產生了）：和第一次載入一樣，改用員工編號＋姓名報到
        onFatal: (e) => {
          if (e instanceof ElsewhereError) setElsewhere(true);
          else if (e instanceof InvalidCodeError) onInvalid('這支手機原本的 QR 已經失效，請重新報到。');
          else setError(e.message);
        },
        onMessage: (m) => {
          if (m.t === 'welcome') { setScene(m.scene); setQuiz(m.quiz ?? null); setParty(m.party ?? null); setOffline(!!m.offline); setPhotoPer(m.photo ?? null); }
          // 開放報到了：原本顯示「還沒開放」的，直接換成「我到了」（不必每支手機都再問一次伺服器）
          if (m.t === 'checkin.open' || (m.t === 'welcome' && m.open)) setSession((s) => (s?.checkin === 'before' ? { ...s, checkin: 'open' } : s));
          if (m.t === 'offline') setOffline(m.on);
          if (m.t === 'scene') setScene(m.s);
          if (m.t === 'quiz') setQuiz(m.v);
          if (m.t === 'party') setParty(m.v);
          if (m.t === 'photo') setPhotoPer(m.n);
          if (m.t === 'you.pick') setPicked({ game: m.game, round: m.round, c: m.c });
          if (m.t === 'you.result') { const { t: _, ...r } = m; setQuizResult(r); }
          if (m.t === 'you.answer') setRestored({ game: m.game, round: m.round, c: m.c });
          if (m.t === 'time') onTime.current(m.c, m.s);
          if (m.t === 'answer.ok') setAck({ id: m.id, kind: 'ok' });
          if (m.t === 'answer.retry') setAck({ id: m.id, kind: 'retry' });
          if (m.t === 'answer.no') setAck({ id: m.id, kind: 'no', why: m.why });
          if (m.t === 'you.checkin') { setChecked(m.on); setCheckinError(''); }
          if (m.t === 'you.prize') void reloadPrizes.current().catch(() => undefined);
        },
      });
      clientRef.current = client;
    }, (e: Error) => {
      if (cancelled) return;
      // 這支手機存的個人碼失效了（主辦重新產生過）：改用員工編號＋姓名報到
      if (e instanceof InvalidCodeError) onInvalid('這支手機原本的 QR 已經失效，請重新報到。');
      else setError(e.message);
    });
    return () => { cancelled = true; client?.close(); };
  }, [code]);

  useBackground(session?.look?.bgSmall ?? null);
  const ground = useGround(!!session, session?.look);
  // 正在作答（答題器說的）：整頁只留答案鈕
  const [pad, setPad] = useState(false);
  useVisibleHeight(pad);
  /** 作答時展開了哪一個獎的兌獎 QR（下一題開始時還是展開的） */
  const [openPrize, setOpenPrize] = useState<string | null>(null);

  // 還沒報到的手機回到畫面上時（解鎖、從別的 App 切回來）重新問一次：主辦可能剛開放報到
  // 已經報到的：上次沒讀到最新的得獎狀態時，回到畫面上或網路回來就補讀
  const waiting2 = !!session && !checkedIn;
  const ready = !!session;
  useEffect(() => {
    if (!ready) return;
    const again = () => {
      if (document.visibilityState !== 'visible') return;
      if (waiting2) void refresh.current().catch(() => undefined);
      else if (prizeStale.current) void reloadPrizes.current().catch(() => undefined);
    };
    document.addEventListener('visibilitychange', again);
    window.addEventListener('online', again);
    return () => { document.removeEventListener('visibilitychange', again); window.removeEventListener('online', again); };
  }, [ready, waiting2]);
  const [reloading, setReloading] = useState(false);
  async function reload() {
    setReloading(true);
    setCheckinError('');
    try { await refresh.current(); } catch (e) { if (e instanceof InvalidCodeError) onInvalid('這支手機原本的 QR 已經失效，請重新報到。'); else setCheckinError('現在讀不到最新狀態，請再試一次。'); }
    setReloading(false);
  }

  async function checkIn() {
    if (busy) return;
    pendingId.current ??= newId();
    setBusy(true);
    setCheckinError('');
    try {
      const held = validPass();
      const r = await post<{ result: string }>('self-checkin', { id: pendingId.current, device, code, ...(held ? { pass: held } : {}) });
      pendingId.current = null;
      if (r.result === 'cancelled') setCheckinError('這筆報到被工作人員取消了，請再按一次，或到報到站確認。');
      else setChecked(true);
    } catch (err) {
      const e2 = err as ApiError;
      if (e2.status !== 0 && e2.status < 500) pendingId.current = null;
      if (e2.code === 'need_qr') { pass = undefined; setHasPass(false); }
      if (e2.code === 'self_off' || e2.code === 'checkin_not_open' || e2.code === 'event_closed') void refresh.current().catch(() => undefined);
      setCheckinError(e2.message);
    }
    setBusy(false);
  }

  if (error) return <main class="page"><div class="card"><p class="error" role="alert">{error}</p></div></main>;
  if (elsewhere) {
    return (
      <main class="page">
        <section class="card stack" role="alert" data-testid="attendee-elsewhere">
          <p style="margin:0"><strong>你已經在另一支手機開啟了。</strong></p>
          <p style="margin:0">問答與中獎通知會送到那一支手機，這支不再更新。</p>
          <button class="primary" style="min-height:48px" onClick={() => location.reload()}>改用這支手機</button>
        </section>
      </main>
    );
  }
  if (!session) return <main class="page"><p class="muted" role="status" data-testid="attendee-waiting">{waiting || '載入中…'}</p></main>;
  // 換人（同一個分頁開別人的連結）時問答卡整個重來，不沿用上一位的答案
  const who = tokenAttendee(session.token) ?? session.eventId;
  const canSelf = !checkedIn && session.checkin === 'open' && session.selfCheckin !== 'off';
  const needQr = canSelf && session.selfCheckin === 'dynamic' && !(hasPass && validPass());
  const theme = normalizeTheme(session.look?.theme);
  const seats = session.seats ?? null;
  const seat = seats ? seatOf(seats, session.you.table) : -1;
  const spot = session.you.table && session.you.seat ? session.you.seat : null;
  const table = session.you.table ?? (seats ? '請洽報到台' : '現場安排');
  return (
    <main class="page att" {...themeMark(theme)} data-view={pad ? 'answer' : 'home'} data-testid="attendee-page" style={lookVars(session.look)}>
      {pad ? <h1 class="sr">作答</h1> : <Band look={session.look} eventName={session.eventName} />}
      {offline && <p class="warn" role="status" data-testid="attendee-offline"><strong>現場改為離線進行，請看大螢幕。</strong>手機上的問答與中獎通知會在恢復連線後更新。</p>}
      {/* 作答的時候中獎卡收成最上面一條（點了才展開），下面整頁都是答案鈕 */}
      {pad && <Prizes list={prizes} claim={claim} compact open={openPrize} onToggle={setOpenPrize} />}
      {/* 問答進行中放在最上面：一打開就是作答按鈕 */}
      {quiz && (scene === 'quiz' || ['ready', 'open', 'closing', 'closed', 'reveal'].includes(quiz.phase)) && (
        <QuizCard theme={theme} ground={session.look?.bgSmall ? null : ground} onPad={setPad} key={who} who={who} view={quiz} result={quizResult} ack={ack} restored={restored} offset={clock.offset} online={status === 'online'} send={sendRef.current} newId={newId} />
      )}
      {party && party.kind in PARTY_NAMES && !offline && (scene === 'party' || ['ready', 'open', 'closing', 'closed', 'reveal'].includes(party.phase)) && (
        party.kind === 'song' ? <SongCard key={`party-${who}`} view={party} checked={checkedIn} offset={clock.offset} online={status === 'online'} send={sendRef.current} onPad={setPad} /> : party.kind === 'bingo' ? <BingoCard view={party} checked={checkedIn} /> : party.kind === 'shake' ? <ShakeCard key={`party-${who}`} view={party} checked={checkedIn} table={session.you.table} restored={picked} offset={clock.offset} online={status === 'online'} send={sendRef.current} onPad={setPad} />
          : <PartyCard key={`party-${who}`} view={party} checked={checkedIn} ack={ack} restored={picked} offset={clock.offset} online={status === 'online'} send={sendRef.current} newId={newId} onPad={setPad} />
      )}
      {/* 還沒領的獎排在傳照片前面：兌獎碼一打開就要看得到；領完就讓到後面 */}
      {!pad && toClaim && <Prizes key="to-claim" list={prizes} claim={claim} compact={false} />}
      {!pad && checkedIn && !offline && photoPer !== null && <PhotoCard key={`photo-${who}`} eventId={session.eventId} per={photoPer} online={status === 'online'} token={session.token} renew={() => refresh.current()} />}
      {!pad && !toClaim && <Prizes list={prizes} claim={claim} compact={false} />}
      {prizeNote && !pad && (
        <p class="card muted" role="status" data-testid="prize-stale">
          暫時讀不到最新的領獎狀態，會自動再試。 <button type="button" onClick={() => void reloadPrizes.current().catch(() => undefined)}>重新讀取</button>
        </p>
      )}
      {/* 一張卡：報到狀態、姓名（小）、桌次（最大）、現在進行到哪。作答時先收起來，整頁只留答案鈕 */}
      {!pad && (
        <section class="pass" data-testid="attendee-pass" data-checked={checkedIn}>
          <div class="pass-a">
            <div class="pass-status" data-testid="attendee-checkin" data-checked={checkedIn}>
            {checkedIn ? (
              <p class="checked" role="status" style="margin:0"><span aria-hidden="true">✓ </span>已報到</p>
            ) : needQr ? (
              <p style="margin:0">到會場後，用手機的相機掃描大螢幕上的 QR 就能報到。</p>
            ) : canSelf ? (
              <>
                <button class="primary" style="min-height:56px" disabled={busy} onClick={() => void checkIn()}>{busy ? '報到中…' : '我到了，報到'}</button>
                {checkinError && <p class="error" role="alert" style="margin:0">{checkinError}</p>}
              </>
            ) : (
              <>
                <p style="margin:0">{session.checkin === 'before' ? '活動還沒開放報到，請稍後再試。' : session.checkin === 'closed' ? '活動已經結束，謝謝參與。領獎請洽現場工作人員。' : '還沒報到，請到報到站出示座位卡上的 QR。'}</p>
                {session.checkin === 'before' && <button disabled={reloading} onClick={() => void reload()}>{reloading ? '讀取中…' : '重新整理'}</button>}
                {checkinError && <p class="error" role="alert" style="margin:0">{checkinError}</p>}
              </>
            )}
            {needQr && checkinError && <p class="error" role="alert" style="margin:0">{checkinError}</p>}
            </div>
            <h1 class="pass-name">{session.you.name}，你好</h1>
          </div>
          <div class="pass-b">
            <p class="pass-label">桌次</p>
            <p class="big pass-table" data-testid="attendee-table" data-words={/[^\x20-\x7e]/.test(table) ? '' : undefined} style={{ '--u': String(tableUnits(table)) }}>{table}</p>
          </div>
          {spot && <p class="pass-seat" data-testid="attendee-seat">座位 <strong>{spot}</strong></p>}
          {seats ? (
            <div class="seats" data-testid="seat-map">
              <SeatMapView map={seats} mine={seat} image={session.look?.seatmap ?? null} label={seat >= 0 ? `會場座位圖，你的位子在${table}${spot ? `，座位 ${spot}` : ''}` : '會場座位圖'} />
              {seat < 0 && session.you.table && <p class="muted" style="margin:0">圖上找不到你的桌次，請洽報到台。</p>}
            </div>
          ) : session.look?.seatmap && (
            <a class="seatmap" href={session.look.seatmap} target="_blank" rel="noopener" data-testid="seatmap">
              <img src={session.look.seatmap} alt="平面圖（點一下放大）" loading="lazy" decoding="async" />
            </a>
          )}
          <p class="pass-scene" data-testid="attendee-scene" data-scene={scene ?? ''}>{scene ? SCENE_TEXT[scene] ?? '請看大螢幕。' : '連線中…'}</p>
        </section>
      )}
      {/* 放在卡片裡：有背景圖時字才看得清楚 */}
      {status === 'reconnecting' && <section class="card" role="status" data-testid="reconnecting"><p style="margin:0">網路不穩，正在重新連線…</p></section>}
    </main>
  );
}

const SeatMapView = seatMapWith(h as unknown as (type: string, props: Record<string, unknown> | null, ...children: unknown[]) => VNode);

function App() {
  const [code, setCode] = useState<string | null>(() => (eventCode ? takePersonalCode() : null));
  const [notice, setNotice] = useState('');
  if (!eventCode) return <main class="page"><div class="card"><p class="error" role="alert">網址不正確，請重新掃描 QR。</p></div></main>;
  if (!code) return <SelfCheckin notice={notice} onDone={(c) => { setNotice(''); setCode(c); }} />;
  return <Joined code={code} onInvalid={(message) => { setNotice(message); setCode(null); }} />;
}

render(<App />, document.getElementById('root')!);
