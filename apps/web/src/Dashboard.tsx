import { ADMIN_THEME_LABELS, ADMIN_THEMES, adminTheme, setAdminTheme } from './admin-theme';
import { Help } from './Help';
import { normalizeTheme } from '@fafa/core/color';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, MEMBERSHIP_EVENT, setCurrentOrg, supabase } from './supabase';
import { useAsync } from './hooks';
import { Members } from './Members';
import { AuditLog } from './AuditLog';
import { EventDetail, STATUS_LABELS, type EventRow } from './EventDetail';
import { trialDeleteText } from './DataPanel';
import { trialDeleteSoon } from './trial';
import { reconcileTarget } from '@fafa/core';

interface Org { id: string; name: string; role: 'owner' | 'member' }
interface PendingInvite { id: string; orgName: string; expiresAt: string }
interface Me { org: Org | null; orgs: Org[]; invites: PendingInvite[]; platformAdmin?: boolean }
type Tab = 'events' | 'members' | 'audit';
const TABS: Record<Tab, string> = { events: '活動', members: '成員', audit: '操作紀錄' };

export function Dashboard({ email }: { email: string }) {
  const [me, setMe] = useState<Me | undefined>(undefined);
  const [tab, setTab] = useState<Tab>('events');
  // 控台的「開啟對帳」連結（/app/#reconcile:<活動>）：直接打開那場活動的對帳區
  const [selected, setSelected] = useState<string | null>(() => reconcileTarget(location.hash));
  const [notice, setNotice] = useState('');
  const { error, busy, run } = useAsync();

  // 每次換組織就加一：比這個舊的回應與回呼都丟掉，不會把上一個組織的東西套到新的畫面上
  const generation = useRef(0);

  const load = useCallback(() => run(async () => {
    const mine = generation.current;
    const r = await api<Me>('/me');
    if (mine !== generation.current) return;
    setCurrentOrg(r.org?.id ?? null);
    setMe(r);
  }), [run]);
  useEffect(() => { void load(); }, [load]);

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
  }, [load]);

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
  const openIn = (gen: number) => (id: string) => { if (gen === generation.current) setSelected(id); };

  const org = me?.org ?? null;
  // 打開一場活動時：整頁給這場活動用（自己的選單與標題），帳號、組織、成員那些在活動列表
  const inEvent = !!org && tab === 'events' && selected !== null;
  return (
    <main className={inEvent ? 'page page-event' : 'page'}>
      {!inEvent && <header className="row top-bar" style={{ justifyContent: 'space-between' }} data-testid="admin-top">
        <h1 style={{ margin: 0 }}>發發互動 後台</h1>
        <div className="row">
          <AdminLook />
          <span className="muted">{email}</span>
          {me?.platformAdmin && <a href="/app/platform" data-testid="platform-link">平台後台</a>}
          <button onClick={() => void supabase().then((sb) => sb.auth.signOut())}>登出</button>
        </div>
      </header>}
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
              <label className="org-switch">組織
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
            {tab === 'events' && (selected ? <EventDetail key={selected} id={selected} onBack={() => setSelected(null)} onOpen={openIn(generation.current)} /> : <Events onOpen={openIn(generation.current)} />)}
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
      <h2>建立你的組織</h2>
      <p className="muted">公司或活動公司的名稱。之後可以邀請同事一起管理活動。</p>
      <label>組織名稱<input required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} /></label>
      <button className="primary">建立</button>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}

function Events({ onOpen }: { onOpen: (id: string) => void }) {
  const [events, setEvents] = useState<EventRow[]>([]);
  const [name, setName] = useState('');
  const [date, setDate] = useState('');
  const { error, run } = useAsync();
  const load = useCallback(() => run(async () => setEvents((await api<{ events: EventRow[] }>('/events')).events)), [run]);
  useEffect(() => { void load(); }, [load]);

  function submit(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      const { event } = await api<{ event: { id: string } }>('/events', { method: 'POST', body: JSON.stringify({ name, date }) });
      onOpen(event.id);
    });
  }

  return (
    <>
      <form className="card stack" onSubmit={submit}>
        <h2>建立活動</h2>
        <label>活動名稱<input required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label>活動日期<input type="date" required value={date} onChange={(e) => setDate(e.target.value)} /></label>
        <button className="primary">建立活動</button>
        {error && <p className="error" role="alert">{error}</p>}
      </form>
      <section className="card">
        <h2>我的活動</h2>
        {events.length === 0 ? <p className="muted">還沒有活動。</p> : (
          <ul className="stack" style={{ listStyle: 'none', padding: 0 }}>
            {events.map((ev) => (
              <li key={ev.id} className="row" style={{ justifyContent: 'space-between' }}>
                <span>{ev.name}<br /><span className="muted">{ev.event_date.slice(0, 10)}・{STATUS_LABELS[ev.status] ?? ev.status}{ev.trial ? '・試用' : ''}</span>{ev.trial_delete_at && trialDeleteSoon(ev.trial_delete_at, Date.now()) && <><br /><span className="warn-text" data-testid="trial-delete-soon">{trialDeleteText(ev.trial_delete_at)}</span></>}</span>
                <button onClick={() => onOpen(ev.id)}>管理</button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

/** 後台外觀三選一（存在這台裝置，不影響別人）。 */
function AdminLook() {
  const [theme, setTheme] = useState(adminTheme);
  return (
    <span className="admin-look">
      <label className="row" style={{ gap: 4 }}>外觀
        <select value={theme} data-testid="admin-theme" onChange={(e) => { const t = normalizeTheme(e.target.value); setAdminTheme(t); setTheme(t); }}>
          {ADMIN_THEMES.map((t) => <option key={t} value={t}>{ADMIN_THEME_LABELS[t]}</option>)}
        </select>
      </label>
      <Help label="外觀說明">只換後台在這台裝置上的樣子，不影響其他人。舞台、手機、控台用的是每場活動自己的主題（在活動的「主視覺」設定）。</Help>
    </span>
  );
}
