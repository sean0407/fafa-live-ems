import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { PartyView } from '@fafa/protocol';
import type { OwnSong } from '@fafa/core/music';
import { applySong, newPartyFlow, PARTY_DEFAULTS, PARTY_NAMES, partyCanEnd, partyMain, tickParty, type PartyCommand, type PartyFlow, type PartyOptions } from '@fafa/core/party';
import { SONG_LIMITS } from '@fafa/core/song';
import { tableText } from '@fafa/core/seats';
import { SongArt } from '@fafa/ui/stage-party';
import { AirSlot, CueSlot, useDesk } from './Desk';
import { partyPhase } from './party-labels';

const AGAIN_MS = 1200;
const NAME = PARTY_NAMES.song;
export const SONG_WHAT = '放前奏，搶到的人說歌名';
export { SongArt };
const seconds = (ms: number) => (ms / 1000).toFixed(2);

/** 控台：前奏搶答正在進行（AC-GAM-08）。線上由伺服器給 view；離線由這台自己算，兩邊同一個畫面。 */
export function SongRun({ view, ready, busy, skew = 0, testid, button, note, head, onCommand }: {
  view: PartyView; ready: boolean; busy: boolean; skew?: number; testid: string; button: string; note?: ReactNode; head?: ReactNode; onCommand: (cmd: PartyCommand) => void;
}) {
  const song = view.song ?? { total: 0, buzz: false };
  const [ask, setAsk] = useState<'end' | 'wrap' | null>(null);
  useEffect(() => setAsk(null), [view.step]);
  // 換到下一步之後，同一個位置的按鈕先鎖一下：連點兩下的第二下不能變成「答對」
  const [again, setAgain] = useState(false);
  const step = `${view.game}:${view.step}`, seen = useRef(step);
  useLayoutEffect(() => {
    if (seen.current === step) return;
    seen.current = step;
    setAgain(true);
    const t = setTimeout(() => setAgain(false), AGAIN_MS);
    return () => clearTimeout(t);
  }, [step]);
  const ticking = view.phase === 'ready' || view.phase === 'open';
  const [now, setNow] = useState(Date.now());
  useEffect(() => { if (!ticking) return; setNow(Date.now()); const t = setInterval(() => setNow(Date.now()), 250); return () => clearInterval(t); }, [ticking]);
  const secs = (until?: number) => (until ? Math.max(0, Math.ceil((until - now - skew) / 1000)) : 0);
  const main = partyMain(view, { ...PARTY_DEFAULTS, keep: view.keep }, 'song');
  const off = !ready || busy || again;
  const who = view.phase === 'closed' ? song.who : undefined;
  const wrap = view.phase === 'reveal' && !!view.won && view.no < song.total;
  return (
    <>
      <CueSlot tab="party" testid={testid} button={button} name={NAME} id={view.game} view={{ scene: 'party', party: view }} why="正在進行" onPut={() => undefined} />
      <AirSlot tab="party" testid={testid} inner="party-now" phase={view.phase}>
        <div className="row next-head">
          <strong>{NAME}{view.no > 0 && view.phase !== 'final' && `・第 ${view.no} 首，共 ${song.total} 首`}</strong>
          <span className="tag" data-testid="party-phase">{partyPhase('song', view.phase)}</span>
          {view.phase === 'ready' && <strong>{secs(view.at ?? view.readyUntil)} 秒後開始</strong>}
          {view.phase === 'open' && <strong data-testid="party-left">剩 {secs(view.end)} 秒</strong>}
        </div>
        {song.title && <p className="song-now" data-testid="song-title">這首是<strong>{song.title}</strong></p>}
        {who && <p className="song-who" role="status" data-testid="song-who">{who.t ? `${tableText(who.t)} ` : ''}<strong>{who.n}</strong>搶到，{seconds(who.ms)} 秒{!!song.more && <small>・後面還有 {song.more} 人</small>}</p>}
        <button className="primary next-btn" disabled={off || !main} onClick={() => main && onCommand(main.cmd)} data-testid="party-main">{main?.label ?? partyPhase('song', view.phase)}</button>
        {view.phase === 'closed' && <div className="row"><button disabled={off} onClick={() => onCommand('wrong')} data-testid="song-wrong">{who ? (song.more ? '答錯，換下一位' : '答錯，繼續放') : '繼續放'}</button></div>}
        {!ask && wrap && <div className="row"><button disabled={off} onClick={() => setAsk('wrap')} data-testid="party-wrap">不放了，公布名次</button></div>}
        {!ask && partyCanEnd(view, view) && <div className="row"><button disabled={!ready || busy} onClick={() => setAsk('end')}>提早結束</button></div>}
        {ask && (
          <div className="warn stack">
            <span>{ask === 'wrap' ? `還有 ${song.total - view.no} 首沒放，現在就公布名次？` : `現在結束「${NAME}」？這一場不會有名次。`}</span>
            <div className="row"><button className="danger" disabled={!ready || busy} onClick={() => onCommand(ask === 'wrap' ? 'close' : 'end')} data-testid="party-ask-yes">{ask === 'wrap' ? '確定公布' : '確定結束'}</button><button disabled={busy} onClick={() => setAsk(null)}>先不要</button></div>
          </div>
        )}
        {note}
      </AirSlot>
      <div className="side stack party-side">
        {head}
        {view.rows
          ? <ol className="quiz-board" data-testid="party-rows">{view.rows.map(([n, c, r], i) => <li key={i}><span>第 {r} 名</span> <strong>{n}</strong> <span>{c} 首</span></li>)}</ol>
          : <p className="muted" style={{ margin: 0 }}>{song.buzz ? '有人按搶答，歌會自己停。' : '有人舉手就按「停」，請他說歌名。'}歌名只有這裡看得到，公布後才上大螢幕。</p>}
      </div>
    </>
  );
}

