import { useRef } from 'react';
import { topName } from '@fafa/ui/stage-rules';
import type { CheckinFeed, DrawView, PartyView, PhotoWall, QuizView, Scene, StageBoard, StageIntro as Intro, TeamView } from '@fafa/protocol';
import { scenePhoto } from '@fafa/core/theme';
import { normalizeWinnerDisplay } from '@fafa/core/winner';
import type { EventLook } from './look';
import { HOLD } from './Rescue';
import type { SeatMap } from '@fafa/core/seats';
import { StageSeats } from '@fafa/ui/stage-seats';
import { StagePhotos } from '@fafa/ui/stage-photos';
import { WELCOME_IDLE } from '@fafa/core/seat-welcome';
import { StagePicture, StageStandby, StageView, showsQr, StageWelcome, type StageViewName } from './Stage';
import { askAsRoom, useSelfQr } from './self-qr';
import { StageIntro } from '@fafa/ui/stage-intro';
import { StageRules, StageWinners, useStageBoard } from './StageBoard';
import { StageDraw } from '@fafa/ui/stage-draw';
import { StageQuiz } from '@fafa/ui/stage-quiz';
import { StageParty } from '@fafa/ui/stage-party';
import { StageTeam } from './StageTeam';
import { toShow } from '@fafa/ui/stage-scene';
import { useLiveFont } from './own-font';
import { useReducedMotion } from '@fafa/ui/motion';

/**
 * 控台裡的舞台縮圖：用和舞台同一套元件、同一個立體場景，畫舞台回報的畫面（控台看不到還沒揭曉的得獎者，這裡也不會有）。
 * 只給眼睛看：讀螢幕的軟體讀旁邊那行文字說明，這裡整塊略過；也不出聲。
 */
export function StageLive({ cue = false, eventId, look, scene, image, intro, offline, online, feed, draw, quiz, team, party = null, wall = null, board, skew, seats, flat, clip, onGone, getToken }: {
  /** 這是預覽（還沒播出）：名額還不知道有幾個人符合 */ cue?: boolean;
  eventId: string; look: EventLook; scene: Scene | null; /** 已經載好的全螢幕圖片網址；沒有就停在待機 */ image: string | null; /** 場景是出場頁時的那一頁 */ intro: Intro | null;
  /** offline：這台正在離線進行（內容由這台算，不向伺服器讀） */
  offline: boolean; online: boolean; feed: CheckinFeed | null; draw: DrawView | null; quiz: QuizView | null; team: TeamView | null; party?: PartyView | null; /** 照片牆 */ wall?: PhotoWall | null; board: StageBoard | null; skew: number; /** 座位圖（排好、開給賓客看才有） */ seats: SeatMap | null;
  /** 舞台是平面版 */ flat: boolean; /** 舞台正在播的救場影片（這台也有同一支才有） */ clip: string | null; /** 這台演不動立體場景 */ onGone: (gone: boolean) => void;
  getToken: () => Promise<string>;
}) {
  const boardScene = scene === 'rules' || scene === 'winners';
  const qr = useSelfQr(eventId, (scene === 'welcome' || (!offline && ((scene === 'quiz' && !team && quiz?.phase === 'lobby') || (scene === 'party' && party?.phase === 'lobby') || (scene === 'photos' && !!wall?.open)))) && online, askAsRoom(eventId, getToken)) ?? null;
  const fetched = useStageBoard(eventId, boardScene && online && !offline, getToken, look, scene === 'hold');
  const shownBoard = offline ? board : fetched;
  const display = normalizeWinnerDisplay(look.look.winner);
  const texts = look.look.texts ?? {}, layout = look.look.layout ?? {};
  const quizOn = team !== null || quiz !== null;
  const view: StageViewName = scene === 'blackout' ? 'blackout' : scene === 'draw' && draw ? 'draw' : scene === 'quiz' && quizOn ? 'quiz' : scene === 'party' && party && (!offline || party.kind === 'song') ? 'party'
    : scene === 'photos' && wall ? 'photos' : scene === 'welcome' ? 'welcome' : scene === 'image' && image ? 'image' : scene === 'intro' && intro ? 'intro' : boardScene ? scene : 'standby';
  const reduced = useReducedMotion();
  const fontReady = useLiveFont(eventId, look.look, getToken);
  const welcome = view === 'welcome';
  const map = welcome ? seats : null;
  const welcomed = useRef(WELCOME_IDLE);
  const show = look.look.scene && !flat ? toShow({ view: clip || map || view === 'photos' ? 'rest' : view, own: scene === 'hold' ? null : look.look, name: scene === 'hold' ? HOLD.title : look.name, brand: look.look.primary, font: look.look.font, fontReady, feed, recent: online && feed ? feed.recent : [], qr: welcome && showsQr(qr), draw: view === 'draw' ? draw : null, intro, photo: scenePhoto(look.look), display, reduced }) : null;
  return (
    <div className="stage-live" aria-hidden="true" data-testid={cue ? 'stage-cue' : 'stage-live'}>
      <StageView gameTab={!!team?.kind} look={look.look} name={topName(view, look.name, texts, shownBoard?.rules ?? null, showsQr(qr))} settled={look.settled} loaded={look.loaded} scene={scene ?? 'standby'} view={view} seats={!!map} offline={offline} show={show} flat={flat} light onGone={onGone} cover={clip && <video className="stage-rescue" data-on src={clip} muted autoPlay loop playsInline tabIndex={-1} data-testid="stage-live-clip" />} seated={feed && feed.total > 0 ? feed.n / feed.total : 0} aside={(view === 'welcome' || (view === 'quiz' && !team && quiz?.phase === 'lobby')) && showsQr(qr)}>
        {view === 'draw' && draw && <StageDraw key={draw.phase === 'ready' ? `ready:${draw.prize.id}` : draw.id} draw={draw} display={display} cheer={texts.cheer} plain={look.look.theme === 'blank'} {...(cue ? { pool: '⋯' } : {})} />}
        {view === 'quiz' && (team ? <StageTeam view={team} theme={look.look.theme} skew={offline ? 0 : skew} /> : quiz && <StageQuiz view={quiz} skew={skew} theme={look.look.theme} qr={qr} />)}
        {view === 'party' && party && <StageParty view={party} skew={skew} qr={qr} />}
        {view === 'photos' && wall && <StagePhotos wall={wall} eventId={eventId} logo={look.look.logo} qr={qr} preview={cue} />}
        {view === 'standby' && <StageStandby name={scene === 'hold' ? HOLD.title : look.name} logo={look.look.logo} state={scene === 'hold' ? 'hold' : 'before'} texts={texts} place={layout.standby} />}
        {map && <StageSeats map={map} image={look.look.seatmap ?? null} feed={feed} online={online} skew={skew} qr={qr} title={texts.welcome} logo={look.look.logo} run={welcomed} />}
        {view === 'welcome' && !map && <StageWelcome qr={qr} feed={feed} online={online} title={texts.welcome} place={layout.welcome} logo={look.look.logo} />}
        {view === 'image' && image && <StagePicture src={image} />}
        {view === 'intro' && intro && <StageIntro key={intro.id} intro={intro} photo={intro.photo} place={layout.intro} logo={look.look.logo} />}
        {view === 'rules' && <StageRules lines={shownBoard?.rules ?? null} title={texts.rules} />}
        {view === 'winners' && <StageWinners board={shownBoard} display={display} title={texts.winners} />}
      </StageView>
    </div>
  );
}
