import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { DEFAULT_THEME, eventSteps, readiness, startMissed, type EventStep, type StepKey, type Look, type ReadyFacts, type ReadyItem, type ReadyKey } from '@fafa/core';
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

const EVERY_MS = 30_000;
const SEATS: Record<ReadyItem['key'], { name: string; act: string; done: (f: ReadyFacts) => string }> = {
  roster: { name: '名單', act: '放進名單', done: (f) => `${f.roster} 人` },
  prizes: { name: '獎項', act: '加獎項', done: (f) => `${f.prizes} 個` },
  quiz: { name: '問答', act: '出題', done: (f) => `${f.questions} 題` },
  look: { name: '外觀', act: '換外觀', done: () => '換好了' },
  checkin: { name: '報到', act: '選方式', done: (f) => (f.stations > 0 ? `${f.stations} 個報到站` : '自助報到') },
};
const SPOKEN = { done: '已經好了', todo: '還沒好', extra: '可有可無' } as const;

/** 主辦有沒有換過外觀：換了主題、主色、logo、背景，關掉立體場景，或自己改過字、字體、位置都算。 */
export const lookChanged = (look: Look): boolean => look.theme !== DEFAULT_THEME || look.flat || look.custom || look.logo !== null || look.bg !== null || look.font !== null
  || [look.bgs, look.texts, look.layout].some((v) => Object.keys(v).length > 0);

const STEP_NAMES: Record<StepKey, string> = { prepare: '準備', rehearse: '彩排', live: '正式開始' };
const STEP_SPOKEN = { done: '做完了', now: '現在', todo: '還沒' } as const;
/** 每一步現在怎麼樣 */
function stepText(key: StepKey, f: ReadyFacts, left: number): string {
  const over = f.status === 'ended' || f.status === 'readonly';
  if (key === 'prepare') return left > 0 ? `還差 ${left} 件` : '準備好了';
  if (key === 'rehearse') return f.rehearsing ? '彩排中' : f.rehearsed ? '彩排過了' : over || f.status !== 'draft' ? '沒有彩排' : '還沒彩排';
  return over ? '已結束' : f.status === 'draft' ? '還沒開始' : '進行中';
}

/** 一場活動的三步：做到哪裡、現在該做哪一步。示範活動用同一套（onPick 沒給就只是說明） */
export function EventSteps({ steps, onPick }: { steps: (EventStep & { text: string; off?: boolean })[]; onPick?: (key: StepKey) => void }) {
  return (
    <ol className="steps" data-testid="event-steps" aria-label="活動的三個步驟">
      {steps.map((s, i) => {
        const inner = <><i aria-hidden="true">{s.state === 'done' ? '✓' : i + 1}</i><span><b>{STEP_NAMES[s.key]}</b><span className="sr-only">（{STEP_SPOKEN[s.state]}）</span><small>{s.text}</small></span></>;
        return (
          <li key={s.key} data-state={s.state} data-testid={`step-${s.key}`} aria-current={s.state === 'now' ? 'step' : undefined}>
            {onPick && !s.off ? <button type="button" onClick={() => onPick(s.key)}>{inner}</button> : <div>{inner}</div>}
          </li>
        );
      })}
    </ol>
  );
}

/** 桌子中央：這場活動現在最重要的一句話。 */
function core(f: ReadyFacts, left: number): { big: string; small?: string } {
  if (f.status === 'ended' || f.status === 'readonly') return { big: '已結束', ...(f.purged ? {} : { small: `${f.checkin.checkedIn} 人到場` }) };
  if (f.status !== 'draft') return { big: `${f.checkin.checkedIn} 人`, small: `已報到，名單共 ${f.checkin.total} 人` };
  if (f.rehearsing) return { big: '彩排中' };
  if (left > 0) return { big: `還差 ${left} 件` };
  return f.rehearsed ? { big: '可以開始' } : { big: '準備好了', small: '先彩排一次，正式那天就不慌' };
}

