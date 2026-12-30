import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { offlineStageBoard, reconcileHref, TEAM_GAME_NAMES, type TeamGame } from '@fafa/core';
import type { DrawView, OfflineSource, PartyView, StageBoard, TeamView } from '@fafa/protocol';
import { SONG_SETUP, SONG_WHAT, SongArt, songCue, SongPick, SongRun, songWhy, useLocalSong, type SongSetup } from './SongGame';
import { PARTY_NAMES } from '@fafa/core/party';
import type { OwnSong } from '@fafa/core/music';
import { DrawPanel } from './Draw';
import { CueSlot, useAirNeed, useDesk, useWant } from './Desk';
import { byOrder } from '@fafa/ui/reorder';
import type { BankQuestion, OrderOf } from './orders';
import { QuestionList } from './QuestionList';
import { WorkPanel, type WorkTab } from './Work';
import { TeamPanel, type TeamSend } from './TeamConsole';
import { TEAM_WHAT, TeamArt, TeamPick, teamCueView, teamNames } from './TeamGame';
import { syncControl, type SyncResult } from './control-sync';
import { livePost } from './token';
import { loadControl } from './control-store';
import { deviceId } from './device';
import { backupDue, blocked, consoleResume, PACK_BEHIND, createEngine, rawBackup, stageTeam, type ClaimRow, type EngineSnapshot, type Failure } from './offline-engine';
import type { LocalEvent } from './offline-store';

interface TeamBoard { quizzes: { id: string; name: string; questions: number }[]; games: { id: string; name: string; game: TeamGame; questions: number }[]; tables: string[]; view: TeamView | null; last: TeamView | null }

/**
 * 離線進行時控台的操作區（AC-OFF-05、08、10）：抽獎（同一個面板，請求改由這台處理）、領獎核銷、舞台模式問答、備份。
 * 這裡做的每件事都寫成這台的離線紀錄，回到線上後補傳。
 */
