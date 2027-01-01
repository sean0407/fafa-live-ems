import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { isScene, drawSeq, pickedOf, nextDraw, stageImageUrl, type CheckinFeed, type DrawView, type IntroLast, type OfflineSource, type PartyView, type PhotoWall, type QuizView, type Scene, type StageBoard, type StageGear, type StageShown, type TeamView } from '@fafa/protocol';
import { connectRoom, OldVersionError, roomUrl, type ConnectionStatus, type RoomClient } from '@fafa/protocol/client';
import { reportAsHost } from './report';
import { AccessDeniedError, CONTROL_STALE, fetchRoomToken, hostPost, livePost } from './token';
import { stageUrl, useStageWindows } from './stage-move';
import { localChannel, OfflineCard, useOfflineData, type LocalMessage } from './offline';
import { MustUpdate, usePwa } from './pwa';
import { offlineReady, reportSince, staleLocalOffline, tunesReady } from './offline-store';
import { maskForStage } from './stage-mask';
import { StagePairs } from './StagePairs';
import { StageLive } from './StageLive';
import { RescueCard } from './Rescue';
import { useLocalMedia } from './local-media';
import { useRescue } from './rescue-store';
import { useSolid } from './solid';
import { useSteady } from './steady';
import { MUSIC_START, ownName, toMusicSettings, type MusicState, type OwnSong, type SfxId } from '@fafa/core/music';
import { MusicPanel, soundTrouble } from './MusicPanel';
import { gearOf, StageVolume, useGearHere } from './StageGear';
import { IntroPanel, useIntroSeen } from './IntroPanel';
import { EndArea } from './End';
import { SetupArea, setupPart, prepPart, PrepBlock, type PrepFocus, type SetupFocus } from './Setup';
import type { ReadyFacts } from '@fafa/core/readiness';
import { AIR_NONE, CueSlot, Desk, DeskLock, type AirNeed, type AirOwner, type CueTab, type CueWant, type DeskState } from './Desk';
import { lampOf } from './lamp';
import { firstTab, useWide, WorkFrame, WorkPanel, type WorkTab } from './Work';
import { useEventLook, useHeldLook } from './look';
import { airedOld, introShown, sceneToShow, useImageLoad, useStageImages, type Shown } from './stage-images';
import { applyTheme } from '@fafa/core/theme-apply';
import type { ClockAnchor } from '@fafa/core';
import { quizTakesStage } from '@fafa/core/quiz-look';
import { anchorAt } from './auto-reveal';
import { byOrder } from '@fafa/ui/reorder';
import { DrawPanel } from './Draw';
import { FlowPanel, flowTab, flowWant, useFlow } from './Flow';
import type { FlowRow } from '@fafa/core/flow';
import type { FlowShown } from '@fafa/core/flow';
import { NetAsk } from './NetAsk';
import { StageAlert } from './StageAlert';
import { allOrders, clashes, dropOrder, forceOrder, noteOrder, ordersLeft, sendOrders, type LocalOrders, type OrderOf } from './orders';
import { ControlSync, OfflinePanels } from './offline-panels';
import { ConsoleTheme, QUIZ_PHASE_LABELS, QuizConsole } from './QuizConsole';
import { TEAM_PHASE_LABELS } from './TeamConsole';
import { PARTY_NAMES } from '@fafa/core/party';
import { PartyConsole } from './PartyConsole';
import { clearLocalSong, forStage } from './SongGame';
import { partyPhase } from './party-labels';
import { phaseOf } from '@fafa/core/readiness';
import { deskPart } from '@fafa/core/admin-place';
import { adminUrl, PhaseBar } from './PhaseBar';

const SCENE_LABELS: Record<Exclude<Scene, 'image' | 'intro'>, string> = { standby: '待機', welcome: '歡迎牆', draw: '抽獎', quiz: '問答', party: '遊戲', photos: '照片牆', rules: '抽獎規則', winners: '得獎者總覽', blackout: '全黑', hold: '救場' };
/** 隨時能換、不用先預覽的畫面；救場另外放，斷線時也按得動 */
const QUICK_SCENES = ['standby', 'blackout'] as const;
const noop = () => undefined;
/** 有自己預覽的分頁 */
const isCueTab = (t: WorkTab): t is 'draw' | 'quiz' | 'party' | 'intro' | 'checkin' => t === 'draw' || t === 'quiz' || t === 'party' || t === 'intro' || t === 'checkin';
const beforeKey = (eventId: string) => `fafa.before-rescue:${eventId}`;
function readBefore(eventId: string): { scene: Scene; image: string | null } {
  try {
    const v = JSON.parse(sessionStorage.getItem(beforeKey(eventId)) ?? 'null') as { scene?: unknown; image?: unknown } | null;
    if (v && isScene(v.scene) && v.scene !== 'hold') return { scene: v.scene, image: pickedOf(v.scene, v.image) };
  } catch { /* 壞掉的當作沒有 */ }
  return { scene: 'standby', image: null };
}
const PHASE_LABELS: Record<DrawView['phase'], string> = { ready: '準備抽', spinning: '抽獎中（還沒揭曉）', revealed: '已揭曉' };
const STATUS_LABELS: Record<ConnectionStatus, string> = {
  connecting: '連線中', online: '已連線', reconnecting: '重新連線中', closed: '已斷線',
};

/** 這台控台看到的主控權（AC-OFF-07）：me 是這台、other 是別台、none 是還沒有人主控。 */
interface Control { /** 這個人的開關（AC-ONE-14）；舊版伺服器沒有，當作都可以，真的不行伺服器會擋 */ can?: { edit: boolean; live: boolean; undo: boolean }; epoch: number; holder: 'me' | 'other' | 'none'; status: string; at: string | null; offline?: { since: string; source: OfflineSource } | null; rehearsal?: boolean; /** 彩排分身是哪一場活動的 */ of?: string | null }
/** 斷線多久之後建議切換離線（只建議，不會自己切） */
const SUGGEST_AFTER_MS = 10_000;
/** 離線狀態寫不進這台電腦 */
const OFFLINE_UNSAVED = '這台電腦存不下離線狀態，離線可能沒有切換成功。請清出硬碟空間再按一次；要先撐住場面就按「救場」。';
/** 網路回來、連穩這麼久才提醒回到線上 */
const NET_BACK_MS = 3000;
/** 多久問一次目前有幾支手機連著（每次都要問過所有分片，不必太密） */
const PHONES_EVERY_MS = 30_000;
/** 請求沒送到伺服器（沒有網路、等太久），不是伺服器拒絕 */
/** 沒連著線時，問伺服器最多等這麼久就當作連不上（現場不能為了一個多半會失敗的請求等十幾秒） */
const OFFLINE_TRY_MS = 3_000;
const within = <T,>(work: Promise<T>, ms: number) => Promise.race([work, new Promise<never>((_, reject) => setTimeout(() => reject(Object.assign(new Error('連不上伺服器。'), { code: 'network' })), ms))]);
const unreachable = (e: unknown) => (e as { code?: string }).code === 'network' || ((e as { status?: number }).status === undefined && !(e as { fatal?: boolean }).fatal);

/** 瀏覽器不讓開新視窗時（彈出式視窗被擋） */
/** 舞台重新載入之後，這麼久還沒有聲音就是瀏覽器不認 */
const WAKE_WAIT_MS = 6000;
const STAGE_BLOCKED = '瀏覽器擋住了舞台視窗。請在網址列旁允許這個網站的彈出式視窗，再按一次。';

/** 離線時換的順序沒送成：隔多久再送一次 */
const ORDERS_RETRY_MS = 20_000;

/** 手機一次只看一塊的寬度（live.css 的 760px） */
const phone = () => window.matchMedia('(max-width: 760px)').matches;

