import { useEffect, useRef, useState, type ReactNode } from 'react';
import { isScene, isStageImageRef, stageImageUrl, type CheckinFeed, type DrawView, type QuizView, type Scene, type StageBoard, type TeamView } from '@fafa/protocol';
import { StageRules, StageWinners, useStageBoard } from './StageBoard';
import { connectRoom, OldVersionError, roomUrl } from '@fafa/protocol/client';
import { localChannel, type LocalMessage } from './offline';
import { MustUpdate } from './pwa';
import { fetchRoomToken } from './token';
import { loadPair, NeedPairingError, pairedToken, StagePairing } from './pairing';
import { titleSize, type PublicLook } from '@fafa/core/color';
import { lookStyle, themeAttrs, useEventLook } from './look';
import { normalizeWinnerDisplay } from '@fafa/core/winner';
import { Qr } from './Qr';
import { StageDraw } from '@fafa/ui/stage-draw';
import { StageHall } from '@fafa/ui/stage-hall';
import { StageQuiz } from '@fafa/ui/stage-quiz';
import { StageTeam } from './StageTeam';
import { StageSound } from './StageSound';
import { boardFromConsole } from './board-source';
import { imageGone, sceneToShow, useImageLoad, usePreload, useStageImages, type Shown } from './stage-images';

export interface SelfQr { mode: 'off' | 'static' | 'dynamic'; url: string | null; refreshMs: number; checkin: 'before' | 'open' | 'closed'; /** 動態 QR 到這個時間就掃不進去了 */ until?: number }
const QR_FETCH_TIMEOUT_MS = 8_000;

/**
 * 歡迎牆上的活動 QR（自助報到）。動態 QR 每 30 秒換一次：伺服器說這一段還剩多久，到了就再拿。
 * 拿不到（斷線）時先把舊的收起來：過期的 QR 掃了也不能報到，不如不顯示。
 */
export function useSelfQr(eventId: string, active: boolean, token: () => Promise<string>): SelfQr | null {
  const [qr, setQr] = useState<SelfQr | null>(null);
  useEffect(() => {
    if (!active) { setQr(null); return; }
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    let abort: AbortController | null = null;
    const load = async () => {
      let next = 5_000;
      abort = new AbortController();
      // 網路卡住沒有回應時不要一直等：放棄這一次，等一下再拿
      const giveUp = setTimeout(() => abort?.abort(), QR_FETCH_TIMEOUT_MS);
      try {
        const res = await fetch(`/api/live/${eventId}/self-qr`, { method: 'POST', headers: { authorization: `Room ${await token()}` }, signal: abort.signal });
        if (res.ok) {
          const v = (await res.json()) as SelfQr;
          if (stop) return;
          next = Math.min(Math.max(v.refreshMs, 1_000), 30_000);
          // 短碼在下一段結束前都還收：這一段剩下的時間再加 30 秒
          setQr(v.mode === 'dynamic' ? { ...v, until: Date.now() + v.refreshMs + 30_000 } : v);
        } else if (!stop) {
          setQr(null);
        }
      } catch {
        if (!stop) setQr((old) => (old?.mode === 'dynamic' ? null : old));
      } finally {
        clearTimeout(giveUp);
      }
      if (!stop) timer = setTimeout(() => void load(), next);
    };
    void load();
    return () => { stop = true; clearTimeout(timer); abort?.abort(); };
  }, [eventId, active]);
  // 一直拿不到新的：畫面上這張到期就收起來，不讓人掃一張已經不能用的 QR
  const until = qr?.until;
  useEffect(() => {
    if (!until) return;
    const t = setTimeout(() => setQr((old) => (old?.until === until ? null : old)), Math.max(0, until - Date.now()));
    return () => clearTimeout(t);
  }, [until]);
  return qr;
}

/**
 * 舞台的憑證由控台開視窗時放在網址 # 之後；過期重連時改用同一台電腦的登入換發。
 * 沒有登入的電腦（另一台電腦接投影機）走配對：畫面顯示配對碼，控台輸入後才顯示（AC-LIV-02）。
 */