export function OfflinePanels({ songs, onSong, onSongScene, saveOrders, eventId, local, source, epoch, draw, onDraw, onQuiz, onQuizNext, resetDraw, onStage, pausedGame, tab, notes, held, onBackupDue }: {
  /** 這台電腦上自己的音樂（前奏搶答用） */ songs: OwnSong[]; /** 離線的前奏搶答現在的樣子 */ onSong: (v: PartyView | null) => void; /** 前奏搶答往下走：大螢幕換到遊戲 */ onSongScene: (start: boolean) => void;
  /** 大螢幕正在放救場畫面 */ held: boolean;
  /** 在這台記下新的順序，回到線上後補傳 */ saveOrders: (of: OrderOf, ids: string[], was: string[]) => Promise<void>;
  eventId: string; local: LocalEvent; source: OfflineSource; epoch: number;
  draw: DrawView | null; onDraw: (view: DrawView | null, base?: number) => void;
  /** 開始了一場問答：大螢幕換到問答 */
  onQuiz: () => void;
  /** 問答往下走一步：大螢幕停在別的畫面就換回問答（救場、全黑、轉動中的抽獎不動） */ onQuizNext: () => void;
  /** 剛進來（切到離線、或離線中重開瀏覽器）：把抽獎畫面換成這台紀錄算出來的 */
  resetDraw: (view: DrawView | null) => void;
  /** 舞台視窗要顯示的抽獎與問答畫面 */
  onStage: (v: { draw: DrawView | null; team: TeamView | null; board: StageBoard | null }) => void;
  /** 切到離線時線上正在進行的問答（名稱）；沒有是 null */
  pausedGame: string | null;
  tab: WorkTab;
  /** 提醒放在控台上方的這一塊（操作區裡放的是面板） */
  notes: HTMLElement | null;
  /** 剛抽完一輪、還沒備份 */
  onBackupDue: (due: boolean) => void;
}) {
  const now = useRef({ local, source, epoch });
  now.current = { local, source, epoch };
  const engine = useMemo(() => createEngine({
    eventId, device: deviceId(), local: () => now.current.local, source: () => now.current.source, epoch: () => now.current.epoch,
  }), [eventId]);
  const [snap, setSnap] = useState<EngineSnapshot | null>(null);
  const [error, setError] = useState('');
  const resumed = useRef(false);
  const resetRef = useRef(resetDraw);
  resetRef.current = resetDraw;

  const refresh = useCallback(async () => {
    try {
      const s = await engine.snapshot();
      setSnap(s);
      setError('');
      if (!resumed.current) { resumed.current = true; resetRef.current(consoleResume(s)); }
    } catch (e) { setError((e as Error).message); }
  }, [engine]);
  // 同一台電腦開了兩個控台視窗：另一個視窗寫了紀錄，這個視窗也要跟上（不然它的舊畫面會被送去舞台）
  useEffect(() => {
    void refresh();
    const ch = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(`fafa-control:${eventId}`);
    if (ch) ch.onmessage = () => { void engine.snapshot().then((s) => { setSnap(s); resetRef.current(consoleResume(s)); }, () => undefined); };
    const off = engine.onChange(() => { void refresh(); ch?.postMessage('changed'); });
    return () => { off(); ch?.close(); };
  }, [engine, refresh, eventId]);
  // 離線資料包更新了（切離線前最後一次下載）或報到資料來源換了：重算
  const packAt = local.pack.at;
  useEffect(() => { void refresh(); }, [packAt, source, refresh]);

  // 舞台視窗跟著這台：轉動中的補上動畫用的名字
  const stage = useRef(onStage);
  stage.current = onStage;
  const team = snap ? stageTeam(snap) : null;
  const teamKey = team ? `${team.game}:${team.step}` : '';
  // 抽獎規則與得獎者總覽（AC-DRW-13）：這台的紀錄算的；紀錄或離線資料一變就重算
  const rules = local.pack.look.rules ?? null;
  const claim = local.pack.look.claim ?? null;
  const board = useMemo(() => (snap ? offlineStageBoard(snap.state, rules, claim) : null), [snap, rules, claim]);
  useEffect(() => {
    let stop = false;
    void engine.stageDraw(draw).then((d) => { if (!stop) stage.current({ draw: d, team, board }); }, () => { if (!stop) stage.current({ draw, team, board }); });
    return () => { stop = true; };
  }, [engine, draw, teamKey, board]);

  const orderKey = JSON.stringify(local.orders ?? null);
  const local$ = useCallback(<T,>(path: string, body?: unknown) => engine.call<T>(path, body), [engine]);
  const noToken = useCallback(async () => '', []);
  const ready = snap !== null;
  const due = snap !== null && backupDue(snap).round;
  useEffect(() => { onBackupDue(due); }, [due, onBackupDue]);
  useEffect(() => () => onBackupDue(false), [onBackupDue]);
  const warnings = (
    <>
      {error && <p className="error" role="alert" style={{ margin: 0 }} data-testid="offline-engine-error">{error}</p>}
      {snap?.packBehind && <p className="error" role="alert" style={{ margin: 0 }} data-testid="offline-pack-behind">{PACK_BEHIND}</p>}
      {snap && !snap.packBehind && blocked(snap) && (
        <p className="error" role="alert" style={{ margin: 0 }} data-testid="offline-chain-broken">這台電腦上的離線紀錄不連續或接不上（可能被改過、沒存完整，或和剛更新的離線資料對不起來）。請先匯出一份，並盡快回到線上處理；在那之前不能再抽獎、領獎或計分。</p>
      )}
      {snap && snap.stale > 0 && (
        <p className="warn" role="status" style={{ margin: 0 }} data-testid="offline-stale-epoch">這台電腦有 {snap.stale} 筆離線紀錄是先前當主控時留下的（之後主控換過手），還沒補傳。那些已經揭曉的結果仍然算在名額與獎池裡；當時還沒揭曉的抽獎與沒結束的問答不能接著做，請取消後重來。</p>
      )}
      {pausedGame && (
        <p className="warn" role="status" style={{ margin: 0 }} data-testid="offline-paused-game">線上的「{pausedGame}」問答進行到一半：離線時不能繼續（答案與分數在伺服器上）。回到線上後可以接著進行或結束；離線時可以在「問答」另外開一場舞台模式問答。</p>
      )}
    </>
  );
  return (
    <div className="work-off" data-testid="offline-area" data-records={snap?.records.length ?? 0}>
      {notes && createPortal(warnings, notes)}
      {ready && <>
      <OfflineTeam onStart={onQuiz} onNext={onQuizNext} show={tab === 'quiz'} call={local$} epoch={epoch} changed={`${snap.records.length}:${packAt}:${orderKey}`}
        questions={(id) => byOrder((local.pack.quizzes.find((z) => z.id === id)?.questions ?? []) as unknown as (BankQuestion & { id: string })[], local.orders?.quizzes?.[id]?.ids)}
        saveOrder={(id, ids, was) => saveOrders({ quiz: id }, ids, was)} />
      {local.pack.party && <OfflineGame eventId={eventId} songs={songs} onSong={onSong} onSongScene={onSongScene} onStart={onQuiz} onNext={onQuizNext} show={tab === 'party'} call={local$} epoch={epoch} changed={`${snap.records.length}:${packAt}`} />}
      <DrawPanel changed={orderKey} saveOrder={(ids, was) => saveOrders('prizes', ids, was)} show={tab === 'draw'} eventId={eventId} online draw={draw} onDraw={onDraw} getToken={noToken} local={local$} epoch={epoch} clock="local" held={held} />
      <OfflineClaims show={tab === 'claim'} call={local$} epoch={epoch} changed={`${snap.records.length}:${packAt}`} />
      </>}
      {ready && <BackupCard snap={snap} engine={engine} hasKey={!!local.pack.controlKey} />}
    </div>
  );
}

