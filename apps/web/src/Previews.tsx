import { useEffect, useRef, useState } from 'react';
import { DEMO_ROSTER, maskName, TRUE_FALSE, type PublicLook, type PointMode, type PrizeRules, type QuestionKind } from '@fafa/core';
import { optionLook } from '@fafa/core/quiz-look';
import { welcomeName, type WelcomeNames } from '@fafa/core/seat-welcome';
import type { DrawView, QuizView } from '@fafa/protocol';
import { StageDraw } from '@fafa/ui/stage-draw';
import { StageWelcome } from '@fafa/ui/stage-welcome';
import { StageBox } from '@fafa/ui/stage-box';
import { topName } from '@fafa/ui/stage-rules';
import { PhoneBand, PhoneBox, PhonePad, PhonePass } from '@fafa/ui/phone';
import { StageQuiz } from '@fafa/ui/stage-quiz';
import { api } from './supabase';

// 設定獎項與題目時，旁邊同步看到大螢幕（和手機）的樣子。畫面元件和真的舞台是同一份。

export interface PrizeSample { name: string; quantity: number; perDraw: number; provider: string; animation: string; image: string | null; bonus: boolean }
const SPIN_MS = 2200;

/** 這個獎項在大螢幕上的樣子；按「試轉」看動畫。用的是虛構的名字，跟名單、跟真的抽獎都無關。 */
export function PrizePreview({ look, eventName, prize, eligible }: { look: PublicLook; eventName: string; prize: PrizeSample; /** null：現在不知道，畫面上寫「—」 */ eligible: number | null }) {
  const [play, setPlay] = useState<{ n: number; phase: 'ready' | 'spinning' | 'revealed' }>({ n: 0, phase: 'ready' });
  useEffect(() => {
    if (play.phase !== 'spinning') return;
    const t = setTimeout(() => setPlay((p) => ({ ...p, phase: 'revealed' })), SPIN_MS);
    return () => clearTimeout(t);
  }, [play.phase, play.n]);
  // 換了動畫或每次抽幾位：回到「準備抽」，看完整的一次
  useEffect(() => { setPlay((p) => (p.phase === 'ready' ? p : { ...p, phase: 'ready' })); }, [prize.animation, prize.perDraw, prize.quantity]);

  const quantity = Math.max(1, Math.min(5000, Math.floor(prize.quantity) || 1));
  const count = Math.max(1, Math.min(300, quantity, Math.floor(prize.perDraw) || 1));
  const p = { id: 'preview', name: prize.name.trim() || '獎項名稱', animation: prize.animation as 'slot', image: prize.image, quantity, left: quantity, kind: prize.bonus ? 'bonus' as const : 'normal' as const, provider: prize.provider.trim() || null };
  const who = (i: number) => DEMO_ROSTER[(i + play.n * 7) % DEMO_ROSTER.length]!;
  const id = `preview-${play.n}`;
  const draw: DrawView = play.phase === 'ready' ? { phase: 'ready', prize: p, count, eligible: eligible ?? 0 }
    : play.phase === 'spinning' ? { phase: 'spinning', prize: p, count, id, seq: play.n, round: 1, sample: DEMO_ROSTER.map((x) => x.name) }
      : { phase: 'revealed', prize: p, count, id, seq: play.n, round: 1, winners: Array.from({ length: count }, (_, i) => ({ id: `w${i}`, n: who(i).name, d: who(i).department })) };
  return (
    <div className="pv" data-testid="prize-preview" data-phase={play.phase}>
      <StageBox className="pv-stage" look={look} eventName={eventName} tab="抽獎" view="draw" label="大螢幕預覽"><StageDraw draw={draw} plain={look.theme === 'blank'} display={look.winner} pool={eligible === null ? '—' : undefined} /></StageBox>
      <div className="row">
        <button type="button" disabled={play.phase === 'spinning'} onClick={() => setPlay((s) => ({ n: s.n + 1, phase: 'spinning' }))}>{play.phase === 'ready' ? '試轉一次' : play.phase === 'spinning' ? '轉動中…' : '再轉一次'}</button>
        <span className="muted">示意，名字是虛構的</span>
      </div>
    </div>
  );
}

/** 算不出來（斷線、太頻繁）時隔多久再問一次 */
const RETRY_MS = 5000;

/** 現在有幾個人符合這組條件（還沒存也算得出來）。undefined 是還沒算好；null 是現在不能看（有一輪還沒揭曉）；'failed' 是問不到，會自己再問。 */
export function useEligible(eventId: string, rules: PrizeRules | null, prize: string | null, refresh?: number): number | null | undefined | 'failed' {
  // 記住是哪一組條件的答案：條件一改，舊的人數就不能再顯示
  const [got, setGot] = useState<{ body: string; value: number | null | 'failed' } | null>(null);
  const body = rules && JSON.stringify({ rules, prize });
  useEffect(() => {
    if (!body) return;
    let stop = false;
    let t: ReturnType<typeof setTimeout>;
    const ask = () => {
      api<{ eligible: number | null }>(`/events/${eventId}/prizes/eligible`, { method: 'POST', body }).then(
        (r) => { if (!stop) setGot({ body, value: r.eligible }); },
        () => { if (!stop) { setGot({ body, value: 'failed' }); t = setTimeout(ask, RETRY_MS); } },
      );
    };
    t = setTimeout(ask, 200);
    return () => { stop = true; clearTimeout(t); };
  }, [eventId, body, refresh]);
  return got && got.body === body ? got.value : undefined;
}

