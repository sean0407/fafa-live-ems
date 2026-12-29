import { useEffect, useRef, useState } from 'react';
import type { CUES } from '@fafa/core/music';

/**
 * 舞台的音效（AC-LIV-05、AC-CON-20）：抽獎滾動、揭曉、倒數、時間到、公布答案。
 * 平常放錄音檔（bgm.ts 先下載解開好，交給 setRecording）；檔案還沒好或壞了，就由程式當場合成一個，不會沒聲音。
 * 開關與音量記在這台電腦上（舞台通常就是接喇叭的那一台）。
 */
export type SoundKind = keyof typeof CUES;

/** 一個音：頻率（Hz）、從第幾秒開始、長度（秒）、波形、相對音量。 */
export interface Note { f: number; at: number; len: number; wave: OscillatorType; gain: number }
const n = (f: number, at: number, len: number, wave: OscillatorType = 'triangle', gain = 1): Note => ({ f, at, len, wave, gain });

export const SOUND_NOTES: Record<SoundKind, Note[]> = {
  // 滾動時的「喀」：短而輕，連續播不吵
  tick: [n(1400, 0, 0.03, 'square', 0.25)],
  // 揭曉：上行琶音收在長音
  reveal: [n(523, 0, 0.12), n(659, 0.09, 0.12), n(784, 0.18, 0.12), n(1047, 0.27, 0.7, 'triangle', 1.1), n(1319, 0.27, 0.7, 'sine', 0.5)],
  // 倒數的每一秒
  count: [n(880, 0, 0.12, 'sine')],
  // 開始作答
  go: [n(1320, 0, 0.28, 'sine', 1.1)],
  // 時間到
  end: [n(330, 0, 0.18, 'sawtooth', 0.45), n(247, 0.2, 0.45, 'sawtooth', 0.45)],
  // 公布答案
  answer: [n(784, 0, 0.16, 'sine'), n(1175, 0.14, 0.5, 'sine', 1.1)],
};

/** 滾動時每隔多久「喀」一聲（毫秒）。 */
export const SPIN_TICK_MS = 120;

export interface SoundPrefs { on: boolean; volume: number }
export const DEFAULT_SOUND: SoundPrefs = { on: true, volume: 0.7 };
export const SOUND_KEY = 'fafa.sound';

/** 記下來的設定不直接信任：壞掉的用預設，音量限制在 0～1。 */
export function readSoundPrefs(raw: string | null): SoundPrefs {
  try {
    const v = JSON.parse(raw ?? 'null') as { on?: unknown; volume?: unknown } | null;
    if (!v || typeof v !== 'object') return DEFAULT_SOUND;
    const volume = typeof v.volume === 'number' && Number.isFinite(v.volume) ? Math.min(1, Math.max(0, v.volume)) : DEFAULT_SOUND.volume;
    return { on: typeof v.on === 'boolean' ? v.on : DEFAULT_SOUND.on, volume };
  } catch {
    return DEFAULT_SOUND;
  }
}

let ctx: AudioContext | null = null;
/** 這台電腦現在的聲音設定 */
export const soundPrefs = (): SoundPrefs => prefs;
let prefs: SoundPrefs = (() => { try { return readSoundPrefs(localStorage.getItem(SOUND_KEY)); } catch { return DEFAULT_SOUND; } })();
const listeners = new Set<() => void>();
/** 給測試與控台看的：最後播了什麼、播了幾次（沒真的播出來的不算）。 */
const played = { last: '', count: 0 };
/** 解開好的錄音 */
const recorded = new Map<SoundKind, AudioBuffer>();
export const setRecording = (kind: SoundKind, buf: AudioBuffer): void => { recorded.set(kind, buf); };
export const hasRecording = (kind: SoundKind): boolean => recorded.has(kind);
const notify = () => { for (const l of listeners) l(); };

function audio(): AudioContext | null {
  if (!ctx) {
    try { ctx = new AudioContext(); } catch { return null; }
    ctx.onstatechange = notify;
    // 全部的聲音（音效、背景音樂）都經過這裡：關掉、調音量一次管到
    main = ctx.createGain();
    main.gain.value = loud();
    // 好幾種聲音疊在一起時不要破音
    const guard = ctx.createDynamicsCompressor();
    guard.threshold.value = -3; guard.knee.value = 0; guard.ratio.value = 20; guard.attack.value = 0.002; guard.release.value = 0.12;
    main.connect(guard).connect(ctx.destination);
  }
  return ctx;
}
let main: GainNode | null = null;
const loud = () => (prefs.on ? prefs.volume : 0);
/** 給背景音樂與氣氛音效接的出口（bgm.ts） */
export const outlet = (): { ctx: AudioContext; out: AudioNode } | null => { const a = audio(); return a && main ? { ctx: a, out: main } : null; };
let ducked: (kind: SoundKind) => void = () => {};
/** 抽獎、問答的音效響的時候通知一聲：背景音樂要壓低 */
export const onDuck = (f: (kind: SoundKind) => void): void => { ducked = f; };

