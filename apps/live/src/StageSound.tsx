import type { Solid } from './solid';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { DrawView, QuizView, TeamView } from '@fafa/protocol';
import { cueSound, drawCue, quizCue, teamCue, type Cue } from './stage-cues';
import { useMusicPlaying } from './bgm';
import { playSound, setSoundPrefs, useLoop, useSound } from './sound';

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
function useServerNow(active: boolean, skew: number): number {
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
 * 控制鈕平常藏著，滑鼠一動才出現在右下角；瀏覽器還不讓出聲時，左下角提示點一下。
 */
export function StageSound({ draw, quiz, team, skew, solid, children }: { /** 同一列的其他控制（救場） */ children?: ReactNode; draw: DrawView | null; quiz: QuizView | null; team: TeamView | null; skew: number; /** 這台要不要演立體場景；這場用平面版時是 null */ solid: Solid | null }) {
  const s = useSound();
  const music = useMusicPlaying();
  const live = quiz !== null && (quiz.phase === 'ready' || quiz.phase === 'open');
  const now = useServerNow(live, skew);
  useLoop(draw?.phase === 'spinning');
  useCueSound(drawCue(draw));
  useCueSound(quizCue(quiz, now));
  useCueSound(teamCue(team));

  const [shown, setShown] = useState(false);
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const on = () => { setShown(true); clearTimeout(t); t = setTimeout(() => setShown(false), 3000); };
    // 觸控螢幕點一下不會有「移動」
    const kinds = ['pointermove', 'pointerdown'] as const;
    for (const k of kinds) window.addEventListener(k, on);
    return () => { for (const k of kinds) window.removeEventListener(k, on); clearTimeout(t); };
  }, []);

  return (
    <>
      <span hidden data-testid="stage-sound" data-on={s.on} data-ready={s.ready} data-last={s.last} data-count={s.count} data-bgm={music.id ?? ''} data-sfx={music.sfx} data-sfx-count={music.sfxCount} />
      {s.on && !s.ready && <button type="button" className="stage-sound-unlock" data-testid="stage-sound-unlock">點一下啟用聲音</button>}
      <div className="stage-sound" data-shown={shown || undefined} data-testid="stage-sound-panel">
        <button type="button" aria-pressed={s.on} data-testid="stage-sound-toggle" onClick={() => setSoundPrefs({ ...s, on: !s.on })}>
          {s.on ? '聲音：開' : '聲音：關'}
        </button>
        <label>
          音量
          <input type="range" min={0} max={100} step={5} value={Math.round(s.volume * 100)} disabled={!s.on} data-testid="stage-sound-volume"
            onChange={(e) => setSoundPrefs({ on: s.on, volume: Number(e.target.value) / 100 })} />
        </label>
        {solid && (
          <button type="button" aria-pressed={solid.on} data-testid="stage-solid-toggle" title="這台電腦畫面不順時可以關掉" onClick={solid.toggle}>
            {solid.on ? '立體場景：開' : '立體場景：關'}
          </button>
        )}
        {children}
      </div>
    </>
  );
}
