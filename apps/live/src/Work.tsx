import type { KeyboardEvent, ReactNode } from 'react';
import type { Scene } from '@fafa/protocol';

/** 控台右邊的面板。換面板只換操作區，大螢幕不會跟著變。 */
export type WorkTab = 'draw' | 'quiz' | 'intro' | 'music' | 'checkin' | 'claim' | 'gear';
/** 大螢幕放這個場景時，操作區用得到的面板 */
export const TAB_OF: Partial<Record<Scene, WorkTab>> = { draw: 'draw', winners: 'draw', quiz: 'quiz', intro: 'intro', welcome: 'checkin' };
/**
 * 剛打開控台時操作區先開哪個面板。還沒聽過房間說話（heard 是 false）時只能照這台上次記的場景，
 * 別台可能已經換過了，所以先不算定下來（settled），聽到房間的再對一次。
 */
export const firstTab = (scene: Scene, heard: boolean): { tab: WorkTab | null; settled: boolean } => ({ tab: TAB_OF[scene] ?? null, settled: heard });
const TABS: [WorkTab, string][] = [['draw', '抽獎'], ['quiz', '問答'], ['intro', '出場'], ['music', '音樂'], ['checkin', '報到'], ['claim', '領獎'], ['gear', '設備']];

/**
 * 控台的操作區：左上是舞台縮圖、縮圖下面是目前面板的主要動作（.next）、右邊是分頁與清單（.side）。
 * 沒選到的面板只是藏起來，不會拿掉：自動揭曉的倒數、填到一半的表單都留著。
 */
export function WorkFrame({ tab, claims, onTab, stage, children }: { tab: WorkTab; /** 離線進行時才有領獎核銷 */ claims: boolean; onTab: (tab: WorkTab) => void; stage: ReactNode; children: ReactNode }) {
  const tabs = TABS.filter(([k]) => k !== 'claim' || claims);
  const move = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const to = (i + step + tabs.length) % tabs.length;
    onTab(tabs[to]![0]);
    (e.currentTarget.parentElement?.children[to] as HTMLElement | undefined)?.focus();
  };
  return (
    <div className="work" data-tab={tab}>
      <div className="work-tabs" role="tablist" aria-label="操作面板">
        {tabs.map(([k, label], i) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} tabIndex={tab === k ? 0 : -1} data-testid={`work-${k}`}
            onClick={() => onTab(k)} onKeyDown={(e) => move(e, i)}>{label}</button>
        ))}
      </div>
      {stage}
      {children}
    </div>
  );
}

/** 一個面板：沒選到時藏起來。 */
export function WorkPanel({ show, label, testid, phase, children }: { show: boolean; label: string; testid?: string; phase?: string; children: ReactNode }) {
  return <section className="panel" role="tabpanel" aria-label={label} hidden={!show} data-testid={testid} data-phase={phase}>{children}</section>;
}