function ConsoleState({ facts, rehearsing }: { facts: ReadyFacts; rehearsing: boolean }) {
  const open = facts.status !== 'draft' && facts.status !== 'ended' && facts.status !== 'readonly';
  const real = facts.console, practice = rehearsing ? facts.rehearsalConsole : null;
  const text = real === 'on' && practice === 'on' ? '正式和彩排控台都使用中' : practice === 'on' ? '彩排控台使用中' : real === 'on' ? '控台使用中' : real === 'away' && open ? '主控的電腦沒連著' : null;
  return text && <span className="hub-console" data-at={text === '主控的電腦沒連著' ? 'away' : 'on'} data-testid="console-use">{text}</span>;
}

/**
 * 總覽：上面是三個步驟；下面一張圓桌，中央是現在的進度、下一步與「開啟控台」，座位是要準備的五件事。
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
    // 開著不動也會更新：控台有沒有人在用、報到了幾位
    const timer = setInterval(back, EVERY_MS);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', back); };
  }, [load]);

  const stale = facts !== null && facts.status !== status;
  useEffect(() => { if (stale) onStale(); }, [stale, onStale]);

  const items: ReadyItem[] = facts ? readiness(facts, lookChanged(look)) : [];
  const left = items.filter((i) => i.state === 'todo').length;
  // 彩排的分身本身就是第二步：只說還差什麼、能不能開場
  const say = facts && core(clone ? { ...facts, rehearsing: false, rehearsed: true } : facts, left);
  const steps = facts && !clone ? eventSteps(facts, left).map((s) => ({ ...s, text: stepText(s.key, facts, left), off: s.key === 'rehearse' && !facts.rehearsing && (facts.status === 'ended' || facts.status === 'readonly') })) : null;
  const now = steps?.find((s) => s.state === 'now')?.key;
  const first = items.find((i) => i.state === 'todo')?.key;
  const over = facts?.status === 'ended' || facts?.status === 'readonly';
  return (
    <div className="hub-page">
    {!!facts?.reconcile && facts.status !== 'readonly' && (
      <div className="warn row" role="status" data-testid="overview-reconcile"><span>離線紀錄有 {facts.reconcile} 筆要你決定。</span><button onClick={onReconcile}>去對帳</button></div>
    )}
    {facts && startMissed(facts.status, facts.opensAt, facts.roster, Date.now()) && (
      <div className="warn row" role="status" data-testid="overview-missed"><span>設定的開始時間到了，但名單是空的，所以還沒開始。放進名單後會自動開始。</span><button onClick={() => onSeat('roster')}>放進名單</button></div>
    )}
    {over && (
      <div className="card row" data-testid="overview-report"><span>活動成果整理好了，可以列印或存成 PDF。</span><a className="btn" href={`/app/summary/${id}`} target="_blank" rel="noopener">看活動成果</a></div>
    )}
    {steps && <EventSteps steps={steps} onPick={(k) => onSeat(k === 'prepare' ? first ?? 'roster' : k === 'rehearse' ? 'rehearsal' : 'checkin')} />}
    <div className="hub-room"><div className="hub" data-testid="overview" data-left={facts ? left : undefined} data-ready={facts ? 'yes' : 'no'}>
      <div className="hub-core">
        {say ? <strong data-testid="overview-core">{say.big}</strong> : <strong>{error ? '讀不到進度' : '讀取中⋯'}</strong>}
        {/* 開場前圓桌放不下兩行小字：有人在用控台比較要緊 */}
        {say?.small && !(facts?.status === 'draft' && facts.console === 'on') && <span>{say.small}</span>}
        {error && !facts && <button onClick={() => void load()}>再試一次</button>}
        {over && <button onClick={onWinners}>看得獎清冊</button>}
        {/* 有人在用控台時先說：免得兩個人各開一台，不知道哪一台在主控 */}
        {facts && <ConsoleState facts={facts} rehearsing={!!rehearsal && facts.status === 'draft'} />}
        {/* 下一步放第一顆；開啟控台一直都在 */}
        {now === 'prepare' && first && <button data-testid="next-step" onClick={() => onSeat(first)}>下一步：{SEATS[first].act}</button>}
        {now === 'rehearse' && !rehearsal && <button data-testid="next-step" onClick={() => onSeat('rehearsal')}>下一步：去彩排</button>}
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
