import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { claimWebFont, DEMO_ROSTER, maskName, showVars, TRUE_FALSE, type Look, type PointMode, type PrizeRules, type QuestionKind } from '@fafa/core';
import { blendsIn, isLongOption, optionLook } from '@fafa/core/quiz-look';
import type { DrawView, QuizView } from '@fafa/protocol';
import { StageDraw } from '@fafa/ui/stage-draw';
import { StageWelcome } from '@fafa/ui/stage-welcome';
import { StageHall } from '@fafa/ui/stage-hall';
import { StageQuiz } from '@fafa/ui/stage-quiz';
import { api } from './supabase';

// 設定獎項與題目時，旁邊同步看到大螢幕（和手機）的樣子。畫面元件和真的舞台是同一份。

const colors = (look: Look) => ({ ...showVars(look.theme, look.custom ? look.primary : null), '--primary': look.primary, '--primary-text': look.onPrimary }) as CSSProperties;

function StageBox({ look, eventName, tab, view, label, seated = 0.7, aside = false, children }: { look: Look; eventName: string; tab: string; view: 'draw' | 'quiz' | 'welcome'; label: string; /** 宴會廳坐了幾成 */ seated?: number; /** 左邊有 QR：桌子往右讓，和真的舞台一樣 */ aside?: boolean; children: ReactNode }) {
  return (
    <div className="stage-frame pv-stage" role="img" aria-label={label} data-theme={look.theme} data-fonts={claimWebFont(look.theme) ? 'web' : 'system'} data-view={view} data-bg={look.bg ? '' : undefined}
      style={{ ...colors(look), ...(look.bg ? { backgroundImage: `url("${look.bg}")` } : {}) }}>
      <div className="stage-sheet">
        {look.theme === 'roundtable' && <StageHall seated={seated} aside={aside} />}
        <div className="stage-top">
          <div className="stage-top-left"><span className="stage-tab">{tab}</span><span className="stage-ev">{eventName}</span></div>
          {look.logo && <div className="stage-meta"><img className="logo-chip" src={look.logo} alt="" /></div>}
        </div>
        {children}
      </div>
      {look.trial && <span className="stage-marks"><span className="trial-mark">試用</span></span>}
    </div>
  );
}

export interface PrizeSample { name: string; quantity: number; perDraw: number; provider: string; animation: string; image: string | null; bonus: boolean }
const SPIN_MS = 2200;