export interface QuestionSample { kind: QuestionKind; text: string; options: string[]; answer: number; limit: string; points: PointMode; image: string | null }

/** 這一題在大螢幕與手機上的樣子。 */
export function QuestionPreview({ look, eventName, quizName, q, idx, total }: { look: PublicLook; eventName: string; quizName: string; q: QuestionSample; idx: number; total: number }) {
  const [reveal, setReveal] = useState(false);
  const options = (q.kind === 'truefalse' ? [...TRUE_FALSE] : q.options).map((o, i) => o.trim() || `選項 ${optionLook(i, look.theme).letter}`);
  const limit = Math.max(0, Math.floor(Number(q.limit)) || 0);
  const dist = options.map((_, i) => (i === q.answer ? 11 : 3 - (i % 3)));
  const view: QuizView = {
    game: 'preview', name: quizName, total, step: 0, idx, round: 1, phase: reveal ? 'reveal' : 'open', end: limit * 1000,
    q: { kind: q.kind, text: q.text.trim() || '題目', options, limit, points: q.points, image: q.image },
    ...(reveal ? { answer: q.answer, dist } : {}),
  };
  return (
    <div className="pv" data-testid="question-preview" data-idx={idx}>
      <div className="row pv-tabs">
        <strong>第 {idx + 1} 題</strong>
        <button type="button" aria-pressed={!reveal} onClick={() => setReveal(false)}>作答中</button>
        <button type="button" aria-pressed={reveal} onClick={() => setReveal(true)}>公布答案</button>
      </div>
      <StageBox className="pv-stage" look={look} eventName={eventName} tab="問答" view="quiz" label="大螢幕預覽"><StageQuiz view={view} skew={0} theme={look.theme} still /></StageBox>
      {!reveal && <PhoneBox look={look} label="手機預覽" className="pv-phone"><PhonePad look={look} idx={idx} total={total} limit={limit} options={options} /></PhoneBox>}
    </div>
  );
}

export type SelfMode = 'off' | 'static' | 'dynamic';
export type { WelcomeNames };
const GUESTS: [string, string?][] = [['歐陽志強', '阿強'], ['李小華'], ['王小明']];

/** 賓客會看到什麼：歡迎牆和手機。跟著還沒儲存的選擇走；名字是虛構的。 */
export function CheckinPreview({ look, eventName, link, mode, names, counts, seatmap, closed }: {
  /** 活動已經結束：大螢幕沒有 QR、手機不能再報到 */ closed: boolean; look: PublicLook; eventName: string; link: string; mode: SelfMode; names: WelcomeNames; counts: { checkedIn: number; total: number }; seatmap: string | null;
}) {
  // 人數是真的，只有姓名和桌次是示意
  const n = counts.checkedIn;
  const qr = mode !== 'off' && !closed;
  const recent = GUESTS.map(([n, nick]) => welcomeName(names, n, nick)).filter(Boolean);
  return (
    <div className="pv-pair" data-testid="checkin-preview">
      <StageBox className="pv-stage" look={look} eventName={topName('welcome', eventName, look.texts, null, qr)(null)} bare={!!look.layout.welcome} tab="報到" view="welcome" seated={counts.total > 0 ? n / counts.total : 0} aside={qr} label={`大螢幕的歡迎牆：${qr ? '有報到用的 QR' : '沒有 QR'}，${names === 'off' ? '只顯示人數' : names === 'nick' ? '顯示暱稱，沒有的顯示遮起來的姓名' : names === 'masked' ? '顯示遮起來的姓名' : '顯示全名'}`}>
        <StageWelcome qr={{ url: qr ? link : null, checkin: closed ? 'closed' : 'open' }} feed={{ n, total: counts.total, recent }} online title={look.texts.welcome} place={look.layout.welcome} logo={look.logo} />
      </StageBox>
      <PhoneBox look={look} testid="checkin-phone" data={{ 'data-mode': mode }}
        label={closed ? '賓客的手機：活動已經結束' : mode === 'static' ? '賓客的手機：填員工編號和姓名就能報到' : mode === 'dynamic' ? '賓客的手機：要先掃現場大螢幕' : '賓客的手機：請到報到站出示 QR'}>
        <PhoneBand look={look} name={eventName} />
        {mode === 'static' && !closed ? (
          <div className="card stack">
            <strong>報到</strong>
            <span className="pv-field">員工編號<i /></span>
            <span className="pv-field">姓名<i /></span>
            <span className="pv-go">報到</span>
          </div>
        ) : (
          <PhonePass name="王小明" table="12" status={<p>{closed ? '活動已經結束，謝謝參與。領獎請洽現場工作人員。' : mode === 'dynamic' ? '到會場後，用手機的相機掃描大螢幕上的 QR 就能報到。' : '還沒報到，請到報到站出示座位卡上的 QR。'}</p>}>
            {seatmap && <span className="seatmap"><img src={seatmap} alt="" /></span>}
          </PhonePass>
        )}
      </PhoneBox>
      <p className="muted" style={{ margin: 0 }}>示意，姓名和桌次是虛構的。</p>
    </div>
  );
}
