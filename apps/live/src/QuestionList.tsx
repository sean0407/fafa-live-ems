import { useCallback, useEffect, useRef, useState, type ComponentType } from 'react';
import { KIND_LABELS, MAX_QUESTIONS, POINT_LABELS } from '@fafa/core';
import type { QuestionBody, QuestionDraft, QuestionForm } from '@fafa/ui/question-form';
import { getBanks, putBank, type Bank, type BankQuestion } from './orders';
import { useSort } from './Sort';
import { byOrder } from '@fafa/ui/reorder';

type Failure = Error & { code?: string };
/** 拿存檔那一刻最新的清單去改（前一次可能還在存）；fixed 是那時出過幾題 */
export type Change = (list: BankQuestion[], fixed: number) => BankQuestion[];
const sameQuestion = (a: BankQuestion, b: QuestionBody) => JSON.stringify([a.kind, a.text, a.options, a.answer, a.limit, a.points]) === JSON.stringify([b.kind, b.text, b.options, b.answer, b.limit, b.points]);
type Opened = { n: number; at: number; start: QuestionDraft; /** 打開時的那一題 */ was: BankQuestion | null; Form: ComponentType<Parameters<typeof QuestionForm>[0]> };

/**
 * 控台的題目清單（AC-CON-17、18）：改一題、加一題、換順序，每做一次就存一次。
 * fixed：前面幾題已經出過，不能再動。edit 是 false 時只能換順序（離線）。
 */
