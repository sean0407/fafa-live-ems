import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { bare, FLOW_LABELS, FLOW_START, flowAdd, flowGo, flowMatch, flowNext, flowRest, flowRows, type FlowAt, type FlowItem, type FlowRow, type FlowShown, type FlowSource } from '@fafa/core/flow';
import type { Scene, StageImage } from '@fafa/protocol';
import { CueSlot, useDesk, type CueTab, type CueWant } from './Desk';
import { useSort } from './Sort';
import { hostPost } from './token';
import type { OfflinePack } from './offline-store';

/** 這台改過、還沒存到伺服器的流程；was 是改之前看到的那一份 */
interface Edit { items: FlowItem[]; was: FlowItem[] | null }
type Reply = FlowSource & { items: FlowItem[] | null };
const RETRY_MS = 5000;

const read = <T,>(key: string, none: T): T => { try { return (JSON.parse(localStorage.getItem(key) ?? 'null') as T | null) ?? none; } catch { return none; } };
const write = (key: string, v: unknown) => { try { if (v === null) localStorage.removeItem(key); else localStorage.setItem(key, JSON.stringify(v)); } catch { /* 存不了就只留在這一頁 */ } };

function fromPack(p: OfflinePack): Reply {
  return { items: p.flow ?? null, intros: p.intros ?? [], images: p.images ?? [], prizes: p.prizes.filter((x) => x.kind === 'normal' || x.kind === 'bonus'), quizzes: p.quizzes.map((z) => ({ id: z.id, name: z.name, count: z.questions.length })) };
}

/**
 * 節目流程（AC-CON-19）：讀後台排好的順序，記著走到哪裡，並決定預覽要準備哪一項。
 * 走到哪裡記在這台；換了主控的電腦時，從大螢幕現在放的那一項接著走。
 * 預覽一直是還沒播的下一項：流程沒有要改時，主控一路按中間的「投放大螢幕」就走得完。後台沒排過就照常見順序。
 */
