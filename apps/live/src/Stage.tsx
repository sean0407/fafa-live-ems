import { FreeStandby } from '@fafa/ui/stage-free';
import type { ViewLayout } from '@fafa/core/stage-layout';
import { topName } from '@fafa/ui/stage-rules';
import { STAGE_TEXTS, type StageTexts } from '@fafa/core/stage-custom';
import { HOLD, RescueControls, RescuePlayer } from './Rescue';
import { onPhoto, scenePhoto } from '@fafa/core/theme';
import { ClipControls, ClipPlayer } from './Clips';
import { useLocalMedia } from './local-media';
import { SongControls } from './Songs';
import { useRescue } from './rescue-store';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { STAGE_PARTY, isScene, pickedOf, stageImageUrl, type StageIntro as Intro, type CheckinFeed, type DrawView, type PartyView, type PhotoWall, type QuizView, type Scene, type StageBoard, type StageGear, type StageShown, type TeamView } from '@fafa/protocol';
import { StageRules, StageWinners, useStageBoard } from './StageBoard';
import { connectRoom, OldVersionError, roomUrl, type RoomClient } from '@fafa/protocol/client';
import { localChannel, type LocalMessage } from './offline';
import { useStageFollows } from './stage-move';
import { MustUpdate } from './pwa';
import { reportAsHost } from './report';
import { fetchRoomToken } from './token';
import { loadPair, NeedPairingError, pairedToken, StagePairing } from './pairing';
import { flatLook, titleSize, type PublicLook } from '@fafa/core/color';
import { lookStyle, themeAttrs, useEventLook, useHeldLook } from './look';
import { dropOwnFont } from '@fafa/ui/company-font';
import { useLiveFont } from './own-font';
import { normalizeWinnerDisplay } from '@fafa/core/winner';
import { Qr } from './Qr';
import { askAsRoom, useSelfQr } from './self-qr';
import { StageDraw } from '@fafa/ui/stage-draw';
import { StageDefs } from '@fafa/ui/stage-defs';
import { showsQr, StageWelcome } from '@fafa/ui/stage-welcome';
import { StageSeats } from '@fafa/ui/stage-seats';
import { StagePhotos } from '@fafa/ui/stage-photos';
import { WELCOME_IDLE } from '@fafa/core/seat-welcome';
import { StageHall } from '@fafa/ui/stage-hall';
import { StageQuiz } from '@fafa/ui/stage-quiz';
import { StageParty } from '@fafa/ui/stage-party';
import { useSongWant } from './song-play';
import { StageTeam } from './StageTeam';
import { StageSound } from './StageSound';
import { MUSIC_START, ownName, type MusicSettings, type MusicState } from '@fafa/core/music';
import { playSfx, useMusicPlaying, useStageMusic } from './bgm';
import { setSoundPrefs, soundPrefs, unlockSound, useSound, useSoundState } from './sound';
import { StageScene, toShow } from '@fafa/ui/stage-scene';
import { useReducedMotion } from '@fafa/ui/motion';
import type { Show } from '@fafa/scenes/show';
import { useSolid } from './solid';
import { boardFromConsole } from './board-source';
import { introNow, introShown, imageGone, sceneToShow, useImageLoad, usePreload, useStageImages, type Shown } from './stage-images';
import { StageIntro } from '@fafa/ui/stage-intro';

export { showsQr, StageWelcome };

/**
 * 舞台的憑證由控台開視窗時放在網址 # 之後；過期重連時改用同一台電腦的登入換發。
 * 沒有登入的電腦（另一台電腦接投影機）走配對：畫面顯示配對碼，控台輸入後才顯示（AC-LIV-02）。
 */
/** 配對的舞台斷線多久之後收起內容 */
export const PAIRED_CUT_MS = 60_000;

/** 大螢幕要放的場景；自訂圖片時帶是哪一張、出場頁帶是哪一頁 */
interface Picked { scene: Scene; image: string | null }
const HOLDING: Picked = { scene: 'hold', image: null };
const sceneKey = (scene: string, image: string | null) => `${scene}:${image ?? ''}`;
const drawKey = (d: DrawView | null) => (d === null ? '' : d.phase === 'ready' ? `ready:${d.prize.id}` : `${d.phase}:${d.id}`);
const pressedKey = (eventId: string) => `fafa.rescue:${eventId}`;
interface Pressed { on: boolean; over: string | null; draw: string | null }
function readPressed(eventId: string): Pressed | null {
  try {
    const v = JSON.parse(sessionStorage.getItem(pressedKey(eventId)) ?? 'null') as { on?: unknown; over?: unknown; draw?: unknown } | null;
    return v?.on === true ? { on: true, over: typeof v.over === 'string' ? v.over : null, draw: typeof v.draw === 'string' ? v.draw : null } : null;
  } catch { return null; }
}

/** 同一台電腦的控台視窗多久沒消息就當它不在了 */
const LOCAL_SILENT_MS = 30_000;