export function QuestionList({ questions, fixed, edit, save }: { questions: BankQuestion[]; fixed: number; edit: boolean; save: (change: Change, sorted?: boolean) => Promise<void> }) {
  const [open, setOpen] = useState<Opened | null>(null);
  const [loading, setLoading] = useState(false);
  const [trouble, setTrouble] = useState('');
  // 還沒存過編號的題目（很舊的場次）用位置認
  const keyOf = (q: BankQuestion, i: number) => q.id ?? `n${i}`;
  const rest = questions.slice(fixed);
  const sort = useSort(rest.map((q, i) => keyOf(q, i + fixed)), (ids) => save((list, done) => {
    const later = list.slice(done).map((q, i) => ({ id: keyOf(q, i + done), q }));
    return [...list.slice(0, done), ...byOrder(later, ids).map((x) => x.q)];
  }, true));
  const box = useRef<HTMLDivElement>(null);
  /** 表單關掉後，鍵盤的位置還給原本按的那一顆 */
  const from = useRef<string | null>(null);
  useEffect(() => {
    if (open || from.current === null) return;
    box.current?.querySelector<HTMLElement>(from.current ? `[data-edit="${from.current}"]` : '[data-testid="question-add"]')?.focus({ preventScroll: true });
    from.current = null;
  }, [open]);
  const begin = async (q: BankQuestion | null, at: number) => {
    setTrouble(''); setLoading(true);
    try {
      const m = await import('@fafa/ui/question-form');
      from.current = q ? keyOf(q, at) : '';
      setOpen({ n: Date.now(), at, start: q ? m.questionDraft(q) : m.blankQuestion(), was: q, Form: m.QuestionForm });
    } catch { setTrouble('表單沒有載入成功。請重新整理這一頁再試一次。'); } finally { setLoading(false); }
  };
  const store = async (body: QuestionBody) => {
    await save((list, done) => {
      if (!body.id) return [...list, { ...body, image: null }];
      const i = list.findIndex((q) => q.id === body.id);
      if (i < 0) throw new Error('這一題已經被刪掉了，沒有存。');
      if (i < done) throw new Error('這一題已經出過了，不能再改。');
      const now = list[i]!;
      // 表單開著的時候，這一題在別處改過：整題存回去會把別人改的蓋掉，先說清楚
      if (open?.was && !sameQuestion(now, open.was) && !sameQuestion(now, body)) {
        setOpen({ ...open, was: now });
        throw new Error(`這一題剛剛在別處改過，還沒有存。現在是「${now.text}」，正解是「${now.options[now.answer] ?? ''}」。要改成你填的，再按一次。`);
      }
      return list.map((q, k) => (k === i ? { ...q, ...body } : q));
    });
    setOpen(null);
  };
  return (
    <div className="stack" ref={box}>
      {open && <open.Form key={open.n} start={open.start} n={open.at + 1} save={store} cancel={() => setOpen(null)} />}
      {!open && (
        <div className="row">
          {edit && (questions.length < MAX_QUESTIONS
            ? <button type="button" data-testid="question-add" disabled={loading} onClick={() => void begin(null, questions.length)}>加一題</button>
            : <span className="muted">已經 {MAX_QUESTIONS} 題了，不能再加。</span>)}
          {sort.toggle('question-sort')}
        </div>
      )}
      {trouble && <p className="error" role="alert" style={{ margin: 0 }}>{trouble}</p>}
      {sort.problem}
      <ol className="con-questions" data-testid="con-questions" data-reorder="">
        {questions.map((q, i) => {
          const key = keyOf(q, i);
          const done = i < fixed;
          const n = done ? i + 1 : fixed + sort.order.indexOf(key) + 1;
          return (
            <li key={key} data-testid="con-question" data-done={done || undefined} {...(done ? {} : sort.item(key))}>
              {!done && sort.grip(key)}
              <span className="con-question-n">{n}</span>
              <span className="con-question-text"><span>{q.text}</span><small className="muted">{done ? '出過了' : [KIND_LABELS[q.kind], `${q.limit} 秒`, POINT_LABELS[q.points], q.image ? '有圖片' : ''].filter(Boolean).join('・')}</small></span>
              {!done && (sort.on ? sort.arrows(key, `第 ${n} 題`) : edit && q.id && !open && <button type="button" className="intro-edit" data-edit={key} disabled={loading} onClick={() => void begin(q, i)} aria-label={`修改第 ${n} 題`}>修改</button>)}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

type Live = { fixed: number | null; rev: string; questions: BankQuestion[] };

/**
 * 線上的題目：還沒開始時改的是題庫；問答進行中改的是這一場抄下來的那一份，題庫不變。
 * 打開才讀（裡面有正解）；進行中每出一題就重讀一次。
 */
export function QuizBank({ eventId, quiz, game, epoch, post, changed }: {
  eventId: string; /** 還沒開始：選好的題庫 */ quiz?: string | null; /** 進行中的那一場；mark 變了就重讀 */ game?: { id: string; mark: string } | null; epoch: number;
  post: <T>(path: string, body?: unknown) => Promise<T>; /** 題庫存好了；sorted 是換了順序 */ changed?: (quiz: string, sorted: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [bank, setBank] = useState<Bank | null>(null);
  const [live, setLive] = useState<Live | null>(null);
  const [error, setError] = useState('');
  const what = game ? `g:${game.id}` : `q:${quiz ?? ''}`;
  const latest = useRef({ what, bank, live, post, changed });
  latest.current = { ...latest.current, what, post, changed };
  const putState = useCallback((next: { bank?: Bank | null; live?: Live | null }) => {
    if ('bank' in next) { latest.current.bank = next.bank ?? null; setBank(next.bank ?? null); }
    if ('live' in next) { latest.current.live = next.live ?? null; setLive(next.live ?? null); }
  }, []);
  /** 讀和存排成一列，一次一件：後一次一定拿前一次存好的清單去改，不會互相蓋掉 */
  const line = useRef<Promise<unknown>>(Promise.resolve());
  const inLine = useCallback(<T,>(work: () => Promise<T>): Promise<T> => {
    const run = line.current.then(work);
    line.current = run.catch(() => undefined);
    return run;
  }, []);
  const read = useCallback(async () => {
    const fresh = () => latest.current.what === what;
    if (!fresh()) return;
    try {
      if (what.startsWith('g:')) {
        const r = await latest.current.post<Live>('questions', { game: what.slice(2), epoch });
        if (fresh()) { putState({ live: r, bank: null }); setError(''); }
      } else if (what !== 'q:') {
        const now = (await getBanks(eventId)).find((z) => z.id === what.slice(2)) ?? null;
        if (fresh()) { putState({ bank: now, live: null }); setError(now ? '' : '這份題庫已經被刪掉了。'); }
      }
    } catch (e) { if (fresh()) setError((e as Error).message); }
  }, [what, epoch, eventId, putState]);
  useEffect(() => { putState({ bank: null, live: null }); setError(''); }, [what, putState]);
  const mark = game?.mark ?? '';
  useEffect(() => { if (open) void inLine(read); }, [open, mark, read, inLine]);
  const save = (change: Change, sorted = false) => inLine(async () => {
    const { live: l, bank: b } = latest.current;
    const fresh = () => latest.current.what === what;
    if (!fresh()) throw new Error('已經換到另一份題目，這次沒有存。');
    try {
      if (l && game) {
        const fixed = l.fixed ?? l.questions.length;
        const rest = change(l.questions, fixed).slice(fixed).map(({ image, ...q }) => q);
        const r = await post<Live>('edit', { game: game.id, epoch, fixed, rev: l.rev, rest });
        if (fresh()) putState({ live: r });
      } else if (b) {
        const now = (await putBank(eventId, b, change(b.questions, 0))).find((z) => z.id === b.id) ?? null;
        if (fresh()) putState({ bank: now });
        latest.current.changed?.(b.id, sorted);
      }
    } catch (e) {
      // 剛出了下一題、別人剛改過、沒等到回應（可能其實存好了）：換成最新的清單，填的字留在表單裡
      const { code } = e as Failure;
      if (code && ['quiz_edit_stale', 'quiz_edit_changed', 'quiz_edit_done', 'quiz_changed', 'network', 'room_unavailable'].includes(code)) await read();
      if (code === 'quiz_changed') throw new Error('這份題庫剛剛被別人改過，還沒有存。清單已經換成最新的，請看過再存一次。');
      throw e;
    }
  });
  const list = live?.questions ?? bank?.questions ?? null;
  if (!game && !quiz) return null;
  return (
    <details className="clip-more" data-testid="quiz-bank" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{game ? '還沒出的題目' : '看題目、改題目'}</summary>
      {open && (
        <div className="stack">
          {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
          {!list && !error && <p className="muted" role="status" style={{ margin: 0 }}>讀取題目中⋯</p>}
          {list && live && <p className="muted" style={{ margin: 0 }}>{live.fixed === null ? '這一場已經出完最後一題，不能再改。' : '只改這一場，題庫不變。'}</p>}
          {list && <QuestionList key={what} questions={list} fixed={live ? live.fixed ?? list.length : 0} edit={live?.fixed !== null} save={save} />}
        </div>
      )}
    </details>
  );
}
