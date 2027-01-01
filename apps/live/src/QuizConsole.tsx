import { useContext, createContext, useCallback, useEffect, useRef, useState } from 'react';
import { GROUP_MIN, primaryAction, type QuizCommand, type RankView } from '@fafa/core';
import { optionLook } from '@fafa/core/quiz-look';
import { cutQuizName } from '@fafa/core/winner';
import type { QuizPhase, QuizView, TeamView } from '@fafa/protocol';
import { FatalConnectError } from '@fafa/protocol/client';
import { livePost } from './token';
import { groupsMoreText } from '@fafa/ui/stage-quiz';
import { QuizAward, type EndedGame } from './QuizAward';
import { AirSlot, CueSlot, useAirNeed, useDesk, useWant } from './Desk';
import { QuizBank } from './QuestionList';
import { WorkPanel } from './Work';
import { TeamPanel, type TeamSend } from './TeamConsole';

/** tablesClash：桌次轉成桌名後會撞名，排不出各桌平均。depts：有幾個部門。games：最近結束、可以頒獎的個人模式問答。 */
interface Board { epoch: number; status: string; tables: number; tablesClash?: boolean; depts?: number; games?: EndedGame[]; quizzes: { id: string; name: string; count: number }[] }
type Failure = Error & { status?: number; code?: string };

export const QUIZ_PHASE_LABELS: Record<QuizPhase, string> = {
  lobby: '大廳（還沒出題）', ready: '預備倒數', open: '作答中', closing: '時間到，收答案中', closed: '已截止',
  reveal: '公布答案', board: '排行榜', podium: '頒獎台', ended: '已結束',
};

/** 一次只能有一場問答：進行中時預覽就是它自己 */
const RUNNING = '正在進行';

/** 每秒重畫幾次倒數（只在有倒數的階段）。 */
function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    // 一進入倒數就先對時，不要先閃一下上一次留下的時間
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

/** 控台這場活動的主題（Console 提供）：選項色跟舞台同一組。 */
export const ConsoleTheme = createContext<string | undefined>(undefined);

export function OptionChip({ i, text, state }: { i: number; text: string; state?: 'right' | 'wrong' }) {
  const look = optionLook(i, useContext(ConsoleTheme));
  return (
    <span className="qopt" data-state={state} style={{ '--opt-bg': look.bg, '--opt-fg': look.fg } as React.CSSProperties}>
      <span className="qopt-letter">{look.letter}</span>
      <span className="qshape" data-shape={look.shape} aria-hidden="true" />
      <span className="qopt-text">{text}</span>
    </span>
  );
}

/**
 * 舞台顯示哪一種排行（AC-QUZ-09）：個人、各桌平均、各部門平均；結束後多一個「結束畫面」。
 * 名單上沒有桌次或部門就沒有那個選項。只換舞台的畫面，不影響計分與流程。
 */
function RankPicker({ view, board, ready, drawing, show }: { view: QuizView; board: Board; ready: boolean; drawing: boolean; show: (by: RankView | null) => void }) {
  const ended = view.phase === 'ended';
  const tables = board.tables > 0 && !board.tablesClash;
  const depts = (board.depts ?? 0) > 0;
  if (!ended && !tables && !depts && !board.tablesClash) return null;
  const now = view.by ?? (ended ? null : 'person');
  const options: [RankView | null, string, boolean][] = [[null, '結束畫面', ended], ['person', '個人排行', true], ['table', '各桌平均', tables], ['dept', '各部門平均', depts]];
  return (
    <div className="stack" style={{ gap: 6 }} data-testid="quiz-rank-picker">
      <span>舞台顯示</span>
      <div className="scenes" role="group" aria-label="舞台顯示的排行">
        {options.filter(([, , on]) => on).map(([by, label]) => <button key={label} aria-pressed={now === by} disabled={!ready || drawing} onClick={() => show(by)}>{label}</button>)}
      </div>
      {drawing && <span className="muted" data-testid="quiz-rank-hold">有抽獎還沒揭曉，揭曉後才能換舞台的排行。</span>}
      {board.tablesClash && <span className="muted">名單上的桌次有重複（例如「5」和「第 5 桌」）或超過 20 字，不能排各桌平均。</span>}
      {view.groups && (view.groups.length === 0 ? <span className="muted">還沒有平均分：至少要 {GROUP_MIN} 人作答，而且有人得分。</span> : (
        <ol className="quiz-board" data-testid="quiz-groups">
          {view.groups.map((r) => <li key={r.n}><span>{r.r}.</span> <span>{r.n}（{r.c} 人）</span> <strong>{r.s.toFixed(1)}</strong></li>)}
        </ol>
      ))}
      {groupsMoreText(view) && <span className="muted">{groupsMoreText(view)}</span>}
    </div>
  );
}