export function Stage({ eventId }: { eventId: string }) {
  // 要不要顯示配對畫面：none 是這台還沒配對，revoked 是配對被解除（停止顯示）
  const [pairing, setPairing] = useState<'none' | 'revoked' | null>(null);
  // 配對被解除：公司字型不留在這台電腦
  useEffect(() => { if (pairing === 'revoked') void dropOwnFont(eventId); }, [pairing, eventId]);
  // 控台換到彩排、回設定、正式開始：這個視窗跟著換
  useStageFollows(eventId);
  const [session, setSession] = useState(0);
  const onPaired = useRef(() => { setPairing(null); setSession((n) => n + 1); });
  const [scene, setScene] = useState<Scene>('standby');
  /** 場景是自訂圖片時是哪一張（全螢幕圖片的代號）、出場頁時是哪一頁 */
  const [image, setImage] = useState<string | null>(null);
  /** 房間說全螢幕圖片的清單變了幾次 */
  const [listChanges, setListChanges] = useState(0);
  /** 房間記下的那一頁出場：播出當時的內容 */
  const [aired, setAired] = useState<import('@fafa/protocol').StageIntro | null>(null);
  const [online, setOnline] = useState(false);
  const [feed, setFeed] = useState<CheckinFeed | null>(null);
  const [draw, setDraw] = useState<DrawView | null>(null);
  const [quiz, setQuiz] = useState<QuizView | null>(null);
  const [party, setParty] = useState<PartyView | null>(null);
  const [wall, setWall] = useState<PhotoWall | null>(null);
  const [team, setTeam] = useState<TeamView | null>(null);
  /** 控台調的背景音樂 */
  const [music, setMusic] = useState<MusicState>(MUSIC_START);
  const [skew, setSkew] = useState(0);
  /** 房間說現場是離線進行 */
  const [roomOffline, setRoomOffline] = useState(false);
  /** 同一台電腦的控台說的（沒有網路時舞台跟著它） */
  const [local, setLocal] = useState<{ rescue: 'on' | 'off' | null; scene: Scene | null; image: string | null; intro: Intro | null; music: { state: MusicState; settings: MusicSettings } | null; offline: boolean; draw: DrawView | null; team: TeamView | null; party: PartyView | null; board: StageBoard | null } | null>(null);
  /** 最近有沒有收到同一台電腦控台視窗的消息 */
  const heard = useRef(0);
  const welcomed = useRef(WELCOME_IDLE);
  const [heardLately, setHeardLately] = useState(false);
  /** 控台視窗上一次說的場景 */
  const lastLocal = useRef<string | null>(null);
  const [outdated, setOutdated] = useState(false);
  /** 用配對顯示的舞台連不上伺服器太久了：收起內容（這段時間控台可能已經解除配對，這台收不到通知） */
  const [cut, setCut] = useState(false);
  // 救場（AC-RES-05）：在這台按的優先，直到控台換畫面。null 是沒有按過（照控台的；配對的舞台斷線太久就自動救場）。
  // over 是按的時候控台指定的畫面、draw 是抽到哪一步（還沒聽過房間說話時是 null）
  const [byHand, setByHand] = useState<Pressed | null>(() => readPressed(eventId));
  useEffect(() => { try { if (byHand?.on) sessionStorage.setItem(pressedKey(eventId), JSON.stringify(byHand)); else sessionStorage.removeItem(pressedKey(eventId)); } catch { /* 記不住：重新整理後照控台的 */ } }, [byHand, eventId]);
  const known = useRef(false);
  /** 房間要這台回報「現在真的在放什麼」：每次連上加一，就再報一次。0 是房間不收（舊版） */
  const [asks, setAsks] = useState(0);
  const client = useRef<RoomClient | null>(null);
  /** 這台演不動立體場景，退回平面版了 */
  const [tooSlow, setTooSlow] = useState(false);
  const lastDraw = useRef('');
  const channel = useRef<BroadcastChannel | null>(null);
  const press = (on: boolean) => {
    setByHand({ on, over: known.current ? sceneKey(scene, image) : null, draw: known.current ? drawKey(draw) : null });
    // 同一台電腦的控台是主控時會跟著換：抽獎停在這裡，其他舞台也一起
    channel.current?.postMessage({ t: 'rescue', on } satisfies LocalMessage);
  };
  const rescue = useRescue(eventId);
  const [covered, setCovered] = useState(false);
  const clips = useLocalMedia(eventId, 'clip');
  const songs = useLocalMedia(eventId, 'song');
  /** 房間收自己的音樂清單；每次重新連上都要再送 */
  const [songAsks, setSongAsks] = useState(0);
  const [clipAt, setClipAt] = useState<{ id: string; state: 'play' | 'wait' } | null>(null);
  /** 現在是哪一位的時間：中間按了救場、全黑還是他 */
  const cue = useRef<string | null>(null);
  /** 上一位放過的是第幾個：下一位的影片先載好 */
  const lastIntro = useRef(-1);
  const latestLook = useEventLook(eventId);
  const reloadLook = useRef(latestLook.reload!);
  /** 房間記的「更新大螢幕」按過幾次：斷線的時候按的，連回來補上 */
  const lookSeen = useRef<number | null>(null);
  const solid = useSolid();
  /** 還沒有人開場：顯示準備用的設定列 */
  const [idle, setIdle] = useState(false);
  const gear = useRef((_v: StageGear) => {});
  /** 聲音是控台關的，不是這台電腦自己關的 */
  const hushed = useRef(false);
  gear.current = (v) => {
    if ('solid' in v) { solid.set(v.solid); return; }
    const was = soundPrefs().on;
    const on = v.on && !(v.keep && !was && !hushed.current);
    hushed.current = !v.on && (was || hushed.current);
    setSoundPrefs({ on, volume: v.vol / 100 });
    if (on) unlockSound();
  };
  const prefs = useSound();
  const reduced = useReducedMotion();
  // 目前手上的連線憑證與到期時間：拿活動 QR 時用同一張，快到期才換新的
  const held = useRef<{ token: string; until: number } | null>(null);
  const token = useRef(async () => {
    if (held.current && held.current.until > Date.now()) return held.current.token;
    // 這台電腦配對過就用配對換憑證；沒有就用同一台電腦的登入。兩個都沒有：要配對
    const pair = loadPair(eventId);
    let t: string;
    if (pair) t = await pairedToken(eventId, pair);
    else {
      try { t = await fetchRoomToken(eventId, 'stage'); } catch (e) {
        if ((e as { fatal?: boolean }).fatal) throw new NeedPairingError('none');
        throw e;
      }
    }
    held.current = { token: t, until: Date.now() + 8 * 60_000 };
    return t;
  });

  useEffect(() => { if (!pairing) reportAsHost(eventId, token.current); }, [eventId, pairing, session]);
  useEffect(() => {
    if (pairing) return;
    const initial = new URLSearchParams(location.hash.slice(1)).get('tk');
    history.replaceState(null, '', location.pathname);
    held.current = null;
    if (initial) held.current = { token: initial, until: Date.now() + 8 * 60_000 };
    let first = initial;
    const c = connectRoom({
      url: roomUrl(eventId),
      getToken: async () => {
        if (first) { const t = first; first = null; return t; }
        held.current = null;
        return token.current();
      },
      onStatus: (s) => setOnline(s === 'online'),
      // 配對被解除、或這台沒有登入也沒有配對：停止顯示，回到配對畫面
      onFatal: (e) => {
        if (e instanceof OldVersionError) { setOutdated(true); return; }
        setScene('standby'); setDraw(null); setQuiz(null); setParty(null); setTeam(null); setFeed(null);
        setPairing(e instanceof NeedPairingError ? e.reason : 'none');
      },
      onMessage: (m) => {
        if (m.t === 'welcome') { setRoomOffline(!!m.offline); setAsks((n) => (m.report ? n + 1 : 0)); setSongAsks((n) => (m.songs ? n + 1 : 0)); }
        if (m.t === 'offline') setRoomOffline(m.on);
        if (m.t === 'welcome') setIdle(!!m.idle);
        if (m.t === 'control') setIdle(false);
        if (m.t === 'gear') gear.current(m.v);
        if (m.t === 'look') { if (m.n !== undefined) lookSeen.current = m.n; reloadLook.current(m.put); }
        if (m.t === 'welcome' && m.look !== undefined) { if (lookSeen.current !== null && lookSeen.current !== m.look) reloadLook.current(true); lookSeen.current = m.look; }
        if (m.t === 'welcome') setMusic(m.music ?? MUSIC_START);
        if (m.t === 'music') setMusic(m.v);
        if (m.t === 'sfx') void playSfx(m.k);
        if (m.t === 'welcome') { setSkew(m.now - Date.now()); setQuiz(m.quiz ?? null); setParty(m.party ?? null); setTeam(m.team ?? null); setScene(m.scene); setImage(pickedOf(m.scene, m.i)); setAired(m.a ?? null); setFeed(m.checkin ?? null); setDraw(m.draw ?? null);
          lastDraw.current = drawKey(m.draw ?? null);
          // 斷線的時候控台換過畫面了：在這台按的救場收起來；沒換過就留著
          const now = sceneKey(m.scene, pickedOf(m.scene, m.i));
          const at = drawKey(m.draw ?? null);
          setByHand((v) => (v === null || v.over === null ? v && { ...v, over: now, draw: at } : v.over === now && (at === '' || at === v.draw) ? v : null));
          known.current = true;
        }
        // 控台繼續抽獎（換獎項、開始、揭曉）：場景本來就是抽獎，不會另外通知換場景
        if (m.t === 'draw') { if (m.d !== null && drawKey(m.d) !== lastDraw.current) setByHand(null); lastDraw.current = drawKey(m.d); setDraw(m.d); }
        if (m.t === 'scene') { setAired(m.a ?? null); setByHand(null); setScene(m.s); setImage(pickedOf(m.s, m.i)); }
        if (m.t === 'images') setListChanges((n) => n + 1);
        if (m.t === 'quiz') setQuiz(m.v);
        if (m.t === 'team') setTeam(m.v);
        if (m.t === 'party') setParty(m.v);
        if (m.t === 'photos') setWall(m.v);
        if (m.t === 'checkin.count') setFeed({ n: m.n, total: m.total, recent: m.recent, ...(m.guests ? { guests: m.guests } : {}) });
      },
    });
    client.current = c;
    return () => { client.current = null; c.close(); };
  }, [eventId, pairing, session]);

  // 同一台電腦的控台視窗：連不上房間時，場景與「是不是離線」聽它的（AC-OFF-02：舞台用第二個視窗接同一台電腦）
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const ch = localChannel(eventId);
    channel.current = ch;
    ch.onmessage = (ev: MessageEvent<LocalMessage>) => {
      const m = ev.data;
      if (m?.t === 'sfx') { void playSfx(m.k); return; }
      if (m?.t === 'gear') { gear.current(m.v); return; }
      if (m?.t !== 'state') return;
      // 抽獎與問答畫面只在離線進行時跟著控台視窗（線上的畫面一律由房間給）
      heard.current = Date.now();
      // 控台視窗換了畫面：在舞台上按的救場就收起來，照控台的
      // （控台重新整理時會先說「還不知道」，那不算換畫面）
      if (m.scene !== null) {
        const key = sceneKey(m.scene, m.image ?? null);
        // 控台是跟著這裡一起進救場的話就不用收：房間的通知還沒到，收了會閃回原本的畫面
        if (lastLocal.current !== null && lastLocal.current !== key) setByHand((v) => (v?.on && m.scene === 'hold' ? v : null));
        lastLocal.current = key;
      }
      setHeardLately(true);
      setLocal({ rescue: m.rescue ?? null, scene: isScene(m.scene) ? m.scene : null, image: pickedOf(m.scene, m.image), intro: m.intro ?? null, music: m.music ?? null, offline: !!m.offline, draw: m.offline ? m.draw ?? null : null, team: m.offline ? m.team ?? null : null, party: m.offline ? m.party ?? null : null, board: m.offline ? m.board ?? null : null });
    };
    ch.postMessage({ t: 'ask' } satisfies LocalMessage);
    // 控台視窗還在不在：每 10 秒問一次，30 秒沒回就當它關了（主控可能已經換到別台電腦）
    const timer = setInterval(() => {
      if (Date.now() - heard.current > LOCAL_SILENT_MS) setHeardLately(false);
      ch.postMessage({ t: 'ask' } satisfies LocalMessage);
    }, 10_000);
    return () => { channel.current = null; clearInterval(timer); ch.close(); };
  }, [eventId]);
  // 配對的舞台（另一台電腦，沒有登入）斷線超過 PAIRED_CUT_MS：收起內容，自動放救場畫面（AC-RES-06）。連回來（配對還在）就恢復
  useEffect(() => {
    if (online || pairing) { setCut(false); return; }
    const timer = setTimeout(() => { if (loadPair(eventId)) setCut(true); }, PAIRED_CUT_MS);
    return () => clearTimeout(timer);
  }, [online, pairing, eventId, session]);
  // 連著房間就聽房間的；連不上才聽同一台電腦的控台
  // 現場離線進行、同一台電腦的控台也說離線：就算還連得上房間也跟著控台（離線的抽獎與問答只在那個視窗）
  // 連得上房間時，控台視窗 30 秒沒消息就不再跟（它關掉了、或主控換到別台），改回聽房間的
  const following = local !== null && !cut && (!online || (roomOffline && local.offline && heardLately));
  const fromRoom: Picked = { scene, image };
  const fromLocal: Picked = local?.scene ? { scene: local.scene, image: local.image } : fromRoom;
  const base = following ? fromLocal : fromRoom;
  // 控台剛按、房間還沒回覆的救場（或收起）
  const just = heardLately ? local?.rescue ?? null : null;
  const told: Picked = cut || just === 'on' ? HOLDING : just === 'off' && base.scene === 'hold' ? fromLocal : base;
  /** 救場之前的畫面：在這台收起時先回到這裡 */
  const before = useRef<Picked>({ scene: 'standby', image: null });
  useEffect(() => { if (told.scene !== 'hold') before.current = { scene: told.scene, image: told.image }; }, [told.scene, told.image]);
  const picked: Picked = byHand?.on ? HOLDING : byHand && told.scene === 'hold' ? (cut ? { scene: 'standby', image: null } : before.current) : told;
  const asked = picked.scene;
  const offline = following ? local.offline : roomOffline;
  // 自訂圖片（AC-LIV-01）、出場頁（AC-ENT-01）：載入好才換上去；載不到或已經被刪掉就顯示待機
  const ref = asked !== 'image' && asked !== 'intro' ? null : picked.image;
  const want = useRef<{ ref: string; since: number } | null>(null);
  if ((want.current?.ref ?? null) !== ref) want.current = ref ? { ref, since: Date.now() } : null;
  const images = useStageImages(eventId, online && !pairing, token.current, `${listChanges}:${ref ?? ''}`);
  const given = following ? local.intro : null;
  const latestPage = asked === 'intro' ? introNow(want.current, images, given) : undefined;
  // 跟著控台視窗時，控台給的就是要播的那一份
  const page = given ?? introShown(ref, aired, latestPage);
  const load = useImageLoad(asked === 'intro' ? page?.photo ?? null : ref ? stageImageUrl(eventId, ref) : null, asked === 'intro');
  const last = useRef<Shown>({ scene: 'standby', image: null });
  const now = sceneToShow({ scene: asked, image: ref }, asked === 'image' && imageGone(want.current, images) ? 'failed' : load, last.current, page);
  useEffect(() => { last.current = now; });
  const shown = now.scene;
  // 換畫面時順便換上新的外觀：照真的播出來的算，圖片還在載、還停在上一個畫面時不先換
  const { look: onAir, old: lookOld } = useHeldLook(latestLook, shown === 'hold' ? null : `${shown}:${now.image ?? ''}`);
  const { name, look, loaded, settled } = onAir;
  const fontReady = useLiveFont(eventId, look, () => token.current());
  // 空白主題每個畫面的背景先抓好，換畫面時不會閃一下
  usePreload(images, look.theme === 'blank' ? [...Object.values(look.bgs), ...(look.bg ? [look.bg] : [])] : []);

  const welcome = shown === 'welcome';
  const qr = useSelfQr(eventId, welcome || (!offline && ((shown === 'quiz' && quiz?.phase === 'lobby') || (shown === 'party' && party?.phase === 'lobby') || (shown === 'photos' && !!wall?.open))), askAsRoom(eventId, token.current)) ?? null;
  const dark = shown === 'blackout';
  const holding = shown === 'hold';
  if (now.intro) cue.current = now.intro.id;
  else if (!holding && !dark) cue.current = null;
  const line = images?.intros ?? (local?.intro ? [local.intro] : []);
  const turnOf = line.findIndex((i) => i.id === cue.current);
  if (turnOf >= 0) lastIntro.current = turnOf;
  const readyClips = [cue.current, line[lastIntro.current + 1]?.id].flatMap((id) => clips.items?.find((c) => c.id === id) ?? []);
  const clip = clipAt && now.intro?.id === clipAt.id ? clips.items?.find((c) => c.id === clipAt.id) ?? null : null;
  const clipOn = clip !== null && clipAt!.state === 'play';
  // 跟著控台視窗時，房間上一次給的抽獎與問答畫面可能已經過時：不顯示；離線進行時用控台視窗給的（AC-OFF-05、08）
  const shownDraw = following ? (local.offline ? local.draw : null) : draw;
  // 離線時只有前奏搶答能玩（不用手機的玩法），由控台視窗給
  const shownParty = following && local.offline ? local.party : !offline && (!following || online) ? party : null;
  const partySkew = following && local.offline ? 0 : skew;
  const shownTeam = following ? (local.offline ? local.team : null) : team;
  // 抽獎規則與得獎者總覽（AC-DRW-13）：離線進行時用控台視窗算的；其他時候向伺服器讀（房間連線閃斷、暫時跟著控台視窗時也照讀）
  const boardScene = !cut && (shown === 'rules' || shown === 'winners');
  const localBoard = boardFromConsole(following, !!local?.offline);
  const fetchedBoard = useStageBoard(eventId, boardScene && !localBoard, token.current, onAir, shown === 'hold');
  const shownBoard: StageBoard | null = localBoard ? local?.board ?? null : fetchedBoard;
  const drawing = !cut && shown === 'draw' && shownDraw !== null;
  // 舞台模式與個人模式同時只會有一場（開始新的一場時另一種會收起來）
  const teaming = !cut && shown === 'quiz' && shownTeam !== null;
  // 個人模式的問答只有房間有：連著房間時照房間給的顯示（切離線後停在目前進度，AC-OFF-02）；連不上就不顯示過時的
  const quizzing = !cut && shown === 'quiz' && ((quiz !== null && (!following || online)) || teaming);
  // 背景音樂（AC-BGM-03）：跟著畫面換；連不上房間時照同一台電腦的控台
  const song = useSongWant(pairing || cut ? null : shownParty, shown, partySkew);
  const badSongs = useStageMusic(pairing ? null : (following ? local.music?.settings : null) ?? images?.music ?? local?.music?.settings ?? null, (following ? local.music?.state : null) ?? music, { scene: shown, intro: now.intro ?? null }, images?.intros ?? [], songs.items, clip !== null && !clip.quiet, song);
  const sounding = useSoundState();
  const playing = useMusicPlaying().id;
  // 告訴控台這台真的在放什麼（在這台按的救場、還沒載好的圖片、改用平面版，控台自己猜不到）
  const flat = look.scene !== null && (!solid.on || tooSlow);
  const report = JSON.stringify({ s: shown, p: STAGE_PARTY, ...(now.image ? { i: now.image } : {}), ...(flat ? { flat } : {}), ...(clipOn ? { video: clip.size } : covered && rescue.info ? { video: rescue.info.size } : {}), ...(byHand?.on && byHand.draw?.startsWith('spinning:') ? { held: byHand.draw.slice(9) } : {}), snd: sounding, vol: Math.round(prefs.volume * 100), ...(look.scene ? { solid: solid.on } : {}), ...(playing && sounding === 'on' ? { bgm: playing } : {}), ...((lookOld || (shown === 'rules' && fetchedBoard?.old)) ? { old: true } : {}) });
  useEffect(() => { if (online && asks > 0) client.current?.send({ t: 'shown', on: JSON.parse(report) as StageShown }); }, [online, asks, report]);
  const songList = songs.items && JSON.stringify(songs.items.filter((s) => !badSongs.includes(s.id)).map((s) => [s.id, ownName(s.name)]));
  useEffect(() => { if (online && songAsks > 0 && songList) client.current?.send({ t: 'songs', v: JSON.parse(songList) as [string, string][] }); }, [online, songAsks, songList]);
  if (pairing) return <StagePairing eventId={eventId} revoked={pairing === 'revoked'} onPaired={onPaired.current} />;
  // 舊的離線資料包沒有 texts
  const texts = look.texts ?? {}, layout = look.layout ?? {};
  const gaming = !cut && shown === 'party' && shownParty !== null;
  const view: StageViewName = dark ? 'blackout' : drawing ? 'draw' : quizzing ? 'quiz' : gaming ? 'party' : !cut && shown === 'photos' && wall ? 'photos' : welcome ? 'welcome' : now.intro ? 'intro' : now.image ? 'image' : boardScene ? (shown as 'rules' | 'winners') : 'standby';
  // 有座位圖的歡迎牆：整張圖要看得清楚，立體場景休息
  const seats = view === 'welcome' ? images?.seats ?? null : null;
  // 立體場景（這台電腦關掉、或主辦選平面版時是 null）
  const show = look.scene && solid.on ? toShow({ view: covered || clipOn || seats || view === 'photos' ? 'rest' : view, own: holding || cut ? null : look, name: holding ? HOLD.title : name, brand: look.primary, font: look.font, fontReady, feed, recent: online && feed ? feed.recent : [], qr: view === 'welcome' && showsQr(qr), draw: drawing ? shownDraw : null, intro: now.intro ? { ...now.intro, photo: now.photo ?? null } : null, photo: scenePhoto(look), display: normalizeWinnerDisplay(look.winner), reduced }) : null;
  return (
    <div className="stage">
      {outdated && <MustUpdate />}
      <StageView gameTab={teaming && !!shownTeam?.kind} look={look} name={topName(view, name, texts, shownBoard?.rules ?? null, showsQr(qr))} settled={settled} loaded={loaded} scene={shown} view={view} offline={offline} show={show} flat={!solid.on} onGone={setTooSlow} seated={feed && feed.total > 0 ? feed.n / feed.total : 0} seats={!!seats} aside={(view === 'welcome' || (view === 'quiz' && !teaming && quiz?.phase === 'lobby')) && showsQr(qr)} attrs={{ 'data-online': online, 'data-cut': cut }} cover={<>
        <RescuePlayer url={rescue.url} on={holding} onCover={setCovered} />
        {readyClips.map((c) => <ClipPlayer key={`${c.id}:${c.at}`} clip={c} on={now.intro?.id === c.id} cue={cue.current === c.id}
          onState={(state) => setClipAt((was) => (state ? { id: c.id, state } : was?.id === c.id ? null : was))} />)}
      </>}>
        {/* 換一輪（或換獎項）就整個重來：頁碼、動畫用的名字都不沿用上一輪的 */}
        {drawing && shownDraw && <StageDraw key={shownDraw.phase === 'ready' ? `ready:${shownDraw.prize.id}` : shownDraw.id} draw={shownDraw} display={normalizeWinnerDisplay(look.winner)} cheer={texts.cheer} plain={look.theme === 'blank'} />}
        {teaming && shownTeam && <StageTeam view={shownTeam} theme={look.theme} skew={local?.offline ? 0 : skew} />}
        {quizzing && !teaming && quiz && <StageQuiz view={quiz} skew={skew} theme={look.theme} qr={qr} />}
        {gaming && shownParty && <StageParty view={shownParty} skew={partySkew} qr={offline ? null : qr} />}
        {view === 'photos' && wall && <StagePhotos wall={wall} eventId={eventId} logo={look.logo} qr={offline || !online ? null : qr} />}
        {view === 'standby' && <StageStandby name={holding ? HOLD.title : name} logo={look.logo} state={holding ? 'hold' : cut ? 'wait' : 'before'} texts={texts} place={layout.standby} />}
        {view === 'welcome' && seats && <StageSeats map={seats} image={look.seatmap ?? null} feed={feed} online={online} skew={skew} qr={qr} title={texts.welcome} logo={look.logo} run={welcomed} />}
        {view === 'welcome' && !seats && <StageWelcome qr={qr} feed={feed} online={online} title={texts.welcome} place={layout.welcome} logo={look.logo} />}
        {view === 'image' && now.image && <StagePicture src={stageImageUrl(eventId, now.image)} />}
        {/* 換一頁就整個重來，進場動畫才會再演；影片播完也演一次 */}
        {view === 'intro' && now.intro && <StageIntro key={`${now.intro.id}${clip ? ':under' : ''}`} intro={now.intro} photo={now.photo ?? null} place={layout.intro} logo={look.logo} />}
        {view === 'rules' && <StageRules lines={shownBoard?.rules ?? null} title={texts.rules} />}
        {view === 'winners' && <StageWinners board={shownBoard} display={normalizeWinnerDisplay(look.winner)} title={texts.winners} />}
      </StageView>
      {/* 音效只在這台舞台響（AC-LIV-05）；畫面沒在顯示的抽獎、問答不出聲 */}
      <StageSound draw={drawing ? shownDraw : null} quiz={quizzing && !teaming ? quiz : null} team={teaming ? shownTeam : null} party={gaming ? shownParty : null} skew={gaming ? partySkew : teaming && local?.offline ? 0 : skew} solid={look.scene ? solid : null} prep={idle && !following}>
        <RescueControls rescue={rescue} on={holding} onToggle={() => press(!holding)} />
        <ClipControls intros={line} shelf={clips} />
        <SongControls shelf={songs} />
        {!online && !following && <span role="status" data-testid="stage-net">連線中斷，正在重新連線…</span>}
      </StageSound>
    </div>
  );
}

