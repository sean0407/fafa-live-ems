import { taipeiToday } from './dates';
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { CATEGORY_LABELS, daysUntil, usableUntil, type AdminTab, type Category, type Look, type ReadyKey } from '@fafa/core';
import { api, fetchFile } from './supabase';
import { forgetLocalEvent } from './local-data';
import { useAsync } from './hooks';
import { okToLeave, useUnsaved } from './unsaved';
import { RosterImport } from './RosterImport';
import { StageDefs } from '@fafa/ui/stage-defs';
import { Help } from './Help';
import { SeatMapCard } from './SeatMap';
import { useOwnFont } from '@fafa/ui/company-font';
import { FontCheckCard } from './WinnerDisplay';
import { LookEditor, type LookPart } from './Look';
import { FlowEditor } from './Flow';
import { IntrosPanel } from './Intros';
import { MusicPanel } from './Music';
import { PartyPanel } from './Party';
import { StageImagesPanel } from './StageImages';
import { CheckinPanel } from './Checkin';
import { PrizesPanel } from './Prizes';
import { WatchPanel } from './Watch';
import { ReportPanel, WinnersPanel } from './Winners';
import { ControlImport, ReconcilePanel } from './Reconcile';
import { QuizPanel } from './Quiz';
import { lastMinute, OrderPanel } from './Order';
import { DataPanel } from './DataPanel';
import { trialDeleteSoon, trialDeleteText } from './trial';
import { EventOverview, EventRail, type EventView } from './EventHub';
import { DemoRun } from './DemoRun';
import { STATUS_LABELS, type EventRow } from './event-row';

interface Attendee { id: string; name: string; employeeNo: string | null; department: string | null; table: string | null; seat?: string | null; nickname?: string | null; onStage?: boolean; category: Category; source: 'import' | 'manual' | 'walk_in'; hasVerifyCode: boolean; link: string }
interface Usage { trial: boolean; limit: number; roster: number; total: number }
interface LastImport { batch: string; appliedAt: string; summary: { added: number; updated: number; removed: number }; canUndo: boolean }
interface Detail { event: EventRow; usage: Usage; lastImport: LastImport | null; /** 有沒有連名單一起給（總覽不拿姓名） */ listed: boolean; attendees: Attendee[]; search: string; look: Look; /** 這場活動現在的彩排分身 */ rehearsal?: string | null }

const SOURCE_LABELS = { import: '', manual: '個別新增', walk_in: '現場新增' } as const;
const TAIPEI = { timeZone: 'Asia/Taipei' } as const;
/** 按總覽的座位要到哪一頁、哪一塊 */
type ShowPart = 'flow' | 'prizes' | 'quiz' | 'intro' | 'music' | 'party';
const isShow = (tab: AdminTab): tab is ShowPart => tab === 'flow' || tab === 'prizes' || tab === 'quiz' || tab === 'intro' || tab === 'music' || tab === 'party';
/** 「現場」的四塊：報到、彩排、顧場、結果 */
type LivePart = 'live' | 'rehearsal' | 'watch' | 'results';
const LIVE_PARTS: [LivePart, string][] = [['live', '報到'], ['rehearsal', '彩排'], ['watch', '顧場'], ['results', '結果']];
const isLive = (tab: AdminTab): tab is LivePart => tab === 'live' || tab === 'rehearsal' || tab === 'watch' || tab === 'results';
const SEAT_AT: Record<ReadyKey, { view: EventView; part?: ShowPart | LivePart; at: string }> = {
  roster: { view: 'roster', at: 'roster-import' }, prizes: { view: 'show', part: 'prizes', at: 'prizes-panel' }, quiz: { view: 'show', part: 'quiz', at: 'quiz-panel' },
  look: { view: 'look', at: 'look-editor' }, checkin: { view: 'live', part: 'live', at: 'self-options' }, rehearsal: { view: 'live', part: 'rehearsal', at: 'rehearsal-panel' },
};
const dayText = (date: string) => { const [, m, d] = date.slice(0, 10).split('-'); return `${Number(m)} 月 ${Number(d)} 日`; };
const waitText = (days: number) => (days > 0 ? `，還有 ${days} 天` : days === 0 ? '，就是今天' : '');
/** 活動時間一律用台北時間顯示與輸入，不管主辦的電腦設在哪個時區。 */
const taipeiTime = (iso: string | null) =>
  iso ? new Date(iso).toLocaleTimeString('en-GB', { ...TAIPEI, hour: '2-digit', minute: '2-digit', hour12: false }) : '';
const taipeiDateTime = (iso: string) => new Date(iso).toLocaleString('zh-TW', { ...TAIPEI, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });


