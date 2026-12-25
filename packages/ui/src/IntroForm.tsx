import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { INTRO_KINDS, INTRO_MAX, type IntroKind } from '@fafa/core';
import type { StageIntro as Intro } from '@fafa/protocol';
import { IMAGE_ACCEPT, makeStageImage } from './image';
import { whilePressed } from './pending';
import { INTRO_LABELS } from './StageIntro';

/** photo：現在要放的照片網址；file 是新選的那一張（還沒上傳） */
export interface IntroDraft { id: string | null; kind: IntroKind; name: string; title: string; line: string; photo: string | null; file: Blob | null }
export const NEW_INTRO: IntroDraft = { id: null, kind: 'host', name: '', title: '', line: '', photo: null, file: null };
export const introDraft = (i: Intro): IntroDraft => ({ id: i.id, kind: i.kind, name: i.name, title: i.title, line: i.line, photo: i.photo, file: null });
const TITLE_HINT: Record<IntroKind, string> = { host: '例如：晚會主持人', show: '例如：開場熱舞', guest: '例如：總經理' };

/** 新增或修改一頁出場（後台與控台共用）。換一頁要改時，用 key 重新開一份。 */
export function IntroForm({ start, latest, save, cancel, onDirty, onBusy, preview }: {
  start: IntroDraft;
  /** 清單上現在的這一頁：填的時候別人改過的，自己沒動到的欄位照別人的 */
  latest?: Intro;
  /** 送出去；失敗就丟看得懂的訊息，填的字會留著 */
  save: (id: string | null, body: FormData) => Promise<void>;
  cancel: () => void;
  /** 有沒有還沒存的字 */
  onDirty?: (dirty: boolean) => void;
  onBusy?: (busy: boolean) => void;
  preview?: (draft: IntroDraft) => ReactNode;
}) {
  const [draft, setDraft] = useState(start);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const head = useRef<HTMLHeadingElement>(null);
  const dirty = (Object.keys(draft) as (keyof IntroDraft)[]).some((k) => draft[k] !== start[k]);
  const tell = useRef({ onDirty, onBusy });
  tell.current = { onDirty, onBusy };
  useEffect(() => { tell.current.onDirty?.(dirty); }, [dirty]);
  useEffect(() => { tell.current.onBusy?.(busy); }, [busy]);
  useEffect(() => () => { tell.current.onDirty?.(false); tell.current.onBusy?.(false); }, []);
  // 大括號不能省：新版瀏覽器的 scrollIntoView 會回傳東西，React 會把它當成收尾的函式
  useEffect(() => { head.current?.focus({ preventScroll: true }); head.current?.closest('form')?.scrollIntoView({ block: 'nearest' }); }, []);
  // 新選的照片先用這台電腦上的網址預覽，換掉或關掉時收回
  const local = draft.file ? draft.photo : null;
  useEffect(() => () => { if (local) URL.revokeObjectURL(local); }, [local]);

  const run = async (fn: () => Promise<void>) => {
    setError(''); setBusy(true);
    try { await whilePressed(fn()); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  // 檔案欄留著檔名，看得出選好了；沒用成或拿掉時清空，再選同一個檔才會有反應
  const photo = useRef<HTMLInputElement>(null);
  const clearPhoto = () => { if (photo.current) photo.current.value = ''; };
  const pick = (file: File | undefined) => {
    if (!file) return;
    void run(async () => {
      const blob = await makeStageImage(file).catch((e) => { clearPhoto(); throw e; });
      setDraft((d) => ({ ...d, photo: URL.createObjectURL(blob), file: blob }));
    });
  };
  function submit(e: FormEvent) {
    e.preventDefault();
    void run(() => {
      const body = new FormData();
      for (const k of ['kind', 'name', 'title', 'line'] as const) body.set(k, draft[k] === start[k] && latest ? latest[k] : draft[k]);
      // 不送照片＝不動；none 是拿掉。只有自己按了「拿掉照片」才送，免得清掉別人剛上傳的
      if (draft.file) body.set('photo', draft.file, 'photo.jpg');
      else if (start.photo && !draft.photo) body.set('photo', 'none');
      return save(draft.id, body);
    });
  }
  const fields = (
    <div className="stack">
      <div className="seg intro-kinds" role="group" aria-label="誰上台">
        {INTRO_KINDS.map((k) => <button key={k} type="button" aria-pressed={draft.kind === k} onClick={() => setDraft({ ...draft, kind: k })}>{INTRO_LABELS[k]}</button>)}
      </div>
      <label>名稱<input value={draft.name} maxLength={INTRO_MAX.name} required onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder={draft.kind === 'show' ? '例如：勁舞社' : '例如：王小明'} /></label>
      <label>{draft.kind === 'show' ? '節目（選填）' : '職稱（選填）'}<input value={draft.title} maxLength={INTRO_MAX.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} placeholder={TITLE_HINT[draft.kind]} /></label>
      <label>一句介紹（選填）<input value={draft.line} maxLength={INTRO_MAX.line} onChange={(e) => setDraft({ ...draft, line: e.target.value })} /></label>
      <label>照片（選填；PNG、JPEG 或 WebP）
        <input ref={photo} type="file" accept={IMAGE_ACCEPT} disabled={busy} onChange={(e) => pick(e.target.files?.[0])} />
      </label>
      {draft.photo && (
        <div className="row">
          {!preview && <img className="intro-thumb" src={draft.photo} alt="選好的照片" />}
          <button type="button" disabled={busy} onClick={() => { clearPhoto(); setDraft({ ...draft, photo: null, file: null }); }}>拿掉照片</button>
        </div>
      )}
    </div>
  );
  return (
    <form className="stack prize-form" onSubmit={submit} data-testid="intro-form">
      <h3 ref={head} tabIndex={-1} style={{ margin: 0 }}>{draft.id ? '修改出場' : '新增出場'}</h3>
      {/* 儲存中不能再改：送出去之後打的字不會存到 */}
      <fieldset className="plain stack" disabled={busy}>
        {preview ? <div className="with-pv">{fields}<div className="pv">{preview(draft)}</div></div> : fields}
        <div className="row">
          <button className="primary" disabled={busy}>{draft.id ? '儲存' : '新增'}</button>
          <button type="button" disabled={busy} onClick={cancel}>取消</button>
        </div>
      </fieldset>
      {busy && <p className="muted" role="status" style={{ margin: 0 }}>處理中…</p>}
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
    </form>
  );
}
