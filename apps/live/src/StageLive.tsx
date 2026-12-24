import type { CheckinFeed, DrawView, QuizView, Scene, StageBoard, TeamView } from '@fafa/protocol';
import { normalizeWinnerDisplay } from '@fafa/core/winner';
import type { EventLook } from './look';
import { HOLD } from './Rescue';
import { StagePicture, StageStandby, StageView, showsQr, StageWelcome, useSelfQr, type StageViewName } from './Stage';
import { StageRules, StageWinners, useStageBoard } from './StageBoard';
import { StageDraw } from '@fafa/ui/stage-draw';
import { StageQuiz } from '@fafa/ui/stage-quiz';
import { StageTeam } from './StageTeam';

/**
 * 控台裡的舞台縮圖：用和舞台同一套元件，畫控台現在知道的內容（控台看不到還沒揭曉的得獎者，這裡也不會有）。
 * 只給眼睛看：讀螢幕的軟體讀旁邊那行文字說明，這裡整塊略過；也不出聲。
 */
export function StageLive({ eventId, look, scene, image, offline, online, feed, draw, quiz, team, board, skew, getToken }: {
  eventId: string; look: EventLook; scene: Scene | null; /** 已經載好的舞台圖片網址；沒有就停在待機 */ image: string | null;
  /** offline：這台正在離線進行（內容由這台算，不向伺服器讀） */
  offline: boolean; online: boolean; feed: CheckinFeed | null; draw: DrawView | null; quiz: QuizView | null; team: TeamView | null; board: StageBoard | null; skew: number;
  getToken: () => Promise<string>;
}) {
  const boardScene = scene === 'rules' || scene === 'winners';
  const qr = useSelfQr(eventId, scene === 'welcome' && online, getToken);
  const fetched = useStageBoard(eventId, boardScene && online && !offline, getToken);
  const shownBoard = offline ? board : fetched;
  const display = normalizeWinnerDisplay(look.look.winner);
  const quizOn = team !== null || quiz !== null;
  const view: StageViewName = scene === 'blackout' ? 'blackout' : scene === 'draw' && draw ? 'draw' : scene === 'quiz' && quizOn ? 'quiz'
    : scene === 'welcome' ? 'welcome' : scene === 'image' && image ? 'image' : boardScene ? scene : 'standby';
  return (
    <div className="stage-live" aria-hidden="true" data-testid="stage-live">
      <StageView look={look.look} name={look.name} settled={look.settled} loaded={look.loaded} scene={scene ?? 'standby'} view={view} offline={offline} seated={feed && feed.total > 0 ? feed.n / feed.total : 0} aside={view === 'welcome' && showsQr(qr)}>
        {view === 'draw' && draw && <StageDraw key={draw.phase === 'ready' ? `ready:${draw.prize.id}` : draw.id} draw={draw} display={display} />}
        {view === 'quiz' && (team ? <StageTeam view={team} theme={look.look.theme} /> : quiz && <StageQuiz view={quiz} skew={skew} theme={look.look.theme} />)}
        {view === 'standby' && <StageStandby name={scene === 'hold' ? HOLD.title : look.name} logo={look.look.logo} state={scene === 'hold' ? 'hold' : 'before'} />}
        {view === 'welcome' && <StageWelcome qr={qr} feed={feed} online={online} />}
        {view === 'image' && image && <StagePicture src={image} />}
        {view === 'rules' && <StageRules lines={shownBoard?.rules ?? null} />}
        {view === 'winners' && <StageWinners board={shownBoard} display={display} />}
      </StageView>
    </div>
  );
}