/** 瀏覽器要在使用者點按的當下才讓網頁出聲：舞台上任何一次點按都順便打開。 */
export function unlockSound(): void {
  const a = audio();
  if (a && a.state === 'suspended') void a.resume().then(notify, () => {});
}

export function setSoundPrefs(next: SoundPrefs): void {
  prefs = readSoundPrefs(JSON.stringify(next));
  if (ctx && main) main.gain.setTargetAtTime(loud(), ctx.currentTime, 0.05);
  try { localStorage.setItem(SOUND_KEY, JSON.stringify(prefs)); } catch { /* 存不了就只這次有效 */ }
  notify();
}

export function playSound(kind: SoundKind): void {
  if (!prefs.on || prefs.volume <= 0) return;
  const a = audio();
  if (!a || a.state !== 'running') return;
  const t0 = a.currentTime + 0.01;
  const take = recorded.get(kind);
  if (take) {
    const src = a.createBufferSource();
    src.buffer = take;
    src.connect(main!);
    src.start(t0);
  } else for (const note of SOUND_NOTES[kind]) {
    const osc = a.createOscillator();
    const gain = a.createGain();
    osc.type = note.wave;
    osc.frequency.value = note.f;
    // 起音、收尾都帶一點斜度，免得「啪」一聲
    const peak = 0.3 * note.gain;
    gain.gain.setValueAtTime(0, t0 + note.at);
    gain.gain.linearRampToValueAtTime(peak, t0 + note.at + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + note.at + note.len);
    osc.connect(gain).connect(main!);
    osc.start(t0 + note.at);
    osc.stop(t0 + note.at + note.len + 0.02);
  }
  ducked(kind);
  played.last = kind;
  played.count += 1;
  notify();
}

export interface SoundState extends SoundPrefs { ready: boolean; last: string; count: number }
const snapshot = (): SoundState => ({ ...prefs, ready: ctx?.state === 'running', last: played.last, count: played.count });

/** 目前的設定與狀態（改了會重畫）。 */
export function useSound(): SoundState {
  const [s, set] = useState(snapshot);
  useEffect(() => {
    const l = () => set(snapshot());
    listeners.add(l);
    // 舞台上任何點按都順便打開聲音
    const unlock = () => unlockSound();
    window.addEventListener('pointerdown', unlock);
    window.addEventListener('keydown', unlock);
    // 建好就試一次：有些瀏覽器（之前在這個網站點過）不必再點
    if (prefs.on) unlockSound();
    l();
    return () => { listeners.delete(l); window.removeEventListener('pointerdown', unlock); window.removeEventListener('keydown', unlock); };
  }, []);
  return s;
}

/** 這台有沒有聲音：on 有、off 關掉了、wait 瀏覽器還在等人點一下。只在變了的時候重畫（滾動時每 0.1 秒響一聲也不會）。 */
export function useSoundState(): 'on' | 'off' | 'wait' {
  const read = () => (!prefs.on || prefs.volume <= 0 ? 'off' as const : ctx?.state === 'running' ? 'on' as const : 'wait' as const);
  const [s, set] = useState(read);
  useEffect(() => { const l = () => set(read()); listeners.add(l); l(); return () => { listeners.delete(l); }; }, []);
  return s;
}

/**
 * key 換成新的值時播一次。剛打開畫面時已經是這個狀態的不播（舞台重新整理不會把上一次的揭曉再響一次）。
 */
export function useCue(key: string | null, kind: SoundKind): void {
  const seen = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const first = seen.current === undefined;
    if (key !== seen.current) {
      seen.current = key;
      if (!first && key !== null) playSound(kind);
    }
  }, [key, kind]);
}

/** active 期間一直「喀喀喀」（抽獎滾動）。 */
export function useLoop(active: boolean, kind: SoundKind = 'tick', every = SPIN_TICK_MS): void {
  useEffect(() => {
    if (!active) return;
    playSound(kind);
    const id = setInterval(() => playSound(kind), every);
    return () => clearInterval(id);
  }, [active, kind, every]);
}
