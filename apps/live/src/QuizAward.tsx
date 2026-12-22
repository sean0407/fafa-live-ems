import { useCallback, useEffect, useRef, useState } from 'react';
import { poolFingerprint } from '@fafa/core';
import type { DrawView, DrawWinner } from '@fafa/protocol';
import { WinnerList } from './DrawForms';

/** at：什麼時候開始的（剛結束、還沒重讀面板時沒有） */
export interface EndedGame { id: string; name: string; at?: string }
interface RankRow { id: string; rank: number; score: number; name: string | null; department: string | null; employeeNo: string | null; gone: boolean; won: { prize: string; v: boolean }[] }
interface Ranks { game: string; name: string; top: number; rows: RankRow[]; awards: { prize: string; name: string; count: number; live: number }[] }
type Post = <T>(path: string, body?: unknown) => Promise<T>;
type Failure = Error & { status?: number; code?: string };
interface Sent { epoch: number; request: string; game: string; top: number; exclude: string[]; confirm: string; name: string; provider: string | null }

/** 前幾名的選項；一次最多取前 50 名（伺服器也擋）。 */
const TOPS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15, 20, 30, 50];
/** 一次最多頒給幾位（伺服器也擋）；確認框最多列出幾個名字 */
const AWARD_MAX = 300;
const NAMES_MAX = 20;
const gameLabel = (g: EndedGame) => (g.at ? `${g.name}（${new Date(g.at).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })} 開始）` : g.name);
const personOf = (r: RankRow) => r.name ?? '（已從名單刪除）';

/**
 * 問答頒獎（AC-QUZ-09）：把一個獎頒給剛結束那一場問答的前幾名。
 * 名單由伺服器照成績算好給這裡看；送出時只送哪一場、取前幾名、不頒給誰、什麼獎，
 * 和確認的那批人的指紋；伺服器會重算一次，不是同一批人就不頒，這裡重讀名單請操作者再確認。
 * 並列的人全部列出來。已經得過這一場的獎、作廢過、已從名單刪除的人預設不勾。
 */
