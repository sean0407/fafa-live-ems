import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, download, upload } from './supabase';
import { IMAGE_ACCEPT, makeSeatmap } from './image';
import type { Look } from '@fafa/core';
import { useAsync } from './hooks';
import { Qr } from './Qr';

interface StationInfo { id: string; name: string; lastSeenAt: string }
interface LinkInfo { id: string; label: string; createdAt: string; revokedAt: string | null; locked: boolean; stations: StationInfo[] }
interface Summary {
  status: string; opensAt: string | null; openedAt: string | null; walkInLottery: boolean;
  counts: { checkedIn: number; total: number }; links: LinkInfo[];
  code: string; selfCheckin: SelfMode; welcomeNames: WelcomeNames;
}
type SelfMode = 'off' | 'static' | 'dynamic';
type WelcomeNames = 'off' | 'masked' | 'full';
interface NewLink { id: string; label: string; url: string; pin: string }
interface Group { key: string | null; count: number }

const when = (iso: string) => new Date(iso).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
/** 時間欄位一律是台北時間，不管主辦的電腦設在哪個時區。 */
const toTaipeiInput = (iso: string | null) => (iso ? new Date(new Date(iso).getTime() + 8 * 3600_000).toISOString().slice(0, 16) : '');
const fromTaipeiInput = (v: string) => (v ? `${v}:00+08:00` : null);

/**
 * 報到（T06）：開放時間、報到站連結與 PIN、座位卡、個人連結與報到明細匯出、重新產生個人 QR。
 * status、total 是活動頁目前顯示的狀態與名單人數；這裡讀到的不一樣（例如定時開放剛發生）或個人 QR 重新產生後，用 onStatusChanged 請活動頁重讀。
 */
export function CheckinPanel({ eventId, status, total, closed, seatmap, onLookChanged, onStatusChanged }: {
  eventId: string; status: string; total: number; closed: boolean; seatmap: string | null; onLookChanged: (look: Look) => void; onStatusChanged: () => void;
}) {
  const [data, setData] = useState<Summary | null>(null);
  const [opensAt, setOpensAt] = useState('');
  const [walkIn, setWalkIn] = useState(false);
  const [notice, setNotice] = useState('');
  /** 表單改過還沒儲存：重讀人數與報到站清單時不要把正在填的值蓋掉 */
  const dirty = useRef(false);
  const { error, busy, run } = useAsync();
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const shown = useRef(status);
  shown.current = status;

  const load = useCallback(() => run(async () => {
    const next = await api<Summary>(`/events/${eventId}/checkin`);
    if (!alive.current) return;
    setData(next);
    if (!dirty.current) {
      setOpensAt(toTaipeiInput(next.opensAt));
      setWalkIn(next.walkInLottery);
    }
    if (next.status !== shown.current) onStatusChanged();
  }), [eventId, run, onStatusChanged]);
  // 活動頁的狀態變了（主辦按了開放報到）、名單人數變了（新增、匯入）也重讀
  useEffect(() => { void load(); }, [load, status, total]);

  if (!data) {
    return (
      <section className="card stack" data-testid="checkin-panel">
        <h2 style={{ margin: 0 }}>報到</h2>
        {error
          ? <><p className="error" role="alert" style={{ margin: 0 }}>{error}</p><div className="row"><button disabled={busy} onClick={() => void load()}>再試一次</button></div></>
          : <p className="muted" role="status" style={{ margin: 0 }}>載入中…</p>}
      </section>
    );
  }
  const draft = data.status === 'draft';

  function save(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      setNotice('');
      // 已經開放之後時間不能改：把原本的值照樣送回去
      await api(`/events/${eventId}/checkin-options`, { method: 'PUT', body: JSON.stringify({ opensAt: draft ? fromTaipeiInput(opensAt) : data!.opensAt, walkInLottery: walkIn }) });
      dirty.current = false;
      setNotice('報到設定已儲存。');
      await load();
    });
  }

  return (
    <>
      <section className="card stack" data-testid="checkin-panel">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0 }}>報到</h2>
          <button disabled={busy} onClick={() => void load()}>重新整理</button>
        </div>
        <p style={{ margin: 0 }} data-testid="checkin-counts">已報到 <strong>{data.counts.checkedIn}</strong>／{data.counts.total} 人</p>
        {draft
          ? <p className="muted" style={{ margin: 0 }}>還沒開放報到。開放之前，報到站掃碼會顯示「活動還沒開放報到」。</p>
          : data.openedAt && <p className="muted" style={{ margin: 0 }}>{when(data.openedAt)} 開放報到。</p>}
        {!closed && (
          <form className="stack" aria-label="報到設定" onSubmit={save}>
            {draft && (
              <label>自動開放報到的時間（台北時間，選填）
                <input type="datetime-local" value={opensAt} onChange={(e) => { dirty.current = true; setOpensAt(e.target.value); }} />
                <span className="muted">到了這個時間，報到站會自動開始受理。不設定的話，要自己按上面的「開放報到」。</span>
              </label>
            )}
            <label className="check"><input type="checkbox" checked={walkIn} onChange={(e) => { dirty.current = true; setWalkIn(e.target.checked); }} />現場新增的來賓可以參加抽獎</label>
            <div className="row"><button className="primary" disabled={busy}>儲存報到設定</button></div>
          </form>
        )}
        <div className="row">
          <button disabled={busy} onClick={() => void run(() => download(`/events/${eventId}/checkins/export`, '報到明細.csv'))}>匯出報到明細</button>
        </div>
        {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
        {notice && <p className="notice" role="status" style={{ margin: 0 }}>{notice}</p>}
      </section>
      <SelfCheckinOptions eventId={eventId} code={data.code} self={data.selfCheckin} welcome={data.welcomeNames} closed={closed} seatmap={seatmap} onLookChanged={onLookChanged} onChanged={load} />
      <StationLinks eventId={eventId} links={data.links} closed={closed} onChanged={load} />
      <CodesAndCards eventId={eventId} closed={closed} onRegenerated={onStatusChanged} />
    </>
  );
}

