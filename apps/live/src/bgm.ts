import { useEffect, useState } from 'react';
import { CUES, LOOP_FROM, NO_MUSIC, musicNow, musicStops, musicUrl, musicUsed, SFX, SOUND_FILES, trackOf, withoutLost, type MusicAt, type MusicSettings, type MusicState, type SfxId } from '@fafa/core/music';
import { hasRecording, onDuck, outlet, setRecording, type SoundKind } from './sound';

/**
 * 舞台的背景音樂與氣氛音效（AC-BGM-03～06）。只有舞台這台電腦出聲。
 * 整首解開放在記憶體、從樣本的位置接回開頭：接頭聽不出中斷，連播幾小時也不會多佔記憶體。
 */
/** 換首、暫停、接回來時淡出淡入幾秒 */
export const FADE_S = 1.2;
/** 救場、全黑要馬上安靜 */
const STOP_S = 0.25;
/** 揭曉、倒數時壓到幾成 */
export const DUCK = 0.25;
const CACHE = 'fafa-live-music';
/** 解開的曲子一首約 10～50 MB：只留現在這首和剛換掉的 */
const KEEP_DECODED = 2;
const RETRY_MS = 5_000;
/** 一個檔最多等多久：連上了卻不回的，不能讓後面的一直排隊 */
const FETCH_MS = 60_000;

interface Deck { id: string; gain: GainNode; /** 現在放到第幾秒 */ pos: () => number; /** 幾秒後停掉，停了叫 done；可以再叫一次改成更快 */ end: (secs: number, done: () => void) => void }
let deck: Deck | null = null;
/** 暫停或救場時停在哪裡，接回來從這裡繼續 */
let held: { id: string; from: number } | null = null;
let ducker: GainNode | null = null;
let level: GainNode | null = null;
let turn = 0;
/** 選了「不放音樂」：換到沒有自己音樂的畫面（自訂圖片）時也不要自己放起來 */
let quiet = false;
/** 正在淡出的（換首時上一首還會響一下）：救場、全黑要一起停 */
const leaving = new Set<Deck>();
const listeners = new Set<() => void>();
const notify = () => { for (const l of listeners) l(); };

/** 拿檔案：先看這台電腦存好的（沒有網路也有），沒有才下載並存起來 */
async function fetchSound(file: string): Promise<ArrayBuffer> {
  const url = musicUrl(file);
  const cache = 'caches' in window ? await caches.open(CACHE).catch(() => null) : null;
  const hit = await cache?.match(url);
  if (hit) return hit.arrayBuffer();
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_MS) });
  if (!res.ok) throw new Error('音樂檔下載不到。');
  await cache?.put(url, res.clone()).catch(() => undefined);
  return res.arrayBuffer();
}
const decoded = new Map<string, Promise<AudioBuffer>>();
function buffer(ctx: AudioContext, file: string, keep: number): Promise<AudioBuffer> {
  let b = decoded.get(file);
  if (b) { decoded.delete(file); decoded.set(file, b); return b; }
  b = fetchSound(file).then((a) => ctx.decodeAudioData(a));
  b.catch(() => { if (decoded.get(file) === b) decoded.delete(file); });
  decoded.set(file, b);
  // 只清背景音樂的（音效很小，一直留著）
  const songs = [...decoded.keys()].filter((f) => !SFX.some((s) => s.file === f));
  for (const f of songs.slice(0, Math.max(0, songs.length - keep))) decoded.delete(f);
  return b;
}

