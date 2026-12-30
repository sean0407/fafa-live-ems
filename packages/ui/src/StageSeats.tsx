import { createElement, useEffect, useReducer, useRef, type MutableRefObject, type ReactElement } from 'react';
import type { CheckinFeed } from '@fafa/protocol';
import { SEAT_W, seatOf, type SeatMap } from '@fafa/core/seats';
import { stepWelcome, WELCOME_IDLE, type Guest, type WelcomeRun } from '@fafa/core/seat-welcome';
import { STAGE_TEXTS } from '@fafa/core/stage-custom';
import { Qr } from './QrCode';
import { showsQr, type WelcomeQr } from './StageWelcome';
import { seatMapWith } from './seat-map';
import './seat-map.css';
import './stage-seats.css';

const View = seatMapWith(createElement as unknown as (type: string, props: Record<string, unknown> | null, ...children: unknown[]) => ReactElement);
const NOBODY: Guest[] = [];

/** 現在歡迎誰。連不上時誰都不播（停在整張圖）；連回來也只播一分鐘內到的。 */
export function useWelcomeRun(map: SeatMap | null, feed: CheckinFeed | null, on: boolean, skew: number, kept?: MutableRefObject<WelcomeRun>): Guest[] {
  const own = useRef<WelcomeRun>(WELCOME_IDLE);
  const run = kept ?? own;
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const guests = on && feed?.guests ? feed.guests : NOBODY;
  useEffect(() => {
    if (!map) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const step = () => {
      const now = Date.now() + skew, was = run.current.now;
      run.current = stepWelcome(run.current, guests, map, now);
      if (run.current.now !== was) redraw();
      if (run.current.now) timer = setTimeout(step, Math.max(50, run.current.now.until - now + 20));
    };
    step();
    return () => clearTimeout(timer);
  }, [map, guests, skew]);
  return map ? run.current.now?.guests ?? NOBODY : NOBODY;
}

/** 名字越長字越小：一行放得下就不換行 */
const size = (name: string) => { const n = [...name].reduce((w, c) => w + (c.charCodeAt(0) < 256 ? 0.55 : 1), 0); return n > 10 ? 'xl' : n > 6 ? 'l' : n > 4 ? 'm' : 's'; };
const tableText = (t: string) => (/桌$/.test(t.trim()) || !/^\d+$/.test(t.trim()) ? t.trim() : `第 ${t.trim()} 桌`);

/** 有座位圖的歡迎牆：整張圖一直在，剛報到的人名字放大、那一桌亮起來（AC-SEA-06～10）。 */
export function StageSeats({ map, image, feed, online, skew, qr, title = STAGE_TEXTS.welcome.was, logo, run }: {
  map: SeatMap; /** 上傳的平面圖 */ image: string | null; feed: CheckinFeed | null; online: boolean; skew: number; qr: WelcomeQr | null; title?: string | undefined; logo: string | null;
  /** 歡迎過誰：放在外層，切到別的畫面再回來才不會重播 */ run?: MutableRefObject<WelcomeRun>;
}) {
  const guests = useWelcomeRun(map, feed, online, skew, run);
  const lit = guests.map((g) => seatOf(map, g.t)).filter((i) => i >= 0);
  const many = guests.length > 1;
  const code = showsQr(qr);
  return (
    <div className="stage-panel seat-wall" data-testid="seat-wall" data-guests={guests.length} data-tall={map.h > SEAT_W ? '' : undefined}>
      <div className="seat-wall-map" data-backdrop="--card">
        {/* 換一批人就重新閃三下 */}
        <View key={guests.map((g) => g.k).join('-')} map={map} image={image} lit={lit} label="會場座位圖" />
      </div>
      <div className="seat-wall-side" data-backdrop="--card">
        {guests.length === 0
          ? <div className="seat-wall-hello">{logo && <img className="logo-chip" src={logo} alt="" data-testid="stage-logo" />}<p className="stage-title" data-size={[...title].length > 8 ? 'l' : 'm'}>{title}</p></div>
          : (
            <ul className="seat-guests" data-many={many || undefined} data-testid="seat-guests">
              {guests.map((g) => (
                <li key={g.k}>
                  <strong className="seat-guest" data-size={size(g.n || '歡迎入席')}>{g.n || '歡迎入席'}</strong>
                  <span className="seat-guest-table">{g.t ? tableText(g.t) : '請洽報到台'}</span>
                </li>
              ))}
            </ul>
          )}
        <div className="seat-wall-foot">
          {code && <div className="seat-wall-qr" data-testid="welcome-qr" data-url={qr!.url!}><Qr text={qr!.url!} label="報到用的活動 QR" className="seat-wall-code" /><p>手機掃這裡報到</p></div>}
          <div className="seat-wall-count">
            {!code && <p className="seat-wall-how">{!qr ? '\u00a0' : qr.checkin === 'before' ? '報到即將開始' : '請到報到站出示座位卡上的 QR'}</p>}
            {feed && <p data-testid="welcome-count" aria-live="off">已報到 <strong>{feed.n}</strong> <span>／ {feed.total} 位</span></p>}
          </div>
        </div>
        {online && feed && feed.recent.length > 0 && <ul className="welcome-recent" data-testid="welcome-recent">{feed.recent.map((n, i) => <li key={`${i}-${n}`}>{n}</li>)}</ul>}
      </div>
    </div>
  );
}