const SELF_HELP: Record<SelfMode, string> = {
  off: '參加者只能到報到站，由工作人員掃座位卡上的個人 QR。',
  static: '大螢幕的歡迎牆顯示一個固定的 QR；也可以印在海報或邀請函上。知道員工編號和姓名（或驗證碼）的人，不在現場也能報到。',
  dynamic: '歡迎牆上的 QR 每 30 秒換一次，一定要在現場用手機掃大螢幕才能報到；截圖超過 1 分鐘就不能用。',
};

/** 自助報到、歡迎牆、座位圖（T07，AC-CHK-04、06）。 */
function SelfCheckinOptions({ eventId, code, self, welcome, closed, seatmap, onLookChanged, onChanged }: {
  eventId: string; code: string; self: SelfMode; welcome: WelcomeNames; closed: boolean; seatmap: string | null;
  onLookChanged: (look: Look) => void; onChanged: () => Promise<void>;
}) {
  const [mode, setMode] = useState(self);
  const [names, setNames] = useState(welcome);
  const [notice, setNotice] = useState('');
  const dirty = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const { error, busy, run } = useAsync();
  useEffect(() => { if (!dirty.current) { setMode(self); setNames(welcome); } }, [self, welcome]);
  const link = `${location.origin}/a/${code}?openExternalBrowser=1`;

  function save(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      setNotice('');
      await api(`/events/${eventId}/live-options`, { method: 'PUT', body: JSON.stringify({ selfCheckin: mode, welcomeNames: names }) });
      dirty.current = false;
      setNotice('已儲存。');
      await onChanged();
    });
  }
  function pick(file: File | undefined) {
    if (!file) return;
    void run(async () => {
      try { onLookChanged((await upload<{ look: Look }>(`/events/${eventId}/assets/seatmap`, await makeSeatmap(file))).look); } finally { if (fileInput.current) fileInput.current.value = ''; }
    });
  }

  return (
    <section className="card stack" data-testid="self-options">
      <h2 style={{ margin: 0 }}>自助報到與歡迎牆</h2>
      <form className="stack" aria-label="自助報到與歡迎牆設定" onSubmit={save}>
        <label>參加者自己用手機報到
          <select value={mode} disabled={closed || busy} onChange={(e) => { dirty.current = true; setMode(e.target.value as SelfMode); }}>
            <option value="off">不開放</option>
            <option value="static">開放（固定 QR）</option>
            <option value="dynamic">開放（動態 QR，要在現場掃大螢幕）</option>
          </select>
          <span className="muted">{SELF_HELP[mode]}{mode !== 'off' && '報到方式：輸入員工編號＋姓名，或先掃過座位卡的人按「我到了」。名單上有人設了驗證碼時，驗證碼可以代替員工編號或姓名。連續輸錯 5 次會暫停 1 分鐘。'}</span>
        </label>
        <label>歡迎牆顯示剛報到的人
          <select value={names} disabled={closed || busy} onChange={(e) => { dirty.current = true; setNames(e.target.value as WelcomeNames); }}>
            <option value="off">不顯示姓名（只顯示人數）</option>
            <option value="masked">顯示，中間的字遮起來（王○明）</option>
            <option value="full">顯示全名</option>
          </select>
        </label>
        {!closed && <div className="row"><button className="primary" disabled={busy}>儲存自助報到設定</button></div>}
      </form>
      {self === 'static' && (
        <div className="row" data-testid="self-link">
          <Qr text={link} label="自助報到的活動 QR" className="qr-small" />
          <div className="list-main">
            <span>活動 QR（可以印在海報或邀請函上）</span>
            <a className="link" href={link} target="_blank" rel="noopener">{link}</a>
          </div>
        </div>
      )}
      <div className="stack">
        <label>座位圖（選填；參加者的手機會顯示在桌次下面）
          <input ref={fileInput} type="file" accept={IMAGE_ACCEPT} disabled={closed || busy} onChange={(e) => pick(e.target.files?.[0])} />
        </label>
        {seatmap && (
          <div className="row">
            <a href={seatmap} target="_blank" rel="noopener"><img className="thumb" src={seatmap} alt="目前的座位圖" /></a>
            {!closed && <button disabled={busy} onClick={() => void run(async () => onLookChanged((await api<{ look: Look }>(`/events/${eventId}/assets/seatmap`, { method: 'DELETE' })).look))}>移除座位圖</button>}
          </div>
        )}
      </div>
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      {notice && <p className="notice" role="status" style={{ margin: 0 }}>{notice}</p>}
    </section>
  );
}