function download(f: { text: string; name: string }) {
  const url = URL.createObjectURL(new Blob([f.text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = f.name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** 備份：匯出這台的離線紀錄。每完成一輪抽獎還沒備份就提醒（AC-OFF-10）。 */
function BackupCard({ snap, engine, hasKey }: { snap: EngineSnapshot; engine: ReturnType<typeof createEngine>; hasKey: boolean }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  /** 剛匯出、還沒確認存好的那一份 */
  const [made, setMade] = useState<{ seq: number; name: string } | null>(null);
  const due = backupDue(snap);
  async function confirm() {
    if (!made) return;
    setBusy(true);
    try { await engine.confirmBackup(made.seq); setMade(null); setNote(`已記下：備份到第 ${made.seq} 筆（${made.name}）。`); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  async function save() {
    setBusy(true);
    setError('');
    try {
      const f = await engine.backup();
      download(f);
      setMade(f.rescue ? null : { seq: f.seq, name: f.name });
      setNote(f.rescue
        ? `紀錄有問題，已經把這台存的 ${f.count} 筆原樣匯出（${f.name}）。這不是一般的備份檔，請交給負責的人處理；檔案裡有得獎者的姓名、員工編號與部門。`
        : `已匯出 ${f.count} 筆紀錄（${f.name}）。請把檔案留在這台電腦或隨身碟，不要傳給別人，也不要打開看：裡面有得獎者的姓名、員工編號與部門，還沒揭曉的那一輪的結果也在裡面。`);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  return (
    <section className="card stack work-backup" data-testid="offline-backup" data-due={due.count} data-remind={due.round}>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0 }}>離線紀錄備份</h2>
        <span className="tag offline-tag">離線產生</span>
      </div>
      <p className="muted" style={{ margin: 0 }} data-testid="offline-backup-count">
        這台電腦有 {snap.records.length} 筆離線紀錄{snap.records.length > 0 && (due.count === 0 ? '，都已經備份。' : `，其中 ${due.count} 筆還沒備份。`)}
        {snap.meta?.backedUpAt && ` 上次備份：${new Date(snap.meta.backedUpAt).toLocaleTimeString('zh-TW', { hour12: false })}。`}
      </p>
      {due.round && <p className="warn" role="status" style={{ margin: 0 }} data-testid="offline-backup-remind">剛完成一輪抽獎，還沒備份。建議現在匯出一份：這台電腦如果壞了，離線抽出的結果只剩備份檔可以救回來。</p>}
      {!hasKey && <p className="error" style={{ margin: 0 }}>這台電腦上的離線資料是舊版，不能匯出備份。請連上網路按「立即更新離線資料」。</p>}
      <div className="row"><button disabled={busy || !hasKey} onClick={() => void save()} data-testid="offline-backup-save">匯出同步檔備份</button></div>
      {note && <p className="notice" role="status" style={{ margin: 0 }} data-testid="offline-backup-note">{note}</p>}
      {made && (
        <div className="warn row" role="status" data-testid="offline-backup-confirm">
          <span>檔案存好了嗎？（瀏覽器可能擋下載）確認後才不再提醒。</span>
          <button className="primary" disabled={busy} onClick={() => void confirm()}>已經存好</button>
        </div>
      )}
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
    </section>
  );
}

/** 離線的舞台模式問答（AC-OFF-08）：題目出在同一台電腦的舞台視窗，計分在這台。 */
function OfflineTeam({ questions, saveOrder, show, call, epoch, changed, onStart, onNext }: { questions: (quiz: string) => BankQuestion[]; saveOrder: (quiz: string, ids: string[], was: string[]) => Promise<void>; onStart: () => void; /** 出題、公布、計分之後：大螢幕停在別的畫面就換回問答（和線上由房間換的規則一樣） */ onNext: () => void; show: boolean; call: <T>(path: string, body?: unknown) => Promise<T>; epoch: number; changed: string }) {
  const [board, setBoard] = useState<TeamBoard | null>(null);
  const [pick, setPick] = useState('');
  const desk = useDesk();
  useWant('quiz', setPick);
  const [from, setFrom] = useState<'tables' | 'custom'>('tables');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try { setBoard(await call<TeamBoard>('team/board')); } catch (e) { setError((e as Error).message); }
  }, [call]);
  useEffect(() => { void load(); }, [load, changed]);
  const run = async (path: string, body: Record<string, unknown>) => {
    setBusy(true);
    setError('');
    try {
      const r = await call<Pick<TeamBoard, 'view' | 'last'>>(path, body);
      setBoard((b) => (b ? { ...b, view: r.view, last: r.last } : b));
      if (path === 'team/start') onStart();
      else if (body.cmd !== 'adjust' && r.view && r.view.phase !== 'ended') onNext();
    } catch (e) { setError((e as Failure).message); void load(); } finally { setBusy(false); }
  };
  // 不用手機的團康遊戲在「遊戲」分頁操作
  const view = board?.view && !board.view.kind ? board.view : null;
  const last = board?.last && !board.last.kind ? board.last : null;
  const playing = !!board?.view?.kind;
  const send: TeamSend = async (body) => { if (view) await run('team/command', { game: view.game, step: view.step, epoch, ...body }); };
  useAirNeed('quiz', view && view.phase !== 'ended' ? 'act' : null);
  const quiz = board?.quizzes.find((z) => z.id === pick) ?? board?.quizzes[0];
  const start = () => {
    if (!quiz) return;
    const teams = from === 'custom' ? text.split('\n') : undefined;
    void run('team/start', { quiz: quiz.id, epoch, ...(teams ? { teams } : {}) });
  };
  const heading = <div className="row" style={{ justifyContent: 'space-between' }}><h2 style={{ margin: 0 }}>問答（舞台模式）</h2><span className="tag offline-tag">離線產生</span></div>;
  const problem = error && <p className="error" role="alert" style={{ margin: 0 }} data-testid="offline-team-error">{error}</p>;
  return (
    <WorkPanel show={show} label="問答" testid="offline-team">
      {view ? <><CueSlot tab="quiz" testid="offline-team" button="offline-team-start" name={view.name} id={view.game} view={{ scene: 'quiz', team: view }} why="正在進行" onPut={() => undefined} /><TeamPanel testid="offline-team" view={view} ready={!busy} busy={busy} send={send} note={problem} head={heading} /></> : (
        <>
          <CueSlot tab="quiz" testid="offline-team" button="offline-team-start" name={quiz?.name ?? null} id={quiz?.id ?? null} disabled={busy} onPut={start} why={playing ? '遊戲還在進行，結束後才能開始' : quiz ? null : board ? '這台電腦上沒有可以用的題庫' : '讀取題庫中⋯'}
            note={quiz && <>{quiz.questions} 題，各桌舉牌作答</>}
            view={quiz ? { scene: 'quiz', team: { game: '', name: quiz.name, total: quiz.questions, step: 0, phase: 'lobby', idx: -1, teams: from === 'custom' ? text.split('\n').filter((t) => t.trim()) : board?.tables ?? [], totals: [] } } : null}>
            {problem}
          </CueSlot>
          <div className="side stack">
            {heading}
            <p className="muted" style={{ margin: 0 }}>離線時只能用舞台模式：題目出在大螢幕，各桌舉牌作答，在這裡勾選答對的隊伍。用手機作答的個人模式需要網路。</p>
            {last?.phase === 'ended' && <p className="notice" role="status" style={{ margin: 0 }} data-testid="offline-team-ended">「{last.name}」已經結束。分數已經記在這台，回到線上後補傳。</p>}
            {board && board.quizzes.length > 0 && (
              <div className="stack">
                <label>題庫
                  <select value={quiz?.id ?? ''} onChange={(e) => { desk.open('quiz'); setPick(e.target.value); }} disabled={busy} data-testid="offline-team-quiz">
                    {board.quizzes.map((z) => <option key={z.id} value={z.id}>{z.name}（{z.questions} 題）</option>)}
                  </select>
                </label>
                {quiz && (
                  <details className="clip-more" data-testid="quiz-bank">
                    <summary>看題目、換順序</summary>
                    <QuestionList key={quiz.id} questions={questions(quiz.id)} fixed={0} edit={false} save={(change) => { const was = questions(quiz.id); const ids = (l: BankQuestion[]) => l.flatMap((q) => q.id ?? []); return saveOrder(quiz.id, ids(change(was, 0)), ids(was)); }} />
                  </details>
                )}
                <fieldset className="plain stack" style={{ gap: 6 }}>
                  <label className="check"><input type="radio" name="offline-team-from" checked={from === 'tables'} onChange={() => setFrom('tables')} /> 依桌次分隊（名單上有 {board.tables.length} 桌）</label>
                  <label className="check"><input type="radio" name="offline-team-from" checked={from === 'custom'} onChange={() => setFrom('custom')} data-testid="offline-team-custom" /> 自訂隊名</label>
                </fieldset>
                {from === 'custom' && (
                  <label>隊名（一行一隊，2 到 60 隊）
                    <textarea rows={4} value={text} onChange={(e) => setText(e.target.value)} disabled={busy} data-testid="offline-team-names" />
                  </label>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </WorkPanel>
  );
}

/** 離線的團康遊戲（AC-GAM-07、12）：只列不用手機的；用手機玩的要等回到線上。 */
function OfflineGame({ eventId, songs, onSong, onSongScene, show, call, epoch, changed, onStart, onNext }: { eventId: string; songs: OwnSong[]; onSong: (v: PartyView | null) => void; onSongScene: (start: boolean) => void; show: boolean; call: <T>(path: string, body?: unknown) => Promise<T>; epoch: number; changed: string; onStart: () => void; onNext: () => void }) {
  const desk = useDesk();
  const [board, setBoard] = useState<TeamBoard | null>(null);
  const [pick, setPick] = useState('');
  const [teams, setTeams] = useState({ custom: false, text: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try { setBoard(await call<TeamBoard>('team/board')); } catch (e) { setError((e as Error).message); }
  }, [call]);
  useEffect(() => { void load(); }, [load, changed]);
  const run = async (path: string, body: Record<string, unknown>) => {
    setBusy(true);
    setError('');
    try {
      const r = await call<Pick<TeamBoard, 'view' | 'last'>>(path, { ...body, epoch });
      setBoard((b) => (b ? { ...b, view: r.view, last: r.last } : b));
      if (path === 'team/start') onStart(); else if (body.cmd !== 'adjust' && r.view) onNext();
    } catch (e) { setError((e as Failure).message); void load(); } finally { setBusy(false); }
  };
  const view = board?.view?.kind ? board.view : null;
  const [songPick, setSongPick] = useState(false);
  const [skip, setSkip] = useState<string[]>([]);
  const [songOpts, setSongOpts] = useState<SongSetup>(SONG_SETUP);
  const song = useLocalSong(eventId, onSong);
  const songOn = !!song.view && song.view.phase !== 'ended';
  useAirNeed('party', view || songOn ? 'act' : null);
  const problem = error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>;
  const heading = <div className="row" style={{ justifyContent: 'space-between' }}><h2 style={{ margin: 0 }}>遊戲（測試）</h2><span className="tag offline-tag">離線產生</span></div>;
  if (view) {
    return (
      <WorkPanel show={show} label="遊戲（測試）" testid="offline-game">
        <CueSlot tab="party" testid="offline-game" button="offline-game-start" name={view.name} id={view.game} view={{ scene: 'quiz', team: view }} why="正在進行" onPut={() => undefined} />
        <TeamPanel testid="offline-game" view={view} ready={!busy} busy={busy} send={(body) => run('team/command', { game: view.game, step: view.step, ...body })} note={problem} head={heading} />
      </WorkPanel>
    );
  }
  if (songOn) {
    return (
      <WorkPanel show={show} label="遊戲（測試）" testid="offline-game">
        <SongRun view={song.view!} ready busy={false} testid="offline-game" button="offline-game-start" head={heading} onCommand={(cmd) => { song.command(cmd); if (cmd !== 'end' && song.view!.phase !== 'final') onSongScene(false); }} />
      </WorkPanel>
    );
  }
  const list = songs.filter((x) => !skip.includes(x.id));
  const songGame = songPick || !board?.games.length;
  const game = board?.games.find((g) => g.id === pick) ?? board?.games[0];
  const tables = board?.tables ?? [];
  const own = teams.custom || tables.length < 2;
  const names = teamNames(teams.text);
  const why = !board ? '讀取中⋯' : board.view ? '問答還在進行，結束後才能開始' : !game ? '這台電腦上沒有可以玩的清單' : own && names.length < 2 ? '先填隊名，至少 2 隊' : null;
  return (
    <WorkPanel show={show} label="遊戲（測試）" testid="offline-game">
      {songGame ? (
        <CueSlot tab="party" testid="offline-game" button="offline-game-start" name={PARTY_NAMES.song} id="song" why={!board ? '讀取中⋯' : board.view ? '問答還在進行，結束後才能開始' : songWhy(list.length, songOpts)}
          onPut={() => { song.start(list, songOpts.limit); onSongScene(true); }} note={`${list.length} 首・舉手或搶麥`} view={{ scene: 'party', party: songCue(list.length, false) }} />
      ) : <CueSlot tab="party" testid="offline-game" button="offline-game-start" name={game?.name ?? null} id={game?.id ?? null} disabled={busy} why={why}
        onPut={() => { if (game) void run('team/start', { quiz: game.id, ...(own ? { teams: names } : {}) }); }}
        note={game && <>{game.questions} 項，{own ? names.length : tables.length} 隊・不用手機</>}
        view={game ? { scene: 'quiz', team: teamCueView({ game: game.game, name: game.name, count: game.questions }, own ? names : tables) } : null}>
        {problem}
      </CueSlot>}
      <div className="side stack party-side">
        {heading}
        <p className="muted" style={{ margin: 0 }}>離線時只能玩不用手機的遊戲。用手機玩的要等回到線上。</p>
        {board?.last?.kind && board.last.phase === 'ended' && <p className="notice" role="status" style={{ margin: 0 }}>「{board.last.name}」已經結束。分數已經記在這台，回到線上後補傳。</p>}
        <div className="party-kinds" role="group" aria-label="遊戲">
          {board?.games.map((g) => (
            <button key={g.id} type="button" aria-pressed={!songGame && g.id === game?.id} data-testid={`party-kind-${g.game}`} onClick={() => { desk.open('party'); setSongPick(false); setPick(g.id); }}>
              <span className="party-kind-art" aria-hidden="true"><TeamArt game={g.game} /></span><strong>{TEAM_GAME_NAMES[g.game]}</strong><small>{TEAM_WHAT[g.game]}</small>
            </button>
          ))}
          <button type="button" aria-pressed={songGame} data-testid="party-kind-song" onClick={() => { desk.open('party'); setSongPick(true); }}>
            <span className="party-kind-art" aria-hidden="true"><SongArt /></span><strong>{PARTY_NAMES.song}</strong><small>{SONG_WHAT}</small>
          </button>
        </div>
        {song.view?.phase === 'ended' && <p className="notice" role="status" style={{ margin: 0 }}>「{PARTY_NAMES.song}」已經結束。</p>}
        {songGame ? <SongPick songs={songs} skip={skip} set={setSkip} opts={songOpts} setOpts={setSongOpts} online={false} /> : <TeamPick tables={tables.length} {...teams} busy={busy} set={(custom, text) => { desk.open('party'); setTeams({ custom, text }); }} />}
      </div>
    </WorkPanel>
  );
}

const CLAIM_STATE: Record<ClaimRow['state'], string> = { won: '未領取', claimed: '已領取', void: '已作廢' };

/** 離線領獎：用姓名或員工編號找得獎者，在控台標示已領取（AC-OFF-10）。 */
function OfflineClaims({ show, call, epoch, changed }: { show: boolean; call: <T>(path: string, body?: unknown) => Promise<T>; epoch: number; changed: string }) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState<{ rows: ClaimRow[]; more: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const asked = useRef('');
  const search = useCallback(async (text: string) => {
    asked.current = text;
    try {
      const r = await call<{ rows: ClaimRow[]; more: boolean }>('claim/search', { q: text });
      if (asked.current === text) setFound(r);
    } catch (e) { setError((e as Error).message); }
  }, [call]);
  useEffect(() => { void search(q.trim()); }, [q, changed, search]);
  const act = async (path: string, body: Record<string, unknown>) => {
    setBusy(true);
    setError('');
    try { await call(path, body); await search(q.trim()); } catch (e) { setError((e as Error).message); await search(q.trim()); } finally { setBusy(false); }
  };
  return (
    <WorkPanel show={show} label="領獎" testid="offline-claims">
      <div className="side stack">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0 }}>領獎核銷</h2>
          <span className="tag offline-tag">離線產生</span>
        </div>
        <label>找得獎者（姓名、員工編號或部門）
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} maxLength={50} autoComplete="off" data-testid="offline-claim-q" />
        </label>
        {found && found.rows.length === 0 && <p className="muted" style={{ margin: 0 }} data-testid="offline-claim-empty">{q.trim() ? '找不到已揭曉的得獎紀錄。' : '沒有還沒領取的獎。'}</p>}
        {found && found.rows.length > 0 && (
          <ul className="claim-rows" data-testid="offline-claim-rows">
            {found.rows.map((r) => (
              <li key={r.winner} data-state={r.state}>
                <span className="claim-who"><strong>{r.name}</strong><span className="muted">{[r.employeeNo, r.department].filter(Boolean).join('・')}</span></span>
                <span className="claim-prize">{r.prize}{r.offline && <span className="tag offline-tag">離線產生</span>}</span>
                <span className="row">
                  <span className="tag" data-testid="offline-claim-state">{CLAIM_STATE[r.state]}</span>
                  {r.claimOffline && <span className="tag offline-tag" data-testid="offline-claim-here">{r.state === 'claimed' ? '離線核銷' : '離線取消領取'}</span>}
                  {r.state === 'won' && <button className="primary" disabled={busy} onClick={() => void act('claim/mark', { winner: r.winner, epoch })}>標示已領取</button>}
                  {r.state === 'claimed' && r.claim && <button disabled={busy} onClick={() => void act('claim/cancel', { winner: r.winner, claim: r.claim, epoch })}>取消領取</button>}
                </span>
              </li>
            ))}
          </ul>
        )}
        {found?.more && <p className="muted" style={{ margin: 0 }}>只列出前 20 筆，請多打幾個字。</p>}
        {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      </div>
    </WorkPanel>
  );
}

/**
 * 回到線上之後，這台還有離線紀錄沒有補傳：提醒操作者。
 * 補傳入帳是下一步的功能；在那之前伺服器不知道離線抽出的結果，線上再抽可能抽到同一個人。
 */
/**
 * 回到線上之後：把這台的離線紀錄補傳到伺服器。補傳完成之前，線上的抽獎與問答先鎖住
 * （伺服器還不知道離線時誰中過獎）。傳完顯示結果；有要主辦決定的，請他到後台的對帳畫面。
 */
export function ControlSync({ eventId, online, local, getToken, onState, onDone, refreshPack }: {
  eventId: string; online: boolean; /** 補傳不成時匯出備份要用的 */ local: LocalEvent | null; getToken: () => Promise<string>;
  /** 還有沒補傳的（或還在確認）：線上操作先鎖住 */
  onState: (pending: boolean) => void;
  /** 補傳完成：重讀抽獎面板 */
  onDone: () => void;
  /** 清掉這台紀錄之前，先重新下載離線資料 */
  refreshPack: () => Promise<unknown>;
}) {
  const [count, setCount] = useState(0);
  const [phase, setPhase] = useState<'checking' | 'idle' | 'sending' | 'failed' | 'unreadable'>('checking');
  const [progress, setProgress] = useState<{ sent: number; total: number } | null>(null);
  const [result, setResult] = useState<SyncResult | null>(null);
  const [error, setError] = useState('');
  const [round, setRound] = useState(0);
  const busy = useRef(false);
  const [saved, setSaved] = useState('');
  /** 補傳不成：先把紀錄存成檔案，結果不會只剩這台電腦有 */
  const backup = async () => {
    try {
      const f = local ? await createEngine({ eventId, device: deviceId(), local: () => local, source: () => 'synced', epoch: () => local.epoch }).backup() : await rawBackup(eventId);
      download(f);
      setSaved(`已匯出 ${f.count} 筆紀錄（${f.name}）。${f.rescue ? '這是原始紀錄，不能直接匯入，裡面可能有還沒揭曉的結果：不要打開看，直接交給主辦。' : ''}檔案裡有得獎者的姓名，請留在這台電腦或隨身碟，不要傳給別人。`);
    } catch (e) { setSaved(`沒有匯出：${(e as Error).message}`); }
  };
  const save = <button type="button" onClick={() => void backup()} data-testid="offline-sync-backup">匯出備份</button>;
  const cb = useRef({ onState, onDone, getToken, refreshPack });
  cb.current = { onState, onDone, getToken, refreshPack };

  // 一開始先鎖著（還不知道這台有沒有離線紀錄）；讀不到本機紀錄也鎖著，請操作者重試
  useEffect(() => {
    let stop = false;
    cb.current.onState(true);
    void loadControl(eventId).then((r) => {
      if (stop) return;
      const n = r.records.length + r.damaged + (r.cut ? 1 : 0);
      setCount(n);
      setPhase((p) => (p === 'sending' || p === 'failed' ? p : 'idle'));
      // 上次已經送完、但伺服器拿到的不完整（kept）：不再鎖線上操作，警告留著
      cb.current.onState(n > 0 && result?.state !== 'kept');
    }, () => {
      if (stop) return;
      setPhase('unreadable');
      cb.current.onState(true);
    });
    return () => { stop = true; };
  // result 只在 kept 時影響鎖；不需要因為它重讀
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventId, round]);

  // 另一個視窗補傳完或寫了新紀錄：這裡重讀
  useEffect(() => {
    let ch: BroadcastChannel | null = null;
    try { ch = new BroadcastChannel(`fafa-control:${eventId}`); ch.onmessage = () => setRound((n) => n + 1); } catch { /* 沒有這個功能的瀏覽器 */ }
    return () => ch?.close();
  }, [eventId]);

  useEffect(() => {
    if (!online || count === 0 || busy.current || result?.state === 'kept' || phase === 'checking' || phase === 'unreadable') return;
    busy.current = true;
    let alive = true;
    setPhase('sending');
    setError('');
    void (async () => {
      try {
        const done = await syncControl(eventId, async <T,>(path: string, body: unknown) => livePost<T>(eventId, path, body, cb.current.getToken()),
          (sent, total) => { if (alive) setProgress({ sent, total }); }, () => cb.current.refreshPack());
        setResult(done);
        setPhase('idle');
        // done 或 kept：讀得到的紀錄伺服器都有了，線上操作解鎖（kept 的警告留著）
        cb.current.onState(false);
        if (done.state === 'done') setCount(0);
        cb.current.onDone();
        try { const ch = new BroadcastChannel(`fafa-control:${eventId}`); ch.postMessage('changed'); ch.close(); } catch { /* 沒有這個功能的瀏覽器 */ }
      } catch (e) {
        setError(e instanceof Error ? e.message : '補傳沒有成功。');
        setPhase('failed');
      } finally {
        busy.current = false;
        // 送的途中網路斷了又回來（這個效果被重跑過）：重讀一次，接著送
        if (!alive) setRound((n) => n + 1);
      }
    })();
    return () => { alive = false; };
  }, [eventId, online, count, round, result?.state, phase === 'checking' || phase === 'unreadable']);

  if (phase === 'unreadable') {
    return (
      <div className="warn" role="alert" style={{ margin: 0 }} data-testid="offline-unsynced" data-state="unreadable">
        讀不到這台電腦上的離線紀錄，還不確定有沒有要補傳的，線上的抽獎與問答先停用。
        <button type="button" onClick={() => { setPhase('checking'); setRound((n) => n + 1); }} data-testid="offline-sync-retry">再讀一次</button>
      </div>
    );
  }
  if (count === 0 && !result) return null;
  const sent = result && result.state !== 'none';
  return (
    <div className={count > 0 ? 'warn' : 'notice'} role="status" style={{ margin: 0 }} data-testid="offline-unsynced" data-count={count} data-state={result?.state ?? phase}>
      {count > 0 && phase === 'sending' && <span>正在補傳這台電腦的離線紀錄{progress ? `（${progress.sent}／${progress.total}）` : ''}…補傳完成之前，線上的抽獎與問答先停用。</span>}
      {count > 0 && (phase === 'idle' || phase === 'checking') && !result && <span>這台電腦有 {count} 筆離線紀錄還沒補傳到伺服器。{online ? '' : '連上網路後會自動補傳；'}補傳完成之前，線上的抽獎與問答先停用。</span>}
      {count > 0 && phase === 'failed' && (
        <div className="row con-alert"><span><strong>離線紀錄補傳沒有成功。</strong>{error}紀錄還在這台電腦，補傳完成之前，線上的抽獎與問答先停用。{!online && '連上網路後會自動再試。'}</span><button type="button" className="primary" disabled={!online} onClick={() => setRound((n) => n + 1)} data-testid="offline-sync-retry">再試一次</button>{save}</div>
      )}
      {result?.state === 'kept' && (
        <span data-testid="offline-sync-kept">讀得到的離線紀錄都送出了，線上操作已經恢復；但這台的紀錄有讀不進來、缺少或和伺服器對不上的部分，伺服器拿到的不完整。請匯出檔案交給主辦。{save}</span>
      )}
      {saved && <p style={{ margin: '8px 0 0' }} role="status" data-testid="offline-sync-saved">{saved}</p>}
      {sent && result.state === 'done' && <span data-testid="offline-sync-done">離線紀錄 {result.records} 筆已經補傳到伺服器，離線期間得獎者的手機會收到通知。</span>}
      {sent && result.open > 0 && (
        <span data-testid="offline-sync-open"> 有 {result.open} 筆需要主辦決定（例如名額超出、重複中獎）：<a href={reconcileHref(eventId)} target="_blank" rel="noreferrer">開啟對帳畫面</a></span>
      )}
    </div>
  );
}
