import { useEffect, useLayoutEffect, useState } from 'preact/hooks';
import type { ClientMessage, PartyView } from '@fafa/protocol';
import { choiceText, HAND_ART, HANDS, PARTY_NAMES } from '@fafa/core/party';
import { useNow, type AnswerAck, type Restored } from './quiz';

const RESEND_MS = 2_000;
interface Pick { game: string; round: number; c: number; id: string; state: 'sending' | 'ok' | 'no' }

function Hand({ i }: { i: number }) {
  const art = HAND_ART[i]!;
  return <svg viewBox="0 0 100 100" class="hand" aria-hidden="true"><path d={art.bars} class="hand-bar" /><path d={art.palm} /><path d={art.cuts} class="hand-cut" /></svg>;
}

/**
 * 手機的團康遊戲：猜拳三顆大按鈕、猜號碼一排號碼（AC-GAM-03、04）。時間到之前都能改，以最後一次為準。
 * 還沒報到不能玩（伺服器也不算）；淘汰了就請坐下，看大螢幕。
 */
export function PartyCard({ view, checked, ack, restored, offset, online, send, newId, onPad }: {
  view: PartyView; checked: boolean; ack: AnswerAck | null; restored: Restored | null; offset: number; online: boolean;
  send: (m: ClientMessage) => void; newId: () => string; onPad: (on: boolean) => void;
}) {
  const [mine, setMine] = useState<Pick | null>(null);
  const { game, round, phase } = view;
  const pick = mine && mine.game === game && mine.round === round ? mine : null;
  // 重新連上：照伺服器存的顯示；剛按、還在送的那一次比較新，不蓋掉
  useEffect(() => {
    if (!restored || restored.game !== game || restored.round !== round || pick?.state === 'sending') return;
    setMine({ game, round, c: restored.c, id: 'restored', state: 'ok' });
  }, [restored, game, round]);
  useEffect(() => {
    if (!ack || !pick || ack.id !== pick.id || pick.state !== 'sending' || ack.kind === 'retry') return;
    setMine({ ...pick, state: ack.kind === 'ok' ? 'ok' : 'no' });
  }, [ack]);
  const sending = pick?.state === 'sending' && (phase === 'open' || phase === 'closing');
  useEffect(() => {
    if (!sending || !online || !pick) return;
    const again = () => send({ t: 'answer', q: pick.round, c: pick.c, id: pick.id });
    again();
    const t = setInterval(again, RESEND_MS);
    return () => clearInterval(t);
  }, [sending, online, pick?.id]);

  const now = useNow(phase === 'ready' || phase === 'open') + offset;
  const left = (until?: number) => (until ? Math.max(0, Math.ceil((until - now) / 1000)) : 0);
  const waiting = phase === 'ready' || (phase === 'open' && view.at !== undefined && now < view.at);
  const playing = checked && view.in !== false;
  const pad = playing && phase === 'open' && !waiting && now < (view.end ?? Infinity);
  useLayoutEffect(() => { onPad(pad); }, [pad]);
  useLayoutEffect(() => () => onPad(false), []);
  const rps = view.kind === 'rps';
  const choose = (c: number) => { if (pick?.c === c && pick.state !== 'no') return; setMine({ game, round, c, id: newId(), state: 'sending' }); };

  if (pad) {
    return (
      <section class="card stack quiz-card" data-testid="attendee-party" data-phase={phase} data-pad="">
        <p class="pad-top">
          <span class="pad-q"><span>第 <b>{view.no}</b> 輪</span><small data-testid="party-chosen" data-state={pick?.state} role="status">{!pick ? (rps ? '選一個' : '猜一個號碼') : pick.state === 'sending' ? '送出中…' : pick.state === 'no' ? '沒送出去，請再按一次' : `已選${rps ? '' : ' '}${choiceText(view.kind, pick.c)}，還能改`}</small></span>
          <span class="pad-sec"><span class="sr">剩 </span><b data-testid="party-left">{left(view.end)}</b><i>秒</i></span>
        </p>
        <div class="party-buttons" data-kind={view.kind} data-n={view.n}>
          {Array.from({ length: view.n }, (_, i) => (
            <button key={i} type="button" class="party-button" aria-pressed={pick?.c === i} onClick={() => choose(i)} data-testid="party-option">
              {rps ? <><Hand i={i} /><span>{HANDS[i]}</span></> : <b>{i + 1}</b>}
            </button>
          ))}
        </div>
      </section>
    );
  }
  const mineText = pick && pick.state !== 'no' ? `你${rps ? '出' : '猜 '}${choiceText(view.kind, pick.c)}` : '這一輪你沒有選';
  let body;
  if (!checked) body = <p style="margin:0">先報到才能玩。</p>;
  else if (phase === 'lobby') body = <p style="margin:0">馬上開始，請拿好手機。</p>;
  else if (phase === 'final' || phase === 'ended') body = phase === 'final' && view.in ? <p class="quiz-verdict" style="margin:0">恭喜！你留到最後</p> : <p style="margin:0">{phase === 'final' ? '贏家在大螢幕上，給他們一點掌聲！' : '遊戲結束，謝謝你一起玩！'}</p>;
  else if (phase === 'reveal' && view.sys !== undefined && (pick || view.in || view.no === 1)) {
    const sysText = rps ? `系統出${HANDS[view.sys]}` : `號碼是 ${view.sys + 1}`;
    body = (
      <div class="quiz-result" data-testid="party-result" data-ok={view.void ? 'void' : String(!!view.in)}>
        <p class="quiz-verdict">{view.void ? '這一輪不算，再來一次' : view.in ? '你留下來了！' : '請坐下'}</p>
        <p>{mineText}，{sysText}。</p>
      </div>
    );
  }
  else if (view.in === false) body = <p style="margin:0" data-testid="party-out">這一場請先坐著看，下一場再一起玩。</p>;
  else if (waiting) body = <p class="big" style="margin:0" data-testid="party-ready">{Math.max(1, left(view.at ?? view.readyUntil))} 秒後開始</p>;
  else body = <p style="margin:0">{mineText}，等主持人公布。</p>;
  return (
    <section class="card stack quiz-card" data-testid="attendee-party" data-phase={phase}>
      <p class="muted" style="margin:0">{PARTY_NAMES[view.kind]}{view.no > 0 && phase !== 'final' && phase !== 'ended' ? `・第 ${view.no} 輪` : ''}</p>
      {body}
    </section>
  );
}
