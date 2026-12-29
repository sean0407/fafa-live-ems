import { useEffect, useRef, useState } from 'react';
import { isOwnTrack, musicNow, musicSpot, musicStops, NO_MUSIC, pickKey, RECOMMENDED, SFX, SPOT_LABELS, TRACK_USES, trackOf, TRACKS, USE_LABELS, withPick, type MusicAt, type MusicSettings, type MusicState, type OwnSong, type SfxId } from '@fafa/core/music';
import type { StageShown } from '@fafa/protocol';
import { ListenButton, useListen } from '@fafa/ui/listen';
import type { MediaShelf } from './local-media';
import { SongCard } from './Songs';
import { WorkPanel } from './Work';

export const trackName = (id: string | null | undefined, songs: OwnSong[] | null = null): string => (id === NO_MUSIC ? '不放音樂' : trackOf(id)?.name ?? songs?.find((s) => s.id === id)?.name ?? (isOwnTrack(id) ? '自己的音樂' : '這台沒有的曲子'));

/** 舞台的聲音有沒有問題（AC-BGM-09）；沒有就是空字串。stages 是 null：還不知道（離線、還沒連上）。 */
export function soundTrouble(stages: (StageShown | null)[] | null): string {
  if (!stages) return '';
  if (stages.length === 0) return '還沒有舞台連線，先開啟舞台視窗。';
  const heard = stages.flatMap((s) => s?.snd ?? []);
  const on = heard.filter((s) => s === 'on').length;
  if (on > 1) return `有 ${on} 台舞台同時出聲。留一台，其他的到那台電腦按鍵盤 S，把聲音關掉。`;
  if (on === 1 || heard.length === 0) return '';
  return heard.includes('wait') ? '舞台還沒有聲音：到舞台那台電腦，在畫面上點一下。' : '大螢幕靜音中：按最上面的「靜音中」打開聲音。';
}

/** 拉音量時隔這麼久才送一次 */
const SEND_EVERY_MS = 200;
function Volume({ vol, disabled, put }: { vol: number; disabled: boolean; put: (vol: number) => void }) {
  // 拉的時候照手上的，不被慢一拍的回音拉回去
  const [mine, setMine] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const settle = useRef<ReturnType<typeof setTimeout>>(undefined);
  const latest = useRef(put);
  latest.current = put;
  const next = useRef(vol);
  useEffect(() => () => { clearTimeout(settle.current); }, []);
  const shown = mine ?? vol;
  return (
    <label className="music-vol">音量
      <input type="range" min={0} max={100} step={5} value={shown} disabled={disabled} data-testid="music-vol" onChange={(e) => {
        next.current = Number(e.target.value);
        setMine(next.current);
        timer.current ??= setTimeout(() => { timer.current = undefined; latest.current(next.current); }, SEND_EVERY_MS);
        clearTimeout(settle.current);
        settle.current = setTimeout(() => setMine(null), 1500);
      }} />
      <output>{shown}</output>
    </label>
  );
}