export type SongSetup = Pick<PartyOptions, 'limit' | 'buzz' | 'licensed'>;
export const SONG_SETUP: SongSetup = { limit: 30, buzz: true, licensed: false };
/** 還不能開始的原因 */
export const songWhy = (n: number, o: SongSetup): string | null => (n === 0 ? '先選要放的歌' : !o.licensed ? '先勾選已取得播放授權' : null);
/** 還沒開始時預覽的樣子 */
export const songCue = (total: number, buzz: boolean): PartyView => ({ game: '', kind: 'song', step: 0, phase: 'lobby', round: 0, no: 0, n: 0, keep: 1, tie: false, left: null, won: 0, song: { total, buzz } });

/** 開始前：選哪幾首、怎麼搶、每首幾秒、授權。 */
export function SongPick({ songs, skip, set, opts, setOpts, online }: {
  songs: OwnSong[]; /** 不放的 */ skip: string[]; set: (skip: string[]) => void; opts: SongSetup; setOpts: (o: SongSetup) => void; online: boolean;
}) {
  const desk = useDesk();
  const change = (o: Partial<SongSetup>) => { desk.open('party'); setOpts({ ...opts, ...o }); };
  return (
    <>
      <fieldset className="stack" style={{ gap: 6 }}>
        <legend>放哪幾首</legend>
        {songs.length === 0 && <p className="muted" style={{ margin: 0 }} data-testid="song-none">舞台那台電腦還沒有歌。到「音樂」的「自己的音樂」加，檔名就是歌名。</p>}
        {songs.map((s) => (
          <label key={s.id} className="check"><input type="checkbox" checked={!skip.includes(s.id)} onChange={(e) => { desk.open('party'); set(e.target.checked ? skip.filter((x) => x !== s.id) : [...skip, s.id]); }} data-testid="song-pick" /> <span>{s.name}</span></label>
        ))}
      </fieldset>
      <div className="party-opts">
        {online && <label>怎麼搶<select value={opts.buzz ? '1' : '0'} onChange={(e) => change({ buzz: e.target.value === '1' })} data-testid="song-buzz"><option value="1">手機搶答</option><option value="0">舉手或搶麥</option></select></label>}
        <label>每首最多幾秒<select value={opts.limit} onChange={(e) => change({ limit: Number(e.target.value) })} data-testid="party-limit">{SONG_LIMITS.map((v) => <option key={v} value={v}>{v} 秒</option>)}</select></label>
      </div>
      <label className="check"><input type="checkbox" checked={opts.licensed} onChange={(e) => change({ licensed: e.target.checked })} data-testid="song-licensed" /> <span>這些歌已取得公開播放的授權</span></label>
    </>
  );
}