export type StageViewName = 'standby' | 'welcome' | 'draw' | 'quiz' | 'party' | 'rules' | 'winners' | 'image' | 'intro' | 'photos' | 'blackout';

/**
 * 舞台的畫框：背景圖、標示（試用、彩排、離線）、一張不透明的紙（刊頭加內容）。
 * 全黑時沒有紙，只剩標示。還沒讀到這場活動的資料前，紙上先不放東西。
 */
export function StageView({ look: chosen, name, settled, loaded, scene, view, offline, show = null, flat = false, light = false, gameTab = false, onGone, seats = false, seated = 0, aside = false, attrs, cover = null, children }: {
  look: PublicLook; /** 不用手機的團康遊戲借問答的畫面：刊頭寫「遊戲」 */ gameTab?: boolean; /** 有座位圖的歡迎牆：主辦自己排的位置用不上，刊頭照常 */ seats?: boolean; /** 刊頭的字；會看現在演哪一種立體場景 */ name: string | ((live: PublicLook['scene']) => string); settled: boolean; loaded: boolean; scene: Scene; view: StageViewName; offline: boolean; /** 立體場景要演的內容；沒給就是平面版 */ show?: Show | null; /** 控台的小縮圖：畫得省一點 */ light?: boolean; /** 這台演不動，退回平面版了 */ onGone?: (gone: boolean) => void; /** 這台電腦把立體場景關掉了：用平面版自己的配色 */ flat?: boolean; /** 已報到的比例（圓桌主題的椅子） */ seated?: number; /** 歡迎牆左邊放了活動 QR（圓桌主題的桌子往右讓） */ aside?: boolean;
  attrs?: Record<`data-${string}`, string | boolean>; /** 蓋在整個畫框上、標示下面的東西（救場影片） */ cover?: ReactNode; children?: ReactNode;
}) {
  const dark = view === 'blackout';
  const [painted, setPainted] = useState(false);
  const [gone, setGone] = useState(false);
  // 還沒向伺服器確認主題之前先不演：記下來的主題可能已經換了（連不上時就用記下來的）
  const kind = loaded && settled && show ? chosen.scene : null;
  const look = flat || (kind && gone) ? flatLook(chosen) : chosen;
  /** 場景真的在畫了，才換成立體場景的版面 */
  /** 主辦自己排的畫面沒有刊頭：放什麼都由主辦決定（救場與斷線的待機照主題） */
  const placed = scene !== 'hold' && !seats && !!look.layout?.[view as 'standby'];
  const live = kind && painted && show && show.view !== 'rest' ? kind : null;
  const tab = view === 'draw' ? '抽獎' : view === 'quiz' && !gameTab ? '問答' : view === 'quiz' || view === 'party' ? '遊戲' : view === 'welcome' ? '報到' : view === 'rules' ? '規則' : view === 'winners' ? '得獎' : view === 'intro' ? '出場' : view === 'photos' ? '照片' : null;
  return (
    <div className="stage-frame" {...themeAttrs(look, settled)} {...(live && live !== 'box' ? { 'data-theme': live } : {})} data-live={live ?? undefined} data-seats={seats ? '' : undefined} data-scene={scene} data-view={view} data-bg={onPhoto(look) && !dark ? '' : undefined} data-testid="stage-scene"
      data-offline={offline} {...attrs} style={lookStyle(look, !dark, scene === 'hold' ? 'standby' : view)}>
      <StageDefs />
      {/* 標示放在紙的外面：全黑的時候也在 */}
      <div className="stage-marks">
        {/* 彩排用的分身活動：每個畫面都標示，免得和正式的搞混（AC-LIV-03） */}
        {loaded && look.rehearsal && <span className="rehearsal-mark" data-testid="rehearsal-mark">彩排</span>}
        {/* 現場離線進行：每個畫面都標示（AC-OFF-02） */}
        {offline && <span className="offline-mark" data-testid="offline-mark">離線</span>}
        {/* 試用活動每個畫面都標示，黑畫面也一樣（AC-PLT-03）。還沒讀到這場活動的資料前先不標，免得已開通的活動閃一下「試用」 */}
        {loaded && look.trial && <span className="trial-mark" data-testid="trial-mark">試用</span>}
      </div>
      {/* 全黑時沒有紙；有立體場景時紙留著但看不見，回來時不用重新載入 */}
      {(!dark || kind) && (
        <div className="stage-sheet" data-dark={dark ? '' : undefined}>
          {kind && show && <StageScene kind={kind} show={show} light={light} onLive={setPainted} onGone={(v) => { setGone(v); onGone?.(v); }} />}
          {look.theme === 'roundtable' && loaded && !live && !dark && view !== 'image' && <StageHall seated={seated} aside={aside} />}
          {/* 待機畫面的活動名稱是大標、logo 在票根上，刊頭就不重複 */}
          {/* 自訂圖片佔滿整張紙，沒有刊頭 */}
          {loaded && !dark && view !== 'image' && !placed && <StageTop tab={tab} name={view === 'standby' ? null : typeof name === 'string' ? name : name(live)} logo={view !== 'standby' && look.logo ? <img className="logo-chip" src={look.logo} alt="" data-testid="stage-logo" /> : null} />}
          {loaded && children}
        </div>
      )}
      {cover}
    </div>
  );
}

