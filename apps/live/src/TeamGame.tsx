import { useEffect, useRef, useState, type ReactNode } from 'react';
import { TEAM_GAME_NAMES, type TeamGame } from '@fafa/core';
import type { TeamView } from '@fafa/protocol';
import { CueSlot, useDesk } from './Desk';
import { livePost } from './token';
import { TeamPanel, type TeamSend } from './TeamConsole';

export interface GameBank { id: string; game: TeamGame; name: string; count: number }
type Failure = Error & { status?: number; code?: string };

export const TEAM_WHAT: Record<TeamGame, string> = { supply: '拿出指定的東西，最快的桌得分' };
export function TeamArt({ game: _game }: { game: TeamGame }) {
  return <svg viewBox="0 0 100 100" className="hand" aria-hidden="true"><path d="M18 40H82V84H18ZM36 40V26Q36 16 46 16H54Q64 16 64 26V40H55V27H45V40Z" /><path className="hand-cut" d="M18 58H82M50 52V66" /></svg>;
}

/** 分隊：依桌次，或自己打隊名（名單上不到 2 桌時只能自己打）。線上與離線共用。 */
export function TeamPick({ tables, custom, text, busy = false, set }: { tables: number; custom: boolean; text: string; busy?: boolean; set: (custom: boolean, text: string) => void }) {
  const own = custom || tables < 2;
  return (
    <fieldset className="stack" style={{ gap: 6 }}>
      <legend>隊伍</legend>
      <label className="check"><input type="radio" name="game-teams" checked={!own} disabled={busy || tables < 2} onChange={() => set(false, text)} data-testid="game-teams-tables" /> 依桌次（名單上有 {tables} 桌）</label>
      <label className="check"><input type="radio" name="game-teams" checked={own} disabled={busy} onChange={() => set(true, text)} data-testid="game-teams-custom" /> 自訂隊名</label>
      {own && <label>隊名（一行一隊，2 到 60 隊）<textarea rows={4} value={text} disabled={busy} onChange={(e) => set(true, e.target.value)} data-testid="game-team-names" /></label>}
    </fieldset>
  );
}
export const teamNames = (text: string): string[] => text.split('\n').map((t) => t.trim()).filter((t) => t !== '');
/** 還沒開始時預覽的樣子 */
export const teamCueView = (bank: { game: TeamGame; name: string; count: number }, teams: string[]): TeamView =>
  ({ game: '', kind: bank.game, name: bank.name, total: bank.count, step: 0, phase: 'lobby', idx: -1, teams, totals: [] });

/** 控台：不用手機的團康遊戲（AC-GAM-07）。流程和舞台模式問答一樣，在「遊戲」分頁操作。 */
export function TeamGameConsole({ eventId, game, bank, tables, epoch, team: live, ready, why, picker, getToken, onLost }: {
  eventId: string; game: TeamGame; bank: GameBank | undefined; tables: number; epoch: number | null; team: TeamView | null; ready: boolean; why: string | null; /** 選遊戲的那一排按鈕 */ picker: ReactNode; getToken: () => Promise<string>; /** 主控權換了：重讀 */ onLost: () => void;
}) {
  const desk = useDesk();
  const [teams, setTeams] = useState({ custom: false, text: '' });
  const [ahead, setAhead] = useState<TeamView | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef<{ id: string; key: string } | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const team = ahead && live && ahead.game === live.game && ahead.step > live.step ? ahead : live;
  const post = async (path: string, body: Record<string, unknown>): Promise<void> => {
    setBusy(true);
    setError('');
    try {
      const r = await livePost<{ view?: TeamView }>(eventId, path, { ...body, epoch }, getToken());
      request.current = null;
      if (alive.current && r?.view) setAhead(r.view);
    } catch (e) {
      const f = e as Failure;
      if (f.status && f.status >= 400 && f.status < 500 && f.status !== 429) request.current = null;
      if (f.code === 'control_lost') onLost();
      if (alive.current) setError(f.message);
    } finally { if (alive.current) setBusy(false); }
  };
  const problem = error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>;
  if (team && team.phase !== 'ended') {
    const send: TeamSend = (body) => post('team/command', { game: team.game, step: team.step, total: team.total, ...body });
    return (
      <>
        <CueSlot tab="party" testid="party-console" button="party-start" name={team.name} id={team.game} view={{ scene: 'quiz', team }} why="正在進行" onPut={() => undefined} />
        <TeamPanel testid="party-console" view={team} ready={ready && !busy && epoch !== null} busy={busy} send={send} note={problem} />
      </>
    );
  }
  const own = teams.custom || tables < 2;
  const names = teamNames(teams.text);
  const start = () => {
    if (!bank) return;
    const extra = own ? { teams: names } : {};
    const key = JSON.stringify([bank.id, extra]);
    if (request.current?.key !== key) request.current = { id: crypto.randomUUID(), key };
    void post('quiz/start', { quiz: bank.id, mode: 'stage', request: request.current.id, ...extra });
  };
  const stop = why ?? (!bank || bank.count === 0 ? '清單還是空的，請先在「遊戲」的設定加' : own && names.length < 2 ? '先填隊名，至少 2 隊' : null);
  return (
    <>
      <CueSlot id={game} tab="party" testid="party-console" button="party-start" name={TEAM_GAME_NAMES[game]} why={stop} disabled={!ready || busy} onPut={start}
        note={bank && <>{bank.count} 項，{own ? names.length : tables} 隊・不用手機</>}
        view={bank ? { scene: 'quiz', team: teamCueView(bank, own ? names : Array.from({ length: tables }, () => '')) } : null}>
        {problem}
      </CueSlot>
      <div className="side stack party-side">
        {team?.phase === 'ended' && <p className="notice" role="status" style={{ margin: 0 }}>「{team.name}」已經結束。</p>}
        {picker}
        <TeamPick tables={tables} {...teams} busy={busy} set={(custom, text) => { desk.open('party'); setTeams({ custom, text }); }} />
      </div>
    </>
  );
}