function wire(): { ctx: AudioContext; to: AudioNode } | null {
  const o = outlet();
  if (!o) return null;
  if (!ducker || !level) {
    ducker = o.ctx.createGain();
    level = o.ctx.createGain();
    level.connect(ducker).connect(o.out);
  }
  return { ctx: o.ctx, to: level };
}
/** 內建的曲子：整首解開，從樣本的位置循環 */
function playBuilt(ctx: AudioContext, buf: AudioBuffer, loop: number, from: number, gain: GainNode): Pick<Deck, 'pos' | 'end'> {
  const at = ctx.currentTime;
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.loop = true;
  src.loopStart = LOOP_FROM;
  src.loopEnd = LOOP_FROM + loop;
  src.connect(gain);
  src.start(at, from);
  return {
    pos: () => LOOP_FROM + ((from + Math.max(0, ctx.currentTime - at) - LOOP_FROM) % loop),
    end: (secs, done) => { src.stop(ctx.currentTime + secs); src.onended = () => { src.disconnect(); done(); }; },
  };
}
/** 主辦自己的音樂（AC-BGM-08）：檔案可能很長，邊播邊讀，不整首解開 */
const own = new Map<string, string>();
let ownBroke: (id: string) => void = () => undefined;
function playOwn(ctx: AudioContext, id: string, url: string, from: number, gain: GainNode): Pick<Deck, 'pos' | 'end'> {
  const el = new Audio(url);
  el.loop = true;
  el.currentTime = from;
  const src = ctx.createMediaElementSource(el);
  src.connect(gain);
  let over = false;
  const broke = () => { if (!over) ownBroke(id); };
  // 瀏覽器還沒讓這台出聲：等有人點過再開始
  const go = () => { if (!over && ctx.state === 'running' && el.paused) el.play().catch((e: Error) => { if (e.name !== 'AbortError' && e.name !== 'NotAllowedError') broke(); }); };
  el.onerror = broke;
  // 瀏覽器這次不讓出聲、鍵盤的媒體鍵按停了：有人點一下就再試，被按停的馬上接著放
  const events: [EventTarget, string][] = [[ctx, 'statechange'], [window, 'pointerdown'], [window, 'keydown'], [el, 'pause']];
  for (const [who, what] of events) who.addEventListener(what, go);
  go();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    pos: () => el.currentTime,
    end: (secs, done) => {
      over = true;
      clearTimeout(timer);
      timer = setTimeout(() => { for (const [who, what] of events) who.removeEventListener(what, go); el.onerror = null; el.pause(); el.removeAttribute('src'); src.disconnect(); done(); }, secs * 1000);
    },
  };
}
function fadeOut(ctx: AudioContext, d: Deck, secs: number): void {
  const now = ctx.currentTime;
  leaving.add(d);
  d.gain.gain.cancelScheduledValues(now);
  d.gain.gain.setTargetAtTime(0, now, secs / 4);
  d.end(secs, () => { leaving.delete(d); d.gain.disconnect(); });
}

/** 前奏搶答要這台放的歌：on 是放、停；停著時記得放到哪裡，接著放從那裡繼續 */
export interface SongWant { track: string; on: boolean }
export interface MusicWant { /** 前奏要馬上聽得到，不慢慢變大聲 */ now?: boolean; /** 曲子代號；none 是安靜；undefined 是不換，繼續放原本的 */ track: string | undefined; /** 要不要出聲（暫停、救場、全黑時是 false） */ on: boolean; /** 馬上停（救場、全黑） */ cut?: boolean }
/** 照想要的樣子調整。同一首不會重頭播；還沒下載好時先留著原本那一首。 */
export async function putMusic(want: MusicWant): Promise<void> {
  const mine = ++turn;
  const w = wire();
  if (!w) return;
  const { ctx } = w;
  if (want.track !== undefined) quiet = want.track === NO_MUSIC;
  if (want.cut) for (const d of leaving) fadeOut(ctx, d, STOP_S);
  const id = want.track ?? deck?.id ?? held?.id ?? null;
  if (id === null) return;
  const track = trackOf(id);
  const url = own.get(id);
  const start = track ? LOOP_FROM : 0;
  if (!want.on || !(track || url)) {
    if (deck) {
      held = (track || url) && deck.id === id ? { id, from: deck.pos() } : null;
      fadeOut(ctx, deck, want.cut ? STOP_S : FADE_S);
      deck = null;
    } else if (held && held.id !== id) held = track || url ? { id, from: start } : null;
    // 停著的時候換了首：接回來時放新的那一首
    if (!held && (track || url)) held = { id, from: start };
    notify();
    return;
  }
  if (deck?.id === id) return;
  let buf: AudioBuffer | null = null;
  if (track) try { buf = await buffer(ctx, track.file, KEEP_DECODED); } catch {
    // 網路不穩下載不到：過一下再試，還是這一首才放
    setTimeout(() => { if (mine === turn) void putMusic(want); }, RETRY_MS);
    return;
  }
  if (mine !== turn) return;
  const now = ctx.currentTime;
  if (deck) fadeOut(ctx, deck, FADE_S);
  const gain = ctx.createGain();
  gain.gain.value = 0;
  // 用漸近、不用直線：淡入到一半又換首時，取消才不會跳回零
  gain.gain.setTargetAtTime(1, now, want.now ? 0.03 : FADE_S / 4);
  gain.connect(w.to);
  const from = held?.id === id ? held.from : start;
  deck = { id, gain, ...(track && buf ? playBuilt(ctx, buf, track.loop, from, gain) : playOwn(ctx, id, url!, from, gain)) };
  held = null;
  notify();
}
/** 這台不能再播了（配對被解除、離開舞台）：馬上安靜，也不記得放到哪裡 */
function stopMusic(): void {
  if (deck || held || leaving.size) void putMusic({ track: NO_MUSIC, on: false, cut: true });
  else turn += 1;
  quiet = false;
}

