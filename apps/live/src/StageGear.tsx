import { useEffect, useRef, useState } from 'react';
import type { StageGear, StageShown } from '@fafa/protocol';
import { readSoundPrefs, setSoundPrefs, SOUND_KEY } from './sound';
import { SOLID_KEY } from './solid';

// 控台遙控大螢幕的聲音與立體場景（AC-CON-08）。連著房間時照舞台回報的顯示；沒有網路時管同一台電腦的舞台，設定就存在這台。

export interface GearNow { on: boolean; vol: number; /** 沒有立體場景可以開關時沒有這一項 */ solid?: boolean; /** 瀏覽器還不讓舞台出聲 */ wait?: boolean }

/** 舞台回報的設定：好幾台時先看有在出聲的那一台。舊版的舞台沒有回報就是 null */
export function gearOf(stages: (StageShown | null)[] | null): GearNow | null {
  const told = (stages ?? []).filter((s): s is StageShown => s?.vol !== undefined);
  const main = told.find((s) => s.snd !== 'off') ?? told[0];
  const solid = told.find((s) => s.solid !== undefined)?.solid;
  return main ? { on: main.snd !== 'off', vol: main.vol!, ...(main.snd === 'wait' && !told.some((s) => s.snd === 'on') ? { wait: true } : {}), ...(solid === undefined ? {} : { solid }) } : null;
}

const readHere = (): GearNow => {
  try {
    const p = readSoundPrefs(localStorage.getItem(SOUND_KEY));
    return { on: p.on, vol: Math.round(p.volume * 100), solid: localStorage.getItem(SOLID_KEY) !== '1' };
  } catch { return { on: true, vol: 70, solid: true }; }
};
/** 這台電腦上的舞台設定（沒有網路時用）；舞台視窗改了也會跟著變 */
export function useGearHere(active: boolean): [GearNow, (v: StageGear) => void] {
  const [now, setNow] = useState(readHere);
  useEffect(() => {
    if (!active) return;
    const read = () => setNow(readHere());
    read();
    window.addEventListener('storage', read);
    return () => window.removeEventListener('storage', read);
  }, [active]);
  return [now, (v) => {
    if ('solid' in v) { try { if (v.solid) localStorage.removeItem(SOLID_KEY); else localStorage.setItem(SOLID_KEY, '1'); } catch { /* 存不了：舞台視窗還是會照做 */ } } else setSoundPrefs({ on: v.on, volume: v.vol / 100 });
    setNow((was) => ({ ...was, ...v }));
  }];
}

/** 拉音量時隔這麼久才送一次 */
const SEND_EVERY_MS = 200;
/** 送出去之後，這段時間內照手上的顯示，不被慢一拍的回報拉回去 */
const SETTLE_MS = 2000;

/** 控台最上面固定的音量與靜音（S18） */
export function StageVolume({ now, disabled, why, here = false, put, wake }: { now: GearNow | null; /** 沒有網路：只管得到這台電腦的舞台視窗 */ here?: boolean; disabled: boolean; /** 不能調的原因 */ why: string; put: (v: { on: boolean; vol: number }) => void; /** 瀏覽器還不讓舞台出聲時按的；null 是現在不能按 */ wake: (() => void) | null }) {
  const [mine, setMine] = useState<{ on: boolean; vol: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const settle = useRef<ReturnType<typeof setTimeout>>(undefined);
  const latest = useRef(put);
  latest.current = put;
  const next = useRef({ on: true, vol: 70 });
  useEffect(() => () => { clearTimeout(settle.current); clearTimeout(timer.current); }, []);
  const shown = mine ?? now;
  const off = disabled || !shown;
  const change = (v: { on: boolean; vol: number }, soon: boolean) => {
    next.current = v;
    setMine(v);
    if (soon) { clearTimeout(timer.current); timer.current = undefined; latest.current(v); } else timer.current ??= setTimeout(() => { timer.current = undefined; latest.current(next.current); }, SEND_EVERY_MS);
    clearTimeout(settle.current);
    settle.current = setTimeout(() => setMine(null), SETTLE_MS);
  };
  const muted = !!shown && !shown.on;
  return (
    <div className="con-vol" role="group" aria-label="大螢幕的聲音" data-testid="stage-vol" title={off ? why : undefined}>
      {!mine && now?.wait ? <button type="button" disabled={off || !wake} data-testid="stage-wake" onClick={() => wake?.()}>打開聲音</button>
        : <button type="button" aria-pressed={muted} disabled={off} data-testid="stage-mute" onClick={() => change({ on: muted, vol: muted && shown!.vol === 0 ? 40 : shown!.vol }, true)}>{muted ? '靜音中' : '靜音'}</button>}
      <input type="range" aria-label="大螢幕音量" min={0} max={100} step={5} value={shown?.vol ?? 0} disabled={off} data-testid="stage-vol-range"
        onChange={(e) => change({ on: true, vol: Number(e.target.value) }, false)} />
      <output>{shown ? shown.vol : '－'}</output>
      {here && !off && <small data-testid="stage-vol-here">只管這台電腦</small>}
    </div>
  );
}
