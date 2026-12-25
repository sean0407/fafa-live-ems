import { useEffect, useRef, useState } from 'react';
import type { StageIntro } from '@fafa/protocol';
import type { LocalMedia, MediaShelf } from './local-media';
import { lengthLabel, sizeLabel } from './rescue-store';
import { useSound } from './sound';

/** 多久還播不出來就放棄，改放介紹頁 */
const START_MS = 4_000;

/**
 * 出場影片（AC-ENT-06）：那一頁放上大螢幕時從頭播一次，播完停在介紹頁。播不出來就直接是介紹頁。
 * 下一位的影片先藏著載好，按下去就有。
 */
export function ClipPlayer({ clip, on, cue, onState }: {
  clip: LocalMedia; /** 大螢幕現在就是這一頁 */ on: boolean;
  /** 還是這一位的時間：中間按了救場、全黑也算，回來從停下的地方接著播，播完的不重播 */ cue: boolean;
  /** play：畫面出來了；wait：馬上要播；null：沒有在播 */ onState: (s: 'play' | 'wait' | null) => void;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [done, setDone] = useState(false);
  const s = useSound();
  const silent = useRef(true);
  silent.current = !(s.on && s.ready && s.volume > 0);
  const run = on && !done;
  const state = !run ? null : playing ? 'play' : 'wait';
  const told = useRef(onState);
  told.current = onState;
  useEffect(() => { told.current(state); }, [state]);
  useEffect(() => () => told.current(null), []);
  useEffect(() => {
    if (cue) return;
    setDone(false);
    if (ref.current) ref.current.currentTime = 0;
  }, [cue]);
  useEffect(() => {
    const v = ref.current!;
    v.volume = s.volume;
    v.muted = silent.current;
  }, [s.on, s.ready, s.volume]);
  useEffect(() => {
    const v = ref.current!;
    if (!run) { v.pause(); setPlaying(false); return; }
    let stop = false;
    const give = () => { if (!stop) setDone(true); };
    v.muted = silent.current;
    // 瀏覽器還不讓出聲：先靜音播，有人在這個視窗點過之後就有聲音
    v.play().catch((e: Error) => { if (stop) return; if (e.name !== 'NotAllowedError') { give(); return; } v.muted = true; v.play().catch(give); });
    const timer = setTimeout(() => { if (v.paused || v.readyState < 3) give(); }, START_MS);
    return () => { stop = true; clearTimeout(timer); };
  }, [run]);
  return <video ref={ref} className="stage-rescue" data-on={state === 'play' || undefined} data-testid="stage-clip" data-intro={clip.id} src={clip.url} playsInline muted preload="auto" tabIndex={-1} aria-hidden="true"
    onPlaying={() => setPlaying(true)} onEnded={() => setDone(true)} onError={() => setDone(true)} />;
}

/** 每一位的影片：控台的「出場」與舞台右下角用同一塊。 */
export function ClipCard({ intros, shelf, where }: { intros: StageIntro[]; shelf: MediaShelf; where: 'console' | 'stage' }) {
  const input = useRef<HTMLInputElement>(null);
  const target = useRef('');
  const { items, busy, error } = shelf;
  return (
    <div className="stack clip-card" data-testid="clip-card">
      <input ref={input} type="file" accept="video/*" hidden data-testid="clip-file" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void shelf.put(target.current, f); }} />
      <ul className="clip-list">
        {intros.map((i) => {
          const clip = items?.find((c) => c.id === i.id);
          return (
            <li key={i.id} data-testid="clip-row">
              <div className="clip-text">
                <strong>{i.name}</strong>
                <span className="muted">{clip ? `${clip.name}・${lengthLabel(clip.seconds)}・${sizeLabel(clip.size)}` : '沒有影片'}</span>
              </div>
              <div className="row">
                <button type="button" disabled={busy !== null || !items} aria-label={`${clip ? '換掉' : '選'} ${i.name} 的影片`} onClick={() => { target.current = i.id; input.current?.click(); }}>{busy === i.id ? '處理中…' : clip ? '換一支…' : '選影片…'}</button>
                {clip && <button type="button" disabled={busy !== null} aria-label={`移除 ${i.name} 的影片`} onClick={() => void shelf.remove(i.id)}>移除</button>}
              </div>
              {error?.id === i.id && <p className="error" role="alert" style={{ margin: 0 }}>{error.text}</p>}
            </li>
          );
        })}
      </ul>
      {error && !intros.some((i) => i.id === error.id) && <p className="error" role="alert" style={{ margin: 0 }}>{error.text}</p>}
      <p className="muted" style={{ margin: 0 }}>{where === 'console' ? '影片只存在這台電腦，播完停在介紹頁。舞台是另一台電腦時，到那一台動一下滑鼠，從右下角選。' : '影片只存在這台電腦，沒有網路也能播，播完停在介紹頁。'}</p>
    </div>
  );
}

/** 舞台右下角：選出場影片的視窗。 */
export function ClipControls({ intros, shelf }: { intros: StageIntro[]; shelf: MediaShelf }) {
  const box = useRef<HTMLDialogElement>(null);
  if (intros.length === 0) return null;
  const n = intros.filter((i) => shelf.items?.some((c) => c.id === i.id)).length;
  return (
    <>
      <button type="button" data-testid="stage-clip-open" onClick={() => box.current?.showModal()}>出場影片：{n ? `${n} 支` : '還沒選'}</button>
      <dialog ref={box} className="rescue-dialog" aria-label="出場影片" data-testid="clip-dialog">
        <h2 style={{ margin: '0 0 12px' }}>出場影片</h2>
        <ClipCard intros={intros} shelf={shelf} where="stage" />
        <button type="button" onClick={() => box.current?.close()}>關閉</button>
      </dialog>
    </>
  );
}