function StationLinks({ eventId, links, closed, onChanged }: { eventId: string; links: LinkInfo[]; closed: boolean; onChanged: () => Promise<void> }) {
  const [label, setLabel] = useState('');
  const [made, setMade] = useState<NewLink | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [copied, setCopied] = useState<'no' | 'yes' | 'failed'>('no');
  const { error, busy, run } = useAsync();

  function create(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      const r = await api<{ link: NewLink }>(`/events/${eventId}/staff-links`, { method: 'POST', body: JSON.stringify({ label }) });
      setMade(r.link);
      setCopied('no');
      setLabel('');
      await onChanged();
    });
  }
  const active = links.filter((l) => !l.revokedAt);
  const revoked = links.filter((l) => l.revokedAt);

  return (
    <section className="card stack" data-testid="station-links">
      <h2 style={{ margin: 0 }}>報到站</h2>
      <p className="muted" style={{ margin: 0 }}>
        工作人員用手機打開連結、輸入 PIN 就能報到，不必有帳號。一個連結可以給好幾支手機用；建議每個入口各建一個，匯出的報到明細會標示是哪一站。
      </p>
      {!closed && (
        <form className="row" aria-label="建立報到站連結" onSubmit={create}>
          <label style={{ flex: '1 1 200px' }}>站別名稱
            <input required maxLength={30} placeholder="例如：一樓入口" value={label} onChange={(e) => setLabel(e.target.value)} />
          </label>
          <button className="primary" style={{ alignSelf: 'end' }} disabled={busy}>建立連結</button>
        </form>
      )}
      {made && (
        <div className="warn stack" data-testid="new-link" role="status">
          <strong>「{made.label}」的連結與 PIN 只會顯示這一次，請現在就交給工作人員。</strong>
          <label>連結
            <input readOnly value={made.url} data-testid="new-link-url" onFocus={(e) => e.target.select()} />
          </label>
          <p style={{ margin: 0 }}>PIN：<strong className="pin" data-testid="new-link-pin">{made.pin}</strong></p>
          <div className="row">
            <button type="button" onClick={() => {
              const text = `報到站連結：${made.url}\nPIN：${made.pin}`;
              (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject(new Error('no clipboard'))).then(() => setCopied('yes'), () => setCopied('failed'));
            }}>複製連結與 PIN</button>
            {copied === 'yes' && <span className="muted">已複製。</span>}
            {copied === 'failed' && <span className="error">複製不了，請自己選取上面的連結與 PIN 抄下來。</span>}
          </div>
          <div className="row" style={{ alignItems: 'start' }}>
            <Qr className="qr-small" text={made.url} label="報到站連結的 QR" />
            <span className="muted" style={{ flex: '1 1 160px' }}>工作人員也可以直接用手機掃這個 QR 打開報到站，再輸入 PIN。忘記或外流的話，把這個連結停用再建一個。</span>
          </div>
          <div className="row"><button type="button" onClick={() => setMade(null)}>我記下來了</button></div>
        </div>
      )}
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      {links.length === 0 ? <p className="muted" style={{ margin: 0 }}>還沒有報到站連結。</p> : (
        <ul className="list">
          {[...active, ...revoked].map((l) => (
            <li key={l.id} data-testid="link-row">
              <div className="list-main">
                <span>
                  {l.label}
                  {l.revokedAt && <span className="tag">已停用</span>}
                  {!l.revokedAt && l.locked && <span className="tag">PIN 輸錯太多次，暫時鎖定</span>}
                </span>
                <span className="muted">
                  {when(l.createdAt)} 建立・
                  {l.stations.length === 0 ? '還沒有裝置登入' : `${l.stations.length} 台裝置：${l.stations.map((s) => `${s.name}（${when(s.lastSeenAt)}）`).join('、')}`}
                </span>
              </div>
              {!l.revokedAt && revoking !== l.id && <button disabled={busy} onClick={() => setRevoking(l.id)}>停用</button>}
              {revoking === l.id && (
                <div className="warn stack" style={{ flex: '1 1 100%' }}>
                  <span>停用後，用這個連結登入的報到站會立刻不能用（已經報到的紀錄不受影響）。</span>
                  <div className="row">
                    <button className="danger" disabled={busy} onClick={() => void run(async () => {
                      await api(`/events/${eventId}/staff-links/${l.id}`, { method: 'DELETE' });
                      setRevoking(null);
                      if (made?.id === l.id) setMade(null);
                      await onChanged();
                    })}>確定停用</button>
                    <button disabled={busy} onClick={() => setRevoking(null)}>先不要</button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function CodesAndCards({ eventId, closed, onRegenerated }: { eventId: string; closed: boolean; onRegenerated: () => void }) {
  const [by, setBy] = useState<'table' | 'department'>('table');
  /** 清單記得自己是用哪一種方式分的：選單改了之後，晚回來的舊清單不會被當成新的 */
  const [groups, setGroups] = useState<{ by: 'table' | 'department'; batch: number; groups: Group[] } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState('');
  const { error, busy, run } = useAsync();
  const latest = useRef(0);

  const load = useCallback((kind: 'table' | 'department') => run(async () => {
    const mine = ++latest.current;
    const r = await api<{ batch: number; groups: Group[] }>(`/events/${eventId}/cards/groups?by=${kind}`);
    if (mine === latest.current) setGroups({ ...r, by: kind });
  }), [eventId, run]);

  const unit = groups?.by === 'department' ? '部門' : '桌次';
  /** 一組超過一批（300 張）就拆成好幾頁 */
  const batches = (groups?.groups ?? []).flatMap((g) => {
    const pages = Math.max(1, Math.ceil(g.count / (groups?.batch ?? 300)));
    return Array.from({ length: pages }, (_, page) => {
      const from = page * groups!.batch + 1;
      const to = Math.min(g.count, (page + 1) * groups!.batch);
      const query = new URLSearchParams({ by: groups!.by, page: String(page), ...(g.key === null ? { none: '1' } : { key: g.key }) });
      return {
        id: `${g.key ?? ''}#${page}`,
        href: `/app/cards/${eventId}?${query.toString()}`,
        text: `${g.key ?? `沒有填${unit}`}（${pages > 1 ? `第 ${from}–${to} 張` : `${g.count} 張`}）`,
      };
    });
  });

  return (
    <section className="card stack" data-testid="codes-panel">
      <h2 style={{ margin: 0 }}>個人 QR 與座位卡</h2>
      <p className="muted" style={{ margin: 0 }}>每位參加者有自己的 QR：到場時給報到站掃，之後用同一個 QR 進入互動頁。可以印成座位卡，或匯出連結自己用 Email、LINE 發。</p>
      <div className="row">
        <label style={{ flex: '0 1 200px' }}>座位卡分批方式
          <select value={by} onChange={(e) => { latest.current += 1; setBy(e.target.value as 'table' | 'department'); setGroups(null); }}>
            <option value="table">依桌次</option>
            <option value="department">依部門</option>
          </select>
        </label>
        <button style={{ alignSelf: 'end' }} disabled={busy} onClick={() => void load(by)}>列出座位卡</button>
        <button style={{ alignSelf: 'end' }} disabled={busy} onClick={() => void run(() => download(`/events/${eventId}/links/export`, '個人連結.csv'))}>匯出每人連結</button>
      </div>
      {groups && (batches.length === 0 ? <p className="muted" style={{ margin: 0 }}>名單還是空的。</p> : (
        <>
          <p className="muted" style={{ margin: 0 }}>每一批會在新分頁開啟（A4，一頁 10 張），按「列印」就能印或存成 PDF。一批最多 {groups.batch} 張。</p>
          <ul className="card-batches" data-testid="card-batches">
            {batches.map((b) => <li key={b.id}><a href={b.href} target="_blank" rel="noopener">{b.text}</a></li>)}
          </ul>
        </>
      ))}
      {!closed && (confirming ? (
        <div className="warn stack">
          <span><strong>全部的個人 QR 都會換新。</strong>已經印好的座位卡、已經發出去的連結全部失效，要重印、重發。已經報到的紀錄不受影響。</span>
          <div className="row">
            <button className="danger" disabled={busy} onClick={() => void run(async () => {
              const r = await api<{ count: number }>(`/events/${eventId}/codes/regenerate`, { method: 'POST' });
              setConfirming(false);
              setNotice(`已重新產生 ${r.count} 人的個人 QR。請重印座位卡或重新匯出連結。`);
              onRegenerated(); // 名單上的個人連結也要換成新的
            })}>確定重新產生</button>
            <button disabled={busy} onClick={() => setConfirming(false)}>先不要</button>
          </div>
        </div>
      ) : (
        <div className="row"><button disabled={busy} onClick={() => { setNotice(''); setConfirming(true); }}>重新產生全部個人 QR</button><span className="muted">QR 外流時才需要。</span></div>
      ))}
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      {notice && <p className="notice" role="status" style={{ margin: 0 }}>{notice}</p>}
    </section>
  );
}