/** 音量 0～100；聽起來均勻，所以用平方 */
export function setMusicVolume(vol: number): void {
  const w = wire();
  if (w && level) level.gain.setTargetAtTime((vol / 100) ** 2, w.ctx.currentTime, 0.08);
}

let duckEnd = 0;
/** 壓低幾秒再慢慢回來；連續叫（倒數每秒一聲）就一直壓著 */
export function duck(secs: number): void {
  const w = wire();
  if (!w || !ducker) return;
  const now = w.ctx.currentTime;
  duckEnd = Math.max(duckEnd, now + secs);
  ducker.gain.cancelScheduledValues(now);
  ducker.gain.setTargetAtTime(DUCK, now, 0.05);
  ducker.gain.setTargetAtTime(1, duckEnd, 0.4);
}
/** 每種提示音要壓多久：照錄音聽得清楚的長度 */
export const CUE_DUCK_S: Record<SoundKind, number> = { tick: 0, reveal: 2.6, count: 1.4, go: 1.4, end: 2.8, answer: 1.6 };
onDuck((kind) => { if (CUE_DUCK_S[kind] > 0) duck(CUE_DUCK_S[kind]); });

/** 同一個音效最多同時響幾個：連按不會越疊越大聲 */
const SFX_VOICES = 3;
const SFX_GAIN = 0.9;
const voices: { gain: GainNode; src: AudioBufferSourceNode }[] = [];
export const sfxPlayed = { last: '', count: 0 };
export async function playSfx(k: SfxId): Promise<void> {
  const o = outlet();
  const s = SFX.find((x) => x.id === k);
  // 瀏覽器還沒讓這台出聲：不排進去，免得之後點一下全部一起響
  if (!o || !s || o.ctx.state !== 'running') return;
  const pressed = performance.now();
  const buf = await buffer(o.ctx, s.file, KEEP_DECODED).catch(() => null);
  // 等太久才下載好的不補放：現場已經過了那個時機
  if (!buf || performance.now() - pressed > 1500 || (o.ctx.state as string) !== 'running') return;
  const now = o.ctx.currentTime;
  let at = now;
  while (voices.length >= SFX_VOICES) {
    const old = voices.shift()!;
    // 最早的那個先很快收掉，新的才開始：同時響的不會超過上限
    at = now + 0.02;
    old.gain.gain.cancelScheduledValues(now);
    old.gain.gain.setValueAtTime(SFX_GAIN, now);
    old.gain.gain.linearRampToValueAtTime(0, at);
    old.src.stop(at);
  }
  const gain = o.ctx.createGain();
  gain.gain.value = SFX_GAIN;
  const src = o.ctx.createBufferSource();
  src.buffer = buf;
  src.connect(gain).connect(o.out);
  src.start(at);
  const me = { gain, src };
  voices.push(me);
  src.onended = () => { const i = voices.indexOf(me); if (i >= 0) voices.splice(i, 1); gain.disconnect(); };
  // 整段都壓著，最後半秒跟著收尾一起回來
  duck(Math.max(0.5, buf.duration - 0.5));
  sfxPlayed.last = k;
  sfxPlayed.count += 1;
  notify();
}

/** 救場、全黑：正在響的音效也馬上收掉 */
function stopSfx(): void {
  const o = outlet();
  if (!o) return;
  const now = o.ctx.currentTime;
  for (const v of voices.splice(0)) {
    v.gain.gain.setTargetAtTime(0, now, STOP_S / 4);
    v.src.stop(now + STOP_S);
  }
}

/**
 * 先把會用到的存到這台電腦：換場景時馬上有，斷網也有。提示音、音效順便解開，按下去才不用等。
 * 先後：提示音（隨時會響）、音效（隨時會按）、背景音樂（最大）。全部都好了才回 true。
 */