const STANDBY_SUB = { before: STAGE_TEXTS.sub.was, hold: HOLD.sub, wait: '請稍候' };
/** 待機：活動名稱是大標。救場畫面（hold）也是這個版面，大標換成「稍候片刻」、後面有三個一直跳的點。 */
export function StageStandby({ name, logo, state, texts = {}, place }: { /** 主辦自己排的位置（救場與斷線時不用） */ place?: ViewLayout | undefined; /** 主辦自己改的標題（救場與斷線時不用） */ texts?: StageTexts; name: string; logo: string | null; /** before 開場前、hold 救場、wait 斷線時在這台把救場收起來 */ state: keyof typeof STANDBY_SUB }) {
  if (place && state === 'before') return <FreeStandby place={place} title={texts.title ?? (name || '發發互動')} sub={texts.sub ?? STAGE_TEXTS.sub.was} logo={logo} />;
  const own = state === 'before' ? texts : {};
  const title = own.title ?? (name || '發發互動');
  return (
    <div className="stage-panel standby" data-testid="stage-panel" data-state={state}>
      <div className="stage-card" data-band={state === 'before' ? '預告' : '待續'}>
        <div className="card-stub" data-backdrop="--stub-bg">
          {logo && <img className="logo-chip" src={logo} alt="" data-testid="stage-logo" />}
          <p className="stage-sub" data-testid="stage-sub">{own.sub ?? STANDBY_SUB[state]}{state === 'hold' && <span className="hold-dots" aria-hidden="true"><i /><i /><i /></span>}</p>
        </div>
        <div className="card-body"><p className="stage-title" data-size={titleSize(title)}>{title}</p></div>
      </div>
    </div>
  );
}

/** 自訂圖片（AC-LIV-01）：整張都看得到，不裁切、不變形，放不滿的地方是主題的底色。 */
export function StagePicture({ src }: { src: string }) {
  return <img className="stage-picture" src={src} alt="" decoding="sync" data-testid="stage-picture" />;
}

/** 刊頭：場景（號外才顯示）、活動名稱，右邊是主辦的 logo。 */
function StageTop({ tab, name, logo }: { tab: string | null; name: string | null; logo: ReactNode }) {
  return (
    <div className="stage-top">
      <div className="stage-top-left">{tab && <span className="stage-tab">{tab}</span>}{name && <span className="stage-ev">{name}</span>}</div>
      {logo && <div className="stage-meta">{logo}</div>}
    </div>
  );
}