/** 這個獎項在大螢幕上的樣子；按「試轉」看動畫。用的是虛構的名字，跟名單、跟真的抽獎都無關。 */
export function PrizePreview({ look, eventName, prize, eligible }: { look: Look; eventName: string; prize: PrizeSample; /** null：現在不知道，畫面上寫「—」 */ eligible: number | null }) {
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
      <StageBox look={look} eventName={eventName} tab="抽獎" view="draw" label="大螢幕預覽"><StageDraw draw={draw} display={look.winner} pool={eligible === null ? '—' : undefined} /></StageBox>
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
export function QuestionPreview({ look, eventName, quizName, q, idx, total }: { look: Look; eventName: string; quizName: string; q: QuestionSample; idx: number; total: number }) {
  const [reveal, setReveal] = useState(false);
  const options = (q.kind === 'truefalse' ? [...TRUE_FALSE] : q.options).map((o, i) => o.trim() || `選項 ${optionLook(i, look.theme).letter}`);
  const limit = Math.max(0, Math.floor(Number(q.limit)) || 0);
  const dist = options.map((_, i) => (i === q.answer ? 11 : 3 - (i % 3)));
  const view: QuizView = {
    game: 'preview', name: quizName, total, step: 0, idx, round: 1, phase: reveal ? 'reveal' : 'open', end: limit * 1000,
    q: { kind: q.kind, text: q.text.trim() || '題目', options, limit, points: q.points, image: q.image },
    ...(reveal ? { answer: q.answer, dist } : {}),
  };
  const vars = colors(look) as Record<string, string>;
  const ground = look.bg ? null : vars['--ground'];
  return (
    <div className="pv" data-testid="question-preview" data-idx={idx}>
      <div className="row pv-tabs">
        <strong>第 {idx + 1} 題</strong>
        <button type="button" aria-pressed={!reveal} onClick={() => setReveal(false)}>作答中</button>
        <button type="button" aria-pressed={reveal} onClick={() => setReveal(true)}>公布答案</button>
      </div>
      <StageBox look={look} eventName={eventName} tab="問答" view="quiz" label="大螢幕預覽"><StageQuiz view={view} skew={0} theme={look.theme} still /></StageBox>
      {!reveal && (
        <div className="look-phone att pv-phone" role="img" aria-label="手機預覽" data-theme={look.theme} data-fonts="system" style={{ ...colors(look), ...(look.bgSmall ? { backgroundImage: `url("${look.bgSmall}")` } : {}) }}>
          <div className="quiz-card" data-pad="">
            <p className="pad-top">
              <span className="pad-q"><span>第 <b>{idx + 1}</b>／{total} 題</span><small>題目在大螢幕上</small></span>
              <span className="pad-sec"><b>{limit}</b><i>秒</i></span>
            </p>
            <div className="pad-bar"><span style={{ width: '100%' }} /></div>
            <div className="quiz-buttons" data-n={options.length} data-edge={options.some((_, i) => blendsIn(optionLook(i, look.theme).bg, ground)) ? '' : undefined}>
              {options.map((o, i) => {
                const l = optionLook(i, look.theme);
                return (
                  <span key={i} className="qopt quiz-button" data-long={isLongOption(o) ? '' : undefined} style={{ '--opt-bg': l.bg, '--opt-fg': l.fg } as CSSProperties}>
                    <span className="qopt-letter">{l.letter}</span><span className="qshape" data-shape={l.shape} /><span className="qopt-text">{o}</span>
                  </span>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * 拖拉換順序：抓著把手上下拖，放開才存。拖的時候只換顯示的位置（CSS order），不搬動元素，手指拖到一半才不會斷掉。
 * 不能拖的人（鍵盤、報讀軟體）用旁邊的 ↑↓。
 */
export function useReorder(ids: string[], onDrop: (ids: string[]) => void) {
  const [drag, setDrag] = useState<{ id: string; order: string[] } | null>(null);
  const now = useRef(drag);
  now.current = drag;
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);
  const latest = useRef(ids);
  latest.current = ids;
  const drop = useRef(onDrop);
  drop.current = onDrop;
  // 拖到一半清單變了（別人刪了一個、新增了一個）：以現在的清單為準，不會弄丟也不會多出來
  const settle = (order: string[]) => [...order.filter((x) => latest.current.includes(x)), ...latest.current.filter((x) => !order.includes(x))];
  const order = drag ? settle(drag.order) : ids;
  function start(id: string, e: React.PointerEvent<HTMLElement>) {
    if (e.button !== 0 || stop.current) return;
    e.preventDefault();
    const list = e.currentTarget.closest('[data-reorder]')!;
    setDrag({ id, order: ids });
    // 只跟著按下去的那一根手指；另一根手指或手掌碰到不算
    const { pointerId, clientY: from } = e;
    let y = from;
    let moved = false;
    const place = () => {
      const cur = now.current;
      if (!cur) return;
      // 清單收起來了（按了上一頁、換了分頁）：不換
      if (list.getClientRects().length === 0) { cancel(); return; }
      const boxes = Array.from(list.children).map((el) => ({ id: (el as HTMLElement).dataset.id!, box: el.getBoundingClientRect() })).filter((x) => x.id !== id);
      // 手指在哪幾個的中線以下，就排在它們後面
      const before = boxes.filter((x) => y > x.box.top + x.box.height / 2).map((x) => x.id);
      const rest = cur.order.filter((x) => x !== id);
      const next = [...rest.filter((x) => before.includes(x)), id, ...rest.filter((x) => !before.includes(x))];
      if (next.join() !== cur.order.join()) setDrag({ id, order: next });
    };
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      y = ev.clientY;
      // 真的動了才算拖：按著靠邊的把手不動，畫面不會自己捲
      moved ||= Math.abs(y - from) > 4;
      if (moved) place();
    };
    // 拖到畫面上下緣時自動捲動，清單比畫面長也拖得到
    const EDGE = 90;
    const scroll = setInterval(() => {
      const by = !moved ? 0 : y < EDGE ? -12 : y > innerHeight - EDGE ? 12 : 0;
      if (by) { scrollBy(0, by); place(); }
    }, 16);
    const end = (keep: boolean) => () => {
      stop.current?.();
      const cur = now.current;
      setDrag(null);
      const next = keep && cur ? settle(cur.order) : null;
      if (next && next.join() !== latest.current.join()) drop.current(next);
    };
    const cancel = end(false), finish = end(true);
    const up = (ev: PointerEvent) => { if (ev.pointerId === pointerId) finish(); };
    const lost = (ev: PointerEvent) => { if (ev.pointerId === pointerId) cancel(); };
    const esc = (ev: KeyboardEvent) => { if (ev.key === 'Escape') cancel(); };
    stop.current = () => {
      clearInterval(scroll);
      removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', lost); removeEventListener('popstate', cancel); removeEventListener('keydown', esc);
      stop.current = null;
    };
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', lost); addEventListener('popstate', cancel); addEventListener('keydown', esc);
  }
  return {
    item: (id: string) => ({ 'data-id': id, 'data-dragging': drag?.id === id || undefined, style: { order: order.indexOf(id) } }),
    grip: (id: string) => <span className="grip" aria-hidden="true" data-testid="grip" title="拖動換順序" onPointerDown={(e) => start(id, e)} />,
  };
}

export type SelfMode = 'off' | 'static' | 'dynamic';
export type WelcomeNames = 'off' | 'masked' | 'full';
const GUESTS = ['歐陽志強', '李小華', '王小明'];

/** 賓客會看到什麼：歡迎牆和手機。跟著還沒儲存的選擇走；名字是虛構的。 */
export function CheckinPreview({ look, eventName, link, mode, names, counts, seatmap, closed }: {
  /** 活動已經結束：大螢幕沒有 QR、手機不能再報到 */ closed: boolean; look: Look; eventName: string; link: string; mode: SelfMode; names: WelcomeNames; counts: { checkedIn: number; total: number }; seatmap: string | null;
}) {
  // 人數是真的，只有姓名和桌次是示意
  const n = counts.checkedIn;
  const qr = mode !== 'off' && !closed;
  const recent = names === 'off' ? [] : names === 'masked' ? GUESTS.map(maskName) : GUESTS;
  return (
    <div className="pv-pair" data-testid="checkin-preview">
      <StageBox look={look} eventName={eventName} tab="報到" view="welcome" seated={counts.total > 0 ? n / counts.total : 0} aside={qr} label={`大螢幕的歡迎牆：${qr ? '有報到用的 QR' : '沒有 QR'}，${names === 'off' ? '只顯示人數' : names === 'masked' ? '顯示遮起來的姓名' : '顯示全名'}`}>
        <StageWelcome qr={{ url: qr ? link : null, checkin: closed ? 'closed' : 'open' }} feed={{ n, total: counts.total, recent }} online />
      </StageBox>
      {/* 和參加者手機頁同一份樣式（packages/ui 的 phone.css） */}
      <div className="look-phone att" role="img" aria-label={closed ? '賓客的手機：活動已經結束' : mode === 'static' ? '賓客的手機：填員工編號和姓名就能報到' : mode === 'dynamic' ? '賓客的手機：要先掃現場大螢幕' : '賓客的手機：請到報到站出示 QR'} data-testid="checkin-phone" data-mode={mode} data-theme={look.theme} data-fonts="system"
        style={{ ...colors(look), ...(look.bgSmall ? { backgroundImage: `url("${look.bgSmall}")` } : {}) }}>
        <div className="look-band">{look.logo && <img className="logo-chip" src={look.logo} alt="" />}<p>{eventName}</p></div>
        {mode === 'static' && !closed ? (
          <div className="card stack">
            <strong>報到</strong>
            <span className="pv-field">員工編號<i /></span>
            <span className="pv-field">姓名<i /></span>
            <span className="pv-go">報到</span>
          </div>
        ) : (
          <div className="pass">
            <div className="pass-a">
              <div className="pass-status"><p style={{ margin: 0 }}>{closed ? '活動已經結束，謝謝參與。領獎請洽現場工作人員。' : mode === 'dynamic' ? '到會場後，用手機的相機掃描大螢幕上的 QR 就能報到。' : '還沒報到，請到報到站出示座位卡上的 QR。'}</p></div>
              <p className="pass-name">王小明，你好</p>
            </div>
            <div className="pass-b"><p className="pass-label">桌次</p><p className="big pass-table" style={{ '--u': '1.2' } as CSSProperties}>12</p></div>
            {seatmap && <span className="seatmap"><img src={seatmap} alt="" /></span>}
          </div>
        )}
      </div>
      <p className="muted" style={{ margin: 0 }}>示意，姓名和桌次是虛構的。</p>
    </div>
  );
}
