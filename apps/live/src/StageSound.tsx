import type { Solid } from './solid';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { DrawView, PartyView, QuizView, TeamView } from '@fafa/protocol';
import { cueSound, drawCue, partyCue, quizCue, teamCue, type Cue } from './stage-cues';
import { useMusicPlaying } from './bgm';
import { playSound, setSoundPrefs, useLoop, useSound } from './sound';

/** 叫出來之後沒動作，這麼久就收起來 */
const CALLED_MS = 4000;
/** 按住畫面這麼久才叫得出來 */
const HOLD_MS = 2000;

/** 狀態字變了就照 cueSound 的規則響一聲。 */
function useCueSound(cue: Cue | null): void {
  const prev = useRef<Cue | null>(null);
  const key = cue ? `${cue.id}|${cue.token}` : null;
  useEffect(() => {
    const kind = cueSound(prev.current, cue);
    prev.current = cue;
    if (kind) playSound(kind);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- key 已涵蓋 cue 的內容
  }, [key]);
}

/** 問答倒數要逐秒判斷：作答前與作答中每 100 毫秒看一次時間。 */
export function useServerNow(active: boolean, skew: number): number {
  const [now, setNow] = useState(() => Date.now() + skew);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now() + skew);
    const t = setInterval(() => setNow(Date.now() + skew), 100);
    return () => clearInterval(t);
  }, [active, skew]);
  return now;
}

/**
 * 舞台的聲音與音量（AC-LIV-05、AC-BGM）：關掉時背景音樂也一起關。音效有：抽獎滾動與揭曉、問答倒數、時間到、公布答案。手機不出聲。
 * 設定列只在還沒開場時出現（AC-CON-09）：開場後由控台遙控，滑鼠怎麼動都不會出現在大螢幕上。
 * 控台不能用時的備案：在這台按鍵盤 S，或按住畫面兩秒，叫得出來。
 */
export function StageSound({ draw, quiz, team, party, skew, solid, prep, children }: { party: PartyView | null; /** 還沒開場：設定列一直在 */ prep: boolean; /** 同一列的其他控制（救場） */ children?: ReactNode; draw: DrawView | null; quiz: QuizView | null; team: TeamView | null; skew: number; /** 這台要不要演立體場景；這場用平面版時是 null */ solid: Solid | null }) {
  const s = useSound();
  const music = useMusicPlaying();
  const live = [quiz?.phase, party?.phase].some((p) => p === 'ready' || p === 'open') || (!!team?.kind && team.phase === 'question');
  const now = useServerNow(live, skew);
  useLoop(draw?.phase === 'spinning');
  useCueSound(drawCue(draw));
  useCueSound(quizCue(quiz, now));
  useCueSound(teamCue(team, now));
  useCueSound(partyCue(party, now));

  const [shown, setShown] = useState(false);
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    let held: ReturnType<typeof setTimeout> | undefined;
    let open = false;
    const show = () => { open = true; setShown(true); clearTimeout(t); t = setTimeout(() => { open = false; setShown(false); }, CALLED_MS); };
    const key = (e: KeyboardEvent) => {
      if (e.code !== 'KeyS' || e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement).closest?.('input:not([type="range"]), textarea, dialog')) return;
      show();
    };
    const down = () => { if (open) show(); clearTimeout(held); held = setTimeout(show, HOLD_MS); };
    const up = () => clearTimeout(held);
    const move = () => { if (open) show(); };
    const on: [string, (e: never) => void][] = [['keydown', key], ['pointerdown', down], ['pointerup', up], ['pointercancel', up], ['pointermove', move]];
    for (const [k, f] of on) window.addEventListener(k, f as EventListener);
    return () => { for (const [k, f] of on) window.removeEventListener(k, f as EventListener); clearTimeout(t); clearTimeout(held); };
  }, []);

  return (
    <>
      <span hidden data-testid="stage-sound" data-on={s.on} data-ready={s.ready} data-last={s.last} data-count={s.count} data-bgm={music.id ?? ''} data-sfx={music.sfx} data-sfx-count={music.sfxCount} />
      {prep && s.on && !s.ready && <button type="button" className="stage-sound-unlock" data-testid="stage-sound-unlock">點一下啟用聲音</button>}
      <div className="stage-sound" data-shown={shown || prep || undefined} data-testid="stage-sound-panel">
        {prep && <strong className="stage-prep" data-testid="stage-prep">開場前準備（控台按「由這台主控」後就不會出現）</strong>}
        <button type="button" aria-pressed={s.on} data-testid="stage-sound-toggle" onClick={() => setSoundPrefs({ ...s, on: !s.on })}>
          {s.on ? '聲音：開' : '聲音：關'}
        </button>
        <label>
          音量
          <input type="range" min={0} max={100} step={5} value={Math.round(s.volume * 100)} disabled={!s.on} data-testid="stage-sound-volume"
            onChange={(e) => setSoundPrefs({ on: s.on, volume: Number(e.target.value) / 100 })} />
        </label>
        {solid && (
          <button type="button" aria-pressed={solid.on} data-testid="stage-solid-toggle" title="這台電腦畫面不順時可以關掉" onClick={() => solid.set(!solid.on)}>
            {solid.on ? '立體場景：開' : '立體場景：關'}
          </button>
        )}
        {children}
      </div>
    </>
  );
}
