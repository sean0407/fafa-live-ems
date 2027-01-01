import { ADMIN_THEME_LABELS, ADMIN_THEMES, adminTheme, setAdminTheme } from './admin-theme';
import { Help } from './Help';
import { normalizeTheme } from '@fafa/core/color';
import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, MEMBERSHIP_EVENT, setCurrentOrg, supabase, warm } from './supabase';
import { useAsync } from './hooks';
import { okToLeave } from './unsaved';
import { clearRosters, heldEvents, type HeldEvent } from './local-data';
import { forgetPlace, rememberedPlace } from './after-login';
import './admin.css';
import { STATUS_LABELS, type EventRow } from './event-row';
import { later } from './later';
import { taipeiToday } from './dates';
import { trialDeleteSoon, trialDeleteText } from './trial';
import { adminHash, adminPlace, daysUntil, deskUrl, type AdminPlace, type AdminTab } from '@fafa/core';
import { twoPages } from './two-pages';

interface Org { id: string; name: string; role: 'owner' | 'member'; /** 更新途中舊版伺服器還沒有 */ rights?: { edit: boolean; live: boolean; undo: boolean } }
interface PendingInvite { id: string; orgName: string; expiresAt: string }
interface Me { org: Org | null; orgs: Org[]; invites: PendingInvite[]; platformAdmin?: boolean }
type Tab = 'events' | 'members' | 'audit';
const TABS: Record<Tab, string> = { events: '活動', members: '成員', audit: '操作紀錄' };

// 第一次打開只下載活動清單要用的；其他分頁讀到身分之後在背景拿好
const Members = later(() => import('./Members').then((m) => m.Members));
const AuditLog = later(() => import('./AuditLog').then((m) => m.AuditLog));
const EventDetail = later(() => import('./EventDetail').then((m) => m.EventDetail));

