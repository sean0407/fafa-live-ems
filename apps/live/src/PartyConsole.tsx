import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { PhotoArt, PhotoConsole, PhotoList, usePhotoDesk } from './PhotoConsole';
import { BINGO_LINES } from '@fafa/core/bingo';
import { autoRange, BINGO_KEEPS, byTable, choicesOf, choiceText, HANDS, NUMBER_RANGES, PARTY_DEFAULTS, PARTY_KEEPS, PARTY_KINDS, PARTY_LIMITS, PARTY_NAMES, partyCanEnd, partyCanWrap, partyMain, SHAKE_LIMITS, type PartyCommand, type PartyKind, type PartyOptions } from '@fafa/core/party';
import { partyPhase } from './party-labels';
import { tableText } from '@fafa/core/seats';
import type { PartyView, PhotoWall, TeamView } from '@fafa/protocol';
import { TEAM_GAMES, TEAM_GAME_NAMES, type TeamGame } from '@fafa/core';
import { TEAM_WHAT, TeamArt, TeamGameConsole, type GameBank } from './TeamGame';
import { BingoArt, Hand, ShakeArt } from '@fafa/ui/stage-party';
import { livePost } from './token';
import { AirSlot, CueSlot, useAirNeed, useDesk } from './Desk';
import { WorkPanel } from './Work';
import { PartyAward } from './PartyAward';
import { SONG_SETUP, SONG_WHAT, SongArt, songCue, SongPick, SongRun, songWhy, type SongSetup } from './SongGame';
import type { OwnSong } from '@fafa/core/music';

interface Board { epoch: number; status: string; on: boolean; here: number; total: number; /** 名單上有幾桌、不用手機的遊戲各有哪些清單（舊版的伺服器沒有） */ tables?: number; banks?: GameBank[] }
type Failure = Error & { status?: number; code?: string };
const LABEL = '遊戲（測試）';
const AGAIN_MS = 1200;
const WHAT: Record<PartyKind, string> = { rps: '全場跟系統猜拳，贏的留下', number: '猜系統的號碼，猜中的留下', shake: '搖手機，各桌比次數', bingo: '開號碼，手機自動標記', song: SONG_WHAT };
/** 連幾條線大約要開幾個號碼（用 100～300 人模擬的中間值） */
const LINE_HINT: Record<number, string> = { 1: '約開 15 個號碼', 2: '約開 28 個號碼', 3: '約開 35 個號碼' };
const ART: Record<PartyKind, ReactNode> = { rps: <Hand i={1} />, number: '?', shake: <ShakeArt />, bingo: <BingoArt />, song: <SongArt /> };

function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

/**
 * 控台的團康遊戲（AC-GAM-02～04、08）：選一個遊戲、看預覽、投放大螢幕；之後每一步都是右邊那一顆大按鈕。
 * 系統的拳（號碼）在按下公布的那一刻才由伺服器產生，這裡也看不到，更沒有地方可以指定。
 */