/** 配對的舞台斷線多久之後收起內容 */
export const PAIRED_CUT_MS = 60_000;

/** 同一台電腦的控台視窗多久沒消息就當它不在了 */
const LOCAL_SILENT_MS = 30_000;

export function Stage({ eventId }: { eventId: string }) {
  // 要不要顯示配對畫面：none 是這台還沒配對，revoked 是配對被解除（停止顯示）
  const [pairing, setPairing] = useState<'none' | 'revoked' | null>(null);
  const [session, setSession] = useState(0);
  const onPaired = useRef(() => { setPairing(null); setSession((n) => n + 1); });
  const [scene, setScene] = useState<Scene>('standby');
  /** 場景是自訂圖片時是哪一張（舞台圖片的代號） */
  const [image, setImage] = useState<string | null>(null);
  /** 房間說舞台圖片的清單變了幾次 */
  const [listChanges, setListChanges] = useState(0);
  const [online, setOnline] = useState(false);
  const [feed, setFeed] = useState<CheckinFeed | null>(null);
  const [draw, setDraw] = useState<DrawView | null>(null);
  const [quiz, setQuiz] = useState<QuizView | null>(null);
  const [team, setTeam] = useState<TeamView | null>(null);
  const [skew, setSkew] = useState(0);
  /** 房間說現場是離線進行 */
  const [roomOffline, setRoomOffline] = useState(false);
  /** 同一台電腦的控台說的（沒有網路時舞台跟著它） */
  const [local, setLocal] = useState<{ scene: Scene | null; image: string | null; offline: boolean; draw: DrawView | null; team: TeamView | null; board: StageBoard | null } | null>(null);
  /** 最近有沒有收到同一台電腦控台視窗的消息 */
  const heard = useRef(0);
  const [heardLately, setHeardLately] = useState(false);
  const [outdated, setOutdated] = useState(false);
  /** 用配對顯示的舞台連不上伺服器太久了：收起內容（這段時間控台可能已經解除配對，這台收不到通知） */
  const [cut, setCut] = useState(false);
  const { name, look, loaded, settled } = useEventLook(eventId);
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
        setScene('standby'); setDraw(null); setQuiz(null); setTeam(null); setFeed(null);
        setPairing(e instanceof NeedPairingError ? e.reason : 'none');
      },
      onMessage: (m) => {
        if (m.t === 'welcome') setRoomOffline(!!m.offline);
        if (m.t === 'offline') setRoomOffline(m.on);
        if (m.t === 'welcome') { setSkew(m.now - Date.now()); setQuiz(m.quiz ?? null); setTeam(m.team ?? null); setScene(m.scene); setImage(isStageImageRef(m.i) ? m.i : null); setFeed(m.checkin ?? null); setDraw(m.draw ?? null); }
        if (m.t === 'draw') setDraw(m.d);
        if (m.t === 'scene') { setScene(m.s); setImage(isStageImageRef(m.i) ? m.i : null); }
        if (m.t === 'images') setListChanges((n) => n + 1);
        if (m.t === 'quiz') setQuiz(m.v);
        if (m.t === 'team') setTeam(m.v);
        if (m.t === 'checkin.count') setFeed({ n: m.n, total: m.total, recent: m.recent });
      },
    });
    return () => c.close();
  }, [eventId, pairing, session]);

  // 同一台電腦的控台視窗：連不上房間時，場景與「是不是離線」聽它的（AC-OFF-02：舞台用第二個視窗接同一台電腦）
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const ch = localChannel(eventId);
    ch.onmessage = (ev: MessageEvent<LocalMessage>) => {
      const m = ev.data;
      if (m?.t !== 'state') return;
      // 抽獎與問答畫面只在離線進行時跟著控台視窗（線上的畫面一律由房間給）
      heard.current = Date.now();
      setHeardLately(true);
      setLocal({ scene: isScene(m.scene) ? m.scene : null, image: isStageImageRef(m.image) ? m.image : null, offline: !!m.offline, draw: m.offline ? m.draw ?? null : null, team: m.offline ? m.team ?? null : null, board: m.offline ? m.board ?? null : null });
    };
    ch.postMessage({ t: 'ask' } satisfies LocalMessage);
    // 控台視窗還在不在：每 10 秒問一次，30 秒沒回就當它關了（主控可能已經換到別台電腦）
    const timer = setInterval(() => {
      if (Date.now() - heard.current > LOCAL_SILENT_MS) setHeardLately(false);
      ch.postMessage({ t: 'ask' } satisfies LocalMessage);
    }, 10_000);
    return () => { clearInterval(timer); ch.close(); };
  }, [eventId]);
  // 配對的舞台（另一台電腦，沒有登入）斷線超過 PAIRED_CUT_MS：只留待機畫面。連回來（配對還在）就恢復
  useEffect(() => {
    if (online || pairing) { setCut(false); return; }
    const timer = setTimeout(() => { if (loadPair(eventId)) setCut(true); }, PAIRED_CUT_MS);
    return () => clearTimeout(timer);
  }, [online, pairing, eventId, session]);
  // 連著房間就聽房間的；連不上才聽同一台電腦的控台
  // 現場離線進行、同一台電腦的控台也說離線：就算還連得上房間也跟著控台（離線的抽獎與問答只在那個視窗）
  // 連得上房間時，控台視窗 30 秒沒消息就不再跟（它關掉了、或主控換到別台），改回聽房間的
  const following = local !== null && !cut && (!online || (roomOffline && local.offline && heardLately));
  const asked: Scene = cut ? 'standby' : following ? local.scene ?? scene : scene;
  const offline = following ? local.offline : roomOffline;
  // 自訂圖片（AC-LIV-01）：載入好才換上去；載不到或已經被刪掉就顯示待機
  const ref = asked !== 'image' ? null : following && local.scene ? local.image : image;
  const want = useRef<{ ref: string; since: number } | null>(null);
  if ((want.current?.ref ?? null) !== ref) want.current = ref ? { ref, since: Date.now() } : null;
  const images = useStageImages(eventId, online && !pairing, token.current, `${listChanges}:${ref ?? ''}`);
  usePreload(images);
  const load = useImageLoad(ref ? stageImageUrl(eventId, ref) : null);
  const last = useRef<Shown>({ scene: 'standby', image: null });
  const now = sceneToShow({ scene: asked, image: ref }, imageGone(want.current, images) ? 'failed' : load, last.current);
  useEffect(() => { last.current = now; });
  const shown = now.scene;

  const welcome = shown === 'welcome';
  const qr = useSelfQr(eventId, welcome, token.current);
  const dark = shown === 'blackout';
  // 跟著控台視窗時，房間上一次給的抽獎與問答畫面可能已經過時：不顯示；離線進行時用控台視窗給的（AC-OFF-05、08）
  const shownDraw = following ? (local.offline ? local.draw : null) : draw;
  const shownTeam = following ? (local.offline ? local.team : null) : team;
  // 抽獎規則與得獎者總覽（AC-DRW-13）：離線進行時用控台視窗算的；其他時候向伺服器讀（房間連線閃斷、暫時跟著控台視窗時也照讀）
  const boardScene = !cut && (shown === 'rules' || shown === 'winners');
  const localBoard = boardFromConsole(following, !!local?.offline);
  const fetchedBoard = useStageBoard(eventId, boardScene && !localBoard, token.current);
  const shownBoard: StageBoard | null = localBoard ? local?.board ?? null : fetchedBoard;
  const drawing = !cut && shown === 'draw' && shownDraw !== null;
  // 舞台模式與個人模式同時只會有一場（開始新的一場時另一種會收起來）
  const teaming = !cut && shown === 'quiz' && shownTeam !== null;
  // 個人模式的問答只有房間有：連著房間時照房間給的顯示（切離線後停在目前進度，AC-OFF-02）；連不上就不顯示過時的
  const quizzing = !cut && shown === 'quiz' && ((quiz !== null && (!following || online)) || teaming);
  if (pairing) return <StagePairing eventId={eventId} revoked={pairing === 'revoked'} onPaired={onPaired.current} />;
  const view: StageViewName = dark ? 'blackout' : drawing ? 'draw' : quizzing ? 'quiz' : welcome ? 'welcome' : now.image ? 'image' : boardScene ? (shown as 'rules' | 'winners') : 'standby';
  return (
    <div className="stage">
      {outdated && <MustUpdate />}
      <StageView look={look} name={name} settled={settled} loaded={loaded} scene={shown} view={view} offline={offline} seated={feed && feed.total > 0 ? feed.n / feed.total : 0} aside={view === 'welcome' && showsQr(qr)} attrs={{ 'data-online': online, 'data-cut': cut }}>
        {/* 換一輪（或換獎項）就整個重來：頁碼、動畫用的名字都不沿用上一輪的 */}
        {drawing && shownDraw && <StageDraw key={shownDraw.phase === 'ready' ? `ready:${shownDraw.prize.id}` : shownDraw.id} draw={shownDraw} display={normalizeWinnerDisplay(look.winner)} />}
        {teaming && shownTeam && <StageTeam view={shownTeam} theme={look.theme} />}
        {quizzing && !teaming && quiz && <StageQuiz view={quiz} skew={skew} theme={look.theme} />}
        {view === 'standby' && <StageStandby name={name} logo={look.logo} cut={cut} />}
        {view === 'welcome' && <StageWelcome qr={qr} feed={feed} online={online} />}
        {now.image && <StagePicture src={stageImageUrl(eventId, now.image)} />}
        {view === 'rules' && <StageRules lines={shownBoard?.rules ?? null} />}
        {view === 'winners' && <StageWinners board={shownBoard} display={normalizeWinnerDisplay(look.winner)} />}
      </StageView>
      {/* 音效只在這台舞台響（AC-LIV-05）；畫面沒在顯示的抽獎、問答不出聲 */}
      <StageSound draw={drawing ? shownDraw : null} quiz={quizzing && !teaming ? quiz : null} team={teaming ? shownTeam : null} skew={skew} />
    </div>
  );
}

