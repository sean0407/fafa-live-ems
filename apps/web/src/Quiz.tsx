import { useCallback, useEffect, useRef, useState } from 'react';
import {
  checkQuestion, LIMIT_MAX, LIMIT_MIN, MAX_QUESTIONS, MAX_QUIZZES, OPTION_TEXT_MAX, parseQuizTable,
  QUESTION_TEXT_MAX, QUIZ_NAME_MAX, QUIZ_TEMPLATE_EXAMPLE, QUIZ_TEMPLATE_HEADER, tableFileMessage, TableFileError, TABLE_FILE_MESSAGES,
  type PublicLook, type PointMode, type QuestionKind, type QuizImportProblem,
} from '@fafa/core';
import { ApiError, api, download, upload } from './supabase';
import { useAsync, useQuietReload } from './hooks';
import { useUnsaved } from './unsaved';
import { IMAGE_ACCEPT, makePrizeImage } from '@fafa/ui/image';
import { readTable } from './RosterImport';
import { Help } from './Help';
import { blankQuestion, questionBody, questionDraft, QuestionFields, type QuestionDraft } from '@fafa/ui/question-form';
import { useReorder } from '@fafa/ui/reorder';
import { QuestionPreview } from './Previews';

interface SavedQuestion { id: string; kind: QuestionKind; text: string; options: string[]; answer: number; limit: number; points: PointMode; image: string | null }
interface Quiz { id: string; name: string; version: number; questions: SavedQuestion[] }
interface QuizList { quizzes: Quiz[] }
/** 編輯中的一題（key 只給畫面用；id 是已經存過的題目編號） */
interface DraftQuestion extends QuestionDraft { key: string; image: string | null }

let keySeq = 0;
const newKey = () => `q${++keySeq}`;
const fromSaved = (q: SavedQuestion): DraftQuestion => ({ key: newKey(), image: q.image, ...questionDraft(q) });
const blank = (): DraftQuestion => ({ key: newKey(), image: null, ...blankQuestion() });
const toBody = questionBody;

