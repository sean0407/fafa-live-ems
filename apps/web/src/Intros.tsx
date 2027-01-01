import { useEffect, useRef, useState } from 'react';
import { INTRO_LIMIT, type PublicLook } from '@fafa/core';
import type { StageIntro as Intro } from '@fafa/protocol';
import { INTRO_LABELS, StageIntro } from '@fafa/ui/stage-intro';
import { introDraft, IntroForm, NEW_INTRO, type IntroDraft } from '@fafa/ui/intro-form';
import { StageBox } from '@fafa/ui/stage-box';
import { api } from './supabase';
import { useAsync, useQuietReload } from './hooks';
import { okToLeave, useUnsaved } from './unsaved';
import { Help } from './Help';
import { useReorder } from '@fafa/ui/reorder';

interface IntroList { intros: Intro[] }

/** 出場頁（AC-ENT-01、02）：主持人、表演、貴賓上台時放上大螢幕的介紹。照這裡的順序排在控台上。 */
export function IntrosPanel({ eventId, eventName, look, closed, focus, refresh }: { refresh?: number; eventId: string; eventName: string; look: PublicLook; closed: boolean; /** 控台從流程點過來的那一頁：直接打開它來改 */ focus?: { n: number; id: string } | null }) {
  const [intros, setIntros] = useState<Intro[] | null>(null);
  /** 正在填的那一頁；n 每開一次加一，重開同一頁也是新的一份 */
  const [draft, setDraft] = useState<{ n: number; start: IntroDraft } | null>(null);
  const [dirty, setDirty] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const { error, busy: working, run } = useAsync();
  /** 表單正在存：清單先不能動，免得存完把別頁的表單關掉 */
  const [saving, setSaving] = useState(false);
  const busy = working || saving;
  const base = `/events/${eventId}/intros`;
  useUnsaved('出場頁', dirty);

  const load = () => run(async () => setIntros((await api<IntroList>(base)).intros));
  useEffect(() => { void load(); }, [eventId]);
  useQuietReload<Intro[] | null>(refresh, intros, async () => (await api<IntroList>(base)).intros, setIntros);

  const begin = (start: IntroDraft) => { if (!okToLeave('出場頁')) return; setRemoving(null); setDraft((d) => ({ n: (d?.n ?? 0) + 1, start })); };
  const save = async (id: string | null, body: FormData) => {
    setIntros((await api<IntroList>(id ? `${base}/${id}` : base, { method: id ? 'PUT' : 'POST', body })).intros);
    setDraft(null);
  };
  const went = useRef(0), asked = useRef(0);
  useEffect(() => {
    if (!focus || !intros || busy || went.current === focus.n) return;
    const i = intros.find((x) => x.id === focus.id);
    if (!i && asked.current !== focus.n) { asked.current = focus.n; void load(); return; }
    went.current = focus.n;
    if (i && !closed && draft?.start.id !== i.id) begin(introDraft(i));
  }, [focus?.n, intros, busy]);
  /** 控台上一次只看一頁：表單開著時清單收起來 */
  const alone = focus !== undefined && draft !== null;
  const reorder = (ids: string[]) => void run(async () => {
    const before = intros!;
    setIntros(ids.map((id) => before.find((i) => i.id === id)!));
    try {
      setIntros((await api<IntroList>(`${base}/order`, { method: 'PUT', body: JSON.stringify({ ids }) })).intros);
    } catch (e) {
      setIntros(before);
      throw e;
    }
  });
  const list = intros ?? [];
  const move = (index: number, by: -1 | 1) => {
    const ids = list.map((i) => i.id);
    [ids[index], ids[index + by]] = [ids[index + by]!, ids[index]!];
    reorder(ids);
  };
  const drag = useReorder(list.map((i) => i.id), reorder);
  return (
    <section className="card stack" data-testid="intros-panel">
      <h2 style={{ margin: 0 }}>出場（{list.length}／{INTRO_LIMIT}） <Help label="出場說明">主持人、表演團體、貴賓上台時，大螢幕放他們的介紹。活動當天在控台照這個順序按「下一位」。</Help></h2>
      {intros && list.length === 0 && <p className="muted" style={{ margin: 0 }}>還沒有出場頁。</p>}
      {list.length > 0 && !alone && (
        <ul className="prize-list" data-testid="intro-list" data-reorder="">
          {list.map((i, n) => (
            <li key={i.id} data-testid="intro-row" {...drag.item(i.id)}>
              <div className="prize-head">
                {!closed && list.length > 1 && !busy && drag.grip(i.id)}
                {i.photo && <img className="thumb" src={i.photo} alt="" />}
                <div className="prize-text">
                  <strong>{i.name}</strong>
                  <span className="muted">{[INTRO_LABELS[i.kind], i.title].filter(Boolean).join('・')}</span>
                </div>
              </div>
              {!closed && (removing === i.id ? (
                <div className="warn stack" role="alertdialog" aria-label="確認刪除出場頁">
                  <span>確定刪除「{i.name}」？舞台正在顯示它的話會回到待機。</span>
                  <div className="row">
                    <button className="danger" disabled={busy} onClick={() => void run(async () => { setIntros((await api<IntroList>(`${base}/${i.id}`, { method: 'DELETE' })).intros); setRemoving(null); })}>確定刪除</button>
                    <button disabled={busy} onClick={() => setRemoving(null)}>先不要</button>
                  </div>
                </div>
              ) : (
                <div className="row">
                  <button disabled={busy} onClick={() => begin(introDraft(i))} aria-label={`修改 ${i.name}`}>修改</button>
                  <button disabled={busy || n === 0} onClick={() => move(n, -1)} aria-label={`${i.name} 往前移`}>↑</button>
                  <button disabled={busy || n === list.length - 1} onClick={() => move(n, 1)} aria-label={`${i.name} 往後移`}>↓</button>
                  <button disabled={busy} onClick={() => { if (!okToLeave('出場頁')) return; setDraft(null); setRemoving(i.id); }} aria-label={`刪除 ${i.name}`}>刪除</button>
                </div>
              ))}
            </li>
          ))}
        </ul>
      )}
      {!closed && intros && !draft && (list.length < INTRO_LIMIT
        ? <div className="row"><button className="primary" disabled={busy} onClick={() => begin(NEW_INTRO)}>新增出場</button></div>
        : <p className="muted" style={{ margin: 0 }}>已經 {INTRO_LIMIT} 頁了，要加請先刪除一頁。</p>)}
      {!closed && draft && (
        <IntroForm key={draft.n} start={draft.start} latest={list.find((i) => i.id === draft.start.id)} save={save} onDirty={setDirty} onBusy={setSaving} cancel={() => { if (okToLeave('出場頁')) setDraft(null); }}
          preview={(d) => <StageBox className="pv-stage" look={look} eventName={eventName} tab="出場" view="intro" bare={!!look.layout.intro} label="大螢幕預覽"><StageIntro intro={{ ...d, name: d.name.trim() || '名稱', title: d.title.trim(), line: d.line.trim() }} photo={d.photo} place={look.layout.intro} logo={look.logo} /></StageBox>} />
      )}
      {working && <p className="muted" role="status" style={{ margin: 0 }}>處理中…</p>}
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      {error && !intros && <div className="row"><button disabled={busy} onClick={() => void load()}>再試一次</button></div>}
    </section>
  );
}