export type StageViewName = 'standby' | 'welcome' | 'draw' | 'quiz' | 'rules' | 'winners' | 'image' | 'blackout';

/**
 * 舞台的畫框：背景圖、標示（試用、彩排、離線）、一張不透明的紙（刊頭加內容）。
 * 全黑時沒有紙，只剩標示。還沒讀到這場活動的資料前，紙上先不放東西。
 */
export function StageView({ look, name, settled, loaded, scene, view, offline, seated = 0, aside = false, attrs, children }: {
  look: PublicLook; name: string; settled: boolean; loaded: boolean; scene: Scene; view: StageViewName; offline: boolean; /** 已報到的比例（圓桌主題的椅子） */ seated?: number; /** 歡迎牆左邊放了活動 QR（圓桌主題的桌子往右讓） */ aside?: boolean;
  attrs?: Record<`data-${string}`, string | boolean>; children?: ReactNode;
}) {
  const dark = view === 'blackout';
  const tab = view === 'draw' ? '抽獎' : view === 'quiz' ? '問答' : view === 'welcome' ? '報到' : view === 'rules' ? '規則' : view === 'winners' ? '得獎' : null;
  return (
    <div className="stage-frame" {...themeAttrs(look, settled)} data-scene={scene} data-view={view} data-bg={look.bg && !dark ? '' : undefined} data-testid="stage-scene"
      data-offline={offline} {...attrs} style={lookStyle(look, !dark)}>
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
      {!dark && (
        <div className="stage-sheet">
          {look.theme === 'roundtable' && loaded && view !== 'image' && <StageHall seated={seated} aside={aside} />}
          {/* 待機畫面的活動名稱是大標、logo 在票根上，刊頭就不重複 */}
          {/* 自訂圖片佔滿整張紙，沒有刊頭 */}
          {loaded && view !== 'image' && <StageTop tab={tab} name={view === 'standby' ? null : name} logo={view !== 'standby' && look.logo ? <img className="logo-chip" src={look.logo} alt="" data-testid="stage-logo" /> : null} />}
          {loaded && children}
        </div>
      )}
    </div>
  );
}

