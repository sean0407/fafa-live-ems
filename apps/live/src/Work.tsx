import { useEffect, useState, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import type { Scene } from '@fafa/protocol';

/** 控台的操作面板。換面板只換操作區，大螢幕不會跟著變。 */
export type WorkTab = 'flow' | 'draw' | 'quiz' | 'party' | 'intro' | 'music' | 'checkin' | 'claim' | 'gear' | 'prep-roster' | 'prep-seats' | 'prep-checkin' | 'prep-look';
/** 大螢幕放這個場景時，操作區用得到的面板 */
export const TAB_OF: Partial<Record<Scene, WorkTab>> = { draw: 'draw', winners: 'draw', quiz: 'quiz', party: 'party', photos: 'party', intro: 'intro', welcome: 'checkin' };
/**
 * 剛打開控台時操作區先開哪個面板。還沒聽過房間說話（heard 是 false）時只能照這台上次記的場景，
 * 別台可能已經換過了，所以先不算定下來（settled），聽到房間的再對一次。
 */
export const firstTab = (scene: Scene, heard: boolean): { tab: WorkTab | null; settled: boolean } => ({ tab: TAB_OF[scene] ?? null, settled: heard });
const TABS: [WorkTab, string][] = [['flow', '流程'], ['checkin', '報到'], ['intro', '出場'], ['draw', '抽獎'], ['quiz', '問答'], ['party', '遊戲（測試）'], ['music', '音樂'], ['claim', '領獎']];

const WIDE = '(min-width: 1200px)';
/** 夠寬時今晚流程固定在設定旁邊（live.css 的同一個寬度） */
export function useWide(): boolean {
  const [wide, set] = useState(() => matchMedia(WIDE).matches);
  useEffect(() => { const m = matchMedia(WIDE), l = () => set(m.matches); m.addEventListener('change', l); l(); return () => m.removeEventListener('change', l); }, []);
  return wide;
}

/**
 * 控台的三塊：右邊是播出區（air）；左邊上面是預覽（cue）、下面是各環節的設定。夠寬時最左邊多一整欄今晚流程（flow）。
 * 沒選到的面板只是藏起來，不會拿掉：自動揭曉的倒數、填到一半的表單都留著。
 */
export function WorkFrame({ pane, onPane, lastWork, wide, tab, claims, party, onTab, air, cue, flow, root, children, bar, edit }: { /** 手機一次只看一塊（AC-ONE-17、D15）：大螢幕，或照分頁看流程、操作 */ pane: 'air' | 'work'; onPane: (p: 'air' | 'work') => void; /** 從流程回到操作時看哪個分頁 */ lastWork: WorkTab; /** 分頁上面那一列：切換修改與控場 */ bar?: ReactNode; /** setup：設定階段，預覽與大螢幕收起來 */ edit?: 'setup' | undefined; wide: boolean; tab: WorkTab; /** 離線進行時才有領獎核銷 */ claims: boolean; /** 主辦打開了團康遊戲 */ party: boolean; onTab: (tab: WorkTab) => void; air: ReactNode; cue: ReactNode; /** 今晚流程：桌機寬度一直放在設定旁邊，窄的時候是一個分頁 */ flow: ReactNode; root: Ref<HTMLDivElement>; children: ReactNode }) {
  const tabs = TABS.filter(([k]) => (k !== 'claim' || claims) && (k !== 'party' || party) && (k !== 'flow' || !wide));
  // 設備開著時五個環節都沒選到：鍵盤從第一個開始
  const at = Math.max(0, tabs.findIndex(([k]) => k === tab));
  const move = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const to = (i + step + tabs.length) % tabs.length;
    onTab(tabs[to]![0]);
    (e.currentTarget.parentElement?.children[to] as HTMLElement | undefined)?.focus();
  };
  const at3 = pane === 'air' && !edit ? 'air' : tab === 'flow' ? 'flow' : 'work';
  const panes: ['flow' | 'work' | 'air', string, () => void][] = [
    ['flow', edit ? '準備與流程' : '流程', () => onTab('flow')],
    ['work', edit ? '內容' : '操作', () => (tab === 'flow' ? onTab(lastWork) : onPane('work'))],
    ...(edit ? [] : [['air', '大螢幕', () => onPane('air')] as ['air', string, () => void]]),
  ];
  return (
    <div className="work" data-tab={tab} data-edit={edit} data-pane={at3} ref={root}>
      {air}
      {cue}
      {flow}
      <div className="setup">
        {bar}
        <div className="work-tabs" role="tablist" aria-label="環節">
          {tabs.map(([k, label], i) => (
            <button key={k} type="button" role="tab" aria-selected={tab === k} tabIndex={i === at ? 0 : -1} data-testid={`work-${k}`}
              onClick={() => onTab(k)} onKeyDown={(e) => move(e, i)}>{label}</button>
          ))}
        </div>
        {children}
      </div>
      <nav className="pane-bar" aria-label="看哪一塊">
        {panes.map(([k, name, go]) => <button key={k} type="button" aria-current={at3 === k ? 'true' : undefined} data-testid={`pane-${k}`} onClick={() => { go(); window.scrollTo(0, 0); }}>{name}</button>)}
      </nav>
    </div>
  );
}

/** 一個面板：沒選到時藏起來。 */
export function WorkPanel({ show, label, testid, phase, children }: { show: boolean; label: string; testid?: string; phase?: string; children: ReactNode }) {
  return <section className="panel" role="tabpanel" aria-label={label} hidden={!show} data-testid={testid} data-phase={phase}>{children}</section>;
}
