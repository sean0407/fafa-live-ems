import type { CheckinFeed } from '@fafa/protocol';
import { STAGE_TEXTS } from '@fafa/core/stage-custom';
import type { ViewLayout } from '@fafa/core/stage-layout';
import { Qr } from './QrCode';
import { StageFree, type FreeEdit } from './StageFree';

export interface WelcomeQr { url: string | null; checkin: 'before' | 'open' | 'closed' }

/** 歡迎牆現在放不放活動 QR */
export const showsQr = (qr: WelcomeQr | null) => !!qr?.url && qr.checkin === 'open';

/** 歡迎牆：活動 QR（開放自助報到時）、已報到人數、剛報到的人。 */
export function StageWelcome({ qr, feed, online, title = STAGE_TEXTS.welcome.was, place, logo, edit, onBoxes }: {
  /** 主辦自己改的標題 */ title?: string | undefined; qr: WelcomeQr | null; feed: CheckinFeed | null; online: boolean;
  /** 主辦自己排的位置；logo 只有自己排時由這裡放（平常在刊頭） */ place?: ViewLayout | undefined; logo?: string | null;
} & FreeEdit) {
  const showQr = showsQr(qr);
  const code = showQr && <>
    <Qr text={qr!.url!} label="報到用的活動 QR" className="welcome-qr-code" />
    <p className="welcome-qr-text">手機掃這裡報到</p>
  </>;
  /* 有 QR 時旁邊已經寫「手機掃這裡報到」，不重複；還不知道能不能自助報到之前先不說話，免得閃一下錯的說明 */
  const how = !showQr && <p className="stage-sub">
    {!qr ? '\u00a0' : qr.checkin === 'before' ? '報到即將開始' : '請到報到站出示座位卡上的 QR'}
  </p>;
  const count = feed && (
    <p className="welcome-count" data-testid="welcome-count" aria-live="off">
      已報到 <strong>{feed.n}</strong> <span>／ {feed.total} 位</span>
    </p>
  );
  /* 斷線時把姓名收起來：主辦這段時間可能改成不顯示了，連回來拿到最新的再放 */
  const recent = online && feed && feed.recent.length > 0 && (
    <ul className="welcome-recent" data-testid="welcome-recent">
      {feed.recent.map((n, i) => <li key={`${i}-${n}`}>{n}</li>)}
    </ul>
  );
  // 自己寫的長標題縮一級：宴會廳場景的這一欄很窄
  const head = <p className="stage-title" data-size={[...title].length > 8 ? 'l' : 'm'}>{title}</p>;
  if (place) return (
    <StageFree view="welcome" place={place} edit={edit} onBoxes={onBoxes} attrs={{ 'data-qr': showQr ? 'on' : 'off' }} items={{
      title: <>{head}{how}</>, count: count && <>{count}{recent}</>, logo: logo && <img className="logo-chip" src={logo} alt="" data-testid="stage-logo" />,
      qr: code && <div className="welcome-qr" data-testid="welcome-qr" data-url={qr!.url!}>{code}</div>,
    }} />
  );
  return (
    <div className="stage-panel welcome" data-testid="stage-panel" data-qr={showQr ? 'on' : 'off'}>
      <div className="stage-card" data-band="報到" data-stub={showQr ? undefined : 'none'}>
        {code && <div className="card-stub welcome-qr" data-backdrop="--stub-bg" data-testid="welcome-qr" data-url={qr!.url!}>{code}</div>}
        <div className="card-body welcome-main">{head}{how}{count}{recent}</div>
      </div>
    </div>
  );
}
