import { useEffect, useState } from 'react';
import type { StageIntro } from '@fafa/protocol';
import { INTRO_LABELS } from '@fafa/ui/stage-intro';
import { WorkPanel } from './Work';

/** 上一位放過的是誰、排在第幾（那一頁後來被刪掉時，從那個位置接下去） */
export interface IntroSeen { id: string; n: number }

/** 「下一位」是誰：接在上一位放過的後面。中間換去抽獎、問答也記得；都放過了是 null。 */
export function nextIntro(list: StageIntro[], seen: IntroSeen | null): StageIntro | null {
  if (!seen) return list[0] ?? null;
  const at = list.findIndex((i) => i.id === seen.id);
  return list[at < 0 ? seen.n : at + 1] ?? null;
}

const read = (key: string): IntroSeen | null => {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? 'null') as IntroSeen | null;
    return v && typeof v.id === 'string' && Number.isSafeInteger(v.n) && v.n >= 0 ? v : null;
  } catch { return null; }
};
/** 記得放到哪一位；重新整理控台也接得下去。別台控台放的也算。 */
export function useIntroSeen(eventId: string, list: StageIntro[], on: string | null): IntroSeen | null {
  const key = `fafa-intro-${eventId}`;
  const [seen, setSeen] = useState<IntroSeen | null>(() => read(key));
  const n = list.findIndex((i) => i.id === on);
  useEffect(() => {
    if (!on || n < 0) return;
    setSeen({ id: on, n });
    try { localStorage.setItem(key, JSON.stringify({ id: on, n })); } catch { /* 存不了：這一頁開著時還是記得 */ }
  }, [key, on, n]);
  return seen;
}

/** 控台的「出場」分頁（AC-ENT-01、03）：大按鈕是下一位，右邊照後台排的順序，也可以直接點要放的那一位。 */
export function IntroPanel({ show, list, on, seen, disabled, pick }: { show: boolean; list: StageIntro[]; /** 大螢幕上的那一頁 */ on: string | null; seen: IntroSeen | null; disabled: boolean; pick: (id: string) => void }) {
  const next = nextIntro(list, seen);
  return (
    <WorkPanel show={show} label="出場" testid="intro-panel">
      <div className="next">
        {next
          ? <button className="primary next-btn next-named" data-testid="intro-next" disabled={disabled} onClick={() => pick(next.id)}><span className="next-what">{seen ? '下一位' : '第一位'}</span><span className="next-name">{next.name}</span></button>
          : <button className="primary next-btn" data-testid="intro-next" disabled>{list.length ? '都出場過了' : '還沒有出場頁'}</button>}
      </div>
      <div className="side stack">
        <h2 style={{ margin: 0 }}>出場</h2>
        {list.length === 0 && <p className="muted" style={{ margin: 0 }}>在後台「節目」的「出場」新增，這裡馬上看得到。</p>}
        <ol className="con-intros" data-testid="con-intros">
          {list.map((i, n) => (
            <li key={i.id}>
              <button className="scene-intro" data-testid="scene-intro" aria-pressed={i.id === on} disabled={disabled} onClick={() => pick(i.id)}>
                <span className="scene-intro-n">{n + 1}</span>
                <span className="scene-intro-name">{i.name}</span>
                <small>{[INTRO_LABELS[i.kind], i.title].filter(Boolean).join('・')}</small>
              </button>
            </li>
          ))}
        </ol>
      </div>
    </WorkPanel>
  );
}