export function useFlow({ eventId, online, sure, active, nudge, pack, shown, saved }: {
  eventId: string; online: boolean; /** 知道大螢幕現在放什麼了 */ sure: boolean; /** 這台能操作 */ active: boolean;
  /** 變了就重讀（後台改了節目、現場加碼了） */ nudge: unknown; pack: OfflinePack | null; shown: FlowShown | null; /** 存好了：離線資料要更新 */ saved: () => void;
}) {
  const editKey = `fafa.flow-edit:${eventId}`, atKey = `fafa.flow-at:${eventId}`;
  const [server, setServer] = useState<Reply | null>(null);
  const [edit, setEditState] = useState<Edit | null>(() => read<Edit | null>(editKey, null));
  const [at, setAtState] = useState<FlowAt>(() => ({ ...FLOW_START, ...read<Partial<FlowAt>>(atKey, {}) }));
  const [error, setError] = useState('');
  /** 自己點的那一列；播出之後就照順序走 */
  const [chosen, setChosen] = useState<string | null>(null);
  const [again, setAgain] = useState(0);
  /** 主控自己動了流程幾次（點一列、跳過、重新走、改順序） */
  const acts = useRef(0);
  const setEdit = (v: Edit | null) => { setEditState(v); write(editKey, v); };
  const setAt = (v: FlowAt) => { setAtState(v); write(atKey, v); };
  const onSaved = useRef(saved);
  onSaved.current = saved;
  const latest = useRef(edit);
  latest.current = edit;

  useEffect(() => {
    if (!online) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = () => void hostPost<Reply>(`/events/${eventId}/flow`, undefined, 'GET').then((v) => { if (!stop && Array.isArray(v.prizes)) setServer(v); }, (e: { status?: number }) => {
      // 沒有權限、活動不在了就不再問；其他的過一下再試
      if (!stop && e.status !== 403 && e.status !== 404) timer = setTimeout(load, RETRY_MS);
    });
    load();
    return () => { stop = true; clearTimeout(timer); };
  }, [eventId, online, nudge]);

  // 改過的送出去：沒有網路時留著，連上再送。中間別人也改過就不蓋掉
  const sending = useRef(false);
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!edit || !online || sending.current) return;
    sending.current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void hostPost<Reply>(`/events/${eventId}/flow`, { items: edit.items, was: edit.was }, 'PUT').then((v) => {
      setServer(v);
      setError('');
      sending.current = false;
      // 送的期間又改了：接著送新的那一份
      setEdit(latest.current === edit ? null : latest.current && { items: latest.current.items, was: v.items });
      onSaved.current();
      setRound((n) => n + 1);
    }, (e: Error & { code?: string; status?: number }) => {
      sending.current = false;
      const no = e.status !== undefined && e.status < 500 && e.status !== 408 && e.status !== 429;
      // 過一下再試。這裡不能馬上重算：清掉計時器就會變成一直送
      if (!no) { timer = setTimeout(() => setRound((n) => n + 1), RETRY_MS); return; }
      setEdit(null);
      setError(e.code === 'flow_changed' ? '後台也改過流程，已經換成最新的；剛剛在這台改的沒有存，請看過再改。' : `流程沒有存成：${e.message}`);
      void hostPost<Reply>(`/events/${eventId}/flow`, undefined, 'GET').then(setServer, () => undefined);
    });
    return () => clearTimeout(timer);
  }, [edit, online, round, eventId]);

  const base = online && server ? server : pack ? { ...fromPack(pack), ...(server ? { items: server.items } : {}) } : server;
  const items = edit ? edit.items : base?.items ?? null;
  const rows = useMemo(() => (base ? flowRows(items, base) : []), [base, items]);
  const rest = useMemo(() => (base ? flowRest(rows, base) : []), [base, rows]);
  const ahead = flowNext(rows, at);
  const picked = rows.find((r) => r.id === chosen) ?? null;
  const going = active && sure && rows.length > 0;

  // 大螢幕換了：走到那一列
  const match = sure ? flowMatch(rows, shown, going ? (picked ?? ahead)?.id ?? null : null, at) : null;
  /** 已經在大螢幕上、再播一次也沒有事做的那一列（獎項與問答可以再抽、再玩）：不佔著預覽，預覽留給還沒播的 */
  const idle = (id: string | null) => id !== null && id === match && !rows.some((r) => r.id === id && (r.k === 'prize' || r.k === 'quiz'));
  const next = picked && !idle(picked.id) ? picked : ahead;
  const shownKey = shown ? `${shown.k}:${shown.ref ?? shown.name ?? ''}` : '';
  // 上一次處理的是哪一個畫面：網路閃斷又連上時還是同一個，不能把剛剛點的那一列清掉
  const seen = useRef<{ row: string | null; /** undefined 是這台還沒看過大螢幕 */ aired: string | undefined }>({ row: null, aired: undefined });
  useEffect(() => {
    // 播了預覽準備的東西（不管是不是流程裡的）：預覽換回流程的下一項
    const aired = shown && (shown.k === 'prize' || shown.k === 'quiz' || shown.k === 'intro') ? shownKey : null;
    if (sure && seen.current.aired === undefined) seen.current.aired = aired ?? '';
    else if (sure && aired !== null && seen.current.aired !== aired) { seen.current.aired = aired; setAgain((n) => n + 1); }
    if (match === null) return;
    // 臨時換走又換回同一列：剛剛點的就是它的話，已經在播了
    if (seen.current.row === `${match}|${shownKey}`) { if (idle(match)) setChosen((id) => (id === match ? null : id)); return; }
    seen.current.row = `${match}|${shownKey}`;
    setChosen(null);
    if (at.at !== match || !at.done.includes(match)) setAt(flowGo(rows, at, match));
  }, [match, shownKey, sure]);

  const cue = going && next ? next : null;
  const save = (to: readonly FlowItem[]) => {
    // 拿掉又加回來的：重新等著播，不算播過
    const back = new Set(to.map((x) => x.id).filter((id) => !rows.some((r) => r.id === id)));
    if ([...at.done, ...at.skip].some((id) => back.has(id))) setAt({ at: at.at !== null && back.has(at.at) ? null : at.at, done: at.done.filter((id) => !back.has(id)), skip: at.skip.filter((id) => !back.has(id)) });
    acts.current += 1;
    setError(''); setEdit({ items: bare(to), was: latest.current ? latest.current.was : base?.items ?? null });
  };
  return {
    rows, rest, at, cue, again, acts: acts.current, error, on: match, over: rows.length > 0 && next === null,
    choose: (id: string) => { if (idle(id)) return; acts.current += 1; setChosen(id); setAgain((n) => n + 1); },
    skip: () => { if (next) { acts.current += 1; setChosen(null); setAt({ ...at, skip: [...at.skip.filter((x) => x !== next.id), next.id] }); } },
    // 大螢幕正放著第一項時從頭走：第一項算播了，直接準備第二項
    restart: () => { acts.current += 1; setChosen(null); setAt(rows[0] && idle(rows[0].id) ? flowGo(rows, FLOW_START, rows[0].id) : FLOW_START); setAgain((n) => n + 1); },
    save,
  };
}
export type Flow = ReturnType<typeof useFlow>;

/** 這一列由哪個環節準備；沒有自己環節的（待機、規則、圖片⋯）由流程自己預覽 */
const TAB: Partial<Record<FlowRow['k'], CueTab>> = { prize: 'draw', quiz: 'quiz', intro: 'intro' };
export const flowTab = (r: FlowRow): CueTab => TAB[r.k] ?? 'flow';
export const flowWant = (r: FlowRow, n: number): CueWant => ({ n, tab: flowTab(r), ref: r.ref && flowTab(r) !== 'flow' ? r.ref : r.id });