export function Dashboard({ email }: { email: string }) {
  const [me, setMe] = useState<Me | undefined>(undefined);
  const [tab, setTab] = useState<Tab>('events');
  // 控台的「開啟對帳」連結（/app/#reconcile:<活動>）：直接打開那場活動的對帳區
  // 開著哪場活動的哪一頁也記在網址：重新整理、上一頁都回到同一頁
  const [place, setPlace] = useState<AdminPlace | null>(() => adminPlace(location.hash) ?? rememberedPlace());
  const selected = place?.id ?? null;
  const visit = useCallback((to: AdminPlace | null, replace = false) => {
    const url = to ? adminHash(to) : location.pathname + location.search;
    if (location.hash !== (to ? url : '')) history[replace ? 'replaceState' : 'pushState'](null, '', url);
    setPlace(to);
  }, []);
  /** 離開活動（換組織、不再是成員）：上一頁也不該回到那裡，所以換掉這一筆 */
  const setSelected = useCallback((_: null) => visit(null, true), [visit]);
  // 從登入信回來的：網址補上，之後重新整理也在同一頁
  useEffect(() => { forgetPlace(); if (place) visit(place, true); }, []);
  /** 第一次讀身分時帶著要打開的活動：它在另一個組織就直接切過去 */
  const wanted = useRef(selected);
  const here = useRef(place);
  here.current = place;
  useEffect(() => {
    const onPop = () => {
      const to = adminPlace(location.hash);
      const from = here.current;
      // 按「上一頁」要離開這場活動，但有還沒存的：不離開的話把網址放回來
      if (from && to?.id !== from.id && !okToLeave()) { history.pushState(null, '', adminHash(from)); return; }
      setPlace(to);
      if (to) setTab('events');
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const [notice, setNotice] = useState('');
  const { error, busy, run } = useAsync();

  // 每次換組織就加一：比這個舊的回應與回呼都丟掉，不會把上一個組織的東西套到新的畫面上
  const generation = useRef(0);

  const load = useCallback(() => run(async () => {
    const mine = generation.current;
    // 接下來一定會讀的那一頁同時去要
    const next = here.current;
    if (next) EventDetail.preload();
    void warm(next ? `/events/${next.id}${next.tab === 'roster' ? '' : '?roster=0'}` : '/events');
    const r = await api<Me>(wanted.current ? `/me?event=${wanted.current}` : '/me');
    if (mine !== generation.current) return;
    setCurrentOrg(r.org?.id ?? null);
    wanted.current = null;
    setMe(r);
  }), [run]);
  useEffect(() => { void load(); }, [load]);
  // 列表出來、瀏覽器有空時先把活動頁的程式拿好：點進活動不用再等下載
  useEffect(() => { if (me) { EventDetail.preload(); Members.preload(); AuditLog.preload(); } }, [me]);

  // 被移除或離開之後，伺服器會回「不是成員」：回到最上層重新讀取自己的身分。
  useEffect(() => {
    const onLost = () => {
      setCurrentOrg(null);
      setSelected(null);
      setTab('events');
      setNotice('你已經不是這個組織的成員。');
      void load();
    };
    window.addEventListener(MEMBERSHIP_EVENT, onLost);
    return () => window.removeEventListener(MEMBERSHIP_EVENT, onLost);
  }, [load, setSelected]);

  function switchOrg(id: string) {
    // 先把畫面收掉再換：讀到新組織之前，不會有舊組織的按鈕把請求送到新組織
    generation.current += 1;
    setMe(undefined);
    setCurrentOrg(id);
    setSelected(null);
    setTab('events');
    setNotice('');
    void load();
  }

  function answer(invite: PendingInvite, accept: boolean) {
    // 接受會換到新的組織，開著的活動跟著關掉
    if (accept && !okToLeave()) return;
    void run(async () => {
      try {
        const r = await api<{ orgId?: string }>(`/invites/${invite.id}/${accept ? 'accept' : 'decline'}`, { method: 'POST' });
        setNotice(accept ? `已加入「${invite.orgName}」。` : '');
        if (accept && r.orgId) {
          generation.current += 1;
          setMe(undefined);
          setSelected(null);
          setTab('events');
          setCurrentOrg(r.orgId);
        }
      } finally {
        // 成功或失敗（例如邀請剛被撤回）都重新讀，畫面上的邀請才是最新的
        const mine = generation.current;
        const next = await api<Me>('/me');
        if (mine === generation.current) {
          setCurrentOrg(next.org?.id ?? null);
          setMe(next);
        }
      }
    });
  }

  /** 活動建立完成要打開它：如果這期間已經換了組織，就不要動現在的畫面。 */
  const openIn = (gen: number) => (id: string, to: AdminTab = 'home') => { if (gen === generation.current) visit({ id, tab: to }); };

  /** 登出時先清掉這台電腦存的名單；有還不能清的（沒上傳、正在離線）先問，讀不到或沒清掉要說 */
  const [leaving, setLeaving] = useState<{ why: 'held'; list: HeldEvent[] } | { why: 'unsure' } | { why: 'failed'; all: boolean } | null>(null);
  const [clearing, setClearing] = useState(false);
  const goodbye = async () => { await (await supabase()).auth.signOut(); };
  async function signOut(all = false) {
    setClearing(true);
    try {
      if (await clearRosters(all)) await goodbye(); else setLeaving({ why: 'failed', all });
    } finally { setClearing(false); }
  }
  async function askSignOut() {
    setClearing(true);
    const list = await heldEvents().finally(() => setClearing(false));
    if (list === null) setLeaving({ why: 'unsure' }); else if (list.length > 0) setLeaving({ why: 'held', list }); else await signOut();
  }

  const org = me?.org ?? null;
  // 打開一場活動時：整頁給這場活動用（自己的選單與標題），帳號、組織、成員那些在活動列表
  // 直接打開活動網址、身分還在讀的時候也算：不要先閃一下活動列表的頂列。讀不到時要留著（才有登出）
  const inEvent = (!!org || (me === undefined && !error)) && tab === 'events' && selected !== null;
  return (
    <main className={inEvent ? 'page page-event' : 'page'}>
      {!inEvent && <header className="row top-bar" style={{ justifyContent: 'space-between' }} data-testid="admin-top">
        <h1 style={{ margin: 0 }}>發發互動 後台</h1>
        <div className="row">
          <AdminLook />
          <span className="muted">{email}</span>
          {me?.platformAdmin && <a href="/app/platform" className="tap" data-testid="platform-link">平台後台</a>}
          <button disabled={clearing} onClick={() => void askSignOut()}>登出</button>
        </div>
      </header>}
      {leaving?.why === 'held' && (
        <div className="warn stack" role="alertdialog" aria-label="登出前確認" style={{ marginBlock: 12 }}>
          <strong>這台電腦還有離線資料（含名單）沒處理完</strong>
          <ul style={{ margin: 0, paddingInlineStart: '1.2em' }}>
            {leaving.list.map((e) => <li key={e.id}>{e.name}：{[e.records > 0 && `${e.records} 筆離線紀錄還沒上傳`, e.offline && '正在離線進行'].filter(Boolean).join('、')}</li>)}
          </ul>
          <span>留著的話，之後在這台登入、開啟控台就能接著上傳。清掉就找不回來。</span>
          <div className="row">
            <button className="primary" autoFocus disabled={clearing} onClick={() => void signOut()}>留著並登出</button>
            <button onClick={() => setLeaving(null)}>先不要登出</button>
            <button className="danger" disabled={clearing} onClick={() => void signOut(true)}>全部清掉並登出</button>
          </div>
        </div>
      )}
      {(leaving?.why === 'unsure' || leaving?.why === 'failed') && (
        <div className="warn stack" role="alertdialog" aria-label="名單可能還在這台電腦" style={{ marginBlock: 12 }} data-testid="roster-left">
          <strong>這台電腦可能還留著名單，還沒登出</strong>
          <span role="status">{clearing ? '清除中…' : `${leaving.why === 'unsure' ? '讀不到這台電腦存的資料，不知道有沒有名單。' : '剛才沒有清掉。'}請關掉這個網站的其他分頁，再清一次。`}</span>
          <div className="row">
            <button className="primary" autoFocus disabled={clearing} onClick={() => void (leaving.why === 'failed' ? signOut(leaving.all) : askSignOut())}>再清一次</button>
            <button disabled={clearing} onClick={() => setLeaving(null)}>先不要登出</button>
            <button className="danger" disabled={clearing} onClick={() => void goodbye()}>不清了，直接登出</button>
          </div>
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}
      {me === undefined && !error && <p className="muted">載入中…</p>}

      {me?.invites.map((i) => (
        <section key={i.id} className="card stack" data-testid="pending-invite">
          <p style={{ margin: 0 }}>「{i.orgName}」邀請你加入，一起管理活動。</p>
          <div className="row">
            <button className="primary" disabled={busy} onClick={() => answer(i, true)}>接受</button>
            <button disabled={busy} onClick={() => answer(i, false)}>婉拒</button>
          </div>
        </section>
      ))}

      {me && !org && <CreateOrg onCreated={() => void load()} />}

      {me && org && (
        <>
          {!inEvent && <div className="row" style={{ justifyContent: 'space-between', marginBottom: 12 }}>
            {me.orgs.length > 1 ? (
              <label className="org-switch side-label">組織
                <select value={org.id} onChange={(e) => switchOrg(e.target.value)}>
                  {me.orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                </select>
              </label>
            ) : <strong data-testid="org-name">{org.name}</strong>}
            <nav className="tabs" aria-label="後台分頁">
              {(Object.keys(TABS) as Tab[]).filter((t) => t !== 'audit' || org.role === 'owner').map((t) => (
                <button key={t} aria-current={tab === t ? 'page' : undefined} onClick={() => { setTab(t); setSelected(null); }}>{TABS[t]}</button>
              ))}
            </nav>
          </div>}
          {/* key：換組織時整個重來，不會留著上一個組織的畫面 */}
          <div key={org.id}>
            {tab === 'events' && org.rights && !org.rights.edit && <p className="notice" role="status" data-testid="no-edit">你可以看，不能改設定。要修改，請擁有者到「成員」頁打開「改設定」。</p>}
            {tab === 'events' && (selected ? <EventDetail key={selected} id={selected} tab={place!.tab} onTab={(t, replace) => visit({ id: selected, tab: t }, replace)} onBack={() => visit(null)} onOpen={openIn(generation.current)} /> : <Events onOpen={openIn(generation.current)} />)}
            {tab === 'members' && <Members onLeft={() => { setCurrentOrg(null); setTab('events'); setNotice(`已離開「${org.name}」。`); void load(); }} />}
            {tab === 'audit' && org.role === 'owner' && <AuditLog />}
          </div>
        </>
      )}
    </main>
  );
}

function CreateOrg({ onCreated }: { onCreated: () => void }) {
  const [name, setName] = useState('');
  const { error, run } = useAsync();
  function submit(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      const { org } = await api<{ org: Org }>('/orgs', { method: 'POST', body: JSON.stringify({ name }) });
      setCurrentOrg(org.id);
      onCreated();
    });
  }
  return (
    <form className="card stack" onSubmit={submit}>
      <h2>建立你的組織 <Help label="組織說明">填公司或活動公司的名稱。之後可以邀請同事一起管理活動。</Help></h2>
      <label>組織名稱<input required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} /></label>
      <button className="primary">建立</button>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}

/** 這場活動辦完了沒：結束的、過期只能看的、活動日已經過了的 */
const isPast = (ev: EventRow, now: number) => ev.status === 'ended' || ev.status === 'readonly' || daysUntil(ev.event_date, now) < 0;

function Events({ onOpen }: { onOpen: (id: string, to?: AdminTab) => void }) {
  // 設定和控場都在控台同一頁（AC-ONE-01）；改用舊做法的電腦、尾牙test 照舊開活動頁
  const two = twoPages();
  const [events, setEvents] = useState<EventRow[] | null>(null);
  const [name, setName] = useState('');
  const [date, setDate] = useState('');
  const { error, busy, run } = useAsync();
  const load = useCallback(() => run(async () => setEvents((await api<{ events: EventRow[] }>('/events')).events)), [run]);
  useEffect(() => { void load(); }, [load]);

  function submit(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      const { event } = await api<{ event: { id: string } }>('/events', { method: 'POST', body: JSON.stringify({ name, date }) });
      if (two) onOpen(event.id); else location.assign(deskUrl({ id: event.id, tab: 'home' })!);
    });
  }
  const demo = () => run(async () => { onOpen((await api<{ event: { id: string } }>('/events/demo', { method: 'POST' })).event.id); });

  const now = Date.now();
  // 最近要辦的排最前面；辦完的另外放，最近辦完的在前（伺服器給的就是新的在前）
  const next = (events ?? []).filter((e) => !isPast(e, now)).reverse();
  const past = (events ?? []).filter((e) => isPast(e, now));
  const cards = (list: EventRow[]) => (
    <ul className="ev-list">
      {list.map((ev) => {
        const [, month, day] = ev.event_date.slice(0, 10).split('-');
        const days = daysUntil(ev.event_date, now);
        return (
          <li key={ev.id} className="ev-card" data-past={isPast(ev, now) || undefined}>
            <span className="ev-date" aria-hidden="true"><b>{Number(day)}</b>{Number(month)} 月</span>
            <span className="ev-text">
              <strong>{ev.name}</strong>
              <span><span className="sr-only">{ev.event_date.slice(0, 10)}・</span>{[STATUS_LABELS[ev.status] ?? ev.status, ...(isPast(ev, now) ? [] : [days === 0 ? '就是今天' : `還有 ${days} 天`]), ...(ev.trial ? ['試用'] : [])].map((t, i) => <Fragment key={t}>{i > 0 && '・'}<span className="ev-bit">{t}</span></Fragment>)}</span>
              {ev.trial_delete_at && trialDeleteSoon(ev.trial_delete_at, now) && <span className="warn-text" data-testid="trial-delete-soon">{trialDeleteText(ev.trial_delete_at)}</span>}
            </span>
            {two || ev.demo ? <button aria-label={`管理：${ev.name}`} onClick={() => onOpen(ev.id)}>管理</button> : (
              <span className="row ev-go">
                <button className="quiet" aria-label={`活動資料：${ev.name}`} onClick={() => onOpen(ev.id, 'settings')}>活動資料</button>
                <a className="btn" aria-label={`管理：${ev.name}`} href={deskUrl({ id: ev.id, tab: 'home' })!}>管理</a>
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
  return (
    <div className="ev-page">
      <form className="card stack" onSubmit={submit}>
        <h2>建立活動</h2>
        <div className="ev-new">
          <label>活動名稱<input required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} /></label>
          <label>活動日期<input type="date" required min={taipeiToday()} value={date} onChange={(e) => setDate(e.target.value)} /></label>
          <button className="primary" disabled={busy}>建立活動</button>
        </div>
        <div className="row ev-demo">
          <button type="button" disabled={busy} data-testid="demo-event" onClick={() => void demo()}>試跑尾牙test</button>
          <Help label="尾牙test 說明">一場全部是假資料的活動：18 位同仁、3 個獎項、3 題問答，從報到、抽獎到問答都能跑完，也能重來。不影響你自己的活動。</Help>
        </div>
        {error && <p className="error" role="alert">{error}</p>}
      </form>
      <section className="card stack">
        <h2>我的活動</h2>
        {events === null ? (!error && <p className="muted" role="status">讀取中⋯</p>) : events.length === 0 ? <p className="muted">還沒有活動。</p> : next.length > 0 && cards(next)}
        {past.length > 0 && <><h3>辦完的</h3>{cards(past)}</>}
      </section>
    </div>
  );
}

/** 後台外觀三選一（存在這台裝置，不影響別人）。 */
function AdminLook() {
  const [theme, setTheme] = useState(adminTheme);
  return (
    <span className="admin-look">
      <label className="side-label">外觀
        <select value={theme} data-testid="admin-theme" onChange={(e) => { setAdminTheme(normalizeTheme(e.target.value)); setTheme(adminTheme()); }}>
          {ADMIN_THEMES.map((t) => <option key={t} value={t}>{ADMIN_THEME_LABELS[t]}</option>)}
        </select>
      </label>
      <Help label="外觀說明">只換後台在這台裝置上的樣子，不影響其他人。舞台、手機、控台用的是每場活動自己的主題（在活動的「外觀」設定）。</Help>
    </span>
  );
}
