import { useEffect, useId, useState } from 'react';
import { MUSIC_SPOTS, NO_MUSIC, RECOMMENDED, SPOT_LABELS, TRACK_USES, trackOf, TRACKS, USE_LABELS, type MusicMode, type MusicSettings } from '@fafa/core';
import type { StageIntro } from '@fafa/protocol';
import { ListenButton, useListen, type Listen } from '@fafa/ui/listen';
import { api } from './supabase';
import { useAsync } from './hooks';
import { Help } from './Help';

interface Setup { music: MusicSettings; intros: StageIntro[] }

function TrackSelect({ label, value, first, inherit, disabled, listen, onPick }: { label: string; value: string; first: readonly string[]; /** 沒另外選時用哪一首 */ inherit?: string; disabled: boolean; listen: Listen; onPick: (id: string | null) => void }) {
  const at = useId();
  const heard = trackOf(value || inherit);
  const option = (id: string) => <option key={id} value={id}>{trackOf(id)?.name ?? id}</option>;
  return (
    <div className="music-row">
      <div>
        <label className="music-what" htmlFor={at}>{label}</label>
        <select id={at} value={value} disabled={disabled} onChange={(e) => onPick(e.target.value || null)}>
          {inherit !== undefined && <option value="">照類型（{trackOf(inherit)?.name ?? '不放音樂'}）</option>}
          <optgroup label="推薦">{first.map(option)}</optgroup>
          <option value={NO_MUSIC}>不放音樂</option>
          {TRACK_USES.map((u) => <optgroup key={u} label={USE_LABELS[u]}>{TRACKS.filter((t) => t.use === u && !first.includes(t.id)).map((t) => option(t.id))}</optgroup>)}
        </select>
      </div>
      <ListenButton listen={listen} file={heard?.file ?? null} name={heard?.name ?? label} />
    </div>
  );
}

/** 背景音樂（AC-BGM-02、07）：每種場景放哪一首、自動還是手動換。改了就存。 */
export function MusicPanel({ eventId, active, closed }: { eventId: string; /** 正在看這一頁：出場頁剛改過的話要重讀 */ active: boolean; closed: boolean }) {
  const [setup, setSetup] = useState<Setup | null>(null);
  const { error, busy, run } = useAsync();
  const listen = useListen();
  const base = `/events/${eventId}/music`;
  const load = () => run(async () => setSetup(await api<Setup>(base)));
  const { stop } = listen;
  useEffect(() => { if (active) void load(); else stop(); }, [eventId, active]);
  const save = (body: Record<string, unknown>) => void run(async () => setSetup(await api<Setup>(base, { method: 'PUT', body: JSON.stringify(body) })));
  const off = closed || busy;
  const spots = setup?.music.spots ?? {};
  return (
    <section className="card stack" data-testid="music-setup">
      <h2 style={{ margin: 0 }}>背景音樂 <Help label="背景音樂說明">音樂從舞台那台電腦播出。自動：大螢幕換畫面，音樂跟著換。手動：由控台的人自己換。當天在控台都還能改。</Help></h2>
      {setup && (
        <>
          <div className="seg music-mode" role="group" aria-label="怎麼換音樂">
            {([['auto', '自動換'], ['manual', '手動換']] as [MusicMode, string][]).map(([k, t]) => (
              <button key={k} type="button" aria-pressed={setup.music.mode === k} disabled={off} onClick={() => save({ mode: k })}>{t}</button>
            ))}
          </div>
          {setup.music.mode === 'auto' && (
            <>
              <div className="music-rows">
                {MUSIC_SPOTS.map((k) => (
                  <TrackSelect key={k} label={SPOT_LABELS[k]} value={spots[k] ?? RECOMMENDED[k][0]} first={RECOMMENDED[k]} disabled={off} listen={listen} onPick={(track) => save({ spot: k, track })} />
                ))}
              </div>
              {setup.intros.length > 0 && (
                <>
                  <h3 style={{ margin: 0 }}>各別出場</h3>
                  <div className="music-rows" data-testid="music-intros">
                    {setup.intros.map((i) => (
                      <TrackSelect key={i.id} label={i.name} value={i.music ?? ''} first={RECOMMENDED[i.kind]} inherit={spots[i.kind] ?? RECOMMENDED[i.kind][0]} disabled={off} listen={listen} onPick={(track) => save({ intro: i.id, track })} />
                    ))}
                  </div>
                </>
              )}
            </>
          )}
        </>
      )}
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      {error && !setup && <div className="row"><button disabled={busy} onClick={() => void load()}>再試一次</button></div>}
    </section>
  );
}