async function downloadQuizTemplate(): Promise<void> {
  const { writeXlsx } = await import('@fafa/core/xlsx');
  const bytes = writeXlsx([
    { name: '題庫', rows: [[...QUIZ_TEMPLATE_HEADER], ...QUIZ_TEMPLATE_EXAMPLE], widths: [40, 8, 16, 16, 16, 16, 10, 8, 8], textColumns: [0, 1, 2, 3, 4, 5, 6, 8] },
    { name: '填寫說明', rows: [
      ['欄位', '說明'],
      ['題目', `必填，最多 ${QUESTION_TEXT_MAX} 個字`],
      ['題型', '單選 或 是非'],
      ['選項A～D', `單選題填 2 到 4 個選項（每個最多 ${OPTION_TEXT_MAX} 個字）；是非題不用填，固定是「對、錯」`],
      ['正確答案', '單選題填 A、B、C 或 D；是非題填 對 或 錯'],
      ['秒數', `作答時間，${LIMIT_MIN} 到 ${LIMIT_MAX} 秒；空白是 20 秒`],
      ['分數', '標準、雙倍 或 不計分；空白是標準'],
      ['', '範例的兩題可以直接刪掉再填自己的題目'],
    ], widths: [14, 70] },
  ]);
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = '題庫範本.xlsx';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * 問答題庫（AC-QUZ-01）：一場活動可以有好幾份題庫；題目可以一題一題編，也可以用 Excel 範本匯入；可以調整順序、複製題庫。
 * 題目改完要按「儲存題目」才會存；兩個人同時改時，後存的不會蓋掉先存的。
 */
export function QuizPanel({ eventId, eventName, look, closed, focus, refresh }: { refresh?: number; eventId: string; eventName: string; look: PublicLook; closed: boolean; /** 控台從流程點過來的那一份：直接打開它來改 */ focus?: { n: number; id: string } | null }) {
  const [data, setData] = useState<QuizList | null>(null);
  const [newName, setNewName] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  /** 開著的編輯器有沒有還沒儲存的修改：換去編另一份、新增題庫之前先問 */
  const unsaved = useRef(false);
  const leaveOk = () => !unsaved.current || confirm('目前編輯的題庫還有沒儲存的修改，確定要放棄嗎？');
  const [notice, setNotice] = useState('');
  const { error, busy, run } = useAsync();
  const load = useCallback(() => run(async () => setData(await api<QuizList>(`/events/${eventId}/quizzes`))), [eventId, run]);
  useEffect(() => { void load(); }, [load]);
  const quizzes = data?.quizzes ?? [];
  // 編輯器開著時不換它手上的那一份（版本要照打開時的）
  useQuietReload<QuizList | null>(refresh, data, () => api<QuizList>(`/events/${eventId}/quizzes`), setData, editing !== null);
  const went = useRef(0), asked = useRef(0);
  useEffect(() => {
    if (!focus || !data || busy || went.current === focus.n) return;
    const there = data.quizzes.some((z) => z.id === focus.id);
    if (!there && asked.current !== focus.n) { asked.current = focus.n; void load(); return; }
    went.current = focus.n;
    if (closed || editing === focus.id || !there || !leaveOk()) return;
    unsaved.current = false; setNotice(''); setEditing(focus.id);
  }, [focus?.n, data, busy]);
  /** 控台上一次只看一份：編輯器開著時其他的收起來 */
  const alone = focus !== undefined && editing !== null && quizzes.some((z) => z.id === editing);

  function create(e: React.FormEvent) {
    e.preventDefault();
    if (!leaveOk()) return;
    void run(async () => {
      const r = await api<QuizList & { id: string }>(`/events/${eventId}/quizzes`, { method: 'POST', body: JSON.stringify({ name: newName }) });
      setData(r);
      setNotice(`已新增題庫「${newName.trim()}」，現在可以加題目。`);
      setNewName('');
      unsaved.current = false;
      setEditing(r.id);
    });
  }

  return (
    <section className="card stack" data-testid="quiz-panel">
      <h2 style={{ margin: 0 }}>問答題庫（{quizzes.length} 份）<Help label="問答題庫說明">活動當天從控台選一份題庫開始問答。題目出在大螢幕上，大家用手機選答案，答得又對又快分數越高。</Help></h2>
      {data && quizzes.length === 0 && <p className="muted" style={{ margin: 0 }}>還沒有題庫。</p>}
      {quizzes.length > 0 && (
        <ul className="quiz-list" data-testid="quiz-list">
          {quizzes.filter((z) => !alone || z.id === editing).map((z) => (
            <li key={z.id} data-testid="quiz-row">
              {editing === z.id
                ? <QuizEditor eventId={eventId} eventName={eventName} look={look} quiz={z} closed={closed} onData={setData} onDirty={(d) => { unsaved.current = d; }} onClose={() => { unsaved.current = false; setEditing(null); }} />
                : <QuizSummary here={focus !== undefined} eventId={eventId} quiz={z} closed={closed} busy={busy} run={run} onData={setData} onEdit={() => { if (!leaveOk()) return; unsaved.current = false; setNotice(''); setEditing(z.id); }} onNotice={setNotice} />}
            </li>
          ))}
        </ul>
      )}
      {!closed && !alone && (
        <form className="row" onSubmit={create}>
          <label style={{ flex: '1 1 200px' }}>新題庫的名稱<input value={newName} maxLength={QUIZ_NAME_MAX} required onChange={(e) => setNewName(e.target.value)} placeholder="例如：暖身題" /></label>
          <button className="primary" disabled={busy || quizzes.length >= MAX_QUIZZES} style={{ alignSelf: 'end' }}>新增題庫</button>
        </form>
      )}
      {!alone && <div className="row"><button type="button" onClick={() => void run(downloadQuizTemplate)}>下載題庫範本（Excel）</button></div>}
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      {notice && <p className="notice" role="status" style={{ margin: 0 }}>{notice}</p>}
      {!alone && <QuizGames eventId={eventId} />}
    </section>
  );
}

interface QuizGame { id: string; name: string; mode: 'solo' | 'stage'; status: 'running' | 'ended'; startedAt: string; questions: number; players: number }

/** 這場活動玩過的問答：每一場可以匯出完整名次與每題明細（AC-QUZ-07）。 */
function QuizGames({ eventId }: { eventId: string }) {
  const [games, setGames] = useState<QuizGame[] | null>(null);
  const { error, busy, run } = useAsync();
  const load = useCallback(() => run(async () => setGames((await api<{ games: QuizGame[] }>(`/events/${eventId}/quiz-games`)).games)), [eventId, run]);
  useEffect(() => { void load(); }, [load]);
  if (!games) return error ? <p className="error" role="alert" style={{ margin: 0 }}>{error}</p> : null;
  return (
    <div className="stack" data-testid="quiz-games">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h3 style={{ margin: 0 }}>問答紀錄（{games.length} 場）</h3>
        <button type="button" disabled={busy} onClick={() => void load()}>重新整理</button>
      </div>
      {games.length === 0 && <p className="muted" style={{ margin: 0 }}>還沒有玩過問答。</p>}
      {games.length > 0 && (
        <ul className="quiz-list">
          {games.map((g) => {
            const when = new Date(g.startedAt).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
            return (
              <li key={g.id} className="row" style={{ justifyContent: 'space-between' }} data-testid="quiz-game-row">
                <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                  <strong>{g.name}</strong>・{g.mode === 'stage' ? `舞台模式・${g.players} 隊` : `個人模式・${g.players} 人作答`}・{g.questions} 題・{when}{g.status === 'running' ? '・進行中' : ''}
                </span>
                <button type="button" disabled={busy} onClick={() => void run(() => download(`/events/${eventId}/quiz-games/${g.id}/export`, `問答成績-${g.name}.csv`))}
                  aria-label={`匯出成績：${g.name}`}>匯出成績</button>
              </li>
            );
          })}
        </ul>
      )}
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
    </div>
  );
}

function QuizSummary({ here, eventId, quiz, closed, busy, run, onData, onEdit, onNotice }: {
  /** 在控台裡：不列別的活動（那裡只知道這一場，一個人有好幾個組織時會列錯） */ here: boolean; eventId: string; quiz: Quiz; closed: boolean; busy: boolean; run: (fn: () => Promise<void>) => Promise<void>;
  onData: (d: QuizList) => void; onEdit: () => void; onNotice: (m: string) => void;
}) {
  const [removing, setRemoving] = useState(false);
  const [copyTo, setCopyTo] = useState<{ id: string; name: string }[] | null>(null);
  const [target, setTarget] = useState('');
  const totalTime = quiz.questions.reduce((n, q) => n + q.limit, 0);
  return (
    <>
      <div className="stack" style={{ gap: 2 }}>
        <strong>{quiz.name}</strong>
        <span className="muted">{quiz.questions.length} 題{quiz.questions.length > 0 ? `・作答時間合計約 ${Math.ceil(totalTime / 60)} 分鐘` : ''}</span>
      </div>
      {removing ? (
        <div className="warn stack">
          <span>確定刪除題庫「{quiz.name}」和裡面的 {quiz.questions.length} 題？已經玩過的場次紀錄會留著。</span>
          <div className="row">
            <button className="danger" disabled={busy} onClick={() => void run(async () => { onData(await api<QuizList>(`/events/${eventId}/quizzes/${quiz.id}`, { method: 'DELETE' })); onNotice(`已刪除「${quiz.name}」。`); })}>確定刪除</button>
            <button disabled={busy} onClick={() => setRemoving(false)}>先不要</button>
          </div>
        </div>
      ) : copyTo ? (
        <div className="stack">
          <label>複製到哪一場活動
            <select value={target} onChange={(e) => setTarget(e.target.value)} aria-label="複製到哪一場活動">
              <option value="">請選擇</option>
              {copyTo.map((ev) => <option key={ev.id} value={ev.id}>{ev.name}</option>)}
            </select>
          </label>
          <div className="row">
            <button className="primary" disabled={busy || !target} onClick={() => void run(async () => {
              await api(`/events/${eventId}/quizzes/${quiz.id}/copy`, { method: 'POST', body: JSON.stringify({ to: target }) });
              onNotice(`已把「${quiz.name}」複製到「${copyTo.find((x) => x.id === target)?.name ?? ''}」。`);
              setCopyTo(null);
            })}>複製過去</button>
            <button disabled={busy} onClick={() => setCopyTo(null)}>取消</button>
          </div>
        </div>
      ) : (
        <div className="row">
          {!closed && <button disabled={busy} onClick={onEdit} aria-label={`編輯題目：${quiz.name}`}>編輯題目</button>}
          {!closed && <button disabled={busy} onClick={() => void run(async () => { onData(await api<QuizList>(`/events/${eventId}/quizzes/${quiz.id}/copy`, { method: 'POST', body: '{}' })); onNotice(`已複製「${quiz.name}」。`); })} aria-label={`複製一份：${quiz.name}`}>複製一份</button>}
          {!here && <button disabled={busy} onClick={() => void run(async () => {
            const { events } = await api<{ events: { id: string; name: string; status: string }[] }>('/events');
            const list = events.filter((ev) => ev.id !== eventId && ev.status !== 'ended' && ev.status !== 'readonly');
            if (list.length === 0) { onNotice('沒有其他還沒結束的活動可以複製過去。'); return; }
            setTarget('');
            setCopyTo(list);
          })} aria-label={`複製到其他活動：${quiz.name}`}>複製到其他活動</button>}
          {!closed && <button disabled={busy} onClick={() => setRemoving(true)} aria-label={`刪除 ${quiz.name}`}>刪除</button>}
        </div>
      )}
    </>
  );
}

function QuizEditor({ eventId, eventName, look, quiz, closed, onData, onDirty, onClose }: { eventId: string; eventName: string; look: PublicLook; quiz: Quiz; closed: boolean; onData: (d: QuizList) => void; onDirty: (dirty: boolean) => void; onClose: () => void }) {
  const [name, setName] = useState(quiz.name);
  const [list, setList] = useState<DraftQuestion[]>(() => quiz.questions.map(fromSaved));
  const [version, setVersion] = useState(quiz.version);
  const [dirty, setDirty] = useState(false);
  const [problems, setProblems] = useState<QuizImportProblem[]>([]);
  const [notice, setNotice] = useState('');
  const { error, busy, run } = useAsync();
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  useUnsaved('問答題庫', dirty);
  const fileInput = useRef<HTMLInputElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const imageFor = useRef<string | null>(null);

  const change = (key: string, patch: Partial<DraftQuestion>) => { setDirty(true); setNotice(''); setList((l) => l.map((q) => (q.key === key ? { ...q, ...patch } : q))); };
  const move = (i: number, by: -1 | 1) => { setDirty(true); setList((l) => { const n = [...l]; [n[i], n[i + by]] = [n[i + by]!, n[i]!]; return n; }); };
  const drag = useReorder(list.map((q) => q.key), (keys) => { setDirty(true); setList((l) => [...keys.flatMap((k) => l.find((q) => q.key === k) ?? []), ...l.filter((q) => !keys.includes(q.key))]); });
  /** 正在改的那一題：旁邊的預覽跟著它 */
  const [current, setCurrent] = useState<string | null>(null);
  /** 手機上按「看畫面」打開的那一題 */
  const [peek, setPeek] = useState<string | null>(null);
  const at = Math.max(0, list.findIndex((q) => q.key === current));
  const preview = (i: number) => <QuestionPreview look={look} eventName={eventName} quizName={name} q={list[i]!} idx={i} total={list.length} />;
  const remove = (key: string) => { setDirty(true); setList((l) => l.filter((q) => q.key !== key)); };
  const fresh = (d: QuizList) => {
    onData(d);
    const now = d.quizzes.find((z) => z.id === quiz.id);
    if (!now) return null;
    setVersion(now.version);
    return now;
  };
  /**
   * 換圖、移除圖片之後（只有沒修改時能按）：整份換成伺服器上最新的內容。
   * 別人在這期間改過題目的話，畫面也跟著換，下次存檔才不會用舊的清單蓋掉別人的修改。
   */
  const reloadFrom = (d: QuizList) => {
    const now = fresh(d);
    if (!now) return;
    setName(now.name);
    setList(now.questions.map(fromSaved));
  };

  function save() {
    // 先在這台電腦檢查一次，指出第幾題有問題（伺服器也會再檢查）
    for (const [i, q] of list.entries()) {
      const r = checkQuestion(toBody(q));
      if (!r.ok) { setNotice(''); void run(async () => { throw new Error(`第 ${i + 1} 題：${r.error}`); }); return; }
    }
    void run(async () => {
      try {
        let d = await api<QuizList>(`/events/${eventId}/quizzes/${quiz.id}/questions`, { method: 'PUT', body: JSON.stringify({ version, questions: list.map(toBody) }) });
        let now = fresh(d);
        if (now && name.trim() !== now.name) {
          d = await api<QuizList>(`/events/${eventId}/quizzes/${quiz.id}`, { method: 'PUT', body: JSON.stringify({ name, version: now.version }) });
          now = fresh(d);
        }
        if (now) setList(now.questions.map(fromSaved));
        setDirty(false);
        setNotice(`已儲存 ${list.length} 題。`);
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== 'quiz_changed') throw e;
        throw new Error('這份題庫剛剛被別人改過，還沒有儲存。請按「放棄修改」看最新的內容，再重新修改。');
      }
    });
  }

  function discard() {
    void run(async () => {
      const now = fresh(await api<QuizList>(`/events/${eventId}/quizzes`));
      if (!now) { onClose(); return; }
      setName(now.name);
      setList(now.questions.map(fromSaved));
      setDirty(false);
      setProblems([]);
      setNotice('已換成最新的內容。');
    });
  }

  function onImport(file: File | undefined) {
    if (!file) return;
    setProblems([]);
    setNotice('');
    void run(async () => {
      try {
        let table;
        try { table = await readTable(file); } catch (e) { throw new Error(e instanceof TableFileError ? tableFileMessage(e) : TABLE_FILE_MESSAGES.not_xlsx); }
        const { questions, problems: found } = parseQuizTable(table);
        if (found.length > 0) { setProblems(found); return; }
        if (list.length + questions.length > MAX_QUESTIONS) throw new Error(`一份題庫最多 ${MAX_QUESTIONS} 題，現在已經有 ${list.length} 題。`);
        setList((l) => [...l, ...questions.map((q) => ({ key: newKey(), kind: q.kind as QuestionKind, text: q.text, options: q.options, answer: q.answer, limit: String(q.limit), points: q.points, image: null }))]);
        setDirty(true);
        setNotice(`已從檔案加入 ${questions.length} 題，按「儲存題目」才會存。`);
      } finally {
        if (fileInput.current) fileInput.current.value = '';
      }
    });
  }

  const pickImage = (id: string) => { imageFor.current = id; imageInput.current?.click(); };
  function onImage(file: File | undefined) {
    const id = imageFor.current;
    if (!file || !id) return;
    void run(async () => {
      try {
        reloadFrom(await upload<QuizList>(`/events/${eventId}/questions/${id}/image`, await makePrizeImage(file)));
      } finally {
        if (imageInput.current) imageInput.current.value = '';
      }
    });
  }
  function dropImage(id: string) {
    void run(async () => {
      reloadFrom(await api<QuizList>(`/events/${eventId}/questions/${id}/image`, { method: 'DELETE' }));
    });
  }

  return (
    <div className="stack" data-testid="quiz-editor">
      <label>題庫名稱<input value={name} maxLength={QUIZ_NAME_MAX} disabled={closed} onChange={(e) => { setName(e.target.value); setDirty(true); }} /></label>
      <input ref={fileInput} type="file" hidden accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={(e) => onImport(e.target.files?.[0])} data-testid="quiz-import-file" />
      <input ref={imageInput} type="file" hidden accept={IMAGE_ACCEPT} onChange={(e) => onImage(e.target.files?.[0])} />
      {list.length === 0 && <p className="muted" style={{ margin: 0 }}>還沒有題目。一題一題加，或用 Excel 範本一次匯入。</p>}
      <div className="with-pv" data-only-wide="">
      <ol className="question-list" data-testid="question-list" data-reorder="">
        {list.map((q, i) => (
          <li key={q.key} data-testid="question-row" data-now={i === at || undefined} onFocus={() => setCurrent(q.key)} {...drag.item(q.key)}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <span className="row">{list.length > 1 && !busy && drag.grip(q.key)}<strong>第 {i + 1} 題</strong></span>
              <div className="row">
                <button type="button" disabled={busy || i === 0} onClick={() => move(i, -1)} aria-label={`第 ${i + 1} 題往前移`}>↑</button>
                <button type="button" disabled={busy || i === list.length - 1} onClick={() => move(i, 1)} aria-label={`第 ${i + 1} 題往後移`}>↓</button>
                <button type="button" disabled={busy} onClick={() => remove(q.key)} aria-label={`刪除第 ${i + 1} 題`}>刪除</button>
              </div>
            </div>
            <QuestionFields q={q} n={i + 1} change={(patch) => change(q.key, patch)} />
            <div className="row">
              {q.image && <img className="thumb" src={q.image} alt="" />}
              {q.id && !dirty
                ? <>
                    <button type="button" disabled={busy} onClick={() => pickImage(q.id!)} aria-label={`${q.image ? '換圖片' : '加圖片'}：第 ${i + 1} 題`}>{q.image ? '換圖片' : '加圖片'}</button>
                    {q.image && <button type="button" disabled={busy} onClick={() => dropImage(q.id!)} aria-label={`移除圖片：第 ${i + 1} 題`}>移除圖片</button>}
                  </>
                : <span className="muted">圖片：先儲存題目才能加。</span>}
              <button type="button" className="pv-peek" aria-expanded={peek === q.key} aria-label={`${peek === q.key ? '收起畫面' : '看畫面'}：第 ${i + 1} 題`} onClick={() => setPeek(peek === q.key ? null : q.key)}>{peek === q.key ? '收起畫面' : '看畫面'}</button>
            </div>
            {peek === q.key && <div className="pv-inline">{preview(i)}</div>}
          </li>
        ))}
      </ol>
      {list.length > 0 && preview(at)}
      </div>
      {problems.length > 0 && (
        <div className="warn stack" role="alert" data-testid="quiz-import-problems">
          <span>檔案裡有 {problems.length} 個問題，整份都沒有匯入。改好之後再選一次檔案：</span>
          <ul className="problems">{problems.map((p, k) => <li key={k}>第 {p.row} 列：{p.message}</li>)}</ul>
        </div>
      )}
      <div className="row">
        <button type="button" disabled={busy || list.length >= MAX_QUESTIONS} onClick={() => { const q = blank(); setDirty(true); setList((l) => [...l, q]); setCurrent(q.key); }}>加一題</button>
        <button type="button" disabled={busy} onClick={() => fileInput.current?.click()}>從 Excel 匯入</button>
      </div>
      <div className="row">
        <button type="button" className="primary" disabled={busy || !dirty} onClick={save}>儲存題目</button>
        {dirty && <button type="button" disabled={busy} onClick={discard}>放棄修改</button>}
        <button type="button" disabled={busy} onClick={() => { if (!dirty || confirm('還有沒儲存的修改，確定要關掉嗎？')) onClose(); }}>關閉</button>
      </div>
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      {notice && <p className="notice" role="status" style={{ margin: 0 }}>{notice}</p>}
    </div>
  );
}
