import { useEffect, useRef, useState, type FormEvent } from 'react';
import { INTRO_KINDS, INTRO_LIMIT, INTRO_MAX, type IntroKind, type Look } from '@fafa/core';
import type { StageIntro as Intro } from '@fafa/protocol';
import { INTRO_LABELS, StageIntro } from '@fafa/ui/stage-intro';
import { StageBox } from '@fafa/ui/stage-box';
import { api } from './supabase';
import { useAsync } from './hooks';
import { okToLeave, useUnsaved } from './unsaved';
import { IMAGE_ACCEPT, makeStageImage } from './image';
import { Help } from './Help';
import { useReorder } from './Previews';

interface IntroList { intros: Intro[] }
/** photo：現在要放的照片網址；file 是新選的那一張（還沒上傳） */
interface Draft { id: string | null; kind: IntroKind; name: string; title: string; line: string; photo: string | null; file: Blob | null }

const EMPTY: Draft = { id: null, kind: 'host', name: '', title: '', line: '', photo: null, file: null };
const TITLE_HINT: Record<IntroKind, string> = { host: '例如：晚會主持人', show: '例如：開場熱舞', guest: '例如：總經理' };

/** 出場頁（AC-ENT-01、02）：主持人、表演、貴賓上台時放上大螢幕的介紹。照這裡的順序排在控台上。 */
export function IntrosPanel({ eventId, eventName, look, closed }: { eventId: string; eventName: string; look: Look; closed: boolean }) {
  const [intros, setIntros] = useState<Intro[] | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [opened, setOpened] = useState<Draft | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const { error, busy, run } = useAsync();
  const form = useRef<HTMLFormElement>(null);
  const base = `/events/${eventId}/intros`;
  const dirty = draft !== null && opened !== null && (Object.keys(draft) as (keyof Draft)[]).some((k) => draft[k] !== opened[k]);
  useUnsaved('出場頁', dirty);

  const load = () => run(async () => setIntros((await api<IntroList>(base)).intros));
  useEffect(() => { void load(); }, [eventId]);
  useEffect(() => { if (draft) form.current?.scrollIntoView({ block: 'nearest' }); }, [draft?.id, draft === null]);
  // 新選的照片先用這台電腦上的網址預覽，換掉或關掉時收回
  const local = draft?.file ? draft.photo : null;
  useEffect(() => () => { if (local) URL.revokeObjectURL(local); }, [local]);

  const begin = (d: Draft) => { if (!okToLeave('出場頁')) return; setRemoving(null); setOpened(d); setDraft(d); };
  const pick = (file: File | undefined) => {
    if (!file) return;
    void run(async () => {
      const blob = await makeStageImage(file);
      const photo = URL.createObjectURL(blob);
      setDraft((d) => (d ? { ...d, photo, file: blob } : d));
    });
  };
  function save(e: FormEvent) {
    e.preventDefault();
    if (!draft) return;
    void run(async () => {
      const body = new FormData();
      for (const k of ['kind', 'name', 'title', 'line'] as const) body.set(k, draft[k]);
      // 不送照片＝不動；none 是拿掉。只有自己按了「拿掉照片」才送，免得清掉別人剛上傳的
      if (draft.file) body.set('photo', draft.file, 'photo.jpg');
      else if (opened?.photo && !draft.photo) body.set('photo', 'none');
      setIntros((await api<IntroList>(draft.id ? `${base}/${draft.id}` : base, { method: draft.id ? 'PUT' : 'POST', body })).intros);
      setDraft(null);
    });
  }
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
      {list.length > 0 && (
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
                  <button disabled={busy} onClick={() => begin({ ...i, file: null })} aria-label={`修改 ${i.name}`}>修改</button>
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
        ? <div className="row"><button className="primary" disabled={busy} onClick={() => begin(EMPTY)}>新增出場</button></div>
        : <p className="muted" style={{ margin: 0 }}>已經 {INTRO_LIMIT} 頁了，要加請先刪除一頁。</p>)}
      {!closed && draft && (
        <form ref={form} className="stack prize-form" onSubmit={save} data-testid="intro-form">
          <h3 style={{ margin: 0 }}>{draft.id ? '修改出場' : '新增出場'}</h3>
          {/* 儲存中不能再改：送出去之後打的字不會存到 */}
          <fieldset className="plain stack" disabled={busy}>
          <div className="with-pv">
            <div className="stack">
              <div className="seg intro-kinds" role="group" aria-label="誰上台">
                {INTRO_KINDS.map((k) => <button key={k} type="button" aria-pressed={draft.kind === k} onClick={() => setDraft({ ...draft, kind: k })}>{INTRO_LABELS[k]}</button>)}
              </div>
              <label>名稱<input value={draft.name} maxLength={INTRO_MAX.name} required onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder={draft.kind === 'show' ? '例如：勁舞社' : '例如：王小明'} /></label>
              <label>{draft.kind === 'show' ? '節目（選填）' : '職稱（選填）'}<input value={draft.title} maxLength={INTRO_MAX.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} placeholder={TITLE_HINT[draft.kind]} /></label>
              <label>一句介紹（選填）<input value={draft.line} maxLength={INTRO_MAX.line} onChange={(e) => setDraft({ ...draft, line: e.target.value })} /></label>
              <label>照片（選填；PNG、JPEG 或 WebP）
                <input type="file" accept={IMAGE_ACCEPT} disabled={busy} onChange={(e) => { pick(e.target.files?.[0]); e.target.value = ''; }} />
              </label>
              {draft.photo && <div className="row"><button type="button" disabled={busy} onClick={() => setDraft({ ...draft, photo: null, file: null })}>拿掉照片</button></div>}
            </div>
            <div className="pv">
              <StageBox className="pv-stage" look={look} eventName={eventName} tab="出場" view="intro" label="大螢幕預覽"><StageIntro intro={{ ...draft, name: draft.name.trim() || '名稱', title: draft.title.trim(), line: draft.line.trim() }} photo={draft.photo} /></StageBox>
            </div>
          </div>
          <div className="row">
            <button className="primary" disabled={busy}>{draft.id ? '儲存' : '新增'}</button>
            <button type="button" disabled={busy} onClick={() => { if (okToLeave('出場頁')) setDraft(null); }}>取消</button>
          </div>
          </fieldset>
        </form>
      )}
      {busy && <p className="muted" role="status" style={{ margin: 0 }}>處理中…</p>}
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      {error && !intros && <div className="row"><button disabled={busy} onClick={() => void load()}>再試一次</button></div>}
    </section>
  );
}
