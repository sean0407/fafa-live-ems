import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { checkQuestion, KIND_LABELS, LIMIT_MAX, LIMIT_MIN, OPTION_LETTERS, OPTION_TEXT_MAX, POINT_LABELS, POINT_MODES, QUESTION_TEXT_MAX, TRUE_FALSE, type PointMode, type QuestionKind } from '@fafa/core';
import { whilePressed } from './pending';

/** 編輯中的一題（id 是已經存過的題目編號；秒數先當文字，打到一半不會被改掉） */
export interface QuestionDraft { id?: string; kind: QuestionKind; text: string; options: string[]; answer: number; limit: string; points: PointMode }
export interface QuestionBody { id?: string; kind: QuestionKind; text: string; options: string[]; answer: number; limit: number; points: PointMode }
export const blankQuestion = (): QuestionDraft => ({ kind: 'single', text: '', options: ['', ''], answer: 0, limit: '20', points: 'standard' });
export const questionDraft = (q: QuestionBody): QuestionDraft => ({ ...(q.id ? { id: q.id } : {}), kind: q.kind, text: q.text, options: [...q.options], answer: q.answer, limit: String(q.limit), points: q.points });
export const questionBody = (q: QuestionDraft): QuestionBody => ({ ...(q.id ? { id: q.id } : {}), kind: q.kind, text: q.text, options: q.kind === 'truefalse' ? [...TRUE_FALSE] : q.options, answer: q.answer, limit: Number(q.limit), points: q.points });

/** 一題的欄位（後台的題庫與控台共用）。n 是第幾題（從 1 起算）。 */
export function QuestionFields({ q, n, change }: { q: QuestionDraft; n: number; change: (patch: Partial<QuestionDraft>) => void }) {
  const group = useId();
  return (
    <>
      <label>題目<input value={q.text} maxLength={QUESTION_TEXT_MAX} onChange={(e) => change({ text: e.target.value })} aria-label={`第 ${n} 題的題目`} /></label>
      <div className="fields">
        <label>題型
          <select value={q.kind} onChange={(e) => change({ kind: e.target.value as QuestionKind, answer: 0 })} aria-label={`第 ${n} 題的題型`}>
            {Object.entries(KIND_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        <label>作答時間（秒）<input type="number" inputMode="numeric" min={LIMIT_MIN} max={LIMIT_MAX} value={q.limit} onChange={(e) => change({ limit: e.target.value })} aria-label={`第 ${n} 題的作答時間`} /></label>
        <label>分數
          <select value={q.points} onChange={(e) => change({ points: e.target.value as PointMode })} aria-label={`第 ${n} 題的分數`}>
            {POINT_MODES.map((p) => <option key={p} value={p}>{POINT_LABELS[p]}</option>)}
          </select>
        </label>
      </div>
      <fieldset className="question-options">
        <legend>選項（勾選正確答案）</legend>
        {(q.kind === 'truefalse' ? TRUE_FALSE : q.options).map((o, j) => (
          <div className="question-option" key={j}>
            <span className="letter" aria-hidden="true">{OPTION_LETTERS[j]}</span>
            {q.kind === 'truefalse'
              ? <span>{o}</span>
              : <input value={o} maxLength={OPTION_TEXT_MAX} onChange={(e) => change({ options: q.options.map((x, k) => (k === j ? e.target.value : x)) })} aria-label={`第 ${n} 題的選項 ${OPTION_LETTERS[j]}`} />}
            <label className="check"><input type="radio" name={`answer-${group}`} checked={q.answer === j} onChange={() => change({ answer: j })} aria-label={`第 ${n} 題的正確答案是 ${OPTION_LETTERS[j]}`} />正解</label>
          </div>
        ))}
        {q.kind === 'single' && (
          <div className="row">
            {q.options.length < 4 && <button type="button" onClick={() => change({ options: [...q.options, ''] })}>加一個選項</button>}
            {q.options.length > 2 && <button type="button" onClick={() => change({ options: q.options.slice(0, -1), answer: Math.min(q.answer, q.options.length - 2) })}>拿掉最後一個選項</button>}
          </div>
        )}
      </fieldset>
    </>
  );
}

/** 控台改一題、加一題：一題一張表單，存了才算。換一題要改時，用 key 重新開一份。 */
export function QuestionForm({ start, n, save, cancel }: { start: QuestionDraft; n: number; /** 失敗就丟看得懂的訊息，填的字會留著 */ save: (q: QuestionBody) => Promise<void>; cancel: () => void }) {
  const [q, setQ] = useState(start);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const head = useRef<HTMLHeadingElement>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; head.current?.focus(); return () => { alive.current = false; }; }, []);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const body = questionBody(q);
    const r = checkQuestion(body);
    if (!r.ok) { setError(r.error); return; }
    setBusy(true); setError('');
    try { await whilePressed(save(body)); } catch (x) { if (alive.current) setError((x as Error).message); } finally { if (alive.current) setBusy(false); }
  };
  return (
    <form className="stack question-form" onSubmit={(e) => void submit(e)} data-testid="question-form" noValidate>
      <h3 ref={head} tabIndex={-1} style={{ margin: 0 }}>{start.id ? `修改第 ${n} 題` : '加一題'}</h3>
      <QuestionFields q={q} n={n} change={(patch) => setQ((x) => ({ ...x, ...patch }))} />
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      <div className="row">
        <button className="primary" disabled={busy}>{start.id ? '儲存這一題' : '加到最後面'}</button>
        <button type="button" disabled={busy} onClick={cancel}>取消</button>
      </div>
    </form>
  );
}
