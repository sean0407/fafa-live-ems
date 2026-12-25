import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { DEFAULT_THEME, readiness, type Look, type ReadyFacts, type ReadyItem, type ReadyKey } from '@fafa/core';
import { api } from './supabase';

// 活動頁的選單與總覽（改版計畫：後台五格選單、一眼看出還差什麼）。

export type EventTab = 'home' | 'roster' | 'show' | 'look' | 'live';
/** settings：活動設定（修改、複製、付款、資料），從頁首的按鈕進去，不佔選單 */
export type EventView = EventTab | 'settings';
export const EVENT_TABS: Record<EventTab, string> = { home: '總覽', roster: '名單', show: '節目', look: '外觀', live: '現場' };

export function EventRail({ view, onPick }: { view: EventView; onPick: (tab: EventTab) => void }) {
  return (
    <nav className="adm-rail" aria-label="活動選單">
      {(Object.keys(EVENT_TABS) as EventTab[]).map((t) => (
        <button key={t} data-testid={`nav-${t}`} aria-current={view === t ? 'page' : undefined} onClick={() => onPick(t)}>{EVENT_TABS[t]}</button>
      ))}
    </nav>
  );
}

const SEATS: Record<ReadyKey, { name: string; act: string; done: (f: ReadyFacts) => string }> = {
  roster: { name: '名單', act: '放進名單', done: (f) => `${f.roster} 人` },
  prizes: { name: '獎項', act: '加獎項', done: (f) => `${f.prizes} 個` },
  quiz: { name: '問答', act: '出題', done: (f) => `${f.questions} 題` },
  look: { name: '外觀', act: '換外觀', done: () => '換好了' },
  checkin: { name: '報到', act: '選方式', done: (f) => (f.stations > 0 ? `${f.stations} 個報到站` : '自助報到') },
  rehearsal: { name: '彩排', act: '去彩排', done: (f) => (f.rehearsing ? '進行中' : '排過了') },
};
const SPOKEN = { done: '已經好了', todo: '還沒好', extra: '可有可無' } as const;

/** 主辦有沒有換過外觀：換了主題、主色、logo、背景，或關掉立體場景都算。 */
export const lookChanged = (look: Look): boolean => look.theme !== DEFAULT_THEME || look.flat || look.custom || look.logo !== null || look.bg !== null;

/** 桌子中央：這場活動現在最重要的一句話。 */
function core(f: ReadyFacts, left: number): { big: string; small?: string } {
  if (f.status === 'ended' || f.status === 'readonly') return { big: '已結束', ...(f.purged ? {} : { small: `${f.checkin.checkedIn} 人到場` }) };
  if (f.status !== 'draft') return { big: `${f.checkin.checkedIn} 人`, small: `已報到，名單共 ${f.checkin.total} 人` };
  return left > 0 ? { big: `還差 ${left} 件` } : { big: '可以開場' };
}

/**
 * 總覽：一張圓桌，中央是現在的進度與「開啟控台」，座位是要準備的六件事。
 * 紅圈是還沒好的；點座位就到那一塊。每次回到總覽都重讀，數字是現在的。
 */
export function EventOverview({ id, look, clone, rehearsal, onSeat, onWinners, onReconcile, status, onStale }: {
  id: string; look: Look; clone: boolean; /** 正在彩排的分身 */ rehearsal: string | null; onSeat: (key: ReadyKey) => void; onWinners: () => void; onReconcile: () => void;
  /** 活動頁現在顯示的狀態；和伺服器不同（定時開放、別人結束了活動）就請它重讀 */
  status: string; onStale: () => void;
}) {
  const [facts, setFacts] = useState<ReadyFacts | null>(null);
  const [error, setError] = useState('');
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const load = useCallback(async () => {
    try {
      const next = await api<ReadyFacts>(`/events/${id}/ready`);
      if (alive.current) { setFacts(next); setError(''); }
    } catch (e) { if (alive.current) setError((e as Error).message); }
  }, [id]);
  useEffect(() => {
    void load();
    // 去控台或別的分頁做了事再回來：數字要是新的
    const back = () => { if (document.visibilityState === 'visible') void load(); };
    document.addEventListener('visibilitychange', back);
    return () => document.removeEventListener('visibilitychange', back);
  }, [load]);

  const stale = facts !== null && facts.status !== status;
  useEffect(() => { if (stale) onStale(); }, [stale, onStale]);

  const items: ReadyItem[] = facts ? readiness(facts, lookChanged(look), clone) : [];
  const left = items.filter((i) => i.state === 'todo').length;
  const say = facts && core(facts, left);
  const over = facts?.status === 'ended' || facts?.status === 'readonly';
  return (
    <div className="hub-page">
    {!!facts?.reconcile && facts.status !== 'readonly' && (
      <div className="warn row" role="status" data-testid="overview-reconcile"><span>離線紀錄有 {facts.reconcile} 筆要你決定。</span><button onClick={onReconcile}>去對帳</button></div>
    )}
    {over && (
      <div className="card row" data-testid="overview-report"><span>活動成果整理好了，可以列印或存成 PDF。</span><a className="btn" href={`/app/summary/${id}`} target="_blank" rel="noopener">看活動成果</a></div>
    )}
    <div className="hub-room"><div className="hub" data-testid="overview" data-left={facts ? left : undefined} data-ready={facts ? 'yes' : 'no'}>
      <div className="hub-core">
        {say ? <strong data-testid="overview-core">{say.big}</strong> : <strong>{error ? '讀不到進度' : '讀取中⋯'}</strong>}
        {say?.small && <span>{say.small}</span>}
        {error && !facts && <button onClick={() => void load()}>再試一次</button>}
        {over && <button onClick={onWinners}>看得獎清冊</button>}
        {/* 還在準備、正在彩排：最常要開的是彩排控台 */}
        {rehearsal && facts?.status === 'draft' && <a className="hub-open" href={`/live/console/${rehearsal}`} target="_blank" rel="noopener">開啟彩排控台</a>}
        <a className="hub-open" href={`/live/console/${id}`} target="_blank" rel="noopener">{clone ? '開啟彩排控台' : '開啟控台'}</a>
      </div>
      {items.map((item, i) => {
        const seat = SEATS[item.key];
        const angle = (i / items.length) * 2 * Math.PI - Math.PI / 2;
        return (
          <button key={item.key} className="hub-seat" data-state={item.state} data-testid={`seat-${item.key}`} onClick={() => onSeat(item.key)}
            style={{ '--x': Math.cos(angle).toFixed(4), '--y': Math.sin(angle).toFixed(4) } as CSSProperties}>
            <b>{seat.name}</b><span className="sr-only">{SPOKEN[item.state]}：</span><span>{item.state === 'done' ? seat.done(facts!) : seat.act}</span>
          </button>
        );
      })}
    </div></div>
    </div>
  );
}