export function Console({ eventId }: { eventId: string }) {
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [control, setControl] = useState<Control | null>(null);
  const [controlBusy, setControlBusy] = useState(false);
  const [controlError, setControlError] = useState('');
  /** 接手的確認框：開著的時候記著當時看到的世代編號（確認的是「從那一台接手」） */
  const [takeover, setTakeover] = useState<number | null>(null);
  const [scene, setScene] = useState<Scene | null>(null);
  /** 場景是自訂圖片時是哪一張（全螢幕圖片的代號） */
  const [image, setImage] = useState<string | null>(null);
  /** 房間說全螢幕圖片的清單變了幾次（變了就重讀） */
  const [listChanges, setListChanges] = useState(0);
  /** 收到幾次換場景：同一頁再播一次也算 */
  const [airs, setAirs] = useState(0);
  /** 房間記下的那一頁出場：播出當時的內容（AC-ONE-09） */
  /** 按了幾次「更新大螢幕」（外觀） */
  /** 房間記的「更新大螢幕」按過幾次：斷線的時候按的，連回來補上 */
  const lookSeen = useRef<number | null>(null);
  const [aired, setAired] = useState<import('@fafa/protocol').StageIntro | null>(null);
  /** 目前連著的手機數（連線正常時每 30 秒問一次；問不到就不顯示舊的數字） */
  const [phones, setPhones] = useState<{ attendees: number; partial: boolean } | null>(null);
  const [error, setError] = useState('');
  /** 確定不能用了（沒有權限、活動不見了、要重新登入、版本太舊）：操作區與離線區塊收起來。暫時連不上不算。 */
  const [fatal, setFatal] = useState(false);
  /** 抽獎或問答的請求被伺服器說沒有權限了：縮圖也收起來，不留得獎者 */
  // 哪一塊操作面板說沒有權限；那一塊重新開始後又讀得到，縮圖就跟著回來
  const [denied, setDenied] = useState({ draw: false, quiz: false });
  const onDrawDenied = useRef((no: boolean) => setDenied((d) => (d.draw === no ? d : { ...d, draw: no })));
  const onQuizDenied = useRef((no: boolean) => setDenied((d) => (d.quiz === no ? d : { ...d, quiz: no })));
  /** 房間說現在是不是離線（null：還沒連上過） */
  const [roomOffline, setRoomOffline] = useState<boolean | null>(null);
  const [offNotice, setOffNotice] = useState('');
  const [notes, setNotes] = useState<HTMLElement | null>(null);
  /** 離線剛抽完一輪、還沒備份：上方的離線橫幅要提醒（備份的卡片在下面，不一定看得到） */
  const [backupDue, setBackupDue] = useState(false);
  const [tick, setTick] = useState(0);
  /** 沒有網路時在這台換的場景，連上後等確認這台還是主控就送給房間 */
  const [resend, setResend] = useState<{ scene: Scene; image: string | null; epoch?: number; after: number } | null>(null);
  const unsent = useRef<{ scene: Scene; image: string | null; /** 斷線時按的救場（或收起救場）：沒切離線也要送 */ rescue?: true; /** 按的時候的主控世代 */ epoch?: number } | null>(null);
  /** 救場之前的畫面，收起時回到這裡 */
  const beforeHold = useRef<{ scene: Scene; image: string | null } | null>(null);
  beforeHold.current ??= readBefore(eventId);
  const rescue = useRescue(eventId);
  const clips = useLocalMedia(eventId, 'clip');
  const songs = useLocalMedia(eventId, 'song');
  /** 舞台那台電腦上自己的音樂（房間說的） */
  const [stageSongs, setStageSongs] = useState<OwnSong[]>([]);
  const solid = useSolid();
  /** 現在的畫面，給下面隔一下才做的事用 */
  const sceneNow = useRef({ scene, image });
  sceneNow.current = { scene, image };
  const remember = useRef(() => {
    const { scene: s, image: i } = sceneNow.current;
    // 還沒送到的救場：連上時房間先給的是它自己的舊畫面，不是救場之前這台放的
    if (!s || s === 'hold' || (unsent.current?.rescue && unsent.current.scene === 'hold')) return;
    beforeHold.current = { scene: s, image: i };
    try { sessionStorage.setItem(beforeKey(eventId), JSON.stringify(beforeHold.current)); } catch { /* 記不住：重新整理後收起就回到待機 */ }
  });
  /** delivered：房間真的換成這台要的了；不是的話（主控換手、房間不收）以房間的為準 */
  const forgetUnsent = useRef((delivered: boolean) => {
    const pick = unsent.current;
    unsent.current = null;
    // 救場是先換畫面、後送房間：送到了才把它記成這台的場景（其他場景由下面的 effect 記）
    void off.current.patch({ ...(delivered && pick?.rescue ? { scene: pick.scene, image: pick.image } : {}), sceneDirty: false });
    // 等這一次的畫面更新完，再告訴同一台的舞台「不用再等」：之後它就聽房間的
    if (pick?.rescue) setTimeout(() => { remember.current(); channel.current?.postMessage(stateNow.current()); }, 0);
  });
  /** 問到主控狀態的次數（用來分辨「連上之後問到的」和連上之前的舊答案） */
  const asked = useRef(0);
  const [askedNow, setAskedNow] = useState(0);
  /** 伺服器不收這一版的程式了：要更新 */
  const [outdated, setOutdated] = useState(false);
  /** 這台還有沒補傳的離線紀錄：線上的抽獎與問答先鎖住 */
  // 一開始先鎖著，等補傳元件確認這台沒有沒補傳的離線紀錄
  const [unsynced, setUnsynced] = useState(true);
  const [syncedRound, setSyncedRound] = useState(0);
  const [ordersRound, setOrdersRound] = useState(0);
  const [offBusy, setOffBusy] = useState(false);
  const [offError, setOffError] = useState('');
  const [suggest, setSuggest] = useState(false);
  const pwa = usePwa();
  /** 操作區現在是哪個面板（只影響這台，不會動到大螢幕） */
  const [tab, setTab] = useState<WorkTab>('draw');
  /** 預覽跟著環節走；開音樂、設備、領獎時留著上一個 */
  const lastCue = useRef<CueTab>('draw');
  /** 這個分頁只是在看，預覽留著流程的下一項：歡迎牆播出時看名單，抽獎、問答播出時看結果 */
  const looking = useRef(false);
  const [, reCue] = useState(0);
  const onlyRoster = useRef(false);
  if (isCueTab(tab) && !looking.current) lastCue.current = tab;
  /** 流程的下一項沒有自己的分頁（待機、圖片、得獎者⋯）：預覽由流程自己畫 */
  const [flowCue, setFlowCue] = useState(false);
  /** 預覽與播出區的位置：各面板把自己的那一塊畫到這裡 */
  const [cueBox, setCueBox] = useState<HTMLElement | null>(null);
  const [airBox, setAirBox] = useState<HTMLElement | null>(null);
  const workBox = useRef<HTMLDivElement>(null);
  const [needs, setNeeds] = useState<Record<AirOwner, AirNeed>>(AIR_NONE);
  const onNeed = useRef((t: AirOwner, need: AirNeed) => setNeeds((n) => (n[t] === need ? n : { ...n, [t]: need })));
  const [lost, setLost] = useState(false);
  const onLost = useRef((_t: AirOwner, v: boolean) => setLost(v));
  const [showImages, setShowImages] = useState(false);
  /** 大螢幕上一個放的是什麼（「回上一個」用；救場不算，它有自己的收起） */
  const [trail, setTrail] = useState<{ now: Shown | null; prev: Shown | null }>({ now: null, prev: null });
  /** 房間記得的上一位出場：別台主控放過的也接得下去 */
  const [introLast, setIntroLast] = useState<IntroLast | null>(null);
  /** 背景音樂調成怎樣。房間記著；沒有網路時調的先記在這台（owedMusic），連上再送 */
  const [music, setMusic] = useState<MusicState>(MUSIC_START);
  const roomMusic = useRef<{ v: MusicState; after: number } | null>(null);
  const owedMusic = useRef<MusicState | null>(null);
  /** 房間收不收音樂的訊息：剛更新時房間可能還是舊版，送過去會被斷線 */
  const [roomPlays, setRoomPlays] = useState(true);
  /** 操作區定下來了：對到房間說的場景，或操作者自己換過 */
  const opened = useRef(false);
  /** 操作區是自己對到「問答」的，還沒有人點過分頁 */
  const autoQuiz = useRef(false);
  /** 流程還沒讀到，人就先選了環節：先不讓流程搶走預覽。'wait' 是還沒讀到；讀到後記著當時的大螢幕，換了才放開 */
  const kept = useRef<'wait' | string[] | null>(null);
  const cued = useRef(false);
  /** 手機一次只看一塊：點了分頁就看操作。投放之後留在操作：上面那一行寫現在播什麼，得獎名單、各桌勾選都在這一塊 */
  const [pane, setPane] = useState<'air' | 'work'>('work');
  /** 手機從「流程」「大螢幕」回到「操作」：只換塊，不動預覽（流程正準備的待機、圖片⋯還在） */
  const backToWork = () => { setPane('work'); setTab((t) => (t === 'flow' ? lastCue.current : t)); };
  const showTab = useRef((t: WorkTab) => { setPane('work'); opened.current = true; if (isCueTab(t) && !cued.current) kept.current = 'wait'; autoQuiz.current = false; setTab(t); if (!isCueTab(t)) return; looking.current = t === 'checkin' && onlyRoster.current; if (!looking.current) { setFlowCue(false); reCue((n) => n + 1); } });
  /** 這次打開之後，連上過大螢幕 */
  const [metStage, setMetStage] = useState(false);
  /** 聽過房間說現在是什麼場景 */
  const [heard, setHeard] = useState(false);
  const [feed, setFeed] = useState<CheckinFeed | null>(null);
  const [draw, setDraw] = useState<DrawView | null>(null);
  const [quiz, setQuiz] = useState<QuizView | null>(null);
  const [team, setTeam] = useState<TeamView | null>(null);
  const [party, setParty] = useState<PartyView | null>(null);
  const [wall, setWall] = useState<PhotoWall | null>(null);
  /** 伺服器時間減這台電腦的時間（倒數用） */
  const [skew, setSkew] = useState(0);
  /** 最近一次收到伺服器時間的那一刻（自動揭曉的倒數用；不受這台電腦改時間影響） */
  const [clock, setClock] = useState<ClockAnchor | null>(null);
  /** 每一台連著的舞台回報的畫面；null 是房間沒說（還沒連上） */
  const [stages, setStages] = useState<(StageShown | null)[] | null>(null);
  const client = useRef<RoomClient | null>(null);
  // 抽獎畫面有兩個來源（房間的即時訊息、這台自己送出的請求的回應），先後不一定：
  // 用和房間同一套規則決定要不要換，晚到的舊內容不會蓋掉新的（例如已揭曉退回轉動中）。
  const drawNow = useRef<DrawView | null>(null);
  const drawLast = useRef(0);
  const applyDraw = useRef((view: DrawView | null, base?: number) => {
    const next = nextDraw(drawNow.current, view, drawLast.current, base);
    if (next === 'keep') return;
    drawNow.current = next;
    drawLast.current = Math.max(drawLast.current, drawSeq(next), base ?? 0);
    setDraw(next);
  });
  // 舞台真的收到的抽獎畫面：只聽房間的（舞台聽的也是同一份），不聽這台自己送出的請求的回應。
  // 揭曉成功但舞台沒收到時，縮圖要跟舞台一樣還停在轉動，操作者才看得出來要重送
  const [stageDraw, setStageDraw] = useState<DrawView | null>(null);
  const stageNow = useRef<{ view: DrawView | null; last: number }>({ view: null, last: 0 });
  /** 正在這台離線進行：操作區的抽獎畫面由這台的紀錄決定，房間說的（例如換憑證時重送的）不能蓋掉 */
  const localDraw = useRef(false);
  const fromRoom = useRef((view: DrawView | null, base?: number) => {
    if (!localDraw.current) applyDraw.current(view, base);
    const next = nextDraw(stageNow.current.view, view, stageNow.current.last, base);
    if (next === 'keep') return;
    stageNow.current = { view: next, last: Math.max(stageNow.current.last, drawSeq(next), base ?? 0) };
    setStageDraw(next);
  });
  // 離線進行時抽獎畫面改由這台的離線紀錄決定：直接換掉，序號也從這台的重新算起
  const resetDraw = useRef((view: DrawView | null) => {
    drawNow.current = view;
    drawLast.current = drawSeq(view);
    setDraw(view);
  });
  const [gearSlot, setGearSlot] = useState<HTMLElement | null>(null);
  /** 上次連上時是第幾輪 */
  const roundSeen = useRef<number | null>(null);
  /** 離線時舞台視窗要顯示的抽獎與問答畫面（同一台電腦的第二個視窗） */
  /** 離線的前奏搶答：在這台算，舞台視窗跟著 */
  const [songHere, setSongHere] = useState<PartyView | null>(null);
  const [stageLocal, setStageLocal] = useState<{ draw: DrawView | null; team: TeamView | null; board: StageBoard | null }>({ draw: null, team: null, board: null });
  const onStage = useRef((v: { draw: DrawView | null; team: TeamView | null; board: StageBoard | null }) => setStageLocal(v));
  // 抽獎 API 用的控台憑證：和連線用的是同一種，快到期才換新的
  const held = useRef<{ token: string; until: number } | null>(null);
  const getToken = useRef(async () => {
    if (held.current && held.current.until > Date.now()) return held.current.token;
    const token = await fetchRoomToken(eventId, 'console');
    held.current = { token, until: Date.now() + 8 * 60_000 };
    return token;
  });

  useEffect(() => reportAsHost(eventId, getToken.current), [eventId]);

  // 主控權：連上、收到「主控換人了」的通知時都重新問一次；問的過程中又有通知就再問一次
  const controlRun = useRef<{ busy: boolean; again: boolean }>({ busy: false, again: false });
  // 這一次沒問到（網路閃了一下）也要把收到的通知問完：隔一下再問，最多再試 4 次；較舊的世代不會蓋掉較新的
  const loadControl = useRef(async () => {
    const run = controlRun.current;
    if (run.busy) { run.again = true; return; }
    run.busy = true;
    try {
      let failed = 0;
      do {
        run.again = false;
        try {
          const next = await livePost<Control>(eventId, 'control', {}, getToken.current());
          setControl((now) => (now && next.epoch < now.epoch ? now : next));
          asked.current += 1;
          setAskedNow(asked.current);
          failed = 0;
        } catch {
          failed += 1;
          if (failed > 4) break;
          await new Promise((r) => setTimeout(r, 1000 * failed));
          run.again = true;
        }
      } while (run.again);
    } finally { run.busy = false; }
  });
  // 任何面板的請求被伺服器以「不是主控／世代對不上／現場離線」擋下、或這個分頁回到前景：重讀主控狀態
  useEffect(() => {
    const stale = (ev: Event) => { if ((ev as CustomEvent<string>).detail === eventId) void loadControl.current(); };
    const shown = () => { if (document.visibilityState === 'visible') void loadControl.current(); };
    window.addEventListener(CONTROL_STALE, stale);
    document.addEventListener('visibilitychange', shown);
    return () => { window.removeEventListener(CONTROL_STALE, stale); document.removeEventListener('visibilitychange', shown); };
  }, [eventId]);
  async function takeControl(expect: number | null) {
    setControlBusy(true);
    setControlError('');
    try {
      // 接手的回應沒有「是不是彩排、是哪一場的」：留著原本知道的
      const took = await livePost<Control>(eventId, 'control/take', expect === null ? {} : { expect }, getToken.current());
      setControl((c) => ({ ...c, ...took }));
      setTakeover(null);
    } catch (e) {
      setControlError((e as Error).message);
      setTakeover(null);
      void loadControl.current();
    } finally { setControlBusy(false); }
  }

  useEffect(() => {
    const c = connectRoom({
      url: roomUrl(eventId),
      // 暫時連不上（沒有網路、伺服器沒回應）不當成錯誤：畫面右上角已經顯示連線狀態，
      // 離線區塊要留著——這正是要用「切換離線」的時候
      getToken: () => fetchRoomToken(eventId, 'console'),
      onStatus: setStatus,
      onFatal: (e) => {
        setError(e.message);
        setFatal(true);
        if (e instanceof OldVersionError) setOutdated(true);
        // 不是成員了、活動不見了：這台電腦上這場活動的名單也清掉
        if (e instanceof AccessDeniedError) void off.current.clear();
      },
      onMessage: (m) => {
        if (m.t === 'welcome') {
          // 別台退回並清除了（或復原）：抽獎序號重新算，手上的舊畫面不留，也不把這台斷線時換的畫面送過去
          if (roundSeen.current !== null && roundSeen.current !== (m.round ?? 0)) {
            if (!localDraw.current) resetDraw.current(null);
            stageNow.current = { view: null, last: 0 };
            setStageDraw(null);
            if (unsent.current) forgetUnsent.current(false);
            void off.current.refresh();
          }
          roundSeen.current = m.round ?? 0;
          // 沒有網路的這段時間在這台換過場景（sceneDirty）：連上後把這台的送給房間。
          // 沒換過就以房間的為準——這台記的可能是很久以前的，不能拿來蓋掉現在的畫面
          // 先照房間的顯示；要不要把這台的送過去，等伺服器確認這台還是主控再說（見下面的 resend）
          const mineNow = live.current;
          const pick = unsent.current;
          const again = pick && (mineNow.offline || pick.rescue) && mineNow.holder && (pick.scene !== m.scene || pick.image !== (m.i ?? null)) ? { ...pick, after: asked.current } : null;
          setResend(again);
          // 房間已經是這個場景（上次其實有送到）、或不必送了：不再記著
          if (pick && !again) forgetUnsent.current(pick.scene === m.scene);
          setScene(m.scene);
          setStages(m.stages ?? null);
          setStageSongs(m.songs ?? []);
          setIntroLast(m.intro ?? null);
          roomMusic.current = { v: m.music ?? MUSIC_START, after: asked.current };
          setRoomPlays(m.music !== undefined);
          if (!owedMusic.current) setMusic(roomMusic.current.v);
          setHeard(true);
          setImage(pickedOf(m.scene, m.i));
          setAired(m.a ?? null);
          setRoomOffline(!!m.offline);
        }
        if (m.t === 'offline') { setRoomOffline(m.on); void loadControl.current(); }
        if (m.t === 'welcome') { setSkew(m.now - Date.now()); setClock(anchorAt(m.now)); setQuiz(m.quiz ?? null); setTeam(m.team ?? null); setParty(m.party ?? null); setError(''); if (m.checkin) setFeed(m.checkin); fromRoom.current(m.draw ?? null, m.drawLast ?? 0); void loadControl.current(); }
        if (m.t === 'control') void loadControl.current();
        if (m.t === 'stages') setStages(m.v);
        if (m.t === 'songs') setStageSongs(m.v);
        if (m.t === 'music') {
          setMusic(m.v);
          if (owedMusic.current) { owedMusic.current = null; void off.current.patch({ musicDirty: false }); }
        }
        if (m.t === 'draw') fromRoom.current(m.d, m.d === null || m.d.phase === 'ready' ? m.last ?? 0 : undefined);
        if (m.t === 'scene') {
          setAirs((n) => n + 1);
          setAired(m.a ?? null);
          setScene(m.s);
          setImage(pickedOf(m.s, m.i));
          // 離線時換的場景：房間回了同一個才算送到；房間說切不成（no）就不再送
          const pick = unsent.current;
          // 收起救場時原本那張圖片（或那一頁）已經被刪掉：退回待機，不要卡在救場
          if (m.no && pick?.rescue && (pick.scene === 'image' || pick.scene === 'intro')) client.current?.send({ t: 'scene', s: 'standby' });
          if (pick && (m.no || (pick.scene === m.s && pick.image === (m.i ?? null)))) forgetUnsent.current(!m.no);
        }
        // 後台改了全螢幕圖片或出場頁：重讀清單；主控的這台也馬上更新離線資料，新的圖才會存到這台電腦
        if (m.t === 'look') { if (m.n !== undefined) lookSeen.current = m.n; reloadLook.current(m.put); }
        if (m.t === 'welcome' && m.look !== undefined) { if (lookSeen.current !== null && lookSeen.current !== m.look) reloadLook.current(true); lookSeen.current = m.look; }
        if (m.t === 'images') { setListChanges((n) => n + 1); if (live.current.holder) void off.current.refresh(); }
        if (m.t === 'quiz') setQuiz(m.v);
        if (m.t === 'team') setTeam(m.v);
        if (m.t === 'party') setParty(m.v);
        if (m.t === 'photos') setWall(m.v);
        if (m.t === 'checkin.count') setFeed({ n: m.n, total: m.total, recent: m.recent, ...(m.guests ? { guests: m.guests } : {}) });
      },
    });
    client.current = c;
    return () => c.close();
  }, [eventId]);

  // 目前連線人數：連著線、沒有切離線才問（離線進行時手機不能參加，寫人數會誤會）；問不到就收起來，不留舊的數字
  const askPhones = status === 'online' && roomOffline === false;
  useEffect(() => {
    if (!askPhones) { setPhones(null); return; }
    let stop = false;
    const ask = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const v = await livePost<{ attendees: number; partial: boolean }>(eventId, 'connections', {}, getToken.current());
        if (!stop) setPhones(v);
      } catch { if (!stop) setPhones(null); }
    };
    void ask();
    const timer = setInterval(() => void ask(), PHONES_EVERY_MS);
    // 從別的分頁切回來時馬上更新
    const shown = () => void ask();
    document.addEventListener('visibilitychange', shown);
    return () => { stop = true; clearInterval(timer); document.removeEventListener('visibilitychange', shown); };
  }, [eventId, askPhones]);

  /** 從這裡打開過的舞台視窗：聲音被瀏覽器擋住時，重新載入它就會響 */
  const stageWin = useRef<Window | null>(null);
  /** 這台電腦上開著的每一個舞台視窗：換到另一場時全部換過去 */
  const stageWindows = useStageWindows(eventId);
  async function openStage() {
    const w = window.open('', '_blank');
    if (!w) { setError(STAGE_BLOCKED); return; }
    stageWin.current = w;
    setMustTap(false);
    clearTimeout(wakeTimer.current);
    setError((e) => (e === STAGE_BLOCKED ? '' : e));
    try {
      const token = await fetchRoomToken(eventId, 'stage');
      w.location.href = `/live/stage/${eventId}#tk=${encodeURIComponent(token)}`;
    } catch (e) {
      // 沒有網路：照樣開，舞台視窗會跟著這台電腦的控台顯示
      if (unreachable(e)) w.location.href = `/live/stage/${eventId}`;
      else { w.close(); setError((e as Error).message); }
    }
  }
  /** 換到另一場（設定、彩排、正式），要先做的：拿好那一場的舞台憑證。拿不到就丟錯誤，這時什麼都還沒換；拿到了回傳「換過去」 */
  async function prepareStage(to: string): Promise<() => void> {
    if (!stageWindows.count() && !(stageWin.current && !stageWin.current.closed)) return () => {};
    const token = await fetchRoomToken(to, 'stage');
    return () => {
      stageWindows.move(to, token);
      // 剛打開、還沒載完的視窗聽不到，直接換
      if (stageWin.current && !stageWin.current.closed) stageWin.current.location.href = stageUrl(to, token);
    };
  }
  /** 瀏覽器規定：網頁要有人點過才能出聲。由這台打開的舞台，從這裡重新載入就算點過；別台電腦的、或瀏覽器不認的，只能到那台點一下 */
  const [mustTap, setMustTap] = useState(false);
  /** 按了「打開聲音」：收起來的提示要再出現 */
  const [woke, setWoke] = useState(0);
  const wakeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(wakeTimer.current), []);
  async function wakeStage() {
    setWoke((n) => n + 1);
    const w = stageWin.current;
    if (!w || w.closed) { setMustTap(true); return; }
    try {
      const token = await fetchRoomToken(eventId, 'stage');
      // 帶一個每次不同的參數：只換 # 後面的字，瀏覽器不會重新載入
      w.location.href = `/live/stage/${eventId}?r=${Date.now()}#tk=${encodeURIComponent(token)}`;
      clearTimeout(wakeTimer.current);
      wakeTimer.current = setTimeout(() => setMustTap(true), WAKE_WAIT_MS);
    } catch (e) { setError((e as Error).message); }
  }

  // 離線資料：主控而且連著線時持續存到這台電腦
  const data = useOfflineData(eventId, { holder: control?.holder ?? null, online: status === 'online', getToken: getToken.current, draw: stageDraw });
  const off = useRef(data);
  off.current = data;
  // 沒有網路重開瀏覽器：伺服器問不到，用這台電腦上次存的（存的時候這台是主控）
  const view: Control | null = control ?? (data.local ? { epoch: data.local.epoch, holder: 'me', status: data.local.pack.event.status, at: null } : null);
  /** 主控狀態是伺服器說的（true），還是這台上次存的（false：現在沒辦法確認，可能已經被別台接手） */
  const confirmed = control !== null;
  const mine = view?.holder === 'me';
  const refusedNow = denied.draw || denied.quiz;
  const localOff = data.local?.offline ?? null;
  // 現在是不是離線進行：這台自己切了、伺服器還不知道的優先；連著線就聽伺服器的；連不上就看這台記的
  const offline = localOff && !localOff.reported ? localOff : status === 'online' && control ? control.offline ?? null : localOff ?? control?.offline ?? null;
  const live = useRef({ offline: false, holder: false });
  live.current = { offline: !!offline, holder: mine };
  // 沒有網路時在這台換的場景，房間還沒回覆收到（存在這台的 sceneDirty 是同一件事，重新整理後靠它接回來）
  const restored = useRef(false);
  if (data.loaded && !restored.current) {
    restored.current = true;
    if (data.local?.sceneDirty && data.local.scene) unsent.current = { scene: data.local.scene, image: data.local.image ?? null };
  }
  // 重開之前調過、還沒送出去的音樂：房間可能先回話了，仍然以這台調的為準
  useEffect(() => {
    if (!data.loaded || owedMusic.current || !data.local?.musicDirty || !data.local.music) return;
    owedMusic.current = data.local.music;
    setMusic(data.local.music);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在剛讀到這台存的資料時接回來一次
  }, [data.loaded]);
  const savedMusic = data.local?.music;
  useEffect(() => { if (savedMusic && status !== 'online' && roomMusic.current === null) setMusic(savedMusic); }, [savedMusic, status]);
  // 沒有網路時調的音樂：連上、確認這台還是主控才送；主控換過人就照房間的
  useEffect(() => {
    if (status !== 'online' || !roomPlays || !control || !owedMusic.current || !roomMusic.current || askedNow <= roomMusic.current.after) return;
    if (control.holder === 'me') { client.current?.send({ t: 'music', v: owedMusic.current }); return; }
    owedMusic.current = null;
    setMusic(roomMusic.current.v);
    void data.patch({ musicDirty: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在連上並問到主控時送一次；之後調的走 putMusic
  }, [status, control, askedNow, roomPlays, data.loaded]);
  // 這台是主控時跟著記現在的音樂：沒有網路重開時接得下去
  useEffect(() => { if (mine && !owedMusic.current && status === 'online' && data.local && JSON.stringify(data.local.music) !== JSON.stringify(music)) void data.patch({ music }); }, [music, mine, status, data.local === null]);
  // 這台是主控時跟著記現在的場景：沒有網路重開時，舞台接著顯示同一個畫面。離線時換的還沒送到房間之前不能被蓋掉
  useEffect(() => { if (!unsent.current && !data.local?.sceneDirty && control?.holder === 'me' && status === 'online' && scene && data.local && (data.local.scene !== scene || (data.local.image ?? null) !== image)) void data.patch({ scene, image }); }, [scene, image, status, control?.holder, data.local?.scene, data.local?.image, data.local?.sceneDirty, data.local === null]);

  // 沒連上時場景用這台記的（離線中切過的）
  const savedScene = data.local?.scene;
  const savedImage = data.local?.image ?? null;
  useEffect(() => { if (status !== 'online' && savedScene && scene === null) { setScene(savedScene); setImage(savedImage); } }, [status, savedScene, savedImage, scene]);

  // 剛打開控台時，操作區先對到舞台現在的場景
  useEffect(() => {
    if (scene === null || opened.current) return;
    // 還沒連上時先照這台上次記的；別台可能已經換過場景，連上後要再對一次
    const at = firstTab(scene, heard);
    opened.current = at.settled;
    if (at.tab) setTab(at.tab);
    autoQuiz.current = at.tab === 'quiz';
  }, [scene, heard]);
  // 大螢幕是問答，但其實在玩不用手機的團康遊戲（比場景晚一點才知道）：對到「遊戲」。自己點過分頁就不動
  const nowTeam = team ?? stageLocal.team, gameKind = nowTeam && nowTeam.phase !== 'ended' ? nowTeam.kind : undefined;
  useEffect(() => { if (!autoQuiz.current || !gameKind) return; autoQuiz.current = false; setTab('party'); }, [gameKind, tab]);

  // 斷線 10 秒：建議切換離線。只建議，不自己切
  useEffect(() => {
    if (status === 'online') { setSuggest(false); return; }
    const timer = setTimeout(() => setSuggest(true), SUGGEST_AFTER_MS);
    return () => clearTimeout(timer);
  }, [status === 'online']);

  async function goOffline(source: OfflineSource) {
    if (!view) return;
    // 這台沒有資料就接不了手：線上的抽獎不能先停用
    if (!data.local) { setOffError('這台電腦還沒有這場活動的離線資料，不能切換離線。連上網路等它下載好，或先按「救場」。'); return; }
    setOffBusy(true);
    setOffError('');
    setOffNotice('');
    const since = new Date().toISOString();
    try {
      const ask = (async () => livePost<{ offline: Control['offline'] }>(eventId, 'offline/set', { on: true, source, epoch: view.epoch }, getToken.current()))();
      const r = await (status === 'online' ? ask : within(ask, OFFLINE_TRY_MS));
      setControl((c) => (c ? { ...c, offline: r.offline ?? null } : c));
      if (!await data.patch({ offline: r.offline ? { ...r.offline, reported: true } : null })) setOffError(OFFLINE_UNSAVED);
      // 伺服器已經停用線上的抽獎：再下載一次，離線抽獎用的就是最後的狀態（剛剛才抽出的也在裡面）
      void data.refresh();
    } catch (e) {
      if (!unreachable(e)) { setOffError((e as Error).message); void loadControl.current(); }
      // 連不上伺服器：這台有資料、又是主控，就先在這台切，連上後補報
      else if (!mine) setOffError('這台不是主控，不能切換離線。');
      else if (!await data.patch({ offline: { since, source, reported: false, epoch: view.epoch } })) setOffError(OFFLINE_UNSAVED);
    } finally { setOffBusy(false); }
  }
  async function goOnline() {
    if (!view) return;
    setOffBusy(true);
    setOffError('');
    try {
      const token = await getToken.current();
      // 這台自己切的離線還沒報給伺服器：先補報（紀錄上要有「什麼時候開始離線」），再回到線上
      if (localOff && !localOff.reported) await livePost(eventId, 'offline/set', { on: true, source: localOff.source, epoch: view.epoch, since: reportSince(localOff.since), now: Date.now() }, token);
      await livePost(eventId, 'offline/set', { on: false, epoch: view.epoch }, token);
      setControl((c) => (c ? { ...c, offline: null } : c));
      unsent.current = null;
      await data.patch({ offline: null, sceneDirty: false });
    } catch (e) {
      setOffError(unreachable(e) ? '還連不上伺服器，先繼續離線進行。網路回來後再按一次。' : (e as Error).message);
      if (!unreachable(e)) void loadControl.current();
    } finally { setOffBusy(false); }
  }
  // 沒有網路時在這台切的離線：連上後自動補報（手機才會顯示「請看大螢幕」，線上的抽獎也才會停用）。
  // 只補報「同一個主控世代、24 小時內」的決定：這段時間主控換過、或是放了很久的（例如前一天彩排留下的），
  // 不自己套用——作廢，告訴操作者，需要的話請他重新切換（要再確認一次）。
  const unreported = localOff && !localOff.reported ? localOff : null;
  const staleLocal = !!unreported && status === 'online' && control !== null && staleLocalOffline(unreported, control);
  useEffect(() => {
    if (!staleLocal) return;
    setOffNotice('這台電腦先前在沒有網路時切換過離線，但沒有送到伺服器（主控換過，或已經超過一天），所以沒有套用。需要的話請重新切換離線。');
    // 那次離線作廢了，離線時在這台換的場景也不送
    setResend(null);
    unsent.current = null;
    void data.patch({ offline: null, sceneDirty: false });
  }, [staleLocal]);
  const pending = status === 'online' && control?.holder === 'me' && !!unreported && !staleLocal;
  useEffect(() => {
    if (!pending || !unreported || !control) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void (async () => {
      try {
        const r = await livePost<{ offline: Control['offline'] }>(eventId, 'offline/set', { on: true, source: unreported.source, epoch: control.epoch, since: reportSince(unreported.since), now: Date.now() }, getToken.current());
        if (stop) return;
        setOffError('');
        setControl((c) => (c ? { ...c, offline: r.offline ?? null } : c));
        await data.patch({ offline: r.offline ? { ...r.offline, reported: true } : null });
      } catch (e) {
        if (stop) return;
        const { status: http, code } = e as { status?: number; code?: string };
        // 伺服器不收（時間太久、世代對不上、不是主控）：作廢，不再試
        if (code === 'bad_option' || code === 'control_lost' || code === 'not_holder' || code === 'event_closed') {
          setOffNotice('這台電腦先前在沒有網路時切換的離線，伺服器沒有接受，所以沒有套用。需要的話請重新切換離線。');
          unsent.current = null;
          await data.patch({ offline: null, sceneDirty: false });
          void loadControl.current();
          return;
        }
        // 暫時沒送到（網路又斷、房間沒回應）：說清楚，5 秒後再試，一直到送到為止
        setOffError(unreachable(e) || http === 503 ? '離線的狀態還沒送到伺服器，正在重試…' : (e as Error).message);
        if (http === 503) void loadControl.current();
        timer = setTimeout(() => setTick((t) => t + 1), 5000);
      }
    })();
    return () => { stop = true; if (timer) clearTimeout(timer); };
  }, [pending, tick]);

  // 沒有網路時在這台換過場景：連上、伺服器確認這台還是主控（而且那次離線沒有作廢）才送給房間。
  // 送出去還不算數：房間回了同一個場景才清掉記號（見 onMessage），這之前又斷線的話，下次連上再送一次
  useEffect(() => {
    if (status !== 'online') { setResend(null); return; }
    if (!resend || !control || askedNow <= resend.after || staleLocal) return;
    // 按救場之後主控換過手（就算又換回這台）：別人已經接著換畫面了，舊的救場不送
    if (control.holder === 'me' && (resend.epoch === undefined || resend.epoch === control.epoch)) client.current?.send({ t: 'scene', s: resend.scene, ...(resend.image ? { i: resend.image } : {}) });
    else forgetUnsent.current(false);
    setResend(null);
  }, [resend, status, control, askedNow, staleLocal]);

  // 資料庫記的和房間知道的對不上（切換時房間沒收到通知）：主控的控台自己把同一個狀態再送一次，直到對上。
  // 重送同一個狀態不會多記紀錄，只會重新通知房間（手機與舞台才會跟著標示）。
  const mismatch = status === 'online' && control?.holder === 'me' && roomOffline !== null && !pending && !offBusy && !!control.offline !== roomOffline;
  useEffect(() => {
    if (!mismatch || !control) return;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const body = control.offline ? { on: true, source: control.offline.source, epoch: control.epoch } : { on: false, epoch: control.epoch };
          await livePost(eventId, 'offline/set', body, getToken.current());
        } catch { /* 下一輪再試 */ }
        setTick((t) => t + 1);
      })();
    }, 3000);
    return () => clearTimeout(timer);
  }, [mismatch, tick]);

  // 同一台電腦的舞台視窗：沒有網路時靠這個通道知道場景與是否離線
  const offSource = offline?.source ?? null;
  const channel = useRef<BroadcastChannel | null>(null);
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const ch = localChannel(eventId);
    channel.current = ch;
    ch.onmessage = (ev: MessageEvent<LocalMessage>) => {
      if (ev.data?.t === 'ask' && live.current.holder) ch.postMessage(stateNow.current());
      if (ev.data?.t === 'rescue' && live.current.holder) putRescue.current(ev.data.on);
    };
    return () => { channel.current = null; ch.close(); };
  }, [eventId]);
  // 全螢幕圖片（AC-LIV-01）：連著線就問伺服器；沒讀到過（沒有網路時重開）用離線資料裡的那一份
  const listed = useStageImages(eventId, status === 'online', getToken.current, `${listChanges}:${scene === 'intro' ? airs : ''}`);
  const images = listed?.images ?? data.local?.pack.images ?? [];
  const shownImage = scene === 'image' ? images.find((i) => i.ref === image) ?? null : null;
  // 出場頁（AC-ENT-01）：照後台排的順序
  // 離線時換過、還沒補傳的順序：先照這台的
  const intros = byOrder(listed?.intros ?? data.local?.pack.intros ?? [], data.local?.orders?.intros?.ids);
  const introAt = scene === 'intro' ? intros.findIndex((i) => i.id === image) : -1;
  // 正在播的那一頁：後台或這裡改了，大螢幕不會自己換，要再按一次（AC-ONE-09）
  const shownIntro = scene === 'intro' ? introShown(image, aired, intros[introAt]) ?? null : null;
  const introOld = status === 'online' && airedOld(shownIntro, intros[introAt]);
  const introSeen = useIntroSeen(eventId, intros, shownIntro?.id ?? null, introLast);
  const musicSettings = listed?.music ?? toMusicSettings(data.local?.pack.music);
  function putMusic(v: MusicState) {
    setMusic(v);
    if (status === 'online') client.current?.send({ t: 'music', v });
    else if (offline && mine) { owedMusic.current = v; void data.patch({ music: v, musicDirty: true }); }
  }
  function putSfx(k: SfxId) {
    if (status === 'online') client.current?.send({ t: 'sfx', k });
    else channel.current?.postMessage({ t: 'sfx', k } satisfies LocalMessage);
  }
  // 遮名的設定照這台存的離線資料；沒有就當作要遮
  const stageMask = data.local?.pack.look.winner?.mask;
  const stateNow = useRef((): LocalMessage => ({ t: 'state', scene: null, offline: null }));
  stateNow.current = () => ({ t: 'state', scene, image, ...(shownIntro ? { intro: shownIntro } : {}), music: { state: music, settings: musicSettings }, ...(unsent.current?.rescue ? { rescue: unsent.current.scene === 'hold' ? 'on' as const : 'off' as const } : {}), offline: offSource ? { source: offSource } : null, ...(offSource ? { ...maskForStage(stageLocal, stageMask), party: songHere && forStage(songHere) } : {}) });
  useEffect(() => { if (mine) channel.current?.postMessage(stateNow.current()); }, [mine, scene, image, shownIntro, offSource, stageLocal, songHere, stageMask, music, listed]);
  // 離線時在這台操作的畫面（抽獎、舞台模式問答）
  const offlineHere = !!offline && mine && data.local !== null;
  localDraw.current = offlineHere;
  // 離線時換的順序（出場、獎項、題目）先記在這台；回到線上、離線紀錄也補傳完了才送（現場加碼的獎項那時伺服器才有）
  const changeOrders = async (change: (prev: LocalOrders | undefined) => LocalOrders | undefined) => {
    if (!await data.patch((prev) => ({ orders: change(prev.orders) }))) throw new Error('這台電腦沒有存到。請確認硬碟還有空間，再試一次。');
  };
  const saveOrders = (of: OrderOf, ids: string[], was: string[]) => changeOrders((o) => noteOrder(o, of, ids, was));
  /** 線上排好了：離線時記著、還沒送出的那一份不能再蓋過去 */
  const orderSaved = (of: OrderOf) => { if (data.local?.orders) void changeOrders((o) => dropOrder(o, of)).catch((e: Error) => setError(e.message)); };
  const owedOrders = data.local?.orders;
  const clash = clashes(owedOrders);
  const owedKey = allOrders(owedOrders).length > clash.length ? JSON.stringify(owedOrders) : '';
  const canSend = owedKey !== '' && status === 'online' && !offline && mine && !unsynced;
  const [ordersTry, setOrdersTry] = useState(0);
  /** 正在送：主控狀態閃一下、又改了別的，都等這一次送完再送 */
  const sendingOrders = useRef(false);
  const ordersTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(ordersTimer.current), []);
  useEffect(() => {
    if (!canSend || !owedOrders || sendingOrders.current) return;
    sendingOrders.current = true;
    void sendOrders(eventId, owedOrders).then(async (left) => {
      const kept = await data.patch((prev) => ({ orders: ordersLeft(prev.orders, owedOrders, left) }));
      if (!kept) setError('離線時換的順序還沒處理完：這台電腦存不下紀錄。請確認硬碟還有空間，等一下會自動再試。');
      sendingOrders.current = false;
      setListChanges((n) => n + 1);
      setOrdersRound((n) => n + 1);
      void data.refresh();
      // 還有沒送成的（連不上、題庫正在用）：等一下再送
      // 送的期間又改了別的：馬上再看一次
      clearTimeout(ordersTimer.current);
      ordersTimer.current = setTimeout(() => setOrdersTry((n) => n + 1), !kept || allOrders(left).length > clashes(left).length ? ORDERS_RETRY_MS : 0);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只看有沒有要送的、能不能送
  }, [canSend, owedKey, ordersTry, eventId]);
  const shownTeam = offlineHere ? stageLocal.team : team;
  const shownParty = offlineHere ? songHere : party;
  // 回到線上：離線時的抽獎畫面（這台算的）收起來，之後聽房間的
  const wasOfflineHere = useRef(false);
  useEffect(() => {
    if (!offlineHere) setTab((t) => (t === 'claim' ? 'draw' : t));
    if (wasOfflineHere.current && !offlineHere) { resetDraw.current(null); setStageLocal({ draw: null, team: null, board: null }); setSongHere(null); clearLocalSong(eventId); }
    wasOfflineHere.current = offlineHere;
  }, [offlineHere]);
  // 切到離線時線上正在進行的問答：離線時不能繼續，提醒操作者
  const pausedGame = team && team.phase !== 'ended' ? team.name : quiz && quiz.phase !== 'ended' ? quiz.name : null;

  // 這台自己也載一次（和舞台同一套規則）：載不到就講明，不要看起來像已經投出去了
  const imageLoad = useImageLoad(scene === 'image' && image ? stageImageUrl(eventId, image) : null);

  function pickScene(s: Scene, i: string | null = null) {
    // 這一次按的才算數：離線時換的、還在等著送的那個取消
    setResend(null);
    if (status === 'online') {
      client.current?.send({ t: 'scene', s, ...(i ? { i } : {}) });
      if (unsent.current) { unsent.current = { scene: s, image: i }; void data.patch({ scene: s, image: i, sceneDirty: true }); }
    }
    // 離線中又連不上：場景記在這台，舞台視窗跟著這台；連上後要把這台的送給房間（sceneDirty）
    else if (offline && mine) { setScene(s); setImage(i); setAired(null); unsent.current = { scene: s, image: i }; void data.patch({ scene: s, image: i, sceneDirty: true }); }
  }

  // 一直記著最後一個不是救場的畫面（重新整理也記得）：別台按的救場，這台收起時也回得去
  useEffect(() => remember.current(), [scene, image]);
  /**
   * 救場（AC-RES-01、04）。先換這台與同一台電腦的舞台，再送給房間：網路其實斷了、控台還沒發現時，按下去也有用。
   * 房間回了才算送到（見 onMessage）；沒送到的，連上後再送一次。
   */
  const putRescue = useRef((_on: boolean) => {});
  putRescue.current = (on) => {
    if (on === (scene === 'hold')) return;
    const to = on ? { scene: 'hold' as const, image: null } : beforeHold.current ?? { scene: 'standby' as const, image: null };
    setResend(null);
    setScene(to.scene); setImage(to.image);
    unsent.current = { ...to, rescue: true, ...(view ? { epoch: view.epoch } : {}) };
    if (offline) void data.patch({ scene: to.scene, image: to.image, sceneDirty: true });
    if (status === 'online') client.current?.send({ t: 'scene', s: to.scene, ...(to.image ? { i: to.image } : {}) });
  };

  // 離線時在這台準備、開始、揭曉一輪：大螢幕跟著換到抽獎（和線上由房間換的規則一樣，不用另外按一次）
  const toScene = useRef((s: Scene): void => { void s; });
  toScene.current = (s) => { if (scene !== s) pickScene(s); };
  /**
   * 離線問答換到大螢幕（和線上的房間同一套規則）。救場（含還沒送到房間的）要操作的人自己收起，不能被改寫成問答；
   * 轉動中的抽獎也不蓋掉；往下走（next）時全黑不掀開，開始一場會。
   */
  const quizScene = useRef((next: boolean): void => { void next; });
  quizScene.current = (next) => {
    if (unsent.current?.rescue && unsent.current.scene === 'hold') return;
    if (quizTakesStage(scene, drawNow.current?.phase === 'spinning', !next)) toScene.current('quiz');
  };
  const offlineDraw = useRef((view: DrawView | null, base?: number) => {
    const was = drawNow.current;
    applyDraw.current(view, base);
    const now = drawNow.current;
    if (now && now !== was && (now.phase !== 'revealed' || was?.phase === 'spinning')) toScene.current('draw');
  });

  // 彩排用的分身活動：控台也標示，免得和正式的搞混
  // 先看伺服器回的主控狀態（已經驗過身分），再看主視覺與這台存的資料：主視覺沒讀到時標示也不會不見
  const eventLook = useEventLook(eventId);
  const reloadLook = useRef(eventLook.reload!);
  /** 大螢幕現在用的外觀：改了之後、還沒按「更新大螢幕」之前是舊的（AC-ONE-09）。預覽用的是最新的 */
  const airLook = useHeldLook(eventLook, scene === 'hold' ? null : `${scene ?? 'standby'}:${image ?? ''}`);
  // 大螢幕的聲音與立體場景：連著房間時照舞台回報的；沒有網路時管同一台電腦的舞台
  const gearLocal = status !== 'online';
  const [gearHere, setGearHere] = useGearHere(gearLocal);
  const gearNow = gearLocal ? { on: gearHere.on, vol: gearHere.vol, ...(eventLook.look.scene ? { solid: gearHere.solid } : {}) } : gearOf(stages);
  /** 聲音是從這裡關掉的 */
  const hushed = useRef(false);
  function putGear(v: StageGear) {
    if (!gearLocal) {
      // 好幾台舞台時，在那台電腦上自己關掉聲音的不要一起打開（會有回音）；全部都關著、又不是這裡關的，才全部打開
      const told = (stages ?? []).filter((s) => s?.vol !== undefined);
      const loud = told.some((s) => s?.snd !== 'off');
      const keep = 'on' in v && v.on && told.length > 1 && (loud || hushed.current);
      if ('on' in v) hushed.current = !v.on && (loud || hushed.current);
      client.current?.send({ t: 'gear', v: keep ? { ...v, keep: true } : v });
      return;
    }
    setGearHere(v);
    channel.current?.postMessage({ t: 'gear', v } satisfies LocalMessage);
  }
  const lookRehearsal = eventLook.look.rehearsal;
  // 整頁跟著活動的主題與主辦主色（T02d）；還沒向伺服器確認主題前先用系統字型，不為了過時的主題抓字型檔
  useEffect(() => {
    applyTheme(document.documentElement, eventLook.look.theme, eventLook.look.primary, 'tool');
    if (!eventLook.settled) document.documentElement.dataset.fonts = 'system';
  }, [eventLook.look.theme, eventLook.look.primary, eventLook.settled]);
  const rehearsal = control?.rehearsal === true || lookRehearsal || data.local?.pack.look.rehearsal === true;
  /** 活動在哪個階段；還不知道是 null。這台上次存的可能是開始前的：問得到伺服器的時候等它說，連不上才用存的 */
  const phase = view && (rehearsal || control !== null || (eventLook.loaded && (status === 'reconnecting' || status === 'closed'))) ? phaseOf(view.status, rehearsal) : rehearsal ? 'rehearsal' as const : null;
  /** 正式進行中才說「播出中」（AC-ONE-02） */
  const [deskOpen, setDeskOpen] = useState(false);
  const [editOn, setEditOn] = useState(false);
  /** 設定階段：中間改內容，預覽與大螢幕收起來（要試投影時再打開）。離線進行時改不了內容，直接給控場 */
  const setupView = phase === 'setup' && !fatal && !refusedNow && !deskOpen && !offline;
  /** 結束了：中間換成清冊、成果、對帳（AC-ONE-15）。可以再打開大螢幕換散場的畫面（主控那台壞了，別台在那裡接手）；這台還有紀錄沒傳完時先留在控場 */
  const endView = phase === 'ended' && !fatal && !refusedNow && !offline && !unsynced && !deskOpen;
  useEffect(() => { setDeskOpen(false); }, [phase]);
  // 手機：打開大螢幕就是要看它
  useEffect(() => { if (deskOpen) setPane('air'); }, [deskOpen]);
  /** 正式進行中按了「修改內容」。沒有連線時自動回到控場，連上再回來；填到一半的留著 */
  const liveEdit = phase === 'live' && editOn && status === 'online' && !offline && !fatal && !refusedNow;
  /** 中間現在改的是哪一塊；null 是控場。彩排改的是副本，先不開放 */
  const editPart = setupView || liveEdit ? setupPart(tab) : null;
  /** 左邊的「準備」點開了哪一塊；設定階段和正式進行中都能改（AC-ONE-06） */
  const canPrep = (phase === 'setup' || phase === 'live') && !fatal && !refusedNow;
  const prepNow = canPrep ? prepPart(tab) : null;
  const [prepFocus, setPrepFocus] = useState<PrepFocus | null>(null);
  // 固定的同一份：每次重畫都給新的話，準備區會以為要重讀
  const toldStatus = useRef(() => void loadControl.current());
  const toldLook = useRef(() => client.current?.send({ t: 'look', put: false }));
  const [facts, setFacts] = useState<ReadyFacts | null>(null);
  // 換到不能改的階段（結束、被收回權限）：回到控場，不留一塊空白
  useEffect(() => { if (prepPart(tab) && phase && !canPrep) setTab(lastCue.current); }, [tab, phase, canPrep]);
  const [focus, setFocus] = useState<SetupFocus | null>(null);
  // 網址帶著要看哪一塊（活動列表、舊的設定頁網址轉過來的，AC-ONE-19）：知道在哪個階段之後打開它。彩排、結束了就照現在的畫面
  const goTo = useRef(deskPart(location.hash));
  useEffect(() => {
    const to = goTo.current;
    if (!to || !phase) return;
    goTo.current = null;
    history.replaceState(null, '', location.pathname + location.search);
    if (!canPrep) return;
    if (to === 'flow') { showTab.current('flow'); return; }
    showTab.current(to === 'roster' || to === 'checkin' || to === 'look' ? `prep-${to}` : to);
    if (phase === 'live' && to !== 'roster' && to !== 'checkin' && to !== 'look') setEditOn(true);
  }, [phase, canPrep]);
  /** 抽了一輪、別人改了內容、重新連上：編輯區的清單要重讀，抽過的才會鎖住 */
  const editRefresh = useRef({ key: '', n: 0 });
  const editKey = `${draw && draw.phase !== 'ready' ? `${draw.id}:${draw.phase}` : ''}|${listChanges}|${status === 'online' && !offline}|${view?.status ?? ''}`;
  if (editRefresh.current.key !== editKey) editRefresh.current = { key: editKey, n: editRefresh.current.n + 1 };
  const editRow = (r: FlowRow) => {
    const part = setupPart(flowTab(r));
    // 待機、規則、得獎者、圖片、歡迎牆：畫面上的字和圖片在「外觀」
    if (!part) { setPrepFocus((f) => ({ n: (f?.n ?? 0) + 1, part: r.k === 'rules' ? 'rules' : r.k === 'winners' ? 'winner' : 'main' })); showTab.current('prep-look'); return; }
    if (!r.ref) return;
    showTab.current(part);
    setFocus((f) => ({ n: (f?.n ?? 0) + 1, part, id: r.ref! }));
  };
  const airWord = phase === 'live' || phase === 'ended' ? '播出中' : '大螢幕上';
  const ready = offlineReady(pwa.shell, data.kept, data.local);
  /** 要操作者注意的離線訊息：不管在哪個面板都看得到，細節在「設備」 */
  const offAlert = offError || offNotice;
  // 自訂圖片還沒載好時先留著上一個畫面，和舞台同一套規則
  const lastShown = useRef<Shown>({ scene: 'standby', image: null });
  const stageNowShown = sceneToShow({ scene: scene ?? 'standby', image }, scene === 'intro' ? 'ready' : imageLoad, lastShown.current, shownIntro ?? undefined);
  useEffect(() => { lastShown.current = stageNowShown; });
  // 只記真的放上去的：還在載入的圖片、重連後等著補送時房間暫時的舊畫面都不算
  const { scene: shownNow, image: shownRef } = stageNowShown;
  const settling = scene === null || resend !== null || shownNow !== scene;
  useEffect(() => {
    if (!settling && shownNow !== 'hold') setTrail((t) => (t.now && t.now.scene === shownNow && t.now.image === shownRef ? t : { now: { scene: shownNow, image: shownRef }, prev: t.now }));
  }, [settling, shownNow, shownRef]);
  // 個人問答只有房間有：離線進行但還連得上時，舞台停在目前的進度；連不上就收起來
  const stageQuiz = offlineHere && status !== 'online' ? null : quiz;
  const stageDrawNow = offlineHere ? stageLocal.draw : stageDraw;
  // 和伺服器斷線、還沒切離線：不知道舞台現在怎樣，縮圖標成斷線前的畫面，不當成現在的
  const stale = status !== 'online' && !offlineHere;
  // 縮圖照舞台自己回報的畫；離線進行、還沒回報、或幾台舞台放的不一樣時，照控台指定的畫
  const seen = status === 'online' && !offlineHere ? stages : null;
  const lookOld = status === 'online' && !offlineHere && (airLook.old || !!seen?.some((x) => x?.old));
  // 舞台都已經是新的（重新整理過）、只有這台的監看還是舊的：跟上去，不留一個按不掉的提示
  const behind = airLook.old && !!seen?.length && seen.every((x) => x && !x.old);
  useEffect(() => {
    if (!behind) return;
    const t = setTimeout(() => reloadLook.current(true), 5_000);
    return () => clearTimeout(t);
  }, [behind]);
  // 只比畫面：兩台舞台一台有聲音、一台沒有是正常的（立體場景開關看 flat）
  const sight = (s: StageShown | null) => JSON.stringify(s && { ...s, snd: undefined, bgm: undefined, vol: undefined, solid: undefined });
  const real = seen?.[0] && seen.every((s) => sight(s) === sight(seen[0]!)) ? seen[0] : null;
  const sounding = seen?.find((s) => s?.snd === 'on');
  // 認輪次：上一輪留下來的回報不會讓這一輪停掉，按一下就收起來的也算
  const stageHeld = draw?.phase === 'spinning' && !!seen?.some((s) => s?.held === draw.id);
  const mirror = real ? { scene: real.s, image: real.i ?? null } : stageNowShown;
  const nameOf = (s: Scene, i: string | null | undefined) => (s === 'quiz' && shownTeam?.kind && shownTeam.phase !== 'ended' ? '遊戲' : s === 'image' ? images.find((x) => x.ref === i)?.name ?? '圖片' : s === 'intro' ? (shownIntro?.id === i ? shownIntro : intros.find((x) => x.id === i))?.name ?? '出場' : SCENE_LABELS[s]);
  const odd = seen?.find((s) => s && (s.s !== scene || (s.i ?? null) !== image));
  const [cannot, setCannot] = useState(false);
  const flatStage = real ? real.flat === true : !solid.on;
  // 剛換畫面時舞台會慢一點點：真的不一樣一陣子才說
  const stageNote = useSteady(seen === null ? '' : seen.length === 0 ? '沒有舞台連線，這是預覽'
    : odd ? `${seen.length > 1 ? '有一台舞台' : '舞台'}現在放的是「${nameOf(odd.s, odd.i)}」` : cannot && !flatStage && eventLook.look.scene ? '這台只能預覽平面版，舞台是立體的' : '', 1500);
  const oddNote = useSteady(odd ? 'odd' : '', 1500);
  // 剛打開舞台、剛點下去的那一秒不提醒
  const trouble = useSteady(soundTrouble(seen), 1500);
  const soundWaits = !!gearNow?.wait || !!seen?.some((s) => s?.snd === 'wait');
  const anyLoud = !!sounding;
  useEffect(() => { if (anyLoud) { setMustTap(false); clearTimeout(wakeTimer.current); } }, [anyLoud]);
  const musicTrouble = trouble && !anyLoud && soundWaits && mustTap ? '舞台還沒有聲音：瀏覽器規定要在舞台那台電腦的畫面上點一下。' : trouble;
  // 正在抽獎、放影片時不重新載入舞台：會從頭來過
  const wake = draw?.phase === 'spinning' || seen?.some((s) => s?.video) ? null : () => void wakeStage();
  const stageBox = (
    /* 舞台現在的畫面：縮圖給眼睛看，下面一行字說明現在是什麼 */
    <div className="stage-mini" data-stale={stale || undefined} data-scene={scene ?? 'none'} data-testid="stage-mini" role="group" aria-label="舞台現在的畫面">
      {/* 沒有權限了：名單與得獎者都收起來 */}
      {!fatal && !denied.draw && !denied.quiz && <StageLive eventId={eventId} look={airLook.look} scene={mirror.scene} image={mirror.scene === 'image' && mirror.image ? stageImageUrl(eventId, mirror.image) : null} intro={mirror.scene === 'intro' ? (shownIntro?.id === mirror.image ? shownIntro : undefined) ?? intros.find((i) => i.id === mirror.image) ?? null : null} offline={offlineHere} online={status === 'online'}
        feed={feed} draw={stageDrawNow} quiz={stageQuiz} team={shownTeam} party={shownParty} wall={offlineHere ? null : wall} board={stageLocal.board} skew={skew} seats={listed?.seats ?? null} flat={flatStage} clip={!real?.video ? null : real.s === 'intro' ? clips.items?.find((c) => c.id === real.i && c.size === real.video)?.url ?? null : real.video === rescue.info?.size ? rescue.url : null} onGone={setCannot} getToken={getToken.current} />}
      <p className="stage-mini-note">
        {shownImage && imageLoad === 'ready' && <img className="stage-mini-image" src={shownImage.image} alt="" data-testid="stage-mini-image" />}
        {scene === 'image' && imageLoad === 'failed' && <span role="alert" data-testid="stage-mini-failed">圖片載不下來，舞台會停在待機</span>}
        {scene === 'draw' && (stageDrawNow
          ? <span data-testid="stage-mini-draw" className="stage-mini-draw"><span className="stage-mini-name">{stageDrawNow.prize.name}</span><span>{PHASE_LABELS[stageDrawNow.phase]}</span></span>
          : <span data-testid="stage-mini-draw">還沒選獎項</span>)}
        {scene === 'quiz' && <span data-testid="stage-mini-quiz">{shownTeam && shownTeam.phase !== 'ended' ? `${shownTeam.name}・${shownTeam.kind ? '' : '舞台模式・'}${shownTeam.kind && shownTeam.phase === 'question' ? '進行中' : TEAM_PHASE_LABELS[shownTeam.phase]}` : stageQuiz && stageQuiz.phase !== 'ended' ? `${stageQuiz.name}・${QUIZ_PHASE_LABELS[stageQuiz.phase]}` : '沒有進行中的問答'}</span>}
        {scene === 'party' && <span data-testid="stage-mini-party">{shownParty && shownParty.phase !== 'ended' ? `${PARTY_NAMES[shownParty.kind]}・${partyPhase(shownParty.kind, shownParty.phase)}` : '沒有進行中的遊戲'}</span>}
        {scene === 'intro' && real?.s === 'intro' && real.video && <span data-testid="stage-mini-clip">影片播放中</span>}
        {scene === 'welcome' && feed && <span>已報到 {feed.n}／{feed.total}</span>}
        {stageNote && <span className="stage-mini-odd" role="status" data-testid="stage-mini-odd">{stageNote}</span>}
        {oddNote && scene && mine && !fatal && <button type="button" className="stage-resend" onClick={() => pickScene(scene, image)} data-testid="stage-resend">重新送出畫面</button>}
      </p>
    </div>
  );
  // 播出區在操作的是哪一個：轉動中的抽獎最優先，再來是大螢幕上的那一個，再來是還沒做完的
  const quizRunning = shownTeam ? shownTeam.phase !== 'ended' : !offlineHere && !!quiz && quiz.phase !== 'ended';
  const partyRunning = !!shownParty && shownParty.phase !== 'ended';
  /** 進行到一半的互動（問答和遊戲同時只有一個） */
  /** 不用手機的團康遊戲：大螢幕是問答那一個場景，操作在「遊戲」分頁 */
  const teamGame = quizRunning && !!shownTeam?.kind;
  const sceneOf = (o: AirOwner): Scene => (o === 'party' && teamGame ? 'quiz' : o);
  const playing: AirOwner | null = quizRunning ? (teamGame ? 'party' : 'quiz') : partyRunning ? 'party' : null;
  const owner: AirOwner | null = fatal ? null : draw?.phase === 'spinning' || needs.draw === 'must' ? 'draw' : playing && scene === sceneOf(playing) ? playing : scene === 'draw' && draw ? 'draw' : playing ? playing : draw ? 'draw' : null;
  /** 斷線夠久了，主控要決定怎麼辦 */
  const cutOff = suggest && status !== 'online' && !offline && mine && !fatal && !refusedNow;
  // 離線的時候斷過線、現在又連上了：請他回到線上。抽獎轉動中、問答進行到一半先不提醒；連穩了才說，不會一閃一閃
  const [lostNet, setLostNet] = useState(false);
  useEffect(() => { if (!offlineHere) setLostNet(false); else if (status === 'reconnecting' || status === 'closed' || (suggest && status !== 'online')) setLostNet(true); }, [offlineHere, status, suggest]);
  const netBack = useSteady(offlineHere && lostNet && status === 'online' && control?.holder === 'me' && !pending && !staleLocal && !fatal
    && draw?.phase !== 'spinning' && !(stageLocal.team && stageLocal.team.phase !== 'ended') ? 'back' : '', NET_BACK_MS) !== '';
  // 正在切換離線或回到線上、權限被收回、還沒向伺服器確認主控時，都先不給按
  const canPut = mine && !offBusy && !refusedNow && (status === 'online' ? confirmed : !!offline);
  // 抽獎轉動中、問答作答中要換大螢幕：先問一次，怕手滑（救場不問）
  const [asking, setAsking] = useState<{ scene: Scene; image: string | null; go: () => void; key: string } | null>(null);
  /** 有一題還在作答（不管大螢幕現在放什麼） */
  const answering = shownTeam ? shownTeam.phase === 'question' : !offlineHere && (quiz?.phase === 'open' || quiz?.phase === 'closing');
  const partyAnswering = partyRunning && (shownParty.phase === 'open' || shownParty.phase === 'closing');
  const midway = draw?.phase === 'spinning' && scene === 'draw' ? '抽獎還在轉動'
    : scene === 'quiz' && answering ? (teamGame ? '遊戲還在進行' : '問答還在作答') : scene === 'party' && partyAnswering ? (shownParty.kind === 'song' ? '歌還在放' : '遊戲還在作答') : null;
  useEffect(() => { if (!midway) setAsking(null); }, [midway]);
  /** 已經答應要換了：接下來那個動作裡不再問第二次 */
  const agreed = useRef(false);
  const leave = (s: Scene, go: () => void, key = '', i: string | null = null) => {
    if (midway && s !== scene && !agreed.current) { setAsking({ scene: s, image: i, go, key }); return; }
    setAsking(null);
    go();
  };
  const forget = useRef((key: string) => setAsking((v) => (v?.key === key ? null : v)));
  const pickNow = useRef(pickScene);
  pickNow.current = pickScene;
  const askScene = (s: Scene, i: string | null = null) => leave(s, () => pickNow.current(s, i), '', i);
  const agree = () => { const to = asking; setAsking(null); agreed.current = true; try { to?.go(); } finally { agreed.current = false; } };
  // 手機上從下面的面板按的：問的那一塊在上面，要捲過去才看得到
  const askBox = useRef<HTMLDivElement>(null);
  const askNo = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (asking) { askNo.current?.focus({ preventScroll: true }); askBox.current?.scrollIntoView({ block: 'nearest' }); } }, [asking]);
  const waiting = !fatal && control?.holder === 'none' && status === 'online' && !offline && !setupView && !endView;
  // 節目流程（AC-CON-19）：大螢幕放到哪一項，預覽就準備下一項
  const quizName = shownTeam?.kind ? undefined : shownTeam?.name ?? quiz?.name;
  const flowShown: FlowShown | null = scene === 'draw' ? (draw ? { k: 'prize', ref: draw.prize.id } : null) : scene === 'quiz' ? (quizName ? { k: 'quiz', name: quizName } : null)
    : scene === 'intro' ? (shownIntro ? { k: 'intro', ref: shownIntro.id } : null) : scene === 'image' ? (shownImage ? { k: 'image', ref: shownImage.id } : null)
      : scene === 'welcome' || scene === 'standby' || scene === 'rules' || scene === 'winners' ? { k: scene } : null;
  const flow = useFlow({ eventId, online: status === 'online' && !fatal, sure: status === 'online' ? heard : offlineHere, active: mine && !fatal && !refusedNow, nudge: `${listChanges}:${ordersRound}:${draw?.prize.id ?? ''}`,
    pack: data.local?.pack ?? null, shown: flowShown, saved: () => void data.refresh() });
  const flowKey = flow.cue ? `${flow.cue.id}|${flow.again}` : null;
  const wants = useRef<{ key: string | null; n: number }>({ key: null, n: 0 });
  // 斷線的那一下沒有下一項：連回來還是同一項時不算換，不搶走預覽
  if (flowKey !== null && wants.current.key !== flowKey) wants.current = { key: flowKey, n: wants.current.n + 1 };
  const want: CueWant | null = flow.cue ? flowWant(flow.cue, wants.current.n) : null;
  // 別台是主控時只是看看：接手之後照常跟著流程
  if (control && !mine) kept.current = null;
  // 下一項換了：預覽與設定跟著換過去；正在看音樂、設備或流程分頁時只換預覽，不搶走
  useLayoutEffect(() => {
    if (!flow.cue) return;
    cued.current = true;
    // 人先選了環節、流程才讀到：對上大螢幕時會連換幾次，都不搶走。大螢幕換了、主控動了流程才跟著換
    if (kept.current !== null) {
      const was = kept.current, now = [String(flow.acts), scene ?? '', image ?? '', draw?.prize.id ?? '', quizName ?? ''];
      // 獎項、題庫比場景晚一點才知道：從空的變成有，不算換
      const same = was === 'wait' || was.every((x, i) => x === '' || x === now[i]);
      kept.current = same ? now : null;
      if (same) return;
    }
    const to = flowTab(flow.cue);
    opened.current = true;
    setFlowCue(to === 'flow');
    // 手機在「流程」點了待機、圖片⋯這種沒有分頁的：預覽與投放在「操作」那一塊
    if (to === 'flow' && phone() && !setupView) setTab((t) => (t === 'flow' ? lastCue.current : t));
    // 抽獎、問答還在大螢幕上時，設定留在那一項：剛揭曉就要作廢、重抽，或看各選項人數
    const stay = owner !== null && scene === sceneOf(owner) ? owner : null;
    const own = to !== 'flow' && isCueTab(to) ? to : null;
    if (own) lastCue.current = own;
    // 問答頒獎在「問答」分頁操作，大螢幕放出得獎者時不換分頁：後面可能還要頒
    const show = stay === 'draw' && draw?.prize.kind === 'contest' ? tab : stay ?? own;
    looking.current = own !== null && show !== own;
    if (show) setTab((t) => (isCueTab(t) ? show : t));
  }, [wants.current.n]);
  onlyRoster.current = scene === 'welcome' && want !== null;
  /** 設備面板看得到：手機停在「大螢幕」那一塊時是藏著的 */
  const gearSeen = tab === 'gear' && !(pane === 'air' && phone());
  const cueTab: CueTab = flowCue ? 'flow' : lastCue.current;
  // 視窗拉寬後流程一直在旁邊，沒有「流程」分頁了
  const wide = useWide();
  useEffect(() => { if (wide && tab === 'flow') setTab(lastCue.current); }, [wide, tab]);
  const desk: DeskState = {
    airWord,
    want,
    cue: cueBox, air: airBox, root: workBox, cueTab, owner, scene, canPut, spinning: draw?.phase === 'spinning', put: (s, i = null) => askScene(s, i), leave, forget: forget.current, open: showTab.current,
    hold: mine && !offline && !fatal && !refusedNow && status !== 'online' ? (status === 'connecting' && !heard ? '連線中，連上就能播出。' : '網路斷了，正在重新連線。連上就能播出。') : null, need: onNeed.current, lost: onLost.current,
    acting: owner === 'quiz' || owner === 'party' || (owner === 'draw' && (draw?.phase !== 'revealed' || needs.draw !== null)),
    render: (v) => (fatal || denied.draw || denied.quiz || !v ? <div className="cue-blank" /> : <StageLive cue eventId={eventId} look={eventLook} scene={v.scene} image={v.image ? images.find((x) => x.ref === v.image)?.image ?? null : null} intro={v.intro ?? null} offline={offlineHere} online={status === 'online'}
      feed={feed} draw={v.draw ?? null} quiz={v.quiz ?? null} team={v.team ?? null} party={v.party ?? null} wall={v.wall ?? null} board={stageLocal.board} skew={skew} seats={listed?.seats ?? null} flat clip={null} onGone={noop} getToken={getToken.current} />),
  };
  /** 控場的面板看哪一塊：正在改內容時都藏起來（不拿掉，倒數與填到一半的都留著） */
  const ctl = editPart ? null : tab;
  const partyOn = offlineHere ? !!data.local?.pack.party && !!data.local.pack.banks?.length : !!listed?.party;
  // 後台關掉了：原本停在這個分頁的換到流程
  useEffect(() => { if (partyOn || setupView || (!listed && !offlineHere)) return; if (lastCue.current === 'party') lastCue.current = 'draw'; if (tab === 'party') setTab('draw'); }, [partyOn, setupView, !listed, offlineHere, tab]);
  const back = trail.prev;
  const airNode = (
    <section className="air" aria-label="大螢幕播出區" data-testid="air" data-live={!stale && !!scene || undefined}>
      <p className="desk-head"><span className="desk-tag" data-k="air">{stale ? '斷線前' : airWord}</span><strong data-testid="console-scene">{scene ? nameOf(scene, image) : '—'}</strong></p>
      {stageBox}
      {!fatal && <StageAlert active={!refusedNow && control?.holder === 'me' && status === 'online' && !offline} count={seen ? seen.length : null} sound={musicTrouble} again={woke} canWake={!!seen?.length && !anyLoud && !(soundWaits && mustTap)} wake={soundWaits ? wake : () => gearNow && putGear({ on: true, vol: gearNow.vol || 40 })} open={() => void openStage()} />}
      {(introOld || lookOld) && !(asking && midway) && (
        <div className="warn row con-alert" role="status" data-testid="air-old"><span>{lookOld ? '外觀改過了' : '內容改過了'}，大螢幕還是原本的。{lookOld && midway ? '收完這一輪就能更新。' : ''}</span><button type="button" disabled={!canPut || (lookOld && !!midway)} onClick={() => { if (lookOld) client.current?.send({ t: 'look', put: true }); if (introOld) askScene('intro', image); }} data-testid="air-update">更新大螢幕</button></div>
      )}
      {asking && midway && (
        <div className="warn stack air-ask" role="alertdialog" aria-label="確認換畫面" data-testid="air-ask" ref={askBox}>
          <span>{midway}，要把大螢幕換成「{nameOf(asking.scene, asking.image)}」嗎？</span>
          <div className="row">
            <button type="button" className="primary" disabled={!canPut} onClick={agree} data-testid="air-ask-go">繼續換</button>
            <button type="button" ref={askNo} onClick={() => setAsking(null)} data-testid="air-ask-no">先不要</button>
          </div>
        </div>
      )}
      <div className="air-act">
        {owner && scene !== sceneOf(owner) && scene !== 'hold' && (
          <div className="air-back row" data-testid="air-back-note"><span>大螢幕現在放的是「{scene ? nameOf(scene, image) : '—'}」</span><button data-testid="air-back" disabled={!canPut} onClick={() => askScene(sceneOf(owner))}>換回{SCENE_LABELS[owner]}</button></div>
        )}
        {owner === 'draw' && playing && draw?.phase !== 'spinning' && needs.draw !== 'must' && (
          <div className="air-back row" data-testid="air-quiz-note"><span>{SCENE_LABELS[playing]}還在進行</span><button data-testid="air-quiz-back" disabled={!canPut} onClick={() => askScene(sceneOf(playing))}>{playing === 'party' ? '換回遊戲' : '換回問答'}</button></div>
        )}
        <div className="air-slot" ref={setAirBox} />
        {!owner && <p className="muted air-idle">先在「預覽」準備好，再按預覽旁邊的大按鈕播出。</p>}
      </div>
      <nav className="con-scenes" aria-label="臨時換畫面">
        <span className="muted">臨時換畫面，按了馬上播出</span>
        <div className="air-quick">
          {QUICK_SCENES.map((s) => <button key={s} aria-pressed={scene === s} disabled={!canPut} onClick={() => askScene(s)}>{SCENE_LABELS[s]}</button>)}
          {images.length > 0 && <button data-testid="scene-images-open" aria-expanded={showImages} aria-pressed={scene === 'image'} disabled={!canPut} onClick={() => setShowImages((v) => !v)}>圖片</button>}
          <button data-testid="scene-back" disabled={!canPut || !back || scene === 'hold'} onClick={() => back && askScene(back.scene, back.image)}>回上一個</button>
        </div>
        {/* 主辦上傳的全螢幕圖片，一張一個按鈕 */}
        {images.length > 0 && (
          <div className="scenes scene-images" hidden={!showImages}>
            {images.map((i) => (
              <button key={i.id} className="scene-image" data-testid="scene-image" aria-label={`圖片：${i.name}`} aria-pressed={scene === 'image' && image === i.ref}
                disabled={!canPut} onClick={() => askScene('image', i.ref)}>
                <img src={i.image} alt="" /><span>{i.name}</span>
              </button>
            ))}
          </div>
        )}
        {/* 出狀況時先按這個：斷線、還沒切離線時也按得動，同一台電腦的舞台會跟著換 */}
        <button className="scene-rescue" data-testid="scene-rescue" data-on={scene === 'hold' || undefined} data-urgent={cutOff || undefined} disabled={!mine || refusedNow} onClick={() => putRescue.current(scene !== 'hold')}>{scene === 'hold' ? '收起救場' : '救場'}</button>
      </nav>
    </section>
  );
  const cueNode = (
    <section className="cue" aria-label="預覽" data-testid="cue">
      <p className="desk-head"><span className="desk-tag" data-k="cue">預覽</span><span className="muted">觀眾看不到</span></p>
      <div className="cue-slot" ref={setCueBox} />
    </section>
  );
  // 操作區永遠是同一棵：切換離線時只換裡面的抽獎與問答，報到看板、設備與縮圖不會重來
  const editBar = phase === 'setup' && !fatal && !refusedNow ? (
    <div className="edit-bar">
      <span className="muted">{setupView ? '點流程裡的一項，直接在這裡改' : '試投大螢幕'}</span>
      <button type="button" aria-pressed={deskOpen} onClick={() => setDeskOpen((v) => !v)} data-testid="desk-toggle">{deskOpen ? '收起大螢幕' : '打開大螢幕'}</button>
    </div>
  ) : phase === 'ended' && !fatal && !refusedNow && !offline && !unsynced ? (
    <div className="edit-bar">
      <span className="muted">換散場的畫面</span>
      <button type="button" aria-pressed onClick={() => setDeskOpen(false)} data-testid="desk-toggle">回到清冊</button>
    </div>
  ) : prepNow ? (
    <div className="edit-bar">
      <span className="muted">改好存檔，大螢幕不會自己換</span>
      <button type="button" onClick={() => showTab.current(lastCue.current)} data-testid="prep-back">回到控場</button>
    </div>
  ) : phase === 'live' && !fatal && !refusedNow && (setupPart(tab) || (liveEdit && tab === 'flow')) ? (
    <div className="edit-bar">
      <span className="muted">{status !== 'online' || offline ? '連上網路才能修改' : liveEdit ? '改好存檔，大螢幕不會自己換' : ''}</span>
      <button type="button" aria-pressed={liveEdit} disabled={status !== 'online' || !!offline} onClick={() => setEditOn(!liveEdit)} data-testid="edit-toggle">{liveEdit ? '回到控場' : '修改內容'}</button>
    </div>
  ) : null;
  const prepNotes = phase === 'setup' && facts ? { roster: facts.roster ? `${facts.roster} 人` : '還沒有名單', ...(facts.roster ? { seats: facts.unseated ? `${facts.unseated} 人沒座位` : '都有座位' } : {}), checkin: facts.stations ? `報到站 ${facts.stations} 個` : facts.selfCheckin !== 'off' ? '手機報到' : '還沒設定' } : {};
  const frame = (panels: ReactNode) => (
    <WorkFrame pane={pane} onPane={(p) => (p === 'work' ? backToWork() : setPane(p))} wide={wide} tab={tab} claims={offlineHere} party={partyOn || setupView} onTab={(t) => showTab.current(t)} air={airNode} cue={cueNode} root={workBox}
      flow={!fatal && <FlowPanel head={canPrep && <PrepBlock tab={tab} live={phase === 'live'} notes={prepNotes} onPick={(p) => showTab.current(`prep-${p}`)} />} flow={flow} images={images} disabled={!canPut} mine={(mine && !refusedNow) || setupView} onEdit={setupView || liveEdit ? editRow : undefined} prep={setupView} />}
      edit={setupView ? 'setup' : undefined} bar={editBar}>
      {!fatal && <SetupArea locked={control?.can?.edit === false} part={editPart} prep={prepNow} prepFocus={prepFocus} refused={refusedNow} onStatus={toldStatus.current} onLook={toldLook.current} eventId={eventId} eventName={eventLook.name ?? ''} look={eventLook.look} focus={focus} refresh={editRefresh.current.n} closed={false} online={status === 'online' && !offline}
        saved={() => { setOrdersRound((n) => n + 1); setListChanges((n) => n + 1); void data.refresh(); }} />}
      {panels}
      {/* 被切斷（沒有權限、活動不存在）之後不再讀名單 */}
      <WorkPanel show={tab === 'checkin'} label="報到" testid="board">{!fatal && <><CueSlot id="welcome" tab="checkin" testid="board-cue" button="welcome-put" name={SCENE_LABELS.welcome} note={feed && `已報到 ${feed.n}／${feed.total}`} view={{ scene: 'welcome' }} why={scene === 'welcome' ? '已經在大螢幕上' : null} disabled={!canPut} onPut={() => pickScene('welcome')} />{phase === 'rehearsal' && eventId !== (control?.of ?? eventId) && <p style={{ margin: 0 }}><a className="btn" href={adminUrl(eventId, 'live')} target="_blank" rel="noopener" data-testid="rehearsal-stations">彩排用的報到站連結</a></p>}<Board eventId={eventId} feed={feed} /></>}</WorkPanel>
      <IntroPanel show={ctl === 'intro'} list={fatal ? [] : intros} on={shownIntro?.id ?? null} seen={introSeen} disabled={!canPut} pick={(id) => askScene('intro', id)}
        clips={clips} eventId={eventId} online={status === 'online'} changed={() => setListChanges((n) => n + 1)}
        saveOrder={offlineHere ? (ids, was) => saveOrders('intros', ids, was) : status === 'online' ? async (ids) => { await hostPost(`/events/${eventId}/intros/order`, { ids }, 'PUT'); orderSaved('intros'); setListChanges((n) => n + 1); } : null} />
      <MusicPanel filming={!!sounding && !sounding.bgm && sounding.s === 'intro' && sounding.video !== undefined} songs={status === 'online' ? stageSongs : songs.items?.map((s) => ({ id: s.id, name: ownName(s.name) })) ?? null} shelf={songs} show={ctl === 'music'} settings={musicSettings} state={music} at={{ scene: scene ?? 'standby', intro: shownIntro }} playing={sounding ? sounding.bgm ?? null : undefined} trouble={status === 'online' && !roomPlays ? '系統更新中，音樂等一下就能用。' : musicTrouble}
        disabled={!mine || (status === 'online' ? !roomPlays : !offline)} put={putMusic} sfx={putSfx} />
      <WorkPanel show={tab === 'gear'} label="設備" testid="gear-panel">
        <div ref={setGearSlot} />
        <div className="side stack">
          {!fatal && <OfflineCard data={data} pwa={pwa} mine={mine} online={status === 'online'} offline={offline} busy={offBusy} error={offError} notice={offNotice}
            onOffline={(source) => void goOffline(source)} onOnline={() => void goOnline()} />}
          <div className="stack">
            <h2 style={{ margin: 0 }}>大螢幕</h2>
            <p className="muted" style={{ margin: 0 }}>按「開啟舞台視窗」，把新分頁拖出來變成視窗，拖到投影機或 LED 的螢幕，按 F11 全螢幕（Mac 按 Control＋Command＋F）。</p>
            {!fatal && gearNow?.solid !== undefined && (
              <label className="row" style={{ gap: 10 }}>
                <input type="checkbox" checked={gearNow.solid} disabled={!mine} data-testid="gear-solid" onChange={(e) => putGear({ solid: e.target.checked })} />
                <span>立體場景<span className="muted">（大螢幕會卡時關掉）</span></span>
              </label>
            )}
            {!fatal && <StagePairs eventId={eventId} online={status === 'online'} mine={mine} getToken={getToken.current} />}
          </div>
          {!fatal && <RescueCard rescue={rescue} where="console" />}
        </div>
      </WorkPanel>
    </WorkFrame>
  );
  if (seen?.length && !metStage) setMetStage(true);
  const lamp = lampOf({ fatal, status, offline: !!offline, holder: view?.holder ?? null, stages: seen ? seen.length : null, met: metStage, sound: musicTrouble && seen?.length ? musicTrouble : null, ready: ready || endView,
    denied: refusedNow, confirmed, unsynced, screen: lost ? '大螢幕沒收到' : scene === 'image' && imageLoad === 'failed' ? '圖片載不下來' : oddNote ? '大螢幕畫面不一樣' : null });
  return (
    <ConsoleTheme.Provider value={eventLook.look.theme}>
    <main className="con" data-phase={phase ?? undefined} data-wait={(waiting && tab !== 'gear' && !(phase === 'setup' && deskOpen)) || undefined}>
      {!fatal && <PhaseBar readOnly={control?.status === 'readonly'} onChanged={async () => { await loadControl.current(); void data.refresh(); }} gear={gearSlot} watchOnly={control?.can?.live === false} onFacts={setFacts} editHere={phase === 'setup' && !offline && !fatal && !refusedNow ? (k) => { setDeskOpen(false); showTab.current(k === 'program' ? 'draw' : k === 'checkin' ? 'prep-checkin' : 'prep-roster'); } : undefined} phase={phase} here={eventId} real={control?.of ?? eventId} online={status === 'online'} offline={!!offline} canStart={control !== null && control.holder !== 'other' && (!rehearsal || !!control.of)} screens={stages?.length ?? null}
        openStage={() => void openStage()} ownStages={stageWindows.count} prepareLeave={prepareStage} onStarted={async () => { if (control?.holder === 'none') await takeControl(null); await loadControl.current(); void data.refresh(); }}
        busy={draw?.phase === 'spinning' ? '抽獎還在轉動，離開之後要重新打開控台才能揭曉。' : answering ? '問答還在作答，離開之後要重新打開控台才能公布答案。' : partyAnswering ? '遊戲還在進行，離開之後要重新打開控台才能繼續。' : null} />}
      <header className="con-top" data-testid="console-top">
        <h1>控台{eventLook.name && <span className="con-event" title={eventLook.name}>{eventLook.name}</span>}</h1>
        <details className="con-lamp" data-testid="console-lamp" data-k={lamp.k}>
          <summary><span className="lamp-dot" aria-hidden="true" />{lamp.text}</summary>
          <div className="con-lights">
          {offline && <span className="tag offline-tag" data-testid="console-offline">離線</span>}
          {view && <span className="status" data-holder={view.holder} data-confirmed={confirmed} data-testid="control-state">{view.holder === 'me' ? (confirmed ? '這台是主控' : '這台是主控（上次連線時；現在無法確認）') : view.holder === 'other' ? '只能看' : '還沒有主控'}</span>}
          <span className="status" data-s={status} data-testid="console-status">{STATUS_LABELS[status]}</span>
          {askPhones && phones && <span className="status" data-testid="console-phones">{phones.partial ? '至少 ' : ''}{phones.attendees} 支手機連線中</span>}
          {!fatal && mine && !offline && <span className="status" data-s={ready ? 'online' : 'connecting'} data-testid="console-ready">{ready ? '斷網備援好了' : '斷網備援準備中'}</span>}
          </div>
        </details>
        <span className="con-gap" />
        {/* 結束後不用控場的東西：只留換散場畫面的入口 */}
        {endView ? control?.status !== 'readonly' && <button type="button" onClick={() => setDeskOpen(true)} data-testid="desk-toggle">打開大螢幕</button> : <>
        {!fatal && !waiting && <StageVolume now={gearNow} here={gearLocal} disabled={!mine} why={!mine ? '只有主控可以調' : stages?.length ? '舞台那台電腦的版本太舊，請重新整理舞台視窗' : '大螢幕還沒連上'} put={putGear} wake={wake} />}
        {/* 音樂、設備不是節目的一段：設備放在最上面 */}
        <button data-testid="work-gear" aria-pressed={gearSeen} onClick={() => showTab.current(gearSeen ? lastCue.current : 'gear')}>設備</button>
        <button className="con-open" onClick={() => void openStage()}>開啟舞台視窗</button>
        </>}
      </header>
      {error && <p className="error" role="alert">{error}</p>}
      {outdated && <MustUpdate />}
      {fatal && !outdated && <p style={{ margin: 0 }}><a className="btn" href="/app/" data-testid="console-home">回後台</a></p>}
      {!fatal && (control?.status === 'ended' || control?.status === 'readonly') && !offline && !unsynced && !endView && (
        <div className="notice row con-alert" role="status" data-testid="console-ended"><span>活動已經結束，不能再抽獎與出題。大螢幕還可以換畫面。</span></div>
      )}
      {!fatal && control && control.holder !== 'me' && !setupView && !endView && (
        <section className="card stack control-bar" data-testid="control-bar">
          {control.can?.live === false ? (
            <p style={{ margin: 0 }} data-testid="control-denied">你可以看，不能控制現場。要操作，請擁有者到後台「成員」頁打開「控制現場」。</p>
          ) : control.holder === 'none' ? (
            <>
              <p style={{ margin: 0 }}>還沒有電腦在主控。按下後由這台操作：只有主控能切換舞台、抽獎與控制問答，其他控台只能看。</p>
              <div className="row"><button className="primary" disabled={controlBusy || status !== 'online'} onClick={() => void takeControl(null)} data-testid="control-take">由這台主控</button></div>
            </>
          ) : takeover === null ? (
            <>
              <p style={{ margin: 0 }}>另一台控台正在主控，這台只能看。</p>
              <div className="row"><button disabled={controlBusy || status !== 'online'} onClick={() => setTakeover(control.epoch)} data-testid="control-takeover">改由這台主控…</button></div>
            </>
          ) : (
            <div className="warn stack" role="alertdialog" aria-label="確認接手主控">
              <span>確定改由這台主控？原本那台會變成只能看，它還沒送出的抽獎與問答操作會被擋下。</span>
              <div className="row">
                <button className="primary" disabled={controlBusy} onClick={() => void takeControl(takeover)} data-testid="control-takeover-confirm">確定，由這台主控</button>
                <button disabled={controlBusy} onClick={() => setTakeover(null)}>先不要</button>
              </div>
            </div>
          )}
          {controlError && <p className="error" role="alert" style={{ margin: 0 }}>{controlError}</p>}
        </section>
      )}
      {cutOff && <NetAsk here={data.local?.pack.here.length ?? 0} total={data.local?.pack.roster.length ?? 0} saved={!!data.local} whole={!!data.local?.media && tunesReady(data.local)}
        quiz={quiz && quiz.phase !== 'ended' ? quiz.name : null} busy={offBusy} held={scene === 'hold'} go={(source) => void goOffline(source)} rescue={() => putRescue.current(true)} />}
      {!fatal && offAlert && !gearSeen && (
        <div className="warn row con-alert" role="alert" data-testid="console-off-alert"><span>{offAlert}</span><button onClick={() => showTab.current('gear')}>看離線備援</button>
          {!offError && offNotice && <button onClick={() => setOffNotice('')}>知道了</button>}</div>
      )}
      {!fatal && offline && (
        <div className={`warn row con-alert${offlineHere && (netBack || backupDue) ? ' con-stick' : ''}`} role="status" data-testid="offline-hold" data-back={netBack || undefined}>
          <span>{netBack ? <><strong>網路回來了。</strong>回到線上後，離線的紀錄會自動補傳，中獎的人手機會收到通知。</> : offlineHere && backupDue ? '離線進行中，這一輪還沒備份。' : offlineHere
            ? '離線進行中：線上的抽獎與問答先停用。這裡的抽獎、舞台模式問答與領獎核銷在這台電腦上進行，結果標示「離線產生」，回到線上後補傳。'
            : '離線進行中：線上的抽獎與問答先停用。回到線上後再操作。'}</span>
          {netBack ? <button type="button" className="primary" disabled={offBusy} onClick={() => void goOnline()} data-testid="net-back">回到線上並補傳</button> : offlineHere && backupDue
            ? <button data-testid="offline-backup-go" onClick={() => { flushSync(backToWork); const b = document.querySelector<HTMLElement>('[data-testid="offline-backup-save"]'); b?.scrollIntoView({ block: 'center' }); b?.focus(); }}>匯出備份</button>
            : !gearSeen && <button onClick={() => showTab.current('gear')}>看離線備援</button>}
        </div>
      )}
      {/* 回到線上後補傳這台的離線紀錄（不是主控了也要傳：伺服器會列進對帳） */}
      {!fatal && (!offline || control?.holder === 'other') && <ControlSync eventId={eventId} online={status === 'online'} local={data.local} getToken={getToken.current} onState={setUnsynced}
        refreshPack={() => data.refresh()} onDone={() => setSyncedRound((n) => n + 1)} />}
      {!fatal && !offline && mine && clash.map((of) => {
        const name = of === 'intros' ? '出場' : of === 'prizes' ? '獎項' : `題庫「${String((data.local?.pack.quizzes.find((z) => z.id === of.quiz) as { name?: string } | undefined)?.name ?? '')}」`;
        return (
          <div key={name + JSON.stringify(of)} className="warn row con-alert" role="status" data-testid="order-clash">
            <span>離線的時候，{name}的順序這台換過，後台也換過。要用哪一個？</span>
            <button type="button" onClick={() => void changeOrders((o) => forceOrder(o, of)).catch((e: Error) => setError(e.message))}>用這台的順序</button>
            <button type="button" onClick={() => void changeOrders((o) => dropOrder(o, of)).catch((e: Error) => setError(e.message))}>用後台的順序</button>
          </div>
        );
      })}
      {/* 離線進行的提醒放這裡（內容由離線的面板給） */}
      <div className="con-notes" ref={setNotes} />
      {endView && <><EndArea eventId={eventId} online={status === 'online'} readOnly={control?.status === 'readonly'} /><div ref={setGearSlot} /></>}
      <Desk.Provider value={desk}>
        {!endView && frame(!fatal && offlineHere && offline && data.local && view
          ? <DeskLock.Provider value={offBusy}><fieldset className="plain" disabled={offBusy}><OfflinePanels songs={songs.items?.map((x) => ({ id: x.id, name: ownName(x.name) })) ?? []} onSong={setSongHere} onSongScene={(start) => { if (!(unsent.current?.rescue && unsent.current.scene === 'hold') && quizTakesStage(scene, drawNow.current?.phase === 'spinning', start, 'party')) toScene.current('party'); }} saveOrders={saveOrders} eventId={eventId} local={data.local} source={offline.source} epoch={view.epoch} draw={draw} onDraw={offlineDraw.current} onQuiz={() => quizScene.current(false)} onQuizNext={() => quizScene.current(true)}
              resetDraw={resetDraw.current} onStage={onStage.current} pausedGame={pausedGame} tab={tab} notes={notes} held={scene === 'hold'} onBackupDue={setBackupDue} /></fieldset></DeskLock.Provider>
          : !fatal && (
            <DeskLock.Provider value={!mine || !!offline || unsynced || offBusy || refusedNow}>
            {/* 不是主控的控台只能看：整塊操作區鎖起來。主控換人（世代編號變了）時整塊重讀 */}
            <fieldset className="plain" disabled={!mine || !!offline || offBusy} data-testid="control-area" key={control?.epoch ?? -1}>
              {/* 離線紀錄補傳完成之前，線上的抽獎與問答先鎖住（伺服器還不知道離線時誰中過獎）；補傳完重讀 */}
              <fieldset className="plain" disabled={unsynced && mine} data-testid="sync-hold" key={syncedRound}>
                {!offline && <QuizConsole changed={`${ordersRound}:${control?.status}`} onBank={(quiz, sorted) => { if (sorted) orderSaved({ quiz }); void data.refresh(); }} show={ctl === 'quiz'} eventId={eventId} online={status === 'online'} view={quiz} team={team?.kind ? null : team} skew={skew} gaming={teamGame} drawing={draw?.phase === 'spinning'} getToken={getToken.current} onDenied={onQuizDenied.current} />}
                {!offline && partyOn && <PartyConsole show={ctl === 'party'} eventId={eventId} online={status === 'online'} songs={stageSongs} view={party} wall={wall} oldStage={!!seen?.some((s) => s && (s.p ?? 0) < 2)} onWall={scene === 'photos'} logo={!!eventLook.look.logo} team={team?.kind ? team : null} skew={skew} drawing={draw?.phase === 'spinning'} quizOn={quizRunning && !teamGame} getToken={getToken.current} />}
                {!offline && <DrawPanel changed={`${ordersRound}:${control?.status}`} saveOrder={async (ids) => { await hostPost(`/events/${eventId}/prizes/order`, { ids }, 'PUT'); orderSaved('prizes'); void data.refresh(); }} show={ctl === 'draw'} eventId={eventId} online={status === 'online'} draw={draw} onDraw={applyDraw.current} getToken={getToken.current}
                  epoch={control?.holder === 'me' && !unsynced ? control.epoch : null} clock={clock} held={scene === 'hold'} stageHeld={stageHeld} onDenied={onDrawDenied.current} />}
              </fieldset>
            </fieldset>
            </DeskLock.Provider>
          ))}
      </Desk.Provider>
    </main>
    </ConsoleTheme.Provider>
  );
}

