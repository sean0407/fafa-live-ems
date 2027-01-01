import { useEffect, useRef, useState, type ComponentType } from 'react';
import { INTRO_LIMIT } from '@fafa/core';
import type { IntroLast, StageIntro } from '@fafa/protocol';
import type { IntroDraft, IntroForm } from '@fafa/ui/intro-form';
import { INTRO_LABELS } from '@fafa/ui/stage-intro';
import { ClipCard } from './Clips';
import type { MediaShelf } from './local-media';
import { hostPost } from './token';
import { CueSlot, DeskTag, useDesk, useWant } from './Desk';
import { useSort } from './Sort';
import { WorkPanel } from './Work';

/** 上一位放過的是誰、排在第幾（那一頁後來被刪掉時，從那個位置接下去）、什麼時候放的 */
export interface IntroSeen { id: string; n: number; at: number }
/** 超過這麼久就當作上一次彩排放的，從第一位開始 */
const SEEN_MS = 12 * 3_600_000;

/** 這台記的和房間記的，用比較新的那一個；太久以前的不算。 */
export function latestSeen(list: StageIntro[], mine: IntroSeen | null, room: IntroLast | null, now = Date.now()): IntroSeen | null {
  const at = room ? list.findIndex((i) => i.id === room.id) : -1;
  // 房間記的那一頁已經不在清單上：不知道排第幾，還是用這台記的
  const best = room && at >= 0 && room.at > (mine?.at ?? 0) ? { id: room.id, n: at, at: room.at } : mine;
  return best && now - best.at < SEEN_MS ? best : null;
}

/** 「下一位」是誰：接在上一位放過的後面。中間換去抽獎、問答也記得；都放過了是 null。 */
export function nextIntro(list: StageIntro[], seen: IntroSeen | null): StageIntro | null {
  if (!seen) return list[0] ?? null;
  const at = list.findIndex((i) => i.id === seen.id);
  return list[at < 0 ? seen.n : at + 1] ?? null;
}

const read = (key: string): IntroSeen | null => {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? 'null') as IntroSeen | null;
    return v && typeof v.id === 'string' && Number.isSafeInteger(v.n) && v.n >= 0 && typeof v.at === 'number' ? v : null;
  } catch { return null; }
};
/** 記得放到哪一位；重新整理控台也接得下去。別台控台放的也算。 */
export function useIntroSeen(eventId: string, list: StageIntro[], on: string | null, room: IntroLast | null): IntroSeen | null {
  const key = `fafa-intro-${eventId}`;
  const [seen, setSeen] = useState<IntroSeen | null>(() => read(key));
  const n = list.findIndex((i) => i.id === on);
  useEffect(() => {
    if (!on || n < 0) return;
    const now: IntroSeen = { id: on, n, at: Date.now() };
    setSeen(now);
    try { localStorage.setItem(key, JSON.stringify(now)); } catch { /* 存不了：這一頁開著時還是記得 */ }
  }, [key, on, n]);
  return latestSeen(list, seen, room);
}

/**
 * 控台的「出場」分頁（AC-ENT-01、03）：預覽的是下一位；清單照後台排的順序，點一位就換成預覽那一位。
 * 臨時多一位、名字要改：這裡就能新增、修改（AC-ENT-02）；沒拿到主控的控台也可以，但放不放上大螢幕由主控決定。
 */
