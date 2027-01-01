import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, download, upload } from './supabase';
import { IMAGE_ACCEPT, makeSeatmap } from '@fafa/ui/image';
import { startMissed, type Look } from '@fafa/core';
import { useAsync } from './hooks';
import { useUnsaved } from './unsaved';
import { Help } from './Help';
import { CheckinPreview, type SelfMode, type WelcomeNames } from './Previews';
import { Qr } from './Qr';

interface StationInfo { id: string; name: string; lastSeenAt: string }
interface LinkInfo { id: string; label: string; createdAt: string; revokedAt: string | null; locked: boolean; stations: StationInfo[] }
interface Summary {
  status: string; opensAt: string | null; openedAt: string | null; walkInLottery: boolean;
  counts: { checkedIn: number; total: number }; links: LinkInfo[];
  code: string; selfCheckin: SelfMode; welcomeNames: WelcomeNames;
}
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
export function CheckinPanel({ eventId, eventName, status, total, closed, look, onLookChanged, onStatusChanged }: {
  eventId: string; eventName: string; status: string; total: number; closed: boolean; look: Look; onLookChanged: (look: Look) => void; onStatusChanged: () => void;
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
  useUnsaved('報到設定', !closed && data !== null && (walkIn !== data.walkInLottery || (data.status === 'draft' && opensAt !== toTaipeiInput(data.opensAt))));
  // 活動頁的狀態變了（主辦按了開放報到）、名單人數變了（新增、匯入）也重讀
  useEffect(() => { void load(); }, [load, status, total]);

  const draft = data?.status === 'draft';
  // 開著不動也會更新：定時的時間一到就重讀，看是開始了還是名單是空的
  const due = draft && data?.opensAt ? Date.parse(data.opensAt) : null;
  useEffect(() => {
    const wait = due === null ? 0 : due - Date.now() + 1000;
    if (wait <= 0 || wait > 2 ** 31 - 1) return;
    const timer = setTimeout(() => void load(), wait);
    return () => clearTimeout(timer);
  }, [due, load]);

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
          <h2 style={{ margin: 0 }} data-testid="checkin-counts">已報到 <strong>{data.counts.checkedIn}</strong>／{data.counts.total} 人</h2>
          <div className="row">
            <button disabled={busy} onClick={() => void load()}>重新整理</button>
            <button disabled={busy} onClick={() => void run(() => download(`/events/${eventId}/checkins/export`, '報到明細.csv'))}>匯出報到明細</button>
          </div>
        </div>
        {!draft && data.openedAt && <p className="muted" style={{ margin: 0 }}>{when(data.openedAt)} 開放報到。</p>}
        {!closed && (
          <form className="row checkin-form" aria-label="報到設定" onSubmit={save}>
            {draft && (
              <div className="field-help">
              <label>
                <span>自動開放報到的時間（台北時間，選填）</span>
                <input type="datetime-local" value={opensAt} aria-describedby="opens-help" onChange={(e) => { dirty.current = true; setOpensAt(e.target.value); }} />
              </label>
              <Help label="自動開放說明"><span id="opens-help">到了這個時間就正式開始，報到站會自動受理；名單是空的就先不開始。不設定的話，要自己按上面的「開放報到」。</span></Help>
              </div>
            )}
            <label className="check"><input type="checkbox" checked={walkIn} onChange={(e) => { dirty.current = true; setWalkIn(e.target.checked); }} />現場新增的來賓可以參加抽獎</label>
            <button className="primary" disabled={busy}>儲存報到設定</button>
          </form>
        )}
        {startMissed(data.status, data.opensAt, data.counts.total, Date.now()) && <p className="warn" role="status" style={{ margin: 0 }} data-testid="start-missed">設定的時間到了，但名單是空的，所以還沒開始。放進名單後會自動開始。</p>}
        {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
        {notice && <p className="notice" role="status" style={{ margin: 0 }}>{notice}</p>}
      </section>
      <SelfCheckinOptions eventId={eventId} eventName={eventName} code={data.code} self={data.selfCheckin} welcome={data.welcomeNames} counts={data.counts} closed={closed} look={look} onLookChanged={onLookChanged} onChanged={load} />
      <StationLinks eventId={eventId} links={data.links} closed={closed} onChanged={load} />
      <CodesAndCards eventId={eventId} closed={closed} onRegenerated={onStatusChanged} />
    </>
  );
}

/** 三種報到方式：名稱、和別種不一樣的地方（不看會選錯的那一句） */
const MODES: [SelfMode, string, string][] = [
  ['static', '固定 QR', '可以印在海報上；不在現場也能報到'],
  ['dynamic', '動態 QR', '每 30 秒換一次，要在現場掃大螢幕'],
  ['off', '不開放', '由報到站掃座位卡'],
];
/** 第三欄：報讀軟體唸的（只唸「王○明」聽不出是遮字） */
const NAMES: [WelcomeNames, string, string][] = [['off', '只有人數', '只有人數'], ['nick', '暱稱', '名單上有暱稱就用暱稱，沒有的遮住中間的字（王○明）'], ['masked', '王○明', '姓名遮住中間的字（王○明）'], ['full', '王小明', '完整姓名（王小明）']];

/** 自助報到、歡迎牆、平面圖（T07，AC-CHK-04、06）。 */
function SelfCheckinOptions({ eventId, eventName, code, self, welcome, counts, closed, look, onLookChanged, onChanged }: {
  eventId: string; eventName: string; code: string; self: SelfMode; welcome: WelcomeNames; counts: Summary['counts']; closed: boolean; look: Look;
  onLookChanged: (look: Look) => void; onChanged: () => Promise<void>;
}) {
  const [mode, setMode] = useState(self);
  const [names, setNames] = useState(welcome);
  const [notice, setNotice] = useState('');
  const dirty = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const { error, busy, run } = useAsync();
  useEffect(() => { if (!dirty.current) { setMode(self); setNames(welcome); } }, [self, welcome]);
  const seatmap = look.seatmap;
  const link = `${location.origin}/a/${code}?openExternalBrowser=1`;
  const changed = mode !== self || names !== welcome;
  useUnsaved('自助報到與歡迎牆', changed && !closed);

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
      <h2 style={{ margin: 0 }}>自助報到與歡迎牆 <Help label="自助報到說明">參加者輸入員工編號＋姓名，或先掃過座位卡的人按「我到了」。名單上有人設了驗證碼時，驗證碼可以代替其中一項。連續輸錯 5 次要等 1 分鐘。動態 QR 截圖超過 1 分鐘就不能用。</Help></h2>
      <div className="studio">
      <CheckinPreview look={look} eventName={eventName} link={link} mode={mode} names={names} counts={counts} seatmap={seatmap} closed={closed} />
      <div className="stack studio-form">
      <form className="stack" aria-label="自助報到與歡迎牆設定" onSubmit={save}>
        <fieldset className="picks" disabled={closed || busy}>
          <legend>參加者自己用手機報到</legend>
          {MODES.map(([k, t, why]) => (
            <label key={k} className="pick"><input type="radio" name={`self-${eventId}`} data-testid={`self-${k}`} checked={mode === k} onChange={() => { dirty.current = true; setNotice(''); setMode(k); }} /><b>{t}</b><span>{why}</span></label>
          ))}
        </fieldset>
        <fieldset className="picks" data-inline disabled={closed || busy}>
          <legend>歡迎牆上剛報到的人</legend>
          {NAMES.map(([k, t, say]) => (
            <label key={k} className="pick"><input type="radio" name={`names-${eventId}`} aria-label={say} data-testid={`names-${k}`} checked={names === k} onChange={() => { dirty.current = true; setNotice(''); setNames(k); }} /><b>{t}</b></label>
          ))}
        </fieldset>
        {!closed && <div className="row"><button className="primary" disabled={busy}>儲存自助報到設定</button>{changed && <span className="muted">還沒儲存。</span>}</div>}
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
        <label>會場平面圖（選填，手機上顯示在桌次下面）
          <input ref={fileInput} type="file" accept={IMAGE_ACCEPT} disabled={closed || busy} onChange={(e) => pick(e.target.files?.[0])} />
        </label>
        {seatmap && (
          <div className="row">
            <a href={seatmap} target="_blank" rel="noopener"><img className="thumb" src={seatmap} alt="目前的平面圖" /></a>
            {!closed && <button disabled={busy} onClick={() => void run(async () => onLookChanged((await api<{ look: Look }>(`/events/${eventId}/assets/seatmap`, { method: 'DELETE' })).look))}>移除平面圖</button>}
          </div>
        )}
      </div>
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      {notice && <p className="notice" role="status" style={{ margin: 0 }}>{notice}</p>}
      </div>
      </div>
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
      <h2 style={{ margin: 0 }}>報到站 <Help label="報到站說明">工作人員用手機打開連結、輸入 PIN 就能報到，不必有帳號。一個連結可以給好幾支手機用；建議每個入口各建一個，匯出的報到明細會標示是哪一站。</Help></h2>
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
            <span className="muted" style={{ flex: '1 1 160px' }}>用手機掃這個 QR，再輸入 PIN。 <Help label="報到站連結說明">忘記 PIN 或連結外流時，把這個連結停用再建一個。</Help></span>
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
      <h2 style={{ margin: 0 }}>個人 QR 與座位卡 <Help label="個人 QR 說明">每位參加者有自己的 QR：到場時給報到站掃，之後用同一個 QR 進入互動頁。可以印成座位卡，或匯出連結自己用 Email、LINE 發。</Help></h2>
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
          <p className="muted" style={{ margin: 0 }}>點一批，再按「列印」。 <Help label="列印說明">每一批會在新分頁開啟（A4，一頁 10 張），可以印出來或存成 PDF。一批最多 {groups.batch} 張。</Help></p>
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
              const r = await api<{ count: number; closed?: boolean }>(`/events/${eventId}/codes/regenerate`, { method: 'POST' });
              setConfirming(false);
              setNotice(`已重新產生 ${r.count} 人的個人 QR。請重印座位卡或重新匯出連結。${r.closed === false ? '有些開著的手機暫時通知不到，用舊 QR 的最晚 10 分鐘內會失效。' : ''}`);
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