interface BoardData {
  total: number; checkedIn: number; missingTotal: number;
  departments: { name: string; total: number; checkedIn: number }[];
  missing: { name: string; employeeNo: string | null; department: string; table: string | null }[];
}
const percent = (n: number, total: number) => (total > 0 ? Math.round((n / total) * 100) : 0);

const PAGE = 300;
const MAX_LIST = 3000;

/**
 * 報到看板（AC-CHK-06）：全部與各部門的報到率、還沒到的人。
 * 人數跟著即時連線的通知更新；明細（各部門、未到名單）在人數變動後重讀，最多每秒一次，另外每 30 秒保底重讀。
 */
function Board({ eventId, feed }: { eventId: string; feed: CheckinFeed | null }) {
  // 讀到的明細記著它是哪個部門、列幾位的結果：換了條件之後，舊的那份不會掛在新條件底下
  const [loaded, setLoaded] = useState<{ key: string; data: BoardData } | null>(null);
  const [department, setDepartment] = useState<string | null>(null);
  const [limit, setLimit] = useState(PAGE);
  const [error, setError] = useState('');
  const [gone, setGone] = useState(false);
  const key = JSON.stringify([department, limit]);
  const [noNetwork, setNoNetwork] = useState(false);
  const dirty = useRef(true);
  const count = `${feed?.n}/${feed?.total}`;
  useEffect(() => { dirty.current = true; }, [count]);

  useEffect(() => {
    if (gone) return;
    let stop = false;
    let busy = false;
    let last = 0;
    dirty.current = true;
    const tick = () => {
      if (busy || (!dirty.current && Date.now() - last < 30_000)) return;
      busy = true;
      dirty.current = false;
      last = Date.now();
      hostPost<BoardData>(`/events/${eventId}/checkin/board`, { ...(department === null ? {} : { department }), limit }).then(
        (v) => { if (!stop) { setLoaded({ key, data: v }); setError(''); setNoNetwork(false); } },
        (e: Error & { status?: number }) => {
          if (stop) return;
          // 沒有網路是離線進行時的正常情況：說明看板多久沒更新就好，不當成錯誤
          setNoNetwork(unreachable(e));
          setError(unreachable(e) ? '' : e.message);
          // 沒有權限了、活動不見了：名單馬上收起來，也不再問
          if (e.status === 401 || e.status === 403 || e.status === 404) { setLoaded(null); setGone(true); }
        },
      ).finally(() => { busy = false; });
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => { stop = true; clearInterval(timer); };
  }, [eventId, key, gone]);

  const data = loaded?.data ?? null;
  const fresh = loaded?.key === key;
  const n = feed?.n ?? data?.checkedIn ?? 0;
  const total = feed?.total ?? data?.total ?? 0;
  return (
    <>
      <div className="side stack">
      <p className="board-total" data-testid="board-total">
        <strong>{n}</strong> ／ {total} 位<span className="muted">（{percent(n, total)}%）</span>
      </p>
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      {noNetwork && <p className="muted" role="status" style={{ margin: 0 }} data-testid="board-offline">現在連不上網路，部門明細與未到名單會在恢復後更新。</p>}
      {data && data.departments.length > 1 && (
        <ul className="board-depts" data-testid="board-depts">
          {data.departments.map((d) => (
            <li key={d.name}>
              <span className="board-dept-name">{d.name || '（沒填部門）'}</span>
              <span className="board-bar" aria-hidden="true"><span style={{ width: `${percent(d.checkedIn, d.total)}%` }} /></span>
              <span className="board-dept-num">{d.checkedIn}／{d.total}（{percent(d.checkedIn, d.total)}%）</span>
            </li>
          ))}
        </ul>
      )}
      {data && (
        <div className="stack">
          <label>還沒到的人
            <select value={department ?? '\u0000all'} onChange={(e) => { setLimit(PAGE); setDepartment(e.target.value === '\u0000all' ? null : e.target.value); }} aria-label="未到名單的部門">
              <option value={'\u0000all'}>全部部門</option>
              {data.departments.map((d) => <option key={d.name} value={d.name}>{d.name || '（沒填部門）'}</option>)}
            </select>
          </label>
          {!fresh ? <p className="muted" role="status" style={{ margin: 0 }}>載入中…</p> : data.missingTotal === 0 ? <p className="muted" style={{ margin: 0 }}>都到了。</p> : (
            <>
              <ul className="board-missing" data-testid="board-missing" tabIndex={0} aria-label="還沒到的人">
                {data.missing.map((m, i) => (
                  <li key={i}><strong>{m.name}</strong><span className="muted">{[m.employeeNo, m.department, m.table && `桌次 ${m.table}`].filter(Boolean).join('・')}</span></li>
                ))}
              </ul>
              <p className="muted" style={{ margin: 0 }} data-testid="board-missing-total">
                共 {data.missingTotal} 位還沒到{data.missingTotal > data.missing.length ? `，這裡先列出前 ${data.missing.length} 位。` : '。'}
              </p>
              {data.missingTotal > data.missing.length && limit < MAX_LIST && (
                <div className="row"><button onClick={() => setLimit((n) => Math.min(n + PAGE, MAX_LIST))}>再列出 {PAGE} 位</button></div>
              )}
            </>
          )}
        </div>
      )}
      </div>
    </>
  );
}
