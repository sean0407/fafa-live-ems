import { useEffect, useRef, useState } from 'react';
import { lengthLabel, sizeLabel, type Rescue } from './rescue-store';
import { useSound } from './sound';

/** 內建的救場畫面上的字。人看得懂「等一下就好」，不提連線、當機。 */
export const HOLD = { title: '稍候片刻', sub: '節目馬上繼續' };

/**
 * 舞台上的救場影片：平常藏著先載好，一按就播，從頭開始、一直重播。
 * 還沒真的播出來、或播到一半壞掉時是透明的，底下就是內建的「稍候片刻」。聲音照這台舞台的音效與音量。
 */
export function RescuePlayer({ url, on, onCover }: { url: string | null; on: boolean; onCover: (covered: boolean) => void }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const s = useSound();
  const told = useRef(onCover);
  told.current = onCover;
  const silent = useRef(true);
  silent.current = !(s.on && s.ready && s.volume > 0);
  const covered = on && url !== null && playing;
  useEffect(() => { told.current(covered); }, [covered]);
  useEffect(() => { setPlaying(false); }, [url]);
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    v.volume = s.volume;
    // 還沒有人在這個視窗點過：瀏覽器不讓出聲，先靜音播，點過之後就有聲音
    v.muted = silent.current;
  }, [url, s.on, s.ready, s.volume]);
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    if (!on) { v.pause(); setPlaying(false); return; }
    let stop = false;
    v.currentTime = 0;
    v.muted = silent.current;
    // 只有「瀏覽器不讓出聲」才改成靜音再播；剛按就收起造成的中斷不算
    v.play().catch((e: Error) => { if (stop || e.name !== 'NotAllowedError') return; v.muted = true; v.play().catch(() => setPlaying(false)); });
    return () => { stop = true; };
  }, [on, url]);
  if (!url) return null;
  return <video ref={ref} className="stage-rescue" data-on={covered || undefined} data-testid="stage-rescue" src={url} loop playsInline muted preload="auto" tabIndex={-1} aria-hidden="true"
    onPlaying={() => setPlaying(true)} onError={() => setPlaying(false)} />;
}

/** 選救場影片：控台的「設備」與舞台右下角用同一塊。 */
export function RescueCard({ rescue, where }: { rescue: Rescue; where: 'console' | 'stage' }) {
  const { info, url, busy, error } = rescue;
  const input = useRef<HTMLInputElement>(null);
  return (
    <section className="card stack rescue-card" data-testid="rescue-card" data-has={info ? 'yes' : info === null ? 'no' : 'reading'}>
      <h2 style={{ margin: 0 }}>救場影片</h2>
      {info && url && (
        <div className="rescue-now">
          <video src={url} controls muted preload="metadata" aria-label="救場影片預覽" />
          <p style={{ margin: 0 }}><strong data-testid="rescue-name">{info.name}</strong><br /><span className="muted">{lengthLabel(info.seconds)}・{sizeLabel(info.size)}</span></p>
        </div>
      )}
      {info === null && <p style={{ margin: 0 }}>這台電腦還沒選影片。按「救場」會播內建的「{HOLD.title}」。</p>}
      <div className="row">
        <input ref={input} type="file" accept="video/*" hidden data-testid="rescue-file" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void rescue.pick(f); }} />
        <button type="button" disabled={busy || info === undefined} onClick={() => input.current?.click()}>{busy ? '處理中…' : info ? '換一支影片…' : '選影片…'}</button>
        {info && <button type="button" disabled={busy} onClick={() => void rescue.remove()}>移除</button>}
      </div>
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      <p className="muted" style={{ margin: 0 }}>{where === 'console' ? '影片只存在這台電腦。舞台是另一台電腦時，開場前在那一台的舞台畫面右下角選；開場後按鍵盤 S 才會出現。' : '影片只存在這台電腦，沒有網路也能播。換電腦要再選一次。'}</p>
    </section>
  );
}

/** 舞台右下角的救場按鈕，和選影片的視窗。 */
export function RescueControls({ rescue, on, onToggle }: { rescue: Rescue; on: boolean; onToggle: () => void }) {
  const box = useRef<HTMLDialogElement>(null);
  return (
    <>
      <button type="button" data-testid="stage-rescue-toggle" onClick={onToggle}>{on ? '收起救場' : '救場'}</button>
      <button type="button" data-testid="stage-rescue-open" onClick={() => box.current?.showModal()}>{rescue.info ? '救場影片：有' : '救場影片：還沒選'}</button>
      <dialog ref={box} className="rescue-dialog" aria-label="救場影片" data-testid="rescue-dialog">
        <RescueCard rescue={rescue} where="stage" />
        <button type="button" onClick={() => box.current?.close()}>關閉</button>
      </dialog>
    </>
  );
}