/** 給舞台的：公布之前不帶歌名 */
export function forStage(v: PartyView): PartyView {
  if (!v.song || v.phase === 'reveal') return v;
  const { title: _title, ...song } = v.song;
  return { ...v, song };
}

interface LocalSong { game: string; list: OwnSong[]; limit: number; flow: PartyFlow }
const keyOf = (eventId: string) => `fafa-song:${eventId}`;
function readLocal(eventId: string): LocalSong | null {
  try { const v = JSON.parse(sessionStorage.getItem(keyOf(eventId)) ?? 'null') as LocalSong | null; return v && Array.isArray(v.list) && v.flow ? v : null; } catch { return null; }
}
/** 回到線上：離線那一場不接著玩 */
export function clearLocalSong(eventId: string): void { try { sessionStorage.removeItem(keyOf(eventId)); } catch { /* 沒存過 */ } }
const DELAY_MS = 500;
const optsOf = (g: LocalSong): PartyOptions => ({ ...PARTY_DEFAULTS, buzz: false, limit: g.limit });
export function localSongView(g: LocalSong): PartyView {
  const f = g.flow, now = g.list[Math.max(0, f.no - 1)];
  return {
    game: g.game, kind: 'song', step: f.step, phase: f.phase, round: f.round, no: f.no, n: 0, keep: 1, tie: false, left: null, won: 0,
    ...(f.phase === 'ready' ? { readyUntil: f.readyUntil! } : {}), ...(f.phase === 'open' ? { at: f.at!, end: f.end! } : {}),
    song: { total: g.list.length, buzz: false, ...(now && f.no > 0 && f.phase !== 'ended' ? { title: now.name, track: now.id } : {}) },
  };
}
/** 離線的前奏搶答：沒有手機，舉手或搶麥。整場在這台電腦上算；控台重新整理接得回來。不計分，不用補傳。 */
export function useLocalSong(eventId: string, onView: (v: PartyView | null) => void): { view: PartyView | null; start: (list: OwnSong[], limit: number) => void; command: (cmd: PartyCommand) => void } {
  const [g, setG] = useState(() => readLocal(eventId));
  const put = useCallback((v: LocalSong | null) => {
    setG(v);
    try { if (v) sessionStorage.setItem(keyOf(eventId), JSON.stringify(v)); else sessionStorage.removeItem(keyOf(eventId)); } catch { /* 存不了也能玩，只是重新整理會重來 */ }
  }, [eventId]);
  const told = useRef(onView);
  told.current = onView;
  useEffect(() => { told.current(g ? localSongView(g) : null); }, [g]);
  const due = g?.flow.phase === 'ready' ? g.flow.readyUntil! : g?.flow.phase === 'open' ? g.flow.end! : null;
  useEffect(() => {
    if (!g || due === null) return;
    const t = setTimeout(() => {
      const next = tickParty(g.flow, Math.max(Date.now(), due), 'song', optsOf(g), 0, DELAY_MS);
      // 離線沒有手機的答案要收：時間到就直接停
      if (next) put({ ...g, flow: next.phase === 'closing' ? { ...next, phase: 'closed' } : next });
    }, Math.max(0, due - Date.now()));
    return () => clearTimeout(t);
  }, [g, due, put]);
  return {
    view: g ? localSongView(g) : null,
    start: (list, limit) => put({ game: crypto.randomUUID(), list, limit, flow: newPartyFlow(0, 0) }),
    command: (cmd) => {
      if (!g) return;
      const next = applySong(g.flow, cmd, g.flow.step, Date.now(), optsOf(g), { total: g.list.length, who: false, next: false, won: 0, delay: DELAY_MS });
      if (typeof next !== 'string') put({ ...g, flow: next });
    },
  };
}
