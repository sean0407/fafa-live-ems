import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ClientMessage, QuizResult, QuizView } from '@fafa/protocol';
import { optionLook } from '@fafa/core/quiz-look';
import { blendsIn, isLongOption } from './fit';

/** 作答送出後多久沒收到確認就再送一次（同一個編號，伺服器只算第一個）。 */
const RESEND_MS = 2_000;
/** 校時送幾次，取往返最短的那一次。 */
const TIME_PINGS = 3;

/** 作答的回覆：ok 收到了；no 不收（太晚或不是作答中）；retry 伺服器暫時存不了，要再送。 */
export type AnswerAck = { id: string; kind: 'ok' | 'no' | 'retry'; why?: 'late' | 'closed' };

/**
 * 校時：連上之後送幾次 time，用往返最短的那一次估「伺服器時間減手機時間」。
 * 倒數和作答時間都用這個換算，所以手機的時鐘不準也沒關係。
 */
export function useClockSync(send: (m: ClientMessage) => void, online: boolean) {
  const [offset, setOffset] = useState(0);
  const best = useRef<number | null>(null);
  useEffect(() => {
    if (!online) return;
    best.current = null;
    const timers = Array.from({ length: TIME_PINGS }, (_, i) => setTimeout(() => send({ t: 'time', c: Date.now() }), i * 300));
    // 一次都沒收到回覆（訊息掉了）：每隔幾秒再問，最多問到 10 次；不然時鐘不準的手機會晚出現按鈕
    let tries = 0;
    const retry = setInterval(() => {
      if (best.current !== null || tries >= 10) { clearInterval(retry); return; }
      tries += 1;
      send({ t: 'time', c: Date.now() });
    }, 3_000);
    return () => { timers.forEach(clearTimeout); clearInterval(retry); };
  }, [online, send]);
  const onTime = (c: number, s: number) => {
    const rtt = Date.now() - c;
    if (rtt < 0 || rtt > 10_000) return;
    if (best.current !== null && rtt >= best.current) return;
    best.current = rtt;
    setOffset(s - c - rtt / 2);
  };
  return { offset, onTime };
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    // 一進入倒數就先對時，不要先閃一下上一次留下的時間
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

interface Pending { game: string; round: number; c: number; id: string; ms: number; state: 'sending' | 'ok' | 'no'; why?: 'late' | 'closed' }
/** 伺服器說這支手機（這個人）在這一題已經選了 c。 */
export interface Restored { game: string; round: number; c: number }

// 存的名稱帶人與場次：同一個分頁換人開別人的連結、換到別場活動（或下一場問答），都不會讀到別人或上一場的答案
const keyOf = (who: string, game: string, round: number) => `fafa-quiz-${who}-${game}-${round}`;
const saved = (who: string, game: string, round: number): Pending | null => {
  try { const v = sessionStorage.getItem(keyOf(who, game, round)); return v ? (JSON.parse(v) as Pending) : null; } catch { return null; }
};
const save = (who: string, p: Pending) => { try { sessionStorage.setItem(keyOf(who, p.game, p.round), JSON.stringify(p)); } catch { /* 無痕模式存不了也沒關係 */ } };

/**
 * 手機的問答（AC-QUZ-02、03）：只有選項按鈕（字母、形狀、顏色、文字），題目看大螢幕。
 * 按下去就送出，不能改；網路不穩時同一個答案會自動重送，伺服器只算第一個。
 * 公布答案時顯示自己這題對不對、得幾分、目前第幾名。
 */
export function QuizCard({ who, view, result, ack, restored, offset, online, send, newId, theme, ground, onPad }: {
  who: string; view: QuizView; result: QuizResult | null; ack: AnswerAck | null; restored?: Restored | null; offset: number; online: boolean;
  send: (m: ClientMessage) => void; newId: () => string;
  /** 這場活動的主題：選項的四個顏色每個主題一組 */
  theme?: string;
  /** 答案鈕後面那片底的顏色（有背景圖時不給）：跟某一顆的顏色太接近時，那一顆加邊線 */
  ground?: string | null;
  /** 現在是不是「只剩答案鈕」的作答畫面：頁面照這個把其他東西收起來 */
  onPad?: (on: boolean) => void;
}) {
  const [mine, setMine] = useState<Pending | null>(() => saved(who, view.game, view.round));
  const round = view.round;
  const game = view.game;
  useEffect(() => { setMine((m) => (m && m.game === game && m.round === round ? m : saved(who, game, round))); }, [game, round]);
  // 重新連上（或換了手機）：伺服器已經收下這一題的答案，就照它顯示；手機上沒有存到的時候也看得到
  useEffect(() => {
    if (!restored || restored.game !== game || restored.round !== round) return;
    setMine((m) => {
      // 伺服器收下的為準（本機記的是別的選項、或以為沒送到，都改成伺服器的）
      if (m && m.game === game && m.round === round && m.state === 'ok' && m.c === restored.c) return m;
      const next: Pending = { game, round, c: restored.c, id: m?.id ?? 'restored', ms: m?.ms ?? 0, state: 'ok' };
      save(who, next);
      return next;
    });
  }, [restored, game, round]);
  // 回覆對上目前這個答案才算
  useEffect(() => {
    if (!ack || !mine || ack.id !== mine.id || mine.state !== 'sending' || ack.kind === 'retry') return;
    const next: Pending = { ...mine, state: ack.kind === 'ok' ? 'ok' : 'no', ...(ack.why ? { why: ack.why } : {}) };
    setMine(next);
    save(who, next);
  }, [ack]);
  // 還沒收到確認：每隔一下、或連線回來時，用同一個編號再送
  const collecting = view.phase === 'open' || view.phase === 'closing';
  const sending = mine?.state === 'sending' && mine.game === game && mine.round === round && collecting;
  // 伺服器說「再送一次」也照這個節奏（每 2 秒），不會一收到就立刻連送
  useEffect(() => {
    if (!sending || !online || !mine) return;
    const again = () => send({ t: 'answer', q: mine.round, c: mine.c, id: mine.id, ms: mine.ms });
    again();
    const t = setInterval(again, RESEND_MS);
    return () => clearInterval(t);
  }, [sending, online, mine?.id]);

  const now = useNow(view.phase === 'ready' || view.phase === 'open') + offset;
  const left = (until?: number) => (until ? Math.max(0, Math.ceil((until - now) / 1000)) : 0);
  const q = view.q;
  const answered = mine && mine.game === game && mine.round === round ? mine : null;

  function choose(c: number) {
    if (answered || view.phase !== 'open' || view.at === undefined || Date.now() + offset < view.at) return;
    const p: Pending = { game, round, c, id: newId(), ms: Math.max(0, Math.round(Date.now() + offset - view.at)), state: 'sending' };
    setMine(p);
    save(who, p);
  }

  const head = view.idx >= 0 ? `問答・第 ${view.idx + 1}／${view.total} 題` : `問答・${view.name}`;
  // 題目已經出現、還沒選：整頁只留題號、倒數與答案鈕
  const pad = view.phase === 'open' && !!q && !answered && !(view.at !== undefined && now < view.at);
  // 畫面畫出來之前就告訴外層（整頁要一起換成作答版），不然會先閃一格「按鈕擠在報到卡中間」
  useLayoutEffect(() => { onPad?.(pad); }, [pad]);
  useLayoutEffect(() => () => onPad?.(false), []);
  let body;
  if (view.phase === 'lobby') body = <p style="margin:0">問答快開始了，題目會出在大螢幕上，用這支手機作答。</p>;
  else if (view.phase === 'ready' || (view.phase === 'open' && view.at !== undefined && now < view.at && !answered)) {
    body = <p class="big" style="margin:0" data-testid="quiz-ready">{Math.max(1, left(view.at ?? view.readyUntil))} 秒後出題</p>;
  }
  else if (view.phase === 'ended') body = <p style="margin:0">問答結束，謝謝參與！{result && result.game === view.game && result.r !== null ? `你是第 ${result.r} 名，共 ${result.s} 分。` : ''}</p>;
  else if (view.phase === 'open' && q && !answered) {
    body = (
      <>
        <p class="pad-top" data-testid="quiz-left">
          <span class="pad-q"><span>{view.idx >= 0 ? <>第 <b>{view.idx + 1}</b>／{view.total} 題</> : view.name}</span><small>題目在大螢幕上</small></span>
          <span class="pad-sec"><span class="sr">剩 </span><b>{left(view.end)}</b><i>秒</i></span>
        </p>
        <div class="pad-bar" aria-hidden="true"><span style={{ width: `${view.end && view.at && view.end > view.at ? Math.max(0, Math.min(100, ((view.end - now) / (view.end - view.at)) * 100)) : 0}%` }} /></div>
        {/* 有任何一顆跟整頁的底分不開，四顆就一起加邊線（只加一顆看起來像被選中） */}
        <div class="quiz-buttons" data-n={q.options.length} data-edge={q.options.some((_, i) => blendsIn(optionLook(i, theme).bg, ground)) ? '' : undefined}>
          {q.options.map((o, i) => {
            const look = optionLook(i, theme);
            return (
              <button key={i} type="button" class="qopt quiz-button" data-long={isLongOption(o) ? '' : undefined} style={{ '--opt-bg': look.bg, '--opt-fg': look.fg }}
                onClick={() => choose(i)} aria-label={`選 ${look.letter}：${o}`} data-testid="quiz-option">
                <span class="qopt-letter">{look.letter}</span>
                <span class="qshape" data-shape={look.shape} aria-hidden="true" />
                <span class="qopt-text">{o}</span>
              </button>
            );
          })}
        </div>
      </>
    );
  } else {
    // 已作答、時間到、公布答案、排行榜、頒獎台
    const chosen = answered && q ? optionLook(answered.c, theme) : null;
    const mineResult = result && result.game === view.game && result.idx === view.idx ? result : null;
    const showResult = mineResult && (view.phase === 'reveal' || view.phase === 'board' || view.phase === 'podium');
    body = (
      <>
        {answered && q && chosen && (
          <p style="margin:0" data-testid="quiz-chosen" data-state={answered.state}>
            你選了 <strong>{chosen.letter}　{q.options[answered.c]}</strong>
            {answered.state === 'sending' ? '（送出中…）' : answered.state === 'no' ? (answered.why === 'late' ? '（太晚了，這次不算，請等下一題）' : '（這一題已經結束，沒有算到，請等下一題）') : '（已送出）'}
          </p>
        )}
        {!answered && (view.phase === 'closing' || view.phase === 'closed') && <p style="margin:0">時間到，這一題你沒有作答。請看大螢幕，等下一題。</p>}
        {(view.phase === 'open' || view.phase === 'closing' || view.phase === 'closed') && answered && <p class="muted" style="margin:0">等主持人公布答案。</p>}
        {showResult && (
          <div class="quiz-result" data-testid="quiz-result" data-ok={mineResult.voided ? 'void' : String(mineResult.ok)}>
            <p class="quiz-verdict">{mineResult.voided ? '這一題作廢，不計分' : mineResult.ok === true ? '答對了！' : mineResult.ok === false ? '答錯了' : '沒有作答'}</p>
            <p style="margin:0">這題 +{mineResult.p} 分・總分 <strong data-testid="quiz-score">{mineResult.s}</strong> 分{mineResult.r !== null ? `・目前第 ${mineResult.r} 名` : ''}</p>
          </div>
        )}
        {view.phase === 'reveal' && view.answer !== undefined && q && mineResult?.ok !== true && <p style="margin:0" data-testid="quiz-correct">正確答案是 {optionLook(view.answer, theme).letter}　{q.options[view.answer]}</p>}
      </>
    );
  }
  return (
    <section class="card stack quiz-card" data-testid="attendee-quiz" data-phase={view.phase} data-pad={pad ? '' : undefined}>
      {!pad && <p class="muted" style="margin:0">{head}</p>}
      {body}
    </section>
  );
}
