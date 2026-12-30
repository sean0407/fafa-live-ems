import { useEffect, useLayoutEffect, useState } from 'preact/hooks';
import type { ClientMessage, PartyView } from '@fafa/protocol';
import { PARTY_NAMES } from '@fafa/core/party';
import { useNow } from './quiz';

const RESEND_MS = 1_000;

/**
 * 手機的前奏搶答（AC-GAM-08）：前奏一開始就能按，只算第一次。送出去的是「前奏開始後幾毫秒按的」，網路慢不吃虧。
 * 沒收到回應會一直再送，直到伺服器停下來；重複送的伺服器只算一次。
 */
export function SongCard({ view, checked, offset, online, send, onPad }: {
  view: PartyView; checked: boolean; offset: number; online: boolean; send: (m: ClientMessage) => void; onPad: (on: boolean) => void;
}) {
  const { round, phase } = view, song = view.song ?? { total: 0, buzz: false };
  const id = `${view.game}:${round}`;
  const [hit, setHit] = useState<{ id: string; ms: number } | null>(null);
  const mine = hit?.id === id ? hit : null;
  const now = useNow(phase === 'ready' || phase === 'open') + offset;
  const secs = (until?: number) => (until ? Math.max(0, Math.ceil((until - now) / 1000)) : 0);
  const waiting = phase === 'ready' || (phase === 'open' && view.at !== undefined && now < view.at);
  const pad = checked && song.buzz && !song.tried && phase === 'open' && !waiting && now < (view.end ?? Infinity);
  useLayoutEffect(() => { onPad(pad); }, [pad]);
  useLayoutEffect(() => () => onPad(false), []);
  const sending = !!mine && online && (phase === 'open' || phase === 'closing');
  useEffect(() => {
    if (!sending || !mine) return;
    const go = () => send({ t: 'buzz', q: round, ms: mine.ms });
    go();
    const t = setInterval(go, RESEND_MS);
    return () => clearInterval(t);
  }, [sending, id]);
  const press = () => { if (!mine) setHit({ id, ms: Math.max(0, Math.round(Date.now() + offset - (view.at ?? 0))) }); };

  if (pad) {
    return (
      <section class="card stack quiz-card" data-testid="attendee-party" data-phase={phase} data-pad="">
        <p class="pad-top">
          <span class="pad-q"><span>第 <b>{view.no}</b> 首</span><small>聽前奏，猜歌名</small></span>
          <span class="pad-sec"><span class="sr">剩 </span><b data-testid="party-left">{secs(view.end)}</b><i>秒</i></span>
        </p>
        <button type="button" class="party-button shake-pad song-pad" aria-pressed={!!mine} onPointerDown={press} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') press(); }} data-testid="song-pad">
          <b>{mine ? '搶了！' : '搶答'}</b><small role="status">{mine ? '看大螢幕是誰最快' : '知道歌名就按'}</small>
        </button>
      </section>
    );
  }
  let body;
  if (!checked) body = <p style="margin:0">先報到才能玩。</p>;
  else if (phase === 'lobby') body = <p style="margin:0">馬上開始，{song.buzz ? '請拿好手機。' : '知道歌名就舉手。'}</p>;
  else if (waiting) body = <p class="big" style="margin:0" data-testid="party-ready">{Math.max(1, secs(view.at ?? view.readyUntil))} 秒後開始</p>;
  else if (phase === 'reveal') body = <div class="quiz-result" data-testid="party-result"><p>這首是</p><p class="quiz-verdict">{song.title}</p></div>;
  else if (phase === 'final' || phase === 'ended') body = <p style="margin:0">{phase === 'final' ? '名次在大螢幕上！' : '遊戲結束，謝謝你一起玩！'}</p>;
  else if (song.mine) body = <div class="quiz-result" data-testid="party-result"><p class="quiz-verdict">你最快！</p><p>請大聲說出歌名。</p></div>;
  else if (song.tried) body = <p style="margin:0" data-testid="song-tried">這一首你答過了，聽聽別人的答案。</p>;
  else body = <p style="margin:0">{!song.buzz ? '知道歌名就舉手。' : phase === 'closing' ? '看看誰最快…' : '看大螢幕，還有機會。'}</p>;
  return (
    <section class="card stack quiz-card" data-testid="attendee-party" data-phase={phase}>
      <p class="muted" style="margin:0">{PARTY_NAMES.song}</p>
      {body}
    </section>
  );
}