/** 待機：活動名稱是大標。配對的舞台斷線太久也回到這裡。 */
export function StageStandby({ name, logo, cut }: { name: string; logo: string | null; cut: boolean }) {
  return (
    <div className="stage-panel standby" data-testid="stage-panel">
      <div className="stage-card" data-band="預告">
        <div className="card-stub" data-backdrop="--stub-bg">
          {logo && <img className="logo-chip" src={logo} alt="" data-testid="stage-logo" />}
          <p className="stage-sub" data-testid="stage-sub">{cut ? '連線中斷，正在重新連線…' : '活動即將開始'}</p>
        </div>
        <div className="card-body"><p className="stage-title" data-size={titleSize(name)}>{name || '發發互動'}</p></div>
      </div>
    </div>
  );
}

/** 自訂圖片（AC-LIV-01）：整張都看得到，不裁切、不變形，放不滿的地方是主題的底色。 */
export function StagePicture({ src }: { src: string }) {
  return <img className="stage-picture" src={src} alt="" decoding="sync" data-testid="stage-picture" />;
}

/** 歡迎牆現在放不放活動 QR */
export const showsQr = (qr: SelfQr | null) => !!qr?.url && qr.checkin === 'open';

/** 歡迎牆：活動 QR（開放自助報到時）、已報到人數、剛報到的人。 */
export function StageWelcome({ qr, feed, online }: { qr: SelfQr | null; feed: CheckinFeed | null; online: boolean }) {
  const showQr = showsQr(qr);
  return (
    <div className="stage-panel welcome" data-testid="stage-panel" data-qr={showQr ? 'on' : 'off'}>
      <div className="stage-card" data-band="報到" data-stub={showQr ? undefined : 'none'}>
        {showQr && (
          <div className="card-stub welcome-qr" data-backdrop="--stub-bg" data-testid="welcome-qr" data-url={qr!.url!}>
            <Qr text={qr!.url!} label="報到用的活動 QR" className="welcome-qr-code" />
            <p className="welcome-qr-text">手機掃這裡報到</p>
          </div>
        )}
        <div className="card-body welcome-main">
          <p className="stage-title" data-size="m">歡迎光臨</p>
          {/* 有 QR 時旁邊已經寫「手機掃這裡報到」，不重複；還不知道能不能自助報到之前先不說話，免得閃一下錯的說明 */}
          {!showQr && <p className="stage-sub">
            {!qr ? '\u00a0' : qr.checkin === 'before' ? '報到即將開始' : '請到報到站出示座位卡上的 QR'}
          </p>}
          {feed && (
            <p className="welcome-count" data-testid="welcome-count" aria-live="off">
              已報到 <strong>{feed.n}</strong> <span>／ {feed.total} 位</span>
            </p>
          )}
          {/* 斷線時把姓名收起來：主辦這段時間可能改成不顯示了，連回來拿到最新的再放 */}
          {online && feed && feed.recent.length > 0 && (
            <ul className="welcome-recent" data-testid="welcome-recent">
              {feed.recent.map((n, i) => <li key={`${i}-${n}`}>{n}</li>)}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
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

/** 印章邊緣的毛邊（摸彩券的「得獎」章）。自己畫的濾鏡，不是圖檔。 */
function StageDefs() {
  return (
    <svg className="stage-defs" aria-hidden="true" focusable="false">
      <filter id="stage-rough"><feTurbulence type="fractalNoise" baseFrequency=".9" numOctaves="2" result="n" /><feDisplacementMap in="SourceGraphic" in2="n" scale="2.2" /></filter>
    </svg>
  );
}