export function EventDetail({ id, tab, onTab, onBack, onOpen }: {
  id: string;
  /** 現在在哪一頁（記在網址，由外層管） */
  tab: AdminTab; onTab: (tab: AdminTab, /** 換掉網址這一筆，不多一步「上一頁」 */ replace?: boolean) => void;
  onBack: () => void; onOpen: (id: string, to?: AdminTab) => void;
}) {
  const [data, setData] = useState<Detail | null>(null);
  const [notice, setNotice] = useState('');
  /** 名單上正要刪除、等著確認的那一位 */
  const [removing, setRemoving] = useState<string | null>(null);
  // 匯入控台備份檔之後重讀對帳
  const [imported, setImported] = useState(0);
  /** 個資刪除後加一：拿著名單、得獎者的卡片整個重新載入，不留舊的姓名在畫面上 */
  const [purges, setPurges] = useState(0);
  const [query, setQuery] = useState('');
  const [panel, setPanel] = useState<'none' | 'open' | 'undo' | 'rehearse' | 'rehearse-end'>('none');
  /** 修改、複製的表單另外記：換頁再回來，填到一半的還在 */
  const [form, setForm] = useState<'none' | 'edit' | 'copy'>('none');
  const [allHere, setAllHere] = useState(true);
  // 網址上的分頁和畫面的對應：流程、獎項、問答、出場都在「節目」裡，報到、彩排、結果都在「現場」裡
  const view: EventView = isShow(tab) ? 'show' : isLive(tab) ? 'live' : tab;
  // 從別頁回到「節目」時，還在上次看的那一個
  const lastPart = useRef<ShowPart>('prizes');
  const lastLive = useRef<LivePart>('live');
  if (isLive(tab)) lastLive.current = tab;
  if (isShow(tab)) lastPart.current = tab;
  const part = lastPart.current;
  // 正在彩排的分身不能再彩排；已結束的活動不能再開彩排，但還留著的分身要能結束並清除
  const canRehearse = !!data && !data.event.rehearsal_of && (!(data.event.status === 'ended' || data.event.status === 'readonly') || !!data.rehearsal);
  const livePart: LivePart = lastLive.current === 'rehearsal' && data && !canRehearse ? 'live' : lastLive.current;
  // 沒有彩排可看了（已結束的活動把彩排也結束了）：畫面回到報到，網址也跟著改
  const stale = tab === 'rehearsal' && !!data && !canRehearse;
  useEffect(() => { if (stale) onTab('live', true); }, [stale]);
  // 公司字型：看外觀頁、或大字正用著它（各頁的預覽也要）才下載
  const fontReady = useOwnFont(id, data && (data.look.font === 'own' || view === 'look') ? data.look.fontHash : null, (hash) => fetchFile(`/events/${id}/font/${hash}`));
  /** 外觀頁正在看哪一個畫面 */
  const [lookPart, setLookPart] = useState<LookPart>('main');
  // 去過的頁才載入，載入後一直留著（只是藏起來）：換頁再回來，填到一半的東西還在
  const seen = useRef(new Set<string>());
  seen.current.add(view === 'show' ? `show-${part}` : view === 'live' ? livePart : view);
  /** 換頁之後要捲到、並把焦點放到的那一塊 */
  const [goal, setGoal] = useState<string | null>(null);
  const page = useRef<HTMLDivElement>(null);
  const go = (to: EventView, at: string | null = null, sub?: ShowPart | LivePart) => {
    onTab(sub ?? (to === 'show' ? part : to === 'live' ? livePart : to));
    setGoal(at);
  };
  // 換了頁（按選單或瀏覽器的上一頁）：打開一半的確認收起來，從頂端看起
  const shown = useRef(view);
  useLayoutEffect(() => {
    if (shown.current === view) return;
    shown.current = view;
    setPanel('none');
    setNotice('');
    window.scrollTo(0, 0);
  }, [view]);
  // 那一塊可能還在讀（有些卡片讀到資料才出現），上面的卡片晚一點才長出來也會把它推走：
  // 捲到之後看著它，位置不再變才放手；使用者自己捲或按了就不再動
  useEffect(() => {
    if (!goal) return;
    const until = Date.now() + 3000;
    let settled = 0;
    let top = NaN;
    let offset = NaN;
    const stop = () => { clearInterval(timer); setGoal(null); };
    const hold = () => {
      const el = page.current?.querySelector<HTMLElement>(`[data-testid="${goal}"]`);
      if (el) {
        const head = el.querySelector<HTMLElement>('h2, h3') ?? el;
        if (document.activeElement !== head) { head.tabIndex = -1; head.focus({ preventScroll: true }); }
        const now = el.getBoundingClientRect().top;
        if (!(Math.abs(now - top) <= 1)) {
          // 那一塊在頁面裡的位置沒變、畫面卻動了：是使用者自己捲的（拖捲軸沒有滾輪事件）
          if (Math.abs(now + window.scrollY - offset) <= 1) return stop();
          el.scrollIntoView({ block: 'start' });
          settled = Date.now();
        }
        top = el.getBoundingClientRect().top;
        offset = top + window.scrollY;
        if (Date.now() - settled > 800) return stop();
      }
      if (Date.now() > until) stop();
    };
    const timer = setInterval(hold, 60);
    const kinds = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    for (const k of kinds) window.addEventListener(k, stop, { passive: true });
    return () => { clearInterval(timer); for (const k of kinds) window.removeEventListener(k, stop); };
  }, [goal]);
  const { error, busy, run } = useAsync();
  // 搜尋打得快時，只留最後一次的結果
  const latest = useRef(0);
  // 主視覺改過幾次：讀名單的請求如果是在改主視覺之前發出的，回來時不能把剛改好的主視覺蓋回舊的
  const lookEdits = useRef(0);
  // 這個畫面還在不在（換到別場活動或回列表後，晚回來的回應不能再動畫面）
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // 按下「復原」時畫面上是哪一次匯入：確認時就復原那一次
  const [undoBatch, setUndoBatch] = useState<string | null>(null);

  // 每重讀一次活動（匯入、復原、改名單之後都會）就加一：獎項區跟著重讀符合人數與部門、標籤的選項
  const [loads, setLoads] = useState(0);
  // 名單有姓名與個人連結：去過「名單」那一頁才讀
  const wantsRoster = useRef(false);
  if (view === 'roster') wantsRoster.current = true;
  const load = useCallback((q = '') => run(async () => {
    const mine = ++latest.current;
    const edits = lookEdits.current;
    // 搜尋的字放在請求內容，不放網址（網址會留在存取紀錄）
    const next = await api<Detail>(q ? `/events/${id}/search` : `/events/${id}${wantsRoster.current ? '' : '?roster=0'}`, q ? { method: 'POST', body: JSON.stringify({ q }) } : undefined);
    if (mine !== latest.current || !alive.current) return;
    setData((d) => (d && edits !== lookEdits.current ? { ...next, look: d.look } : next));
    setLoads((n) => n + 1);
  }), [id, run]);
  useEffect(() => { void load(); }, [load]);
  const missing = view === 'roster' && data !== null && !data.listed;
  useEffect(() => { if (missing) void load(); }, [missing, load]);

  // 最近一次匯入換了（別人又匯入了一次）：關掉還開著的復原確認，請主辦看過新的再決定
  const lastBatch = data?.lastImport?.batch ?? null;
  useEffect(() => {
    if (undoBatch && undoBatch !== lastBatch) { setUndoBatch(null); setPanel((p) => (p === 'undo' ? 'none' : p)); }
  }, [lastBatch, undoBatch]);

  const act = (fn: () => Promise<string>) => run(async () => {
    setNotice('');
    const message = await fn();
    setPanel('none');
    setNotice(message);
    await load(query);
  });

  // 給報到面板用：它讀到的狀態和這裡不一樣（定時開放剛發生）或個人 QR 換新時，重讀這一頁
  const queryRef = useRef(query);
  queryRef.current = query;
  const reload = useCallback(() => { void load(queryRef.current); }, [load]);

  if (!data) {
    return (
      <>
        <div className="row"><button onClick={onBack}>← 回活動列表</button></div>
        {error
          ? <div className="card stack"><p className="error" role="alert" style={{ margin: 0 }}>{error}</p><div className="row"><button disabled={busy} onClick={() => void load()}>再試一次</button></div></div>
          : <p className="muted" role="status">載入中…</p>}
      </>
    );
  }
  const { event, usage } = data;
  const closed = event.status === 'ended' || event.status === 'readonly';
  const walkIns = usage.total - usage.roster;
  const rehearsing = !!event.rehearsal_of;
  const endRehearsal = () => run(async () => {
    // 指定要結束的是「畫面上這一個」分身：確認的這段時間別人結束又重開了彩排，不會把新的那一個刪掉
    const clone = event.rehearsal_of ? id : data.rehearsal;
    if (!clone) return;
    let r: { cleared?: boolean };
    try {
      r = await api<{ cleared?: boolean }>(`/events/${id}/rehearsal?expect=${clone}`, { method: 'DELETE' });
    } catch (e) {
      if ((e as { code?: string }).code !== 'rehearsal_changed') throw e;
      if (!alive.current) return;
      setPanel('none');
      setNotice('彩排剛剛被別人結束後又重新開始了，這一次沒有清除任何東西。請看過現在的彩排再決定。');
      if (!event.rehearsal_of) await load(query);
      return;
    }
    // 這個瀏覽器開過彩排控台的話，存在這台電腦上的名單副本也清掉
    await forgetLocalEvent(clone);
    if (!alive.current) return;
    const text = r.cleared === false
      ? '彩排結束了，彩排的紀錄已經清除；開著的彩排控台與舞台有一部分還沒通知到，系統會繼續通知，最慢幾分鐘內會停止。正式活動沒有任何變動。'
      : '彩排結束了，彩排的報到、抽獎、問答紀錄都已經清除。正式活動沒有任何變動。';
    // 分身刪掉了：在分身的頁面就回到正式活動
    if (event.rehearsal_of) return onOpen(event.rehearsal_of);
    setPanel('none');
    setNotice(text);
    await load(query);
  });
  const endConfirm = (
    <div className="warn stack" role="alertdialog" aria-label="確認結束彩排">
      <span>結束彩排會把彩排用的名單副本，以及彩排時的報到、抽獎、問答紀錄<strong>全部清除</strong>，開著的彩排控台與舞台會停止。正式活動不受影響。</span>
      <div className="row">
        <button className="danger" disabled={busy} onClick={() => void endRehearsal()}>確定結束彩排並清除</button>
        <button disabled={busy} onClick={() => setPanel('none')}>先不要</button>
      </div>
    </div>
  );

  const consoleLink = <a className="btn primary" href={`/live/console/${id}`} target="_blank" rel="noopener">{rehearsing ? '開啟彩排控台' : '開啟控台'}</a>;
  const seat = (key: ReadyKey) => { const to = SEAT_AT[key]; go(to.view, key === 'roster' && closed ? 'roster-list' : to.at, to.part); };
  /** 還沒去過的頁不載入 */
  const has = (key: string) => seen.current.has(key);
  return (
    <div className="adm">
      <EventRail view={view} onPick={(t) => go(t)} />
      <div className="adm-body" data-view={view} ref={page}>
        <header className="adm-head" data-view={view}>
          <div className="row adm-tools">
            <button className="quiet" onClick={() => { if (okToLeave()) onBack(); }}>← 回活動列表</button>
            {!rehearsing && <button aria-pressed={view === 'settings'} data-testid="nav-settings" onClick={() => go('settings')}>活動設定</button>}
          </div>
          <div className="adm-title">
            <h1 title={event.name}>{event.name}{rehearsing && <span className="tag" data-testid="rehearsal-tag">彩排</span>}</h1>
            <p>
              <span>{dayText(event.event_date)}{event.starts_at ? ` ${taipeiTime(event.starts_at)}` : ''}{closed ? '' : waitText(daysUntil(event.event_date, Date.now()))}</span>
              <span className="tag" data-testid="event-status">{STATUS_LABELS[event.status] ?? event.status}</span>
              {event.trial && <span className="tag" data-testid="trial-tag">試用</span>}
              {event.trial && !rehearsing && view !== 'settings' && <button className="quiet" onClick={() => go('settings', 'order-panel')}>開通</button>}
            </p>
          </div>
          {view !== 'home' && consoleLink}
        </header>
        {rehearsing && (
          <section className="card stack rehearsal-banner" data-testid="rehearsal-banner">
            <p style={{ margin: 0 }}><strong>這是彩排用的分身。</strong>名單、獎項、題庫、主視覺、全螢幕圖片是從正式活動複製來的；在這裡的報到、抽獎、問答都不會進正式紀錄。個人連結與活動 QR 也是彩排專用的，彩排結束就失效。活動代碼 {event.code}。</p>
            <div className="row">
              <button onClick={() => { if (okToLeave()) onOpen(event.rehearsal_of!); }}>回正式活動</button>
              {panel !== 'rehearse-end' && <button onClick={() => setPanel('rehearse-end')}>結束彩排並清除…</button>}
            </div>
            {panel === 'rehearse-end' && endConfirm}
          </section>
        )}
        {view !== 'settings' && event.trial_delete_at && trialDeleteSoon(event.trial_delete_at, Date.now()) && <p className="warn" data-testid="event-trial-soon">試用活動{trialDeleteText(event.trial_delete_at)}</p>}
        {event.status === 'readonly' && <p className="warn" style={{ margin: 0 }} data-testid="readonly-banner">{event.purged ? '這場活動的名單等個資已經刪除，現在只能查看與匯出。' : '這場活動已過使用期限，現在只能查看與匯出。'}</p>}
        {error && <p className="error" role="alert">{error}</p>}
        {notice && <p className="notice" role="status">{notice}</p>}

        <div className="adm-home" hidden={view !== 'home'}>
          {/* 示範活動什麼都備好了，不用再看還差什麼：總覽換成照著做就跑完一場的步驟 */}
          {view === 'home' && (event.demo
            ? <DemoRun id={id} onResults={(clone) => onOpen(clone, 'results')} onStale={reload} />
            : <EventOverview key={loads} id={id} look={data.look} clone={rehearsing} rehearsal={data.rehearsal ?? null} onSeat={seat} onWinners={() => go('live', 'winners-panel', 'results')} onReconcile={() => go('live', 'reconcile-panel', 'live')} status={event.status} onStale={reload} />)}
        </div>

        <div hidden={view !== 'roster'}>{has('roster') && <>
          <p style={{ margin: '0 0 12px' }} data-testid="usage">
            名單 {usage.roster} 人{walkIns > 0 ? `＋現場新增 ${walkIns} 人` : ''}／上限 {usage.limit} 人
            {usage.trial && <span className="muted">（試用活動最多 {usage.limit} 人，開通後依購買的人數級距）</span>}
          </p>
          {!closed && <RosterImport eventId={id} onDone={(message) => { setNotice(message); void load(query); }} />}

          {data.lastImport && (
            <section className="card stack" data-testid="last-import">
              <p style={{ margin: 0 }}>
                最近一次匯入：{taipeiDateTime(data.lastImport.appliedAt)}，新增 {data.lastImport.summary.added} 人、更新 {data.lastImport.summary.updated} 人、移除 {data.lastImport.summary.removed} 人。
              </p>
              {data.lastImport.canUndo && !closed && panel !== 'undo' && <div className="row"><button onClick={() => { setUndoBatch(data.lastImport!.batch); setPanel('undo'); }}>復原這次匯入</button></div>}
              {panel === 'undo' && (
                <div className="warn stack">
                  <span>復原後，這次新增的人會從名單移除、被移除的人會放回來、被更新的資料會改回去。匯入之後另外新增的人不受影響。</span>
                  <div className="row">
                    <button className="danger" disabled={busy} onClick={() => void act(async () => {
                      const r = await api<{ summary: { removed: number; restored: number; reverted: number; total: number } }>(`/events/${id}/imports/undo`, { method: 'POST', body: JSON.stringify({ batch: undoBatch }) });
                      return `已復原：移除 ${r.summary.removed} 人、放回 ${r.summary.restored} 人、改回 ${r.summary.reverted} 人。名單現在共 ${r.summary.total} 人。`;
                    })}>確定復原</button>
                    <button disabled={busy} onClick={() => setPanel('none')}>先不要</button>
                  </div>
                </div>
              )}
            </section>
          )}

          {!closed && <AddAttendee eventId={id} onAdded={() => void load(query)} />}
          <section className="card stack" data-testid="roster-list">
            <h2 style={{ margin: 0 }}>名單（{usage.total} 人）</h2>
            <form role="search" className="row" onSubmit={(e) => { e.preventDefault(); void load(query); }}>
              <label style={{ flex: '1 1 200px' }}>搜尋姓名或員工編號
                <input type="search" value={query} maxLength={50} onChange={(e) => setQuery(e.target.value)} />
              </label>
              <button style={{ alignSelf: 'end' }}>搜尋</button>
              {data.search && <button type="button" style={{ alignSelf: 'end' }} onClick={() => { setQuery(''); void load(''); }}>清除</button>}
            </form>
            {data.search && <p className="muted" style={{ margin: 0 }}>「{data.search}」找到 {data.attendees.length} 位{data.attendees.length >= 200 ? '以上（只顯示前 200 位）' : ''}。</p>}
            {data.listed && !data.search && usage.total > data.attendees.length && <p className="muted" style={{ margin: 0 }}>只顯示前 {data.attendees.length} 位，其他人請用搜尋。</p>}
            {!data.listed && !error && <p className="muted" role="status" style={{ margin: 0 }}>名單讀取中⋯</p>}
            <div className="table-wrap">
              {/* 手機上一人一張卡片（admin.css），欄位名稱寫在 data-label；寬螢幕是一般的表格 */}
              <table className="roster-table">
                <thead style={{ whiteSpace: 'nowrap' }}><tr><th style={{ minWidth: 120 }}>姓名</th><th style={{ minWidth: 110 }}>員工編號</th><th style={{ minWidth: 110 }}>部門</th><th style={{ minWidth: 110 }}>桌次</th><th>身分</th><th>驗證碼</th><th>個人連結</th>{!closed && <th><span className="sr-only">刪除</span></th>}</tr></thead>
                <tbody>
                  {data.attendees.map((a) => (
                    <Fragment key={a.id}>
                    <tr data-testid="attendee-row">
                      <td>{a.name}{a.nickname && <span className="muted">（{a.nickname}）</span>}{SOURCE_LABELS[a.source] && <span className="tag">{SOURCE_LABELS[a.source]}</span>}{a.onStage === false && <span className="tag">不上大螢幕</span>}</td>
                      <td data-label="員工編號">{a.employeeNo ?? '—'}</td><td data-label="部門">{a.department ?? '—'}</td><td data-label="桌次">{a.table ?? '—'}{a.seat && <span className="muted">・座位 {a.seat}</span>}</td><td data-label="身分">{CATEGORY_LABELS[a.category] ?? a.category}</td><td data-label="驗證碼">{a.hasVerifyCode ? '有' : '—'}</td>
                      <td className="link" data-label="個人連結"><a href={a.link} data-testid="personal-link">{a.link}</a></td>
                      {!closed && <td className="act"><button type="button" className="quiet" aria-label={`刪除 ${a.name}`} aria-expanded={removing === a.id} onClick={() => setRemoving(removing === a.id ? null : a.id)}>刪除</button></td>}
                    </tr>
                    {removing === a.id && !closed && <RemoveAttendee eventId={id} who={a} onCancel={() => setRemoving(null)} onRemoved={() => { setRemoving(null); setNotice(`已刪除 ${a.name}。`); void load(query); }} />}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>}</div>

        {/* 放在這裡、不放進會收起來的分頁：收起來時預覽就找不到 */}
        <StageDefs />
        <div hidden={view !== 'show'}>
          <div className="seg seg-six" role="group" aria-label="節目">
            {([['flow', '流程'], ['prizes', '獎項'], ['quiz', '問答'], ['intro', '出場'], ['party', '遊戲'], ['music', '音樂']] as const).map(([k, t]) => (
              <button key={k} data-testid={`seg-${k}`} aria-pressed={part === k} onClick={() => go('show', null, k)}>{t}</button>
            ))}
          </div>
          <div hidden={part !== 'flow'}>{has('show-flow') && <FlowEditor eventId={id} active={view === 'show' && part === 'flow'} closed={closed} />}</div>
          <div hidden={part !== 'prizes'}>{has('show-prizes') && <>
            <PrizesPanel eventId={id} eventName={event.name} look={data.look} closed={closed} refresh={loads} />
            <div className="row"><button type="button" onClick={() => { setLookPart('rules'); go('look', 'rules-editor'); }}>抽獎規則與領獎說明</button></div>
          </>}</div>
          <div hidden={part !== 'quiz'}>{has('show-quiz') && (
            <QuizPanel key={`quiz-${purges}`} eventId={id} eventName={event.name} look={data.look} closed={closed} />
          )}</div>
          <div hidden={part !== 'intro'}>{has('show-intro') && (
            <IntrosPanel key={`intro-${purges}`} eventId={id} eventName={event.name} look={data.look} closed={closed} />
          )}</div>
          <div hidden={part !== 'music'}>{has('show-music') && <MusicPanel eventId={id} active={view === 'show' && part === 'music'} closed={closed} />}</div>
          <div hidden={part !== 'party'}>{has('show-party') && <PartyPanel eventId={id} active={view === 'show' && part === 'party'} closed={closed} />}</div>
        </div>

        <div hidden={view !== 'look'}>{has('look') && <>
          <LookEditor fontReady={fontReady} part={lookPart} onPart={setLookPart} active={view === 'look'} eventId={id} eventName={event.name} look={data.look} readOnly={closed} onChanged={(look) => { lookEdits.current += 1; setData((d) => (d ? { ...d, look } : d)); }} />
          <StageImagesPanel eventId={id} closed={closed} />
          <FontCheckCard eventId={id} theme={data.look.theme} font={data.look.font} />
        </>}</div>

        <div hidden={view !== 'live'}>
          {/* 要主辦決定的放最上面，看哪一塊都看得到；顧場除外：救援時先看到哪一台有問題 */}
          {(has('live') || has('rehearsal') || has('watch') || has('results')) && <div hidden={livePart === 'watch'}><ReconcilePanel key={`reconcile-${imported}-${purges}`} eventId={id} closed={event.status === 'readonly'} /></div>}
          <div className="seg" role="group" aria-label="現場">
            {LIVE_PARTS.filter(([k]) => k !== 'rehearsal' || canRehearse).map(([k, t]) => (
              <button key={k} data-testid={`seg-${k}`} aria-pressed={livePart === k} onClick={() => go('live', null, k)}>{t}</button>
            ))}
          </div>
          <div hidden={livePart !== 'live'}>{has('live') && <>
            {event.status === 'draft' && (
              <section className="card stack" data-testid="open-panel">
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <h2 style={{ margin: 0 }}>還沒正式開始</h2>
                  <button className="primary" onClick={() => setPanel(panel === 'open' ? 'none' : 'open')}>開放報到</button>
                </div>
                {usage.total === 0 && <p className="muted" style={{ margin: 0 }} data-testid="open-empty">名單還是空的，放進名單後才能開始。</p>}
                {panel === 'open' && (
                  <div className="warn stack">
                    <span>開放報到就是正式開始：報到站與自助報到會開始受理，<strong>不能再關回準備中</strong>。之後仍然可以匯入或新增名單。</span>
                    <div className="row">
                      <button className="primary" disabled={busy} onClick={() => void act(async () => { await api(`/events/${id}/open-checkin`, { method: 'POST' }); return '已開放報到。'; })}>確定開放報到</button>
                      <button disabled={busy} onClick={() => setPanel('none')}>先不要</button>
                    </div>
                  </div>
                )}
              </section>
            )}
            <CheckinPanel key={`checkin-${purges}`} eventId={id} status={event.status} eventName={event.name} total={usage.total} closed={closed} look={data.look}
              onLookChanged={(look) => { lookEdits.current += 1; setData((d) => (d ? { ...d, look } : d)); }} onStatusChanged={reload} />
            <SeatMapCard key={`seats-${purges}`} eventId={id} total={usage.total} turn={loads} image={data.look.seatmap} closed={closed} />
          </>}</div>
          <div hidden={livePart !== 'rehearsal'}>
            {has('rehearsal') && canRehearse && (
              <section className="card stack" data-testid="rehearsal-panel">
                <h2 style={{ margin: 0 }}>彩排 <Help label="彩排說明">彩排在另外複製出來的分身上進行：用真的名單、獎項、題庫，怎麼試都不會動到正式紀錄。舞台會標示「彩排」，結束時一鍵清除。</Help></h2>
                {data.rehearsal ? (
                  <>
                    <p style={{ margin: 0 }} data-testid="rehearsal-on">彩排進行中，不會動到正式紀錄。</p>
                    <div className="row">
                      <a className="btn primary" href={`/live/console/${data.rehearsal}`} target="_blank" rel="noopener">開啟彩排控台</a>
                      <button onClick={() => { if (okToLeave()) onOpen(data.rehearsal!); }}>彩排的報到與名單</button>
                      {panel !== 'rehearse-end' && <button onClick={() => setPanel('rehearse-end')}>結束彩排並清除…</button>}
                    </div>
                    {panel === 'rehearse-end' && endConfirm}
                  </>
                ) : (
                  <>
                    <p style={{ margin: 0 }}>用真的名單、獎項、題庫走一次，結果不進正式紀錄。</p>
                    {!event.demo && <label className="check">
                      <input type="checkbox" checked={allHere} onChange={(e) => setAllHere(e.target.checked)} />
                      <span>名單上的人都先算已報到，直接試抽</span>
                    </label>}
                    <div className="row">
                      <button className="primary" disabled={busy} onClick={() => void act(async () => {
                        await (event.demo ? api(`/events/${id}/demo/restart`, { method: 'POST', body: '{}' }) : api(`/events/${id}/rehearsal`, { method: 'POST', body: JSON.stringify({ allHere }) }));
                        return '彩排開始了：請按「開啟彩排控台」。';
                      })}>開始彩排</button>
                    </div>
                  </>
                )}
              </section>
            )}
          </div>
          <div hidden={livePart !== 'watch'}>{has('watch') && <WatchPanel eventId={id} active={view === 'live' && livePart === 'watch'} />}</div>
          <div hidden={livePart !== 'results'}>{has('results') && <>
            <ReportPanel eventId={id} />
            <WinnersPanel key={`winners-${purges}`} eventId={id} />
            <ControlImport eventId={id} closed={event.status === 'readonly'} onDone={() => setImported((n) => n + 1)} />
          </>}</div>
        </div>

        <div hidden={view !== 'settings'}>{has('settings') && <>
          {!rehearsing && (
            <section className="card stack" data-testid="event-settings">
              <h2 style={{ margin: 0 }}>活動設定</h2>
              <p className="muted" style={{ margin: 0 }}>{event.event_date.slice(0, 10)}{event.starts_at ? ` ${taipeiTime(event.starts_at)} 開始` : ''}・活動代碼 {event.code}</p>
              <div className="row">
                {!closed && <button onClick={() => { if (okToLeave('修改活動')) setForm(form === 'edit' ? 'none' : 'edit'); }}>修改活動</button>}
                <button onClick={() => { if (okToLeave('修改活動')) setForm(form === 'copy' ? 'none' : 'copy'); }}>複製活動</button>
              </div>
              {form === 'edit' && (
                <EventForm
                  title="修改活動" submit="儲存" busy={busy} withTime
                  initial={{ name: event.name, date: event.event_date.slice(0, 10), time: taipeiTime(event.starts_at) }}
                  hint={usage.trial ? undefined : event.can_reschedule
                    ? '已開通：活動日前、開放報到前，可以免費往後改期一次（最多一年），使用期限會一起延長。'
                    : '已開通：不能再改期了。日期還可以在使用期限內調整，但使用期限不會延長。'}
                  askBefore={(v) => (!usage.trial && event.can_reschedule && event.paid_date && v.date > event.paid_date
                    ? `改期只有一次。改到 ${v.date} 之後，可以使用到 ${lastMinute(new Date(usableUntil(v.date)).toISOString())}（台北時間），之後不能再改期。`
                    : null)}
                  onCancel={() => setForm('none')}
                  onSubmit={(v, confirmed) => act(async () => {
                    const r = await api<{ extended?: boolean; opens?: 'moved' | 'cancelled' | null }>(`/events/${id}`, { method: 'PATCH', body: JSON.stringify({ name: v.name, date: v.date, startsAt: v.time ? `${v.date}T${v.time}:00+08:00` : null, confirmReschedule: confirmed }) });
                    setForm('none');
                    return `${r.extended ? '已改期，使用期限也一起延長了。' : '已儲存。'}${r.opens === 'moved' ? '自動開放報到的時間也跟著改了，請到報到設定確認。' : r.opens === 'cancelled' ? '改期後的自動開放時間已經過了，所以取消了；要自動開放請到報到設定重新設定。' : ''}`;
                  })}
                />
              )}
              {form === 'copy' && (
                <EventForm
                  title="複製成新的活動" submit="複製" busy={busy}
                  hint="會帶走設定、獎項、題庫、主視覺與全螢幕圖片，不含名單與紀錄。新活動從試用開始。"
                  initial={{ name: `${event.name}（複製）`.slice(0, 100), date: event.event_date.slice(0, 10), time: '' }}
                  onCancel={() => setForm('none')}
                  onSubmit={(v) => run(async () => {
                    // 複製好會直接打開新的活動
                    if (!okToLeave()) return;
                    const r = await api<{ event: { id: string } }>(`/events/${id}/copy`, { method: 'POST', body: JSON.stringify({ name: v.name, date: v.date }) });
                    if (alive.current) onOpen(r.event.id);
                  })}
                />
              )}
            </section>
          )}
          {!rehearsing && <OrderPanel eventId={id} trial={event.trial} refreshKey={`${event.event_date}|${event.status}|${usage.roster}`} onActivated={reload} />}
          {!rehearsing && <DataPanel eventId={id} eventName={event.name} refreshKey={`${event.status}|${event.event_date}|${event.trial}|${usage.total}`}
            onDeleted={onBack} onPurged={() => { setPurges((n) => n + 1); reload(); }} />}
        </>}</div>
      </div>
    </div>
  );
}

interface EventValues { name: string; date: string; time: string }
function EventForm({ title, submit, hint, askBefore, initial, withTime, busy, onSubmit, onCancel }: {
  title: string; submit: string; hint?: string | undefined;
  /** 送出前要不要先問一次（回傳要說的話）；null 就直接送出 */
  askBefore?: (v: EventValues) => string | null;
  initial: EventValues; withTime?: boolean; busy: boolean;
  onSubmit: (v: EventValues, confirmed: boolean) => void | Promise<void>; onCancel: () => void;
}) {
  const [v, setV] = useState(initial);
  const [ask, setAsk] = useState<string | null>(null);
  // 「複製」按下去就會打開新的活動，不用守
  useUnsaved(title, !!withTime && JSON.stringify(v) !== JSON.stringify(initial));
  // 問過之後又改了內容：要重新問一次
  const edit = (next: EventValues) => { setAsk(null); setV(next); };
  return (
    <form className="stack" aria-label={title} onSubmit={(e: FormEvent) => {
      e.preventDefault();
      const say = askBefore?.(v) ?? null;
      // 要先問的：送出表單（含按 Enter）只會打開確認，按「確定改期」才送
      if (say) { setAsk(say); return; }
      void onSubmit(v, false);
    }}>
      <strong>{title}</strong>
      {hint && <span className="muted">{hint}</span>}
      <label>{title}的名稱<input required maxLength={100} value={v.name} onChange={(e) => edit({ ...v, name: e.target.value })} /></label>
      <label>{title}的日期<input type="date" required min={withTime ? undefined : taipeiToday()} value={v.date} onChange={(e) => edit({ ...v, date: e.target.value })} /></label>
      {withTime && <label>開始時間（台北時間，選填）<input type="time" value={v.time} onChange={(e) => edit({ ...v, time: e.target.value })} /></label>}
      {ask !== null ? (
        <div className="warn stack" role="alertdialog" aria-label="確認改期">
          <span>{ask}</span>
          <div className="row">
            <button type="button" className="primary" disabled={busy} onClick={() => { setAsk(null); void onSubmit(v, true); }}>確定改期</button>
            <button type="button" disabled={busy} autoFocus onClick={() => setAsk(null)}>先不要</button>
          </div>
        </div>
      ) : (
        <div className="row">
          <button className="primary" disabled={busy}>{submit}</button>
          <button type="button" disabled={busy} onClick={onCancel}>取消</button>
        </div>
      )}
    </form>
  );
}

function RemoveAttendee({ eventId, who, onCancel, onRemoved }: { eventId: string; who: Attendee; onCancel: () => void; onRemoved: () => void }) {
  const { error, busy, run } = useAsync();
  return (
    <tr data-testid="remove-attendee">
      <td colSpan={8} className="link">
        <div className="warn stack" role="alertdialog" aria-label={`確認刪除 ${who.name}`}>
          <span>把 {who.name} 從名單刪除？刪除後不能復原，他的個人 QR 也會失效。</span>
          <div className="row">
            <button type="button" className="danger" disabled={busy} onClick={() => void run(async () => { await api(`/events/${eventId}/attendees/${who.id}`, { method: 'DELETE', body: JSON.stringify({ name: who.name, employeeNo: who.employeeNo }) }); onRemoved(); })}>確定刪除</button>
            <button type="button" autoFocus disabled={busy} onClick={onCancel}>先不要</button>
          </div>
          {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
        </div>
      </td>
    </tr>
  );
}

function AddAttendee({ eventId, onAdded }: { eventId: string; onAdded: () => void }) {
  const empty = { name: '', employeeNo: '', department: '', table: '', category: 'employee' as Category, verifyCode: '', seatNo: '', nickname: '', onStage: true };
  const [v, setV] = useState(empty);
  const { error, busy, run } = useAsync();
  useUnsaved('新增一位參加者', JSON.stringify(v) !== JSON.stringify(empty));
  function add(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      await api(`/events/${eventId}/attendees`, { method: 'POST', body: JSON.stringify(v) });
      setV(empty);
      onAdded();
    });
  }
  return (
    <form className="card stack" onSubmit={add}>
      <h2 style={{ margin: 0 }}>新增一位參加者</h2>
      <div className="fields">
        <label>姓名<input required maxLength={100} value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} /></label>
        <label>員工編號（選填）<input maxLength={40} value={v.employeeNo} onChange={(e) => setV({ ...v, employeeNo: e.target.value })} /></label>
        <label>部門（選填）<input maxLength={60} value={v.department} onChange={(e) => setV({ ...v, department: e.target.value })} /></label>
        <label>桌次（選填）<input maxLength={20} value={v.table} onChange={(e) => setV({ ...v, table: e.target.value })} /></label>
        <label>座位號（選填）<input maxLength={10} value={v.seatNo} onChange={(e) => setV({ ...v, seatNo: e.target.value })} /></label>
        <label>暱稱（選填，大螢幕歡迎用）<input maxLength={20} value={v.nickname} onChange={(e) => setV({ ...v, nickname: e.target.value })} /></label>
        <label>身分類別
          <select value={v.category} onChange={(e) => setV({ ...v, category: e.target.value as Category })}>
            {(Object.keys(CATEGORY_LABELS) as Category[]).map((c) => <option key={c} value={c}>{CATEGORY_LABELS[c]}</option>)}
          </select>
        </label>
        <label>驗證碼（選填，自助報到用）<input maxLength={20} autoComplete="off" value={v.verifyCode} onChange={(e) => setV({ ...v, verifyCode: e.target.value })} /></label>
        <label className="check"><input type="checkbox" checked={v.onStage} onChange={(e) => setV({ ...v, onStage: e.target.checked })} />可以上大螢幕歡迎</label>
      </div>
      <div className="row"><button className="primary" disabled={busy}>新增</button></div>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}