export function QuizAward({ games, epoch, ready, post, onFail }: {
  games: EndedGame[]; epoch: number; ready: boolean; post: Post; onFail: (e: Failure) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pick, setPick] = useState('');
  const [top, setTop] = useState(3);
  const [ranks, setRanks] = useState<Ranks | null>(null);
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  const [name, setName] = useState('');
  const [provider, setProvider] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  /** 已經頒了、舞台沒收到畫面：用同一份內容再送一次只會重送畫面 */
  const [resend, setResend] = useState<Sent | null>(null);
  const [shown, setShown] = useState<{ prize: string; name: string; winners: DrawWinner[] } | null>(null);
  /** 這一次頒獎的編號：內容一模一樣再送用同一個（伺服器不會多頒），內容改了就換新的 */
  const request = useRef<{ id: string; body: string } | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  // 新的一場結束就選它；選的那一場不在清單上了也換成最新的
  const newest = games[0]?.id ?? '';
  useEffect(() => { setPick(newest); }, [newest]);
  const game = games.some((g) => g.id === pick) ? pick : newest;

  const fail = useCallback((e: Failure) => {
    if (!alive.current) return;
    setError(e.message);
    // 沒有權限、主控權換人：整個問答面板一起處理
    if (e.status === 401 || e.status === 403 || e.code === 'control_lost') onFail(e);
  }, [onFail]);

  const call = useRef(0);
  const load = useCallback(async () => {
    const mine = ++call.current;
    setConfirming(false);
    try {
      const r = await post<Ranks>('award/ranks', { game, top });
      if (!alive.current || mine !== call.current) return;
      setRanks(r);
      setOff(new Set(r.rows.filter((x) => x.gone || x.won.length > 0).map((x) => x.id)));
    } catch (e) {
      if (mine !== call.current) return;
      setRanks(null);
      fail(e as Failure);
    }
  }, [post, game, top, fail]);
  useEffect(() => {
    if (!open || !game) return;
    setRanks(null);
    setShown(null);
    setError('');
    void load();
  }, [open, game, load]);

  // 剛改了名次或場次、新的名單還沒回來：舊的名單不能拿來頒
  const current = ranks && ranks.game === game && ranks.top === top ? ranks : null;
  const rows = current?.rows ?? [];
  const chosen = rows.filter((r) => !off.has(r.id));
  const prize = name.trim();
  const toggle = (id: string) => {
    setConfirming(false);
    setOff((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  };

  /** 名單很長時一次改很多個：on 說哪些要勾（已經從名單刪掉的不能勾） */
  const choose = (on: (r: RankRow, i: number) => boolean) => {
    setConfirming(false);
    let i = 0;
    setOff(new Set(rows.filter((r) => r.gone || !on(r, r.won.length > 0 ? -1 : i++)).map((r) => r.id)));
  };

  async function send(again?: Sent) {
    if (busy || (!again && (!current || chosen.length === 0 || !prize))) return;
    setBusy(true);
    setError('');
    try {
      const what = again ?? await (async () => {
        const body = { game, top, exclude: rows.filter((r) => off.has(r.id)).map((r) => r.id), confirm: await poolFingerprint(chosen.map((r) => r.id)), name: prize, provider: provider.trim() || null };
        const text = JSON.stringify(body);
        if (request.current?.body !== text) request.current = { id: crypto.randomUUID(), body: text };
        return { epoch, request: request.current.id, ...body };
      })();
      const r = await post<{ view: DrawView; stage: boolean }>('award/quiz', what);
      if (!alive.current) return;
      request.current = null;
      setResend(r.stage ? null : what);
      setDone(`已經把「${what.name}」頒給 ${r.view.phase === 'revealed' ? r.view.winners.filter((w) => !w.v).length : r.view.count} 位${r.stage ? '，舞台正在公布。' : '，但舞台沒有收到畫面。'}`);
      if (!again) { setName(''); setProvider(''); }
      await load();
    } catch (e) {
      const f = e as Failure;
      if (f.code === 'network') f.message = `${f.message}這一次可能已經頒了：不要改內容，直接再按一次，不會頒兩次。`;
      // 這個編號頒的已經作廢了：再頒要用新的編號
      if (f.code === 'quiz_award_voided') request.current = null;
      // 名單變了、別台先頒了、先前頒的作廢了：換成最新的，請操作者重新看過
      if (f.code === 'quiz_award_changed' || f.code === 'quiz_award_dup' || f.code === 'quiz_award_voided') void load();
      fail(f);
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  async function showWinners(p: { prize: string; name: string }) {
    setBusy(true);
    setError('');
    try {
      const r = await post<{ rounds: Extract<DrawView, { phase: 'revealed' }>[] }>('draw/winners', { prize: p.prize });
      if (alive.current) setShown({ ...p, winners: r.rounds.flatMap((x) => x.winners) });
    } catch (e) { fail(e as Failure); } finally { if (alive.current) setBusy(false); }
  }
  async function voidWinner(winner: string, reason: string, returnToPool: boolean) {
    if (busy || !shown) return;
    setBusy(true);
    setError('');
    try {
      const r = await post<{ view: DrawView }>('draw/void', { winner, epoch, reason, returnToPool });
      if (!alive.current) return;
      // 作廢之後再頒同樣的內容是新的一次：不能沿用沒收到回應的那個編號（伺服器會當成重送）
      request.current = null;
      setResend(null);
      if (r.view.phase === 'revealed') setShown({ ...shown, winners: r.view.winners });
      await load();
    } catch (e) { fail(e as Failure); } finally { if (alive.current) setBusy(false); }
  }

  if (games.length === 0) return null;
  if (!open) return <div className="row"><button disabled={!ready} onClick={() => { setDone(''); setOpen(true); }} data-testid="quiz-award-open">頒獎給前幾名</button></div>;
  const disabled = !ready || busy;
  return (
    <div className="draw-form stack quiz-award" data-testid="quiz-award">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <strong>頒獎給前幾名</strong>
        <button disabled={busy} onClick={() => setOpen(false)}>關閉</button>
      </div>
      {done && <p className="notice" role="status" style={{ margin: 0 }} data-testid="quiz-award-done">{done}</p>}
      {resend && <div className="row"><button disabled={disabled} onClick={() => void send(resend)}>重送到舞台</button></div>}
      {games.length > 1 ? (
        <label>哪一場問答
          <select value={game} disabled={busy} onChange={(e) => setPick(e.target.value)} data-testid="quiz-award-game">
            {games.map((g) => <option key={g.id} value={g.id}>{gameLabel(g)}</option>)}
          </select>
        </label>
      ) : <p className="muted" style={{ margin: 0 }}>{gameLabel(games[0]!)}</p>}
      {ranks && ranks.awards.length > 0 && (
        <div className="stack" style={{ gap: 6 }} data-testid="quiz-award-past">
          <span>這一場已經頒過（可以再頒別的獎，同一個人不會重複得同一個獎）：</span>
          {ranks.awards.map((a) => (
            <div className="row" key={a.prize}>
              <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>「{a.name}」{a.live} 位{a.live < a.count ? `（另有 ${a.count - a.live} 位已作廢）` : ''}</span>
              <button disabled={disabled} onClick={() => void showWinners(a)} aria-label={`「${a.name}」的得獎者／作廢`}>得獎者／作廢</button>
            </div>
          ))}
        </div>
      )}
      {shown && (
        <div className="stack" data-testid="quiz-award-winners">
          <span className="muted">「{shown.name}」的得獎者</span>
          <WinnerList winners={shown.winners} disabled={disabled} onVoid={(w, reason, back) => void voidWinner(w, reason, back)} />
        </div>
      )}
      <div className="draw-fields">
        <label>取前幾名
          <select value={top} disabled={busy} onChange={(e) => setTop(Number(e.target.value))} data-testid="quiz-award-top">
            {TOPS.map((n) => <option key={n} value={n}>前 {n} 名</option>)}
          </select>
        </label>
        <label>獎項名稱<input maxLength={60} value={name} disabled={busy} onChange={(e) => { setName(e.target.value); setConfirming(false); }} placeholder="例如：問答冠軍獎" /></label>
        <label>提供者（可不填）<input maxLength={60} value={provider} disabled={busy} onChange={(e) => { setProvider(e.target.value); setConfirming(false); }} /></label>
      </div>
      {!current && !error && <p className="muted" style={{ margin: 0 }} role="status">讀取名次中…</p>}
      {current && rows.length === 0 && <p className="muted" style={{ margin: 0 }}>這一場沒有人得分，沒有名次可以頒。</p>}
      {current && rows.length > top && <p className="warn" style={{ margin: 0 }} data-testid="quiz-award-tie">第 {rows[rows.length - 1]!.rank} 名有人並列，前 {top} 名一共 {rows.length} 位，都列在下面。不想全部頒，就取消勾選。</p>}
      {rows.length > 10 && (
        <div className="row" data-testid="quiz-award-bulk">
          <button type="button" disabled={disabled} onClick={() => choose(() => true)}>全部勾選</button>
          <button type="button" disabled={disabled} onClick={() => choose(() => false)}>全部取消</button>
          {rows.length > AWARD_MAX && <button type="button" disabled={disabled} onClick={() => choose((_, i) => i >= 0 && i < AWARD_MAX)}>勾還沒得獎的前 {AWARD_MAX} 位</button>}
        </div>
      )}
      {chosen.length > AWARD_MAX && <p className="warn" style={{ margin: 0 }} data-testid="quiz-award-many">一次最多頒給 {AWARD_MAX} 位，現在勾了 {chosen.length} 位。請分幾次頒：頒過的人下一次預設不勾。</p>}
      {rows.length > 0 && (
        <ul className="team-list" data-testid="quiz-award-rows">
          {rows.map((r) => (
            <li key={r.id} data-rank={r.rank}>
              <label className="team-pick">
                <input type="checkbox" checked={!off.has(r.id)} disabled={disabled || r.gone} onChange={() => toggle(r.id)} />
                <span className="team-name">第 {r.rank} 名 <strong>{personOf(r)}</strong>{(r.department || r.employeeNo) && <span className="muted">（{[r.department, r.employeeNo].filter(Boolean).join('・')}）</span>}</span>
              </label>
              <span className="team-total">{r.score} 分</span>
              {r.won.length > 0 && <span className="muted quiz-won">{r.won.map((w) => `${w.v ? '已作廢' : '已得'}「${w.prize}」`).join('、')}</span>}
            </li>
          ))}
        </ul>
      )}
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      {confirming ? (
        <div className="warn stack" data-testid="quiz-award-confirm">
          <span>要把「{prize}」頒給這 <strong>{chosen.length}</strong> 位：{chosen.slice(0, NAMES_MAX).map((r) => `第 ${r.rank} 名 ${personOf(r)}`).join('、')}{chosen.length > NAMES_MAX ? `…等 ${chosen.length} 位（完整名單是上面打勾的人）` : ''}。舞台會馬上公布，得獎的人手機會收到通知。</span>
          <div className="row">
            <button className="primary" disabled={disabled} onClick={() => void send()}>確定頒獎</button>
            <button disabled={busy} onClick={() => setConfirming(false)}>先不要</button>
          </div>
        </div>
      ) : rows.length > 0 && (
        <div className="row">
          <button className="primary" disabled={disabled || chosen.length === 0 || chosen.length > AWARD_MAX || !prize} onClick={() => { setDone(''); setConfirming(true); }} data-testid="quiz-award-ask">頒給 {chosen.length} 位</button>
          {!prize && <span className="muted">先填獎項名稱</span>}
        </div>
      )}
    </div>
  );
}