export function PartyConsole({ show: shown, eventId, online, songs, view, wall, logo, oldStage, onWall, team, skew, drawing, quizOn, getToken }: {
  show: boolean; eventId: string; online: boolean; /** 舞台電腦上自己的音樂 */ songs: OwnSong[]; view: PartyView | null; wall: PhotoWall | null; logo: boolean; /** 有一台舞台開著的是更新前的畫面，不認得照片牆 */ oldStage: boolean; /** 大螢幕現在放照片牆 */ onWall: boolean; /** 不用手機的遊戲（用舞台模式問答的流程） */ team: TeamView | null; skew: number;
  /** drawing：有抽獎還沒揭曉；quizOn：問答還在進行 */ drawing: boolean; quizOn: boolean; getToken: () => Promise<string>;
}) {
  const desk = useDesk();
  const [board, setBoard] = useState<Board | null>(null);
  const [kind, setKind] = useState<PartyKind>('rps');
  const [game, setGame] = useState<TeamGame | null>(null);
  const [photo, setPhoto] = useState(false);
  // 重新整理或別台正在放照片牆：直接停在照片牆
  useEffect(() => { if (onWall) setPhoto(true); }, [onWall]);
  const photos = usePhotoDesk(eventId, online, wall, photo || !!wall, getToken);
  // 玩別的遊戲時也看得到照片：來賓還是可以傳，要能馬上拿掉
  const photoList = wall && <PhotoList eventId={eventId} desk={photos} online={online} />;
  const [opts, setOpts] = useState<PartyOptions>(PARTY_DEFAULTS);
  const [skip, setSkip] = useState<string[]>([]);
  const [songOpts, setSongOpts] = useState<SongSetup>(SONG_SETUP);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  /** 這一次「開始」的編號：沒收到回應再按，用同一個編號，不會開第二場 */
  const request = useRef<{ id: string; key: string } | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const running = !!view && view.phase !== 'ended';
  const teamOn = !!team && team.phase !== 'ended';
  useAirNeed('party', running || teamOn ? 'act' : null);

  const load = useCallback(async () => {
    try {
      const b = await livePost<Board>(eventId, 'party/board', {}, getToken());
      if (alive.current) setBoard(b);
    } catch (e) { if (alive.current) setError((e as Error).message); }
  }, [eventId, getToken]);
  useEffect(() => {
    if (!online) return;
    void load();
    const t = setInterval(() => void load(), 15_000);
    return () => clearInterval(t);
  }, [online, load]);
  useEffect(() => setConfirm(false), [view?.step]);
  // 換到下一步之後，同一個位置的按鈕先鎖一下：連點兩下的第二下不能變成「開始下一輪」或「取消倒數」
  const [again, setAgain] = useState(false);
  const step = view ? `${view.game}:${view.step}` : '';
  const seen = useRef(step);
  useLayoutEffect(() => {
    if (seen.current === step) return;
    seen.current = step;
    setAgain(true);
    const t = setTimeout(() => setAgain(false), AGAIN_MS);
    return () => clearTimeout(t);
  }, [step]);

  async function send(path: string, body: Record<string, unknown>) {
    if (!board) return;
    setBusy(true);
    setError('');
    try {
      await livePost(eventId, `party/${path}`, { ...body, epoch: board.epoch }, getToken());
      request.current = null;
    } catch (e) {
      const f = e as Failure;
      if (f.status && f.status >= 400 && f.status < 500 && f.status !== 429) request.current = null;
      if (f.code === 'control_lost') void load();
      if (alive.current) setError(f.message);
    } finally { if (alive.current) setBusy(false); }
  }
  const list = songs.filter((s) => !skip.includes(s.id)).map((s) => s.id);
  const start = () => {
    const options = kind === 'song' ? { ...PARTY_DEFAULTS, ...songOpts, songs: list } : opts;
    const key = JSON.stringify([kind, options]);
    if (request.current?.key !== key) request.current = { id: crypto.randomUUID(), key };
    void send('start', { kind, options, request: request.current.id });
  };
  const command = (cmd: PartyCommand) => { if (view) void send('command', { game: view.game, cmd, step: view.step }); };

  const now = useNow(view?.phase === 'ready' || view?.phase === 'open') + skew;
  const secs = (until?: number) => (until ? Math.max(0, Math.ceil((until - now) / 1000)) : 0);
  const ready = online && !busy && !!board;
  const problem = error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>;
  const set = (patch: Partial<PartyOptions>) => { desk.open('party'); setOpts((o) => ({ ...o, ...patch })); };

  if (view && running && view.kind === 'song') {
    return (
      <WorkPanel show={shown} label={LABEL} testid="party-console">
        <SongRun view={view} ready={online && !!board} busy={busy} skew={skew} testid="party-console" button="party-start" onCommand={command}
          note={<>{!board && online && <p className="muted" style={{ margin: 0 }} role="status">讀取主控權中…</p>}{problem}</>} />
        {photoList && <div className="side stack party-side">{photoList}</div>}
      </WorkPanel>
    );
  }
  if (view && running) {
    const main = partyMain(view, { ...PARTY_DEFAULTS, keep: view.keep }, view.kind);
    const label = main?.label ?? partyPhase(view.kind, view.phase);
    const canEnd = partyCanEnd(view, view), canWrap = partyCanWrap(view, view), bingo = view.kind === 'bingo';
    return (
      <WorkPanel show={shown} label={LABEL} testid="party-console">
        <CueSlot tab="party" testid="party-console" button="party-start" name={PARTY_NAMES[view.kind]} id={view.game} view={{ scene: 'party', party: view }} why="正在進行" onPut={() => undefined} />
        <AirSlot tab="party" testid="party-console" inner="party-now" phase={view.phase}>
          <div className="row next-head">
            <strong>{PARTY_NAMES[view.kind]}{view.no > 0 && !byTable(view.kind) && (bingo ? `・開了 ${view.no} 個號碼` : `・第 ${view.no} 輪`)}</strong>
            <span className="tag" data-testid="party-phase">{partyPhase(view.kind, view.phase)}</span>
            {view.phase === 'ready' && <strong>{secs(view.at ?? view.readyUntil)} 秒後開始</strong>}
            {view.phase === 'open' && <strong data-testid="party-left">剩 {secs(view.end)} 秒</strong>}
            {view.count !== undefined && <span data-testid="party-count">{byTable(view.kind) ? '在搖' : '已選'} <strong>{view.count}</strong> 人</span>}
            {bingo && !!view.called?.length && <span data-testid="party-near">賓果 <strong>{view.won ?? 0}</strong> 人・只差一個 <strong>{view.near ?? 0}</strong> 人</span>}
            {view.left !== null && <span data-testid="party-alive">還有 <strong>{view.left}</strong> 人</span>}
          </div>
          <button className="primary next-btn" disabled={!ready || !main || again} onClick={() => main && command(main.cmd)} data-testid="party-main">{label}</button>
          {canEnd && !confirm && <div className="row"><button disabled={!ready} onClick={() => setConfirm(true)}>提早結束</button></div>}
          {canWrap && !confirm && <div className="row"><button disabled={!ready || again} onClick={() => setConfirm(true)} data-testid="party-wrap">不再開號，公布 {view.won} 位贏家</button></div>}
          {confirm && canWrap && (
            <div className="warn stack">
              <span>還沒湊滿 {view.keep} 位，現在就公布 {view.won} 位贏家？公布後不能再開號。</span>
              <div className="row"><button className="danger" disabled={!ready} onClick={() => command('close')} data-testid="party-wrap-yes">確定公布</button><button disabled={busy} onClick={() => setConfirm(false)}>繼續開號</button></div>
            </div>
          )}
          {confirm && !canWrap && (
            <div className="warn stack">
              <span>現在結束「{PARTY_NAMES[view.kind]}」？這一場不會有{byTable(view.kind) ? '名次' : '贏家'}。</span>
              <div className="row"><button className="danger" disabled={busy} onClick={() => command('end')}>確定結束</button><button disabled={busy} onClick={() => setConfirm(false)}>先不要</button></div>
            </div>
          )}
          {!board && online && <p className="muted" style={{ margin: 0 }} role="status">讀取主控權中…</p>}
          {problem}
        </AirSlot>
        <div className="side stack party-side">
          {!!view.missing && <p className="warn" style={{ margin: 0 }} data-testid="party-missing">有 {view.missing} 群手機的選擇沒收到（連線出了問題），{byTable(view.kind) ? '名次可能不準' : '公布後這些人會被淘汰'}。可以先「提早結束」，再開一場。</p>}
          {view.phase === 'closed' && view.count === 0 && !byTable(view.kind) && <p className="muted" style={{ margin: 0 }}>這一輪沒有人選。公布後這一輪不算，同一批人再來一次。</p>}
          {view.sys !== undefined && view.dist && (
            <div className="stack" style={{ gap: 6 }} data-testid="party-result">
              <strong>{view.kind === 'rps' ? `系統出${HANDS[view.sys]}` : `號碼是 ${view.sys + 1}`}・{view.void ? '沒有人留下，這一輪不算' : `留下 ${view.left} 人`}</strong>
              <span>{view.dist.map((n, i) => `${choiceText(view.kind, i)} ${n} 人`).join('、')}</span>
            </div>
          )}
          {view.winners && <ol className="quiz-board" data-testid="party-winners">{view.winners.map((w, i) => <li key={i}><span>{w.t ? tableText(w.t) : '贏家'}</span> <strong>{w.n}</strong></li>)}</ol>}
          {byTable(view.kind) && (view.rows
            ? <ol className="quiz-board" data-testid="party-rows">{view.rows.map(([t, s, r]) => <li key={t}><span>第 {r} 名</span> <strong>{t}</strong> <span>{view.avg ? s.toFixed(1) : s} 下</span></li>)}</ol>
            : <p className="muted" style={{ margin: 0 }}>開始之後，這裡會顯示每一桌的次數。</p>)}
          {bingo && !view.winners && (view.called?.length
            ? <ol className="bingo-called" data-testid="party-called" aria-label="開過的號碼">{[...view.called].reverse().map((n) => <li key={n}>{n}</li>)}</ol>
            : <p className="muted" style={{ margin: 0 }}>開過的號碼會列在這裡，最新的在最前面。</p>)}
          {!bingo && !byTable(view.kind) && view.sys === undefined && !view.winners && <p className="muted" style={{ margin: 0 }}>公布之後，這裡會顯示各選項有幾個人。</p>}
          {photoList}
        </div>
      </WorkPanel>
    );
  }
  const people = board?.here ?? 0;
  const wait = !board ? '讀取中⋯' : board.status === 'draft' ? '開放報到後才能開始' : quizOn ? '問答還在進行，結束後才能開始' : drawing ? '等抽獎揭曉再播出' : null;
  const picker = (
    <div className="party-kinds" role="group" aria-label="遊戲">
      {PARTY_KINDS.map((k) => (
        <button key={k} type="button" aria-pressed={!photo && !game && kind === k} data-testid={`party-kind-${k}`} onClick={() => { desk.open('party'); setPhoto(false); setGame(null); setKind(k); if ((k === 'bingo') !== (kind === 'bingo')) setOpts((o) => ({ ...o, keep: PARTY_DEFAULTS.keep })); if (byTable(k) !== byTable(kind)) setOpts((o) => ({ ...o, limit: byTable(k) ? 20 : PARTY_DEFAULTS.limit })); }}>
          <span className="party-kind-art" aria-hidden="true">{ART[k]}</span><strong>{PARTY_NAMES[k]}</strong><small>{WHAT[k]}</small>
        </button>
      ))}
      {TEAM_GAMES.filter((k) => board?.banks?.some((b) => b.game === k)).map((k) => (
        <button key={k} type="button" aria-pressed={!photo && game === k} data-testid={`party-kind-${k}`} onClick={() => { desk.open('party'); setPhoto(false); setGame(k); }}>
          <span className="party-kind-art" aria-hidden="true"><TeamArt game={k} /></span><strong>{TEAM_GAME_NAMES[k]}</strong><small>{TEAM_WHAT[k]}</small>
        </button>
      ))}
      <button type="button" aria-pressed={photo} data-testid="party-kind-photo" onClick={() => { desk.open('party'); setPhoto(true); }}>
        <span className="party-kind-art" aria-hidden="true"><PhotoArt /></span><strong>照片牆</strong><small>來賓傳照片，拼成字或圖案</small>
      </button>
    </div>
  );
  if (photo && !teamOn) {
    return (
      <WorkPanel show={shown} label={LABEL} testid="party-console">
        <PhotoConsole eventId={eventId} online={online} wall={wall} state={photos} picker={picker} logo={logo} why={oldStage ? '舞台那台是更新前的畫面，請到舞台視窗重新整理' : quizOn ? '問答還在進行，結束後才能開始' : drawing ? '等抽獎揭曉再播出' : null} />
      </WorkPanel>
    );
  }
  const playing = teamOn ? team.kind! : game;
  if (playing) {
    return (
      <WorkPanel show={shown} label={LABEL} testid="party-console">
        <TeamGameConsole eventId={eventId} game={playing} bank={board?.banks?.find((b) => b.game === playing)} tables={board?.tables ?? 0} epoch={board?.epoch ?? null} team={team} ready={online} why={wait} picker={picker} getToken={getToken} onLost={() => void load()} />
        {teamOn && photoList && <div className="side stack party-side">{photoList}</div>}
      </WorkPanel>
    );
  }
  const ended = <>
    {view?.phase === 'ended' && <p className="notice" role="status" style={{ margin: 0 }}>「{PARTY_NAMES[view.kind]}」已經結束。</p>}
    <PartyAward eventId={eventId} epoch={board?.epoch ?? null} online={online} ended={view?.phase === 'ended' ? view.game : null} getToken={getToken} />
  </>;
  if (kind === 'song') {
    return (
      <WorkPanel show={shown} label={LABEL} testid="party-console">
        <CueSlot id="song" tab="party" testid="party-console" button="party-start" name={PARTY_NAMES.song} why={wait ?? songWhy(list.length, songOpts)} disabled={!online || busy} onPut={start}
          note={<>{board ? `已報到 ${people} 人・` : ''}{list.length} 首</>} view={{ scene: 'party', party: songCue(list.length, songOpts.buzz) }}>
          {problem}
        </CueSlot>
        <div className="side stack party-side">
          {ended}
          {picker}
          <SongPick songs={songs} skip={skip} set={setSkip} opts={songOpts} setOpts={setSongOpts} online />
        </div>
      </WorkPanel>
    );
  }
  const n = choicesOf(kind, opts, people);
  return (
    <WorkPanel show={shown} label={LABEL} testid="party-console">
      <CueSlot id={kind} tab="party" testid="party-console" button="party-start" name={PARTY_NAMES[kind]} why={wait} disabled={!online || busy} onPut={start}
        note={<>{board ? `已報到 ${people} 人・` : ''}{kind === 'bingo' ? `連 ${opts.lines} 條線，${opts.keep} 人賓果就公布` : byTable(kind) ? '沒有桌次的人不列入' : `剩 ${opts.keep} 人就公布贏家`}</>}
        view={{ scene: 'party', party: { game: '', kind, step: 0, phase: 'lobby', round: 0, no: 0, n, keep: opts.keep, tie: opts.tie, left: null, avg: opts.avg, ...(kind === 'bingo' ? { lines: opts.lines, called: [], won: 0 } : {}) } }}>
        {problem}
      </CueSlot>
      <div className="side stack party-side">
        {ended}
        {picker}
        {kind === 'bingo' ? (
          <div className="party-opts">
            <label>連幾條線<select value={opts.lines} onChange={(e) => set({ lines: Number(e.target.value) })} data-testid="party-lines">{BINGO_LINES.map((v) => <option key={v} value={v}>{v} 條（{LINE_HINT[v]}）</option>)}</select></label>
            <label>幾人賓果就結束<select value={opts.keep} onChange={(e) => set({ keep: Number(e.target.value) })} data-testid="party-keep">{BINGO_KEEPS.map((v) => <option key={v} value={v}>{v} 人</option>)}</select></label>
          </div>
        ) : <div className="party-opts">
          <label>{byTable(kind) ? '搖幾秒' : '每輪幾秒'}<select value={opts.limit} onChange={(e) => set({ limit: Number(e.target.value) })} data-testid="party-limit">{(byTable(kind) ? SHAKE_LIMITS : PARTY_LIMITS).map((v) => <option key={v} value={v}>{v} 秒</option>)}</select></label>
          {byTable(kind) ? <label>怎麼比<select value={opts.avg ? '1' : '0'} onChange={(e) => set({ avg: e.target.value === '1' })} data-testid="party-avg"><option value="0">整桌加總</option><option value="1">平均每人</option></select></label> : <label>剩幾人結束<select value={opts.keep} onChange={(e) => set({ keep: Number(e.target.value) })} data-testid="party-keep">{PARTY_KEEPS.map((v) => <option key={v} value={v}>{v} 人</option>)}</select></label>}
          {byTable(kind) ? null : kind === 'rps'
            ? <label>平手<select value={opts.tie ? '1' : '0'} onChange={(e) => set({ tie: e.target.value === '1' })} data-testid="party-tie"><option value="0">也坐下</option><option value="1">留下來</option></select></label>
            : <label>號碼範圍<select value={opts.range} onChange={(e) => set({ range: Number(e.target.value) })} data-testid="party-range">{NUMBER_RANGES.map((v) => <option key={v} value={v}>{v === 0 ? `自動（現在 1 到 ${autoRange(people)}）` : `1 到 ${v}`}</option>)}</select></label>}
        </div>}
      </div>
    </WorkPanel>
  );
}
