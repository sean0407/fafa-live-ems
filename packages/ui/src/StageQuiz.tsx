import { useEffect, useLayoutEffect, useState } from 'react';
import { GROUP_MIN } from '@fafa/core';
import { titleSize, type Theme } from '@fafa/core/color';
import { answeredShare, optionLook } from '@fafa/core/quiz-look';
import { cutQuizName } from '@fafa/core/winner';
import type { QuizView } from '@fafa/protocol';
import { fitName, optionLong, type NameCell } from './stage-fit';
import { FitName } from './StageName';
import { Qr } from './QrCode';
import { showsQr, type WelcomeQr } from './StageWelcome';

/** 排行、頒獎台的名字：放不下就縮字或排兩行；還放不下的，開頭維持大字、後段用小字接在下面（和名單格子同一套，見 fitName）。 */
export function QuizName({ name }: { name: string }) {
  const [el, setEl] = useState<HTMLSpanElement | null>(null);
  const [cell, setCell] = useState<NameCell>({ w: 28, h: 3.4, max: 2.28 });
  useLayoutEffect(() => {
    if (!el) return;
    const read = () => {
      const unit = (el.closest('.stage-frame')?.clientWidth ?? 0) / 100;
      if (!unit || !el.clientWidth) return;
      const s = getComputedStyle(el), max = parseFloat(s.fontSize) / unit;
      // 名字最高可以幾倍字級：一列一位的排行、圓盤不一樣（stage.css 的 --name-room）
      const next = { w: el.clientWidth / unit, h: max * (parseFloat(s.getPropertyValue('--name-room')) || 1.48), max };
      setCell((old) => (Math.abs(old.w - next.w) + Math.abs(old.h - next.h) + Math.abs(old.max - next.max) < 0.02 ? old : next));
    };
    read();
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(read);
    watch.observe(el);
    return () => watch.disconnect();
  }, [el]);
  return <span className="quiz-name" ref={setEl}><FitName fit={fitName(name, cell)} cell={cell} /></span>;
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

const POINT_TEXT = { standard: '', double: '雙倍分數', none: '不計分' } as const;

/**
 * 舞台的問答（AC-QUZ-02）：題目與選項在大螢幕，手機只有選項按鈕。
 * 倒數用伺服器時間（skew 是伺服器減這台電腦），和手機同時歸零。
 * 正解、各選項人數、排行榜都要等控台按下一步才會送到舞台。
 */
/**
 * 用手機作答的開場：把活動 QR 再放一次。同一支手機掃了就回到自己的作答頁；關掉頁面、換手機、剛到的人從這裡進來。
 * 不開放自助報到時沒有活動 QR，請大家掃座位卡上自己的那一張。
 */
function QuizJoin({ name, total, qr }: { name: string; total: number; qr: WelcomeQr }) {
  return (
    <div className="stage-panel quiz welcome quiz-join" data-testid="stage-quiz" data-phase="lobby" data-qr="on">
      <div className="stage-card" data-band="問答">
        <div className="card-stub welcome-qr" data-backdrop="--stub-bg" data-testid="quiz-qr" data-url={qr.url!}>
          <Qr text={qr.url!} label="作答用的活動 QR" className="welcome-qr-code" />
          <p className="welcome-qr-text">手機掃這裡作答</p>
        </div>
        <div className="card-body">
          <p className="stage-title" data-size={titleSize(name)}>{name}</p>
          <p className="stage-sub">共 <strong>{total}</strong> 題，已經打開頁面的不用再掃</p>
        </div>
      </div>
    </div>
  );
}

/** 題庫名稱那一張（開始前、結束後）：和待機畫面同一個樣子。 */
export function QuizTitle({ testid, phase, name, total, note, band = '問答', unit = '題' }: { testid: string; phase: 'lobby' | 'ended'; name: string; total: number; note: string; band?: string; unit?: string }) {
  return (
    <div className="stage-panel quiz standby" data-testid={testid} data-phase={phase}>
      <div className="stage-card" data-band={band}>
        <div className="card-stub" data-backdrop="--stub-bg">
          {phase === 'lobby' ? <p className="stub-num">共 <strong>{total}</strong> {unit}</p> : <p className="stub-word">{band}結束</p>}
        </div>
        <div className="card-body">
          <p className="stage-title" data-size={titleSize(name)}>{name}</p>
          <p className="stage-sub">{note}</p>
        </div>
      </div>
    </div>
  );
}

/** 題目那一排：左邊題號與題目，右邊倒數（或「時間到」「答案」「舉牌」）。 */
export function QuizQuestion({ idx, total, note, text, image, textTestid, clock, unit = '題' }: { unit?: string;
  idx: number; total: number; note: string; text?: string; image?: string | null; textTestid: string; clock: React.ReactNode;
}) {
  return (
    <div className="quiz-qrow">
      <div className="stage-card quiz-q">
        <div className="card-stub" data-backdrop="--stub-bg">
          <span className="quiz-step">第 <em>{idx + 1}</em>／{total} {unit}{note && <small>{note}</small>}</span>
        </div>
        <div className="card-body">
          {image && <img className="quiz-image" src={image} alt="" />}
          {text && <p className="quiz-text" data-testid={textTestid} data-size={titleSize(text)}>{text}</p>}
        </div>
      </div>
      <div className="quiz-clock">{clock}</div>
    </div>
  );
}

/** 平均分排行沒列完時的說明（舞台與控台同一句）：同分卻列不下的一定要說，不能讓他們以為自己沒上榜。 */
export function groupsMoreText(view: QuizView): string | null {
  const more = view.groupsMore;
  if (!more?.n) return null;
  const unit = view.by === 'dept' ? '個部門' : '桌';
  const last = view.groups?.[view.groups.length - 1]?.r ?? 0;
  if (more.tied === 0) return `還有 ${more.n} ${unit}沒有列出`;
  if (more.tied === more.n) return `還有 ${more.n} ${unit}同分並列第 ${last} 名，沒有列出`;
  return `還有 ${more.n} ${unit}沒有列出，其中 ${more.tied} ${unit}同分並列第 ${last} 名`;
}

/**
 * 各桌或各部門的平均分（AC-QUZ-09）：名次、名稱、作答人數、平均分，底下一行說明怎麼算。
 * 只影響舞台顯示；人數門檻、並列都在伺服器算好（packages/core 的 groupBoard）。
 */
function GroupRanks({ view }: { view: QuizView }) {
  const rows = view.groups ?? [];
  const unit = view.by === 'dept' ? '部門' : '桌';
  const more = groupsMoreText(view);
  const cols = rows.length > 5 ? 2 : 1;
  return (
    <div className="stage-panel quiz list" data-testid="stage-quiz" data-phase={view.phase} data-by={view.by}>
      <p className="quiz-heading">各{unit}平均{view.phase === 'ended' ? '・最終成績' : `・第 ${view.idx + 1}／${view.total} 題後`}</p>
      {rows.length === 0 && <p className="stage-sub" data-testid="stage-quiz-groups-empty">還沒有平均分</p>}
      {rows.length > 0 && (
        <ol className="quiz-rows" data-testid="stage-quiz-groups" data-cols={cols} data-groups="" style={{ '--rows': Math.ceil(rows.length / cols) } as React.CSSProperties}>
          {rows.map((r) => (
            <li key={r.n}><span className="quiz-rank">{r.r}</span><QuizName name={r.n} /><span className="quiz-people">{r.c} 人</span><span className="quiz-score">{r.s.toFixed(1)}</span></li>
          ))}
        </ol>
      )}
      <p className="stage-sub quiz-how">{more && <span className="quiz-more" data-testid="stage-quiz-groups-more">{more}</span>}平均分＝作答者的總分平均，不到 {GROUP_MIN} 人作答的{unit}不列入</p>
    </div>
  );
}

/** still：後台編題目時的預覽，時間停住不倒數（view.end 就是剩下的毫秒數） */
export function StageQuiz({ view, skew, theme, still = false, qr = null }: { view: QuizView; skew: number; theme: Theme; still?: boolean; /** 活動 QR：開場那一張要放 */ qr?: WelcomeQr | null }) {
  const ticking = !still && (view.phase === 'ready' || view.phase === 'open');
  const clock = useNow(ticking) + skew;
  const now = still ? 0 : clock;
  const left = (until?: number) => (until ? Math.max(0, Math.ceil((until - now) / 1000)) : 0);
  const q = view.q;
  const total = view.dist?.reduce((a, b) => a + b, 0) ?? 0;

  if (view.by === 'table' || view.by === 'dept') return <GroupRanks view={view} />;
  if (view.phase === 'lobby' && qr && showsQr(qr)) return <QuizJoin name={view.name} total={view.total} qr={qr} />;
  // 結束後控台可以再叫出個人排行；沒選就是「問答結束」
  if (view.phase === 'lobby' || (view.phase === 'ended' && view.by !== 'person')) {
    return <QuizTitle testid="stage-quiz" phase={view.phase} name={view.name} total={view.total} note={view.phase === 'lobby' ? (qr && !qr.url ? '拿出手機，掃座位卡上的 QR 作答' : '拿出手機，打開報到後的頁面作答') : '謝謝大家參與！'} />;
  }
  // 預備倒數，或已經進入作答但還沒到出題的那一刻：繼續倒數
  if (view.phase === 'ready' || (view.phase === 'open' && view.at !== undefined && now < view.at)) {
    return (
      <div className="stage-panel quiz" data-testid="stage-quiz" data-phase="ready" data-real={view.phase}>
        <p className="stage-sub">第 {view.idx + 1}／{view.total} 題{q && POINT_TEXT[q.points] ? `・${POINT_TEXT[q.points]}` : ''}</p>
        <p className="quiz-countdown" data-testid="stage-quiz-ready">{left(view.at ?? view.readyUntil)}</p>
        <p className="stage-sub">準備好手機</p>
      </div>
    );
  }
  if (view.phase === 'board' || view.phase === 'podium' || view.phase === 'ended') {
    const rows = view.board ?? [];
    // 頒獎台：控台每按一次揭曉一個名次（第 3、2、1 名），揭曉了的才出現，名次好的在上面
    const shown = new Set(view.podium ? view.podium.tiers.slice(0, view.podium.shown) : [1, 2, 3]);
    const podium = rows.filter((r) => r.r <= 3 && shown.has(r.r)).sort((a, b) => a.r - b.r);
    return (
      <div className="stage-panel quiz list" data-testid="stage-quiz" data-phase={view.phase}>
        <p className="quiz-heading">{view.phase === 'podium' ? '頒獎台' : view.phase === 'ended' ? '排行榜・最終成績' : `排行榜・第 ${view.idx + 1}／${view.total} 題後`}</p>
        {rows.length === 0 && <p className="stage-sub">還沒有人得分</p>}
        {view.phase === 'podium' && rows.length > 0 && podium.length === 0 && <p className="stage-sub" data-testid="stage-quiz-podium-wait">即將揭曉</p>}
        {view.phase === 'podium' && podium.length > 0 && (
          // 前三名並列的人很多時分兩欄、字縮小，一個都不截掉
          <ol className="quiz-podium" data-testid="stage-quiz-podium" data-cols={podium.length > 6 ? 2 : 1} style={{ '--rows': Math.ceil(podium.length / (podium.length > 6 ? 2 : 1)) } as React.CSSProperties}>
            {podium.map((r, i) => (
              <li key={i} data-rank={r.r}><span className="quiz-rank">第 {r.r} 名</span><QuizName name={cutQuizName(r.n)} /><span className="quiz-score">{r.s} 分</span></li>
            ))}
          </ol>
        )}
        {view.phase === 'podium' && podium.length > 0 && !!view.podiumMore && shown.has(1) && (
          <p className="stage-sub" data-testid="stage-quiz-podium-more">另有 {view.podiumMore} 位並列，完整名次見成績匯出</p>
        )}
        {view.phase !== 'podium' && rows.length > 0 && (
          // 超過 6 位分兩欄（最多 15 位：前 10 名加並列）
          <ol className="quiz-rows" data-testid="stage-quiz-board" data-cols={rows.length > 6 ? 2 : 1} style={{ '--rows': Math.ceil(rows.length / (rows.length > 6 ? 2 : 1)) } as React.CSSProperties}>
            {rows.map((r, i) => <li key={i}><span className="quiz-rank">{r.r}</span><QuizName name={cutQuizName(r.n)} /><span className="quiz-score">{r.s}</span></li>)}
          </ol>
        )}
      </div>
    );
  }
  // 作答中、時間到、截止、公布答案
  const revealed = view.phase === 'reveal' && view.answer !== undefined;
  const share = answeredShare(view.count, view.phones);
  const note = [q ? POINT_TEXT[q.points] : '', view.voided ? '已作廢' : ''].filter(Boolean).join('・');
  return (
    <div className="stage-panel quiz question" data-testid="stage-quiz" data-phase={view.phase} data-image={q?.image ? '' : undefined} data-foot="">
      <QuizQuestion idx={view.idx} total={view.total} note={note} text={q?.text} image={q?.image} textTestid="stage-quiz-text"
        clock={view.phase === 'open'
          ? <span className="quiz-timer" data-testid="stage-quiz-left">{left(view.end)}</span>
          : <span className="quiz-timer" data-done="">{view.phase === 'reveal' ? '答案' : '時間到'}</span>} />
      {q && (
        <div className="quiz-grid" data-n={q.options.length}>
          {q.options.map((o, i) => {
            const look = optionLook(i, theme);
            const state = revealed ? (i === view.answer ? 'right' : 'wrong') : undefined;
            const n = view.dist?.[i] ?? 0;
            return (
              <div key={i} className="quiz-opt" data-state={state} data-long={optionLong(o)} data-testid={state === 'right' ? 'stage-quiz-right' : undefined}
                style={{ '--opt-bg': look.bg, '--opt-fg': look.fg } as React.CSSProperties}>
                <span className="quiz-key"><span className="qopt-letter">{look.letter}</span><span className="qshape" data-shape={look.shape} aria-hidden="true" /></span>
                <span className="qopt-text">{o}</span>
                {revealed && view.dist && <span className="quiz-dist"><span>{n} 人</span>{total > 0 && <small>{Math.round((n / total) * 100)}%</small>}</span>}
              </div>
            );
          })}
        </div>
      )}
      <div className="stage-foot" data-tab="問答">
        <p className="stage-sub">{view.phase === 'open' ? '用手機作答' : view.phase === 'reveal' ? (view.voided ? '這一題已作廢，不計分' : '公布答案') : '作答時間結束'}</p>
        {share !== null && view.phase !== 'reveal' && (
          <span className="quiz-progress" role="progressbar" aria-label="作答進度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)} data-testid="stage-quiz-progress">
            <span style={{ width: `${share * 100}%` }} />
          </span>
        )}
        {view.count !== undefined && view.phase !== 'reveal' && <p className="stage-sub quiz-count" data-testid="stage-quiz-count">已作答 <strong>{view.count}</strong> 人</p>}
      </div>
    </div>
  );
}