/**
 * 控台的問答面板（AC-QUZ-06）：選題庫開始、下一步、取消預備倒數、提前結束本題、作廢本題、結束。
 * 每個指令都帶著這台看到的步驟編號：連點兩下、或兩台控台同時按，只有第一下會做。
 * 正解只有控台看得到（舞台與手機要到公布答案）。
 */
export function QuizConsole({ show: shown, eventId, online, view, team: live, skew, drawing, gaming, getToken, onDenied, changed = 0, onBank }: {
  /** 題庫在別的地方變了（補傳了離線時改的順序）：變了就重讀 */ changed?: number | string;
  /** 在這裡改了題庫 */ onBank?: (quiz: string, sorted: boolean) => void;
  /** 操作區現在是不是問答；不是的話只是藏起來 */
  show: boolean;
  /** drawing：有抽獎還沒揭曉 */
  eventId: string; online: boolean; drawing: boolean; /** 不用手機的團康遊戲還在進行 */ gaming: boolean; view: QuizView | null; team: TeamView | null; skew: number; getToken: () => Promise<string>;
  /** 伺服器說沒有權限了：外面的舞台縮圖也要收起來 */
  onDenied?: (no: boolean) => void;
}) {
  const desk = useDesk();
  const [board, setBoard] = useState<Board | null>(null);
  const [pick, setPick] = useState('');
  useWant('quiz', setPick);
  // 開始前的選項：模式（個人／舞台）、排行榜列幾名、舞台模式的隊伍（依桌次或自訂）
  const [mode, setMode] = useState<'solo' | 'stage'>('solo');
  const [top, setTop] = useState<5 | 10>(5);
  const [teamSource, setTeamSource] = useState<'tables' | 'custom'>('tables');
  const [teamText, setTeamText] = useState('');
  const [teamAhead, setTeamAhead] = useState<TeamView | null>(null);
  // 舞台模式的畫面：即時訊息與自己指令的回應，誰的步驟比較新用誰的
  const team = teamAhead && live && teamAhead.game === live.game && teamAhead.step > live.step ? teamAhead : live;
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [gone, setGone] = useState(false);
  const refused = useRef(false);
  const [confirm, setConfirm] = useState<null | 'void' | 'end'>(null);
  /** 這一次「開始」的編號：沒收到回應再按，用同一個編號，不會開第二場。換了題庫或選項就換編號。 */
  const request = useRef<{ id: string; key: string } | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const post = useCallback(async <T,>(path: string, body: unknown = {}) => livePost<T>(eventId, path.includes('/') ? path : `quiz/${path}`, body, getToken()), [eventId, getToken]);
  const fail = useCallback((e: Failure) => {
    if (!alive.current) return;
    setError(e.message);
    if (e.status === 401 || e.status === 403 || e instanceof FatalConnectError) { refused.current = true; setGone(true); onDenied?.(true); }
  }, [onDenied]);
  const load = useCallback(async () => {
    try {
      const b = await post<Board>('board');
      if (!alive.current) return;
      if (!refused.current) onDenied?.(false);
      setBoard(b);
      // 選好的題庫被刪掉時留著原本的選擇，請操作的人重新選，不默默換成別的
      setPick((p) => (p ? p : b.quizzes.find((z) => z.count > 0)?.id ?? ''));
    } catch (e) { fail(e as Failure); }
  }, [post, fail, onDenied]);
  const soloRunning = !!view && view.phase !== 'ended';
  const teamRunning = !!team && team.phase !== 'ended';
  useAirNeed('quiz', soloRunning || teamRunning ? 'act' : null);
  // 一連上就讀（進行中重新整理控台也要有主控權編號，不然按鈕都沒作用）；之後每 15 秒、回到分頁時再讀
  useEffect(() => {
    if (!online || gone) return;
    void load();
    const t = setInterval(() => void load(), 15_000);
    const onShow = () => { if (document.visibilityState === 'visible') void load(); };
    document.addEventListener('visibilitychange', onShow);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', onShow); };
  }, [online, gone, load, changed]);
  // 換了階段：收掉確認框
  const step = (view?.step ?? 0) + (team?.step ?? 0);
  useEffect(() => setConfirm(null), [step]);

  const teamNames = teamText.split('\n').map((t) => t.trim()).filter((t) => t !== '');
  async function start() {
    if (!board || !pick) return;
    // 名單上不到 2 桌時只能自訂隊名
    const custom = teamSource === 'custom' || board.tables < 2;
    const options = mode === 'solo' ? { mode, top } : { mode, ...(custom ? { teams: teamNames } : {}) };
    const key = JSON.stringify({ pick, ...options });
    if (request.current?.key !== key) request.current = { id: crypto.randomUUID(), key };
    setBusy(true);
    setError('');
    try {
      await post('start', { quiz: pick, epoch: board.epoch, request: request.current.id, ...options });
      request.current = null;
    } catch (e) {
      const f = e as Failure;
      // 明確被拒絕（不是連不上）：這個編號用掉了，下次按開始換新的
      if (f.status && f.status >= 400 && f.status < 500 && f.status !== 429) request.current = null;
      if (f.code === 'control_lost') void load();
      fail(f);
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  async function command(cmd: QuizCommand) {
    if (!view || !board) return;
    setBusy(true);
    setError('');
    setConfirm(null);
    try {
      await post('command', { game: view.game, cmd, step: view.step, total: view.total, epoch: board.epoch });
    } catch (e) {
      const f = e as Failure;
      // 步驟編號舊了：畫面會跟著房間的即時訊息更新，請操作者看過再按
      if (f.code === 'control_lost') void load();
      fail(f);
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  /** 舞台換一種排行（null 是原本的畫面）；畫面跟著房間的即時訊息更新 */
  async function show(by: RankView | null) {
    if (!view || !board) return;
    setBusy(true);
    setError('');
    try {
      await post('show', { game: view.game, by, epoch: board.epoch });
    } catch (e) {
      const f = e as Failure;
      if (f.code === 'control_lost') void load();
      fail(f);
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  const awardFail = useCallback((e: Failure) => { if (e.code === 'control_lost') void load(); fail(e); }, [load, fail]);

  const sendTeam: TeamSend = async (body) => {
    if (!team || !board) return;
    setBusy(true);
    setError('');
    try {
      const r = await post<{ view: TeamView }>('team/command', { game: team.game, step: team.step, total: team.total, epoch: board.epoch, ...body });
      // 回應比即時訊息先到時先用回應的（連按加減分才不會用到舊的步驟編號）
      if (alive.current && r?.view) setTeamAhead(r.view);
    } catch (e) {
      const f = e as Failure;
      if (f.code === 'control_lost') void load();
      fail(f);
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const now = useNow(view?.phase === 'ready' || view?.phase === 'open');
  const serverNow = now + skew;
  if (gone) return <WorkPanel show={shown} label="問答"><div className="side"><p className="error" role="alert" style={{ margin: 0 }}>{error}</p></div></WorkPanel>;

  const main = view && soloRunning ? primaryAction(view) : null;
  // 還沒讀到主控權編號：按了也送不出去，先不給按
  const ready = online && !busy && !!board;
  const canVoid = view && (view.phase === 'reveal' || view.phase === 'board') && !view.voided && view.q?.points !== 'none';
  const canEnd = view && soloRunning && !['open', 'closing', 'podium'].includes(view.phase);
  const secondsLeft = (until?: number) => (until ? Math.max(0, Math.ceil((until - serverNow) / 1000)) : 0);
  const q = view?.q;
  // 剛結束的這一場排在最前面（面板 15 秒才重讀一次，不等它）
  const justEnded = view?.phase === 'ended' && !!view.board?.length && !board?.games?.some((g) => g.id === view.game) ? [{ id: view.game, name: view.name }] : [];
  const awardGames: EndedGame[] = [...justEnded, ...(board?.games ?? [])];

  const bankOf = (v: { game: string; idx: number; total: number; phase: string }) => board && online && <QuizBank eventId={eventId} game={{ id: v.game, mark: `${v.idx}:${v.total}:${v.phase === 'podium' || v.phase === 'final'}` }} epoch={board.epoch} post={post} />;
  /** 還不能開始的原因，直接寫在大按鈕上 */
  const picked = board?.quizzes.find((z) => z.id === pick);
  const startWhy = gaming ? '遊戲還在進行，結束後才能開始' : !board ? '讀取題庫中⋯' : board.status === 'draft' ? '開放報到後才能開始問答' : board.quizzes.length === 0 ? '還沒有題庫' : !pick ? '題庫裡還沒有題目' : !picked ? '選的題庫不見了，請重新選' : null;
  const problem = error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>;
  if (team && teamRunning) {
    return (
      <WorkPanel show={shown} label="問答" testid="quiz-console">
        <CueSlot tab="quiz" testid="quiz-console" button="quiz-start" name={team.name} id={team.game} view={{ scene: 'quiz', team }} why={RUNNING} onPut={() => undefined} />
        <TeamPanel testid="quiz-console" view={team} ready={online && !busy && !!board} busy={busy} send={sendTeam}
          foot={bankOf(team)}
          note={<>{!board && online && <p className="muted" style={{ margin: 0 }} role="status">讀取主控權中…</p>}{problem}</>} />
      </WorkPanel>
    );
  }
  if (view && soloRunning) {
    return (
      <WorkPanel show={shown} label="問答" testid="quiz-console">
        <CueSlot tab="quiz" testid="quiz-console" button="quiz-start" name={view.name} id={view.game} view={{ scene: 'quiz', quiz: view }} why={RUNNING} onPut={() => undefined} />
        <AirSlot tab="quiz" testid="quiz-console" inner="quiz-now" phase={view.phase}>
          <div className="row next-head">
            <strong>{view.name}{view.idx >= 0 ? `・第 ${view.idx + 1}／${view.total} 題` : `・共 ${view.total} 題`}</strong>
            <span className="tag" data-testid="quiz-phase">{QUIZ_PHASE_LABELS[view.phase]}</span>
            {view.phase === 'ready' && <strong data-testid="quiz-ready">{secondsLeft(view.at ?? view.readyUntil)} 秒後出題</strong>}
            {view.phase === 'open' && <strong data-testid="quiz-left">剩 {secondsLeft(view.end)} 秒</strong>}
            {view.count !== undefined && (view.phase === 'open' || view.phase === 'closing' || view.phase === 'closed') && <span data-testid="quiz-count">已作答 <strong>{view.count}</strong> 人</span>}
          </div>
          {main ? <button className="primary next-btn" disabled={!ready} onClick={() => void command(main.cmd)} data-testid="quiz-main">{main.label}</button>
            : <button className="primary next-btn" disabled>{QUIZ_PHASE_LABELS[view.phase]}</button>}
          <div className="row">
            {canVoid && confirm !== 'void' && <button disabled={!ready} onClick={() => setConfirm('void')}>作廢本題</button>}
            {canEnd && confirm !== 'end' && <button disabled={!ready} onClick={() => setConfirm('end')}>結束問答</button>}
          </div>
          {!board && online && <p className="muted" style={{ margin: 0 }} role="status">讀取主控權中…</p>}
          {confirm === 'void' && (
            <div className="warn stack">
              <span>作廢第 {view.idx + 1} 題？這一題大家都不計分，排行榜重算。</span>
              <div className="row">
                <button className="danger" disabled={busy} onClick={() => void command('void')}>確定作廢</button>
                <button disabled={busy} onClick={() => setConfirm(null)}>先不要</button>
              </div>
            </div>
          )}
          {confirm === 'end' && (
            <div className="warn stack">
              <span>現在結束「{view.name}」？還沒出的題目不會出。{view.idx >= 0 ? '會先顯示頒獎台。' : ''}</span>
              <div className="row">
                <button className="danger" disabled={busy} onClick={() => void command('end')}>確定結束</button>
                <button disabled={busy} onClick={() => setConfirm(null)}>先不要</button>
              </div>
            </div>
          )}
          {problem}
        </AirSlot>
        <div className="side stack">
          {!q && soloRunning && <p className="muted" style={{ margin: 0 }}>出題之後，這裡會顯示題目和各選項的人數。</p>}
          {view.voided && <p className="warn" style={{ margin: 0 }}>這一題已作廢，不計分。</p>}
          {view.missing !== undefined && view.missing > 0 && <p className="warn" style={{ margin: 0 }} data-testid="quiz-missing">有 {view.missing} 群手機的答案沒收到（連線出了問題），這些人這一題沒有分數。需要的話可以作廢本題。</p>}
          {q && (
            <div className="stack" style={{ gap: 8 }}>
              <p style={{ margin: 0, fontWeight: 700 }} data-testid="quiz-question">{q.text}</p>
              <div className="quiz-opts">
                {q.options.map((o, i) => (
                  <div key={i} className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
                    <OptionChip i={i} text={o} />
                    {view.answer === i && <span className="tag" data-testid="quiz-answer">正解</span>}
                    {view.dist && <span data-testid="quiz-dist">{view.dist[i] ?? 0} 人</span>}
                  </div>
                ))}
              </div>
              <span className="muted">{q.limit} 秒・{q.points === 'double' ? '雙倍分數' : q.points === 'none' ? '不計分' : '標準分數'}</span>
            </div>
          )}
          {view.phase === 'board' && board && <RankPicker view={view} board={board} ready={ready} drawing={drawing} show={(by) => void show(by)} />}
          {view.board && view.board.length > 0 && !view.groups && (view.phase === 'board' || view.phase === 'podium') && (
            <ol className="quiz-board" data-testid="quiz-board">
              {view.board.map((r, i) => <li key={i}><span>{r.r}.</span> <span>{cutQuizName(r.n)}</span> <strong>{r.s}</strong></li>)}
            </ol>
          )}
          {bankOf(view)}
        </div>
      </WorkPanel>
    );
  }
  return (
    <WorkPanel show={shown} label="問答" testid="quiz-console">
      <CueSlot id={picked?.id ?? null} tab="quiz" testid="quiz-console" button="quiz-start" name={picked?.name ?? null} why={startWhy} disabled={!online || busy} onPut={() => void start()}
        note={picked && <>{picked.count} 題，{mode === 'solo' ? '每人用手機作答' : '各桌舉牌作答'}</>}
        view={!picked ? null : mode === 'solo' ? { scene: 'quiz', quiz: { game: '', name: picked.name, total: picked.count, step: 0, phase: 'lobby', idx: -1, round: 0 } }
          : { scene: 'quiz', team: { game: '', name: picked.name, total: picked.count, step: 0, phase: 'lobby', idx: -1, teams: teamSource === 'custom' || (board?.tables ?? 0) < 2 ? teamNames : Array.from({ length: board?.tables ?? 0 }, () => ''), totals: [] } }}>
        {problem}
      </CueSlot>
      <div className="side stack">
        {view?.phase === 'ended' && <p className="notice" role="status" style={{ margin: 0 }}>「{view.name}」已經結束。</p>}
        {view?.phase === 'ended' && desk.scene !== 'quiz' && <div className="row"><button disabled={!desk.canPut || drawing} onClick={() => desk.put('quiz')} data-testid="quiz-back">大螢幕換回這場的結果</button></div>}
        {view?.phase === 'ended' && !!view.board?.length && board && <RankPicker view={view} board={board} ready={ready} drawing={drawing} show={(by) => void show(by)} />}
        {board && <QuizAward games={awardGames} epoch={board.epoch} ready={ready} post={post} onFail={awardFail} />}
        {team?.phase === 'ended' && <p className="notice" role="status" style={{ margin: 0 }}>「{team.name}」已經結束。</p>}
        {board && board.quizzes.length === 0 && <p className="muted" style={{ margin: 0 }}>這場活動還沒有題庫。按「修改內容」新增；彩排中請先回「設定」。</p>}
        {board && board.quizzes.length > 0 && (
          <div className="stack">
            <label>題庫
              <select value={pick} onChange={(e) => { desk.open('quiz'); setPick(e.target.value); }} data-testid="quiz-pick">
                {pick && !picked && <option value={pick} disabled>請重新選題庫</option>}
                {board.quizzes.map((z) => <option key={z.id} value={z.id} disabled={z.count === 0}>{z.name}（{z.count} 題）</option>)}
              </select>
            </label>
            {picked && online && <QuizBank eventId={eventId} quiz={picked.id} epoch={board.epoch} post={post} changed={(id, sorted) => { void load(); onBank?.(id, sorted); }} />}
            <fieldset className="stack" style={{ gap: 6 }}>
              <legend>玩法</legend>
              <label className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
                <input type="radio" name="quiz-mode" checked={mode === 'solo'} onChange={() => setMode('solo')} data-testid="quiz-mode-solo" />
                <span>個人：每人用手機作答，系統計分</span>
              </label>
              <label className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
                <input type="radio" name="quiz-mode" checked={mode === 'stage'} onChange={() => setMode('stage')} data-testid="quiz-mode-stage" />
                <span>舞台：題目出在大螢幕，各桌舉牌，這裡計分（不需要手機）</span>
              </label>
            </fieldset>
            {mode === 'solo' && (
              <label>每題後的排行榜
                <select value={top} onChange={(e) => setTop(Number(e.target.value) === 10 ? 10 : 5)} data-testid="quiz-top">
                  <option value={5}>前 5 名</option>
                  <option value={10}>前 10 名</option>
                </select>
              </label>
            )}
            {mode === 'stage' && (
              <fieldset className="stack" style={{ gap: 6 }}>
                <legend>隊伍</legend>
                <label className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
                  <input type="radio" name="quiz-teams" checked={teamSource === 'tables'} disabled={board.tables < 2} onChange={() => setTeamSource('tables')} data-testid="quiz-teams-tables" />
                  <span>依桌次（名單上有 {board.tables} 桌）</span>
                </label>
                <label className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
                  <input type="radio" name="quiz-teams" checked={teamSource === 'custom' || board.tables < 2} onChange={() => setTeamSource('custom')} data-testid="quiz-teams-custom" />
                  <span>自訂隊名</span>
                </label>
                {(teamSource === 'custom' || board.tables < 2) && (
                  <label>隊名（一行一隊，2 到 60 隊）
                    <textarea rows={4} value={teamText} onChange={(e) => { setTeamText(e.target.value); setTeamSource('custom'); }} data-testid="quiz-team-names" />
                  </label>
                )}
              </fieldset>
            )}
          </div>
        )}
      </div>
    </WorkPanel>
  );
}