/** 控台的「音樂」分頁（AC-BGM-04、06、07、09）：大按鈕播放或暫停，右邊是氣氛音效與換首。 */
export function MusicPanel({ filming, songs, shelf, show, settings, state, at, playing, trouble, disabled, put, sfx }: {
  /** 舞台正在播有聲音的出場影片，音樂先停 */ filming: boolean;
  /** 舞台放得到的自己的音樂；還不知道是 null */ songs: OwnSong[] | null; /** 存在這台電腦的 */ shelf: MediaShelf;
  show: boolean; settings: MusicSettings; state: MusicState; at: MusicAt; /** 舞台回報正在放的；undefined 是不知道 */ playing: string | null | undefined; trouble: string; disabled: boolean; put: (v: MusicState) => void; sfx: (k: SfxId) => void;
}) {
  const listen = useListen();
  const { stop } = listen;
  useEffect(() => { if (!show) stop(); }, [show, stop]);
  const stopped = musicStops(at.scene);
  const now = musicNow(settings, state, at) ?? playing ?? null;
  const spot = settings.mode === 'manual' ? null : musicSpot(at);
  const first: readonly string[] = spot ? RECOMMENDED[spot] : [];
  const rows: { id: string; name: string; file: string | null }[] = [...first.flatMap((id) => trackOf(id) ?? []), ...(songs ?? []).map((s) => ({ ...s, file: shelf.items?.find((x) => x.id === s.id)?.url ?? null })), ...TRACK_USES.flatMap((u) => TRACKS.filter((t) => t.use === u && !first.includes(t.id)))];
  const useOf = (id: string) => { const t = trackOf(id); return t && USE_LABELS[t.use]; };
  const lost = songs !== null && isOwnTrack(now) && !songs.some((s) => s.id === now);
  const mine = shelf.items?.length ?? 0;
  const pick = (id: string) => put(withPick(state, pickKey(settings.mode, at), id));
  return (
    <WorkPanel show={show} label="音樂" testid="music-panel">
      <div className="next">
        <button className="next-btn next-named" data-testid="music-play" disabled={disabled} onClick={() => put({ ...state, on: !state.on })}>
          <span className="next-what">{state.on ? '暫停' : '播放'}</span><span className="next-name" data-testid="music-now">{now ? trackName(now, songs) : '還沒選曲子'}</span>
        </button>
        <Volume vol={state.vol} disabled={disabled} put={(vol) => put({ ...state, vol })} />
        {trouble && <p className="warn next-note" role="status" data-testid="music-trouble">{trouble}</p>}
        {!trouble && lost && <p className="warn next-note" role="status" data-testid="music-lost">舞台那台電腦放不出這首，先放推薦的。換一首，或到那台重新加。</p>}
        {!trouble && filming && state.on && <p className="muted next-note" role="status" data-testid="music-filming">影片播放中，音樂先停，播完就接回來。</p>}
        {!trouble && stopped && state.on && <p className="muted next-note">{at.scene === 'hold' ? '救場' : '全黑'}時音樂先停，換畫面就接回來。</p>}
      </div>
      <div className="side stack">
        <h2 style={{ margin: 0 }}>音效</h2>
        <div className="sfx-pad">
          {SFX.map((s) => <button key={s.id} data-testid={`sfx-${s.id}`} disabled={disabled} onClick={() => sfx(s.id)}>{s.name}</button>)}
        </div>
        <h2 style={{ margin: 0 }}>{spot ? `${SPOT_LABELS[spot]}的音樂` : '音樂'}</h2>
        <ul className="con-tracks" data-testid="con-tracks">
          {[...rows, null].map((t) => (
            <li key={t?.id ?? NO_MUSIC}>
              <button className="con-track" data-testid="music-track" aria-pressed={now === (t?.id ?? NO_MUSIC)} disabled={disabled || (stopped && settings.mode === 'auto')} onClick={() => pick(t?.id ?? NO_MUSIC)}>
                <span>{t ? t.name : trackName(NO_MUSIC)}</span>{t && (first.includes(t.id) ? <small>推薦</small> : <small>{useOf(t.id)}</small>)}{t && isOwnTrack(t.id) && <small>自己的</small>}
              </button>
              {t?.file && <ListenButton listen={listen} file={t.file} name={t.name} />}
            </li>
          ))}
        </ul>
        <details className="clip-more" data-testid="song-more">
          <summary>自己的音樂{mine > 0 && `（${mine}）`}</summary>
          {songs !== null && shelf.items && shelf.items.length > 0 && !shelf.items.some((s) => songs.some((x) => x.id === s.id)) && <p className="warn" role="status" style={{ margin: 0 }} data-testid="song-hidden">在這台電腦開啟舞台視窗，上面的清單才選得到這些。</p>}
          <SongCard shelf={shelf} listen={listen} />
        </details>
      </div>
    </WorkPanel>
  );
}