export function IntroPanel({ show, list, on, seen, disabled, pick, clips, eventId, online, changed, saveOrder }: { show: boolean; eventId: string; /** 連著房間才能新增、修改 */ online: boolean; /** 存好了：重新讀清單 */ changed: () => void; /** 換順序；null 是現在不能換 */ saveOrder: ((ids: string[], was: string[]) => Promise<void>) | null; list: StageIntro[]; /** 大螢幕上的那一頁 */ on: string | null; seen: IntroSeen | null; disabled: boolean; pick: (id: string) => void; /** 存在這台電腦的出場影片 */ clips: MediaShelf }) {
  const next = nextIntro(list, seen);
  /** 清單上點了要預覽的那一位；沒點就是下一位。播出去之後回到「下一位」 */
  const [chosen, setChosen] = useState<string | null>(null);
  const desk = useDesk();
  useWant('intro', setChosen);
  // 大螢幕真的換到那一位才回到「下一位」：沒送成功時，再按一次還是同一位
  useEffect(() => { setChosen((c) => (c === on ? null : c)); }, [on]);
  /** 點的那一位被刪掉了：請操作的人重新選，不默默換人 */
  const chosenLost = chosen !== null && !list.some((i) => i.id === chosen);
  const cued = chosenLost ? null : list.find((i) => i.id === chosen) ?? next;
  const [open, setOpen] = useState<{ n: number; start: IntroDraft; Form: ComponentType<Parameters<typeof IntroForm>[0]> } | null>(null);
  const [trouble, setTrouble] = useState('');
  const [loading, setLoading] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const sort = useSort(list.map((i) => i.id), async (ids, was) => { await saveOrder?.(ids, was); });
  /** 表單關掉後，鍵盤的位置還給原本按的那一顆 */
  const from = useRef<string | null>(null);
  useEffect(() => {
    if (open || from.current === null) return;
    box.current?.querySelector<HTMLElement>(from.current ? `[data-edit="${from.current}"]` : '[data-testid="intro-add"]')?.focus({ preventScroll: true });
    from.current = null;
  }, [open]);
  // 表單用到才下載：多數場次在後台就填好了
  const begin = async (i: StageIntro | null) => {
    setTrouble(''); setLoading(true);
    try {
      const m = await import('@fafa/ui/intro-form');
      from.current = i?.id ?? '';
      setOpen({ n: Date.now(), start: i ? m.introDraft(i) : m.NEW_INTRO, Form: m.IntroForm });
    } catch { setTrouble('表單沒有載入成功。請重新整理這一頁再試一次。'); } finally { setLoading(false); }
  };
  const save = async (id: string | null, body: FormData) => {
    await hostPost(`/events/${eventId}/intros${id ? `/${id}` : ''}`, body, id ? 'PUT' : 'POST');
    setOpen(null);
    changed();
  };
  return (
    <WorkPanel show={show} label="出場" testid="intro-panel">
      <CueSlot id={cued?.id ?? null} tab="intro" testid="intro-panel" button="intro-next" name={cued?.name ?? null} note={cued && ([INTRO_LABELS[cued.kind], cued.title].filter(Boolean).join('・'))} view={cued ? { scene: 'intro', intro: cued } : null}
        why={chosenLost && list.length ? '選的那一位已經刪掉，請重新選' : !cued ? (list.length ? '都出場過了' : '還沒有出場頁') : cued.id === on ? '已經在大螢幕上' : null} disabled={disabled} onPut={() => { if (cued) { setChosen(cued.id); pick(cued.id); } }} />
      <div className="side stack" ref={box}>
        <h2 style={{ margin: 0 }}>出場</h2>
        {open && open.start.id !== null && open.start.id === on && <p className="warn" role="status" style={{ margin: 0 }} data-testid="intro-on-air">這一位正在大螢幕上：存檔後大螢幕不會自己換，要按「更新大螢幕」。</p>}
        {open && <open.Form key={open.n} start={open.start} latest={list.find((i) => i.id === open.start.id)} save={save} cancel={() => setOpen(null)} />}
        {!open && (
          <div className="row">
            {online && list.length < INTRO_LIMIT && <button data-testid="intro-add" disabled={loading} onClick={() => void begin(null)}>新增出場</button>}
            {saveOrder && sort.toggle('intro-sort')}
            {!online ? <span className="muted">連上網路後才能新增或修改。</span> : list.length >= INTRO_LIMIT && <span className="muted">已經 {INTRO_LIMIT} 頁了。要加請先到後台刪除一頁。</span>}
          </div>
        )}
        {sort.problem}
        {trouble && <p className="error" role="alert" style={{ margin: 0 }}>{trouble}</p>}
        <ol className="con-intros" data-testid="con-intros" data-reorder="">
          {list.map((i) => (
            <li key={i.id} {...sort.item(i.id)}>
              {sort.grip(i.id)}
              <button className="scene-intro" data-testid="scene-intro" aria-pressed={i.id === cued?.id} data-on={i.id === on || undefined} disabled={disabled} onClick={() => { desk.open('intro'); setChosen(i.id); }}>
                <span className="scene-intro-n">{sort.order.indexOf(i.id) + 1}</span>
                <span className="scene-intro-name">{i.name}</span>
                <DeskTag air={i.id === on} cue={i.id === cued?.id} />
                <small>{[INTRO_LABELS[i.kind], clips.items?.some((c) => c.id === i.id) ? '有影片' : '', i.title].filter(Boolean).join('・')}</small>
              </button>
              {sort.arrows(i.id, i.name)}
              {!open && !sort.on && online && <button className="intro-edit" data-edit={i.id} disabled={loading} onClick={() => void begin(i)} aria-label={`修改 ${i.name}`}>修改</button>}
            </li>
          ))}
        </ol>
        {list.length > 0 && (
          <details className="clip-more" data-testid="clip-more">
            <summary>出場影片（{list.filter((i) => clips.items?.some((c) => c.id === i.id)).length}／{list.length}）</summary>
            <ClipCard intros={list} shelf={clips} where="console" />
          </details>
        )}
      </div>
    </WorkPanel>
  );
}