async function readySounds(tracks: string[], wanted: () => boolean): Promise<boolean> {
  const o = outlet();
  let all = true;
  const missed = () => { all = false; };
  if (o) {
    await Promise.all((Object.entries(CUES) as [SoundKind, string][]).filter(([kind]) => !hasRecording(kind))
      .map(([kind, file]) => fetchSound(file).then((a) => o.ctx.decodeAudioData(a)).then((b) => setRecording(kind, b)).catch(missed)));
    if (wanted()) await Promise.all(SFX.map((s) => buffer(o.ctx, s.file, KEEP_DECODED).catch(missed)));
  }
  for (const id of tracks) {
    if (!wanted()) return false;
    const t = trackOf(id);
    if (t) await fetchSound(t.file).catch(missed);
  }
  return all;
}
/** 控台準備離線資料時用：每一首、每個音效都存（沒有網路時控台每一首都選得到）。只存檔，不解開。全部都存到了才回 true。 */
let saving: Promise<boolean> | null = null;
export function saveMusic(): Promise<boolean> {
  // 上一次還沒下載完就接著等它：同一批檔不要重複下載
  saving ??= saveAll().finally(() => { saving = null; });
  return saving;
}
async function saveAll(): Promise<boolean> {
  const cache = 'caches' in window ? await caches.open(CACHE).catch(() => null) : null;
  if (!cache) return false;
  let all = true;
  for (const file of SOUND_FILES) {
    const url = musicUrl(file);
    if (await cache.match(url)) continue;
    all = await cache.add(new Request(url, { signal: AbortSignal.timeout(FETCH_MS) })).then(() => all, () => false);
  }
  return all;
}

export interface MusicPlaying { /** 正在放的 */ id: string | null; sfx: string; sfxCount: number }
const snap = (): MusicPlaying => ({ id: deck?.id ?? null, sfx: sfxPlayed.last, sfxCount: sfxPlayed.count });
export function useMusicPlaying(): MusicPlaying {
  const [s, set] = useState(snap);
  useEffect(() => { const l = () => set(snap()); listeners.add(l); l(); return () => { listeners.delete(l); }; }, []);
  return s;
}

/** 舞台：照場景、後台設定、控台調的放音樂，並把會用到的先存好。settings 還沒讀到時不放（免得先放錯一首）。 */
export function useStageMusic(wanted: MusicSettings | null, asked: MusicState, at: MusicAt, intros: { music?: string | null }[], /** 這台電腦上自己的音樂；還在讀是 null */ songs: { id: string; url: string }[] | null, /** 有聲音的影片正在播：先停，播完接回來 */ hush = false, /** 前奏搶答正在放的；沒有就照平常 */ game: SongWant | null = null): /** 播不出來的自己的音樂 */ string[] {
  const [bad, setBad] = useState<string[]>([]);
  const state = withoutLost(asked, (id) => !songs || (songs.some((s) => s.id === id) && !bad.includes(id)));
  // 選了自己的音樂而清單還沒讀到：等一下，不要先放錯一首
  const settings = songs || state === withoutLost(state, () => false) ? wanted : null;
  useEffect(() => {
    own.clear();
    for (const s of songs ?? []) own.set(s.id, s.url);
    ownBroke = (id) => setBad((v) => (v.includes(id) ? v : [...v, id]));
  }, [songs]);
  const track = settings ? musicNow(settings, state, at) : undefined;
  const stop = musicStops(at.scene) || hush;
  const gameKey = game ? `${game.track}:${game.on}:${game.track === NO_MUSIC || !!songs?.some((x) => x.id === game.track)}` : '';
  useEffect(() => {
    if (game) { void putMusic({ ...game, cut: true, now: true }); return; }
    if (!settings) stopMusic();
    else void putMusic({ track: track ?? (deckOrHeld() || quiet ? undefined : at.scene === 'image' ? musicNow(settings, state, { scene: 'standby' }) : undefined), on: state.on && !stop, cut: stop });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只看結果：設定換了但該放的沒變就不動
  }, [settings === null, track, state.on, stop, gameKey]);
  const silent = musicStops(at.scene);
  useEffect(() => { if (silent) stopSfx(); }, [silent]);
  useEffect(() => stopMusic, []);
  useEffect(() => setMusicVolume(state.vol), [state.vol]);
  const used = settings ? musicUsed(settings, state, intros).sort().join() : null;
  useEffect(() => {
    if (used === null) return;
    // 畫面先出來，音樂後下載
    let on = true;
    let timer: ReturnType<typeof setTimeout>;
    // 有下載不到的，過一下再補：不會因為剛開時網路抖一下，整晚都是合成的聲音
    const go = async () => { if (!await readySounds(used.split(','), () => on) && on) timer = setTimeout(() => void go(), RETRY_MS); };
    timer = setTimeout(() => void go(), READY_AFTER_MS);
    return () => { on = false; clearTimeout(timer); };
  }, [used]);
  return bad;
}
const READY_AFTER_MS = 2_000;
const deckOrHeld = () => deck !== null || held !== null;