/** 控台最左邊的「今晚流程」：播過的、播出中的、下一個。點一列就換成準備那一項 */
export function FlowPanel({ head, flow, images, disabled, mine, onEdit, prep }: { /** 流程上面那一塊（準備） */ head?: ReactNode; /** 還在設定：沒有「下一個」、不用跳過 */ prep?: boolean; flow: Flow; images: StageImage[]; disabled: boolean; mine: boolean; /** 有給就是在改內容：點一列打開它來改 */ onEdit?: ((r: FlowRow) => void) | undefined }) {
  const desk = useDesk();
  const [adding, setAdding] = useState(false);
  const { rows, rest, cue, at } = flow;
  const sort = useSort(rows.map((r) => r.id), useCallback(async (ids: string[]) => flow.save(ids.map((id) => rows.find((r) => r.id === id)!)), [flow.save, rows]));
  // 走到下面去了：下一個那一列要看得到（只捲清單自己）
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const box = list.current?.parentElement, row = cue && list.current?.querySelector<HTMLElement>(`[data-id="${cue.id}"]`);
    if (!box || !row || sort.on) return;
    const a = box.getBoundingClientRect(), b = row.getBoundingClientRect();
    if (b.top < a.top || b.bottom > a.bottom) box.scrollBy(0, b.top - a.top - a.height / 3);
  }, [cue?.id, sort.on]);
  const image = cue?.k === 'image' ? images.find((i) => i.id === cue.ref) : undefined;
  const scene = cue && flowTab(cue) === 'flow' ? (cue.k as Scene) : null;
  const airing = !!cue && !!scene && desk.scene === scene && flow.on === cue.id;
  return (
    <section className="flow" aria-label="今晚流程" data-testid="flow-panel">
      {head}
      <CueSlot id={cue && scene ? cue.id : null} tab="flow" testid="flow-cue" button="flow-next" name={cue?.name ?? null} note={cue && FLOW_LABELS[cue.k]}
        view={cue && scene ? { scene, ...(image ? { image: image.ref } : {}) } : null} why={!cue ? (flow.over ? '流程走完了' : '重新連線中⋯') : airing ? '已經在大螢幕上' : cue.k === 'image' && !image ? '圖片還沒讀到' : null}
        disabled={disabled} onPut={() => { if (scene) desk.put(scene, image?.ref ?? null); }} />
      <div className="row flow-head">
        <h2>今晚流程</h2>
        {mine && <span className="row">
          {!sort.on && <button type="button" data-testid="flow-add" aria-expanded={adding} onClick={() => setAdding((v) => !v)}>{adding ? '收起' : '新增'}</button>}
          {!adding && sort.toggle('flow-sort')}
        </span>}
      </div>
      {flow.error && <p className="error" role="alert" style={{ margin: 0 }}>{flow.error}</p>}
      {sort.problem}
      {adding && (
        <div className="stack flow-rest" data-testid="flow-rest">
          <span className="muted">{at.at && rows.some((r) => r.id === at.at) ? '按一下，接在現在這一項後面' : '按一下，加到最後'}</span>
          {rest.map((r) => <button key={r.id} type="button" onClick={() => { flow.save(flowAdd(rows, r, at.at)); setAdding(false); }}>＋ {FLOW_LABELS[r.k]}：{r.name}</button>)}
        </div>
      )}
      <div className="flow-list">
        {rows.length === 0 && <p className="muted" style={{ margin: 0 }}>還沒有節目。</p>}
        <ol ref={list} data-reorder="">
          {rows.map((r) => {
            const state = r.id === flow.on ? 'air' : r.id === cue?.id ? 'next' : at.done.includes(r.id) || r.spent ? 'done' : at.skip.includes(r.id) ? 'skip' : 'wait';
            return (
              <li key={r.id} {...sort.item(r.id)} data-state={state} data-testid="flow-row">
                {sort.grip(r.id)}
                <button type="button" disabled={!mine || sort.on} aria-current={state === 'next' ? 'step' : undefined} onClick={() => { flow.choose(r.id); onEdit?.(r); }}>
                  <strong>{r.name}</strong>
                  <span>{{ air: desk.airWord, next: prep ? (r.note ? `${FLOW_LABELS[r.k]}・${r.note}` : FLOW_LABELS[r.k]) : '下一個', done: '完成', skip: '跳過', wait: r.note ? `${FLOW_LABELS[r.k]}・${r.note}` : FLOW_LABELS[r.k] }[state]}</span>
                </button>
                {sort.arrows(r.id, r.name)}
                {sort.on && <button type="button" className="flow-drop" aria-label={`從流程拿掉 ${r.name}`} onClick={() => flow.save(rows.filter((x) => x.id !== r.id))}>拿掉</button>}
              </li>
            );
          })}
        </ol>
      </div>
      {mine && !sort.on && (cue || flow.over || at.done.length > 0) && (
        <div className="row">
          {prep ? null : cue ? <button type="button" data-testid="flow-skip" onClick={flow.skip}>跳過「{cue.name}」</button> : flow.over && <span className="muted">流程走完了。</span>}
          {(at.done.length > 0 || at.skip.length > 0) && <button type="button" data-testid="flow-restart" onClick={flow.restart}>從頭走</button>}
        </div>
      )}
    </section>
  );
}
