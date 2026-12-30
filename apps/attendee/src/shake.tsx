import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ClientMessage, PartyView } from '@fafa/protocol';
import { PARTY_NAMES } from '@fafa/core/party';
import { forceOf, newSense, rowOf, senseShake, SHAKE_EVERY_MS } from '@fafa/core/shake';
import { tableText } from '@fafa/core/seats';
import { useNow, type Restored } from './quiz';

type Ask = { requestPermission?: () => Promise<string> };
/** 要先問過才能用動作感應：iPhone 一定要使用者按一下，新版 Chrome 直接問就會給 */
const mustAsk = () => typeof DeviceMotionEvent !== 'undefined' && typeof (DeviceMotionEvent as unknown as Ask).requestPermission === 'function';
/** 這次開著頁面已經允許過了：下一場不用再按 */
let allowed = false;

/**
 * 手機抖抖樂（AC-GAM-05）：搖手機算次數，不能搖的就點畫面。每秒把「總共幾下」送出去，漏掉一次也沒關係。
 * 時間到就停；真正算數的次數以伺服器收到的為準。
 */
export function ShakeCard({ view, checked, table, restored, offset, online, send, onPad }: {
  view: PartyView; checked: boolean; table: string | null; restored: Restored | null; offset: number; online: boolean; send: (m: ClientMessage) => void; onPad: (on: boolean) => void;
}) {
  const { game, round, phase } = view;
  const id = `${game}:${round}`;
  const [n, setN] = useState(0);
  const count = useRef({ id, n: 0 });
  if (count.current.id !== id) count.current = { id, n: 0 };
  const [ready, setReady] = useState(allowed || !mustAsk());
  const [denied, setDenied] = useState(false);
  useEffect(() => { setN(count.current.n); }, [id]);
  // 先安靜地問一次：不必按就給的手機，不要多一個按鈕；iPhone 會拒絕，再請他按
  useEffect(() => {
    if (ready) return;
    try { void (DeviceMotionEvent as unknown as Required<Ask>).requestPermission().then((r) => { if (r === 'granted') { allowed = true; setReady(true); } }, () => undefined); } catch { /* 要按才能問 */ }
  }, []);
  // 重新整理或換了手機：從伺服器記得的次數接著算；截止時照伺服器算數的
  useEffect(() => {
    if (!restored || restored.game !== game || restored.round !== round) return;
    const live = phase === 'open' || phase === 'closing';
    count.current.n = live ? Math.max(count.current.n, restored.c) : Math.max(0, restored.c);
    setN(count.current.n);
  }, [restored, id]);

  const now = useNow(phase === 'ready' || phase === 'open') + offset;
  const left = (until?: number) => (until ? Math.max(0, Math.ceil((until - now) / 1000)) : 0);
  const waiting = phase === 'ready' || (phase === 'open' && view.at !== undefined && now < view.at);
  const playing = checked && !!table?.trim();
  const pad = playing && phase === 'open' && !waiting && now < (view.end ?? Infinity);
  useLayoutEffect(() => { onPad(pad); }, [pad]);
  useLayoutEffect(() => () => onPad(false), []);
  const add = () => { count.current.n += 1; setN(count.current.n); };

  useEffect(() => {
    if (!pad || !ready) return;
    const sense = newSense();
    const on = (e: DeviceMotionEvent) => { if (senseShake(sense, forceOf(e.acceleration, e.accelerationIncludingGravity), performance.now())) add(); };
    window.addEventListener('devicemotion', on);
    return () => window.removeEventListener('devicemotion', on);
  }, [pad, ready, id]);
  // 時間到之後還會再送：最後那一下可能還在路上
  const sending = playing && online && (phase === 'closing' || (phase === 'open' && !waiting));
  useEffect(() => {
    if (!sending) return;
    const tell = () => { if (count.current.n > 0) send({ t: 'shake', q: round, n: count.current.n }); };
    if (!pad) tell();
    const t = setInterval(tell, SHAKE_EVERY_MS);
    return () => clearInterval(t);
  }, [sending, pad, id]);

  async function ask() {
    try {
      const r = await (DeviceMotionEvent as unknown as Required<Ask>).requestPermission();
      if (r === 'granted') { allowed = true; setReady(true); } else setDenied(true);
    } catch { setDenied(true); }
  }
  const askButton = playing && !ready && !denied && <button type="button" class="primary" onClick={() => void ask()} data-testid="shake-allow">開始（允許動作感應）</button>;

  if (pad) {
    return (
      <section class="card stack quiz-card" data-testid="attendee-party" data-phase={phase} data-pad="">
        <p class="pad-top">
          <span class="pad-q"><span>{PARTY_NAMES.shake}</span><small>{tableText(table!)}</small></span>
          <span class="pad-sec"><span class="sr">剩 </span><b data-testid="party-left">{left(view.end)}</b><i>秒</i></span>
        </p>
        {askButton}
        <button type="button" class="party-button shake-pad" onPointerDown={add} onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) add(); }} data-testid="shake-pad">
          <span>用力搖！</span><b data-testid="shake-count">{n}</b><small>{ready ? '搖不動就一直點這裡' : '一直點這裡也可以'}</small>
        </button>
      </section>
    );
  }
  const mine = rowOf(view.rows ?? [], table);
  let body;
  if (!checked) body = <p style="margin:0">先報到才能玩。</p>;
  else if (!table?.trim()) body = <p style="margin:0" data-testid="shake-no-table">這個遊戲是各桌比賽，你還沒有桌次，請找工作人員幫忙。</p>;
  else if (phase === 'lobby' || waiting) body = (
    <>
      {waiting ? <p class="big" style="margin:0" data-testid="party-ready">{Math.max(1, left(view.at ?? view.readyUntil))} 秒後開始</p> : <p style="margin:0">馬上開始，請拿好手機。</p>}
      {askButton}
      {denied && <p style="margin:0" role="status">沒有允許也能玩：開始後一直點畫面就好。</p>}
    </>
  );
  else if (phase === 'final' || phase === 'ended') body = mine && phase === 'final'
    ? <div class="quiz-result" data-testid="party-result"><p class="quiz-verdict">{mine[0]}第 {mine[2]} 名</p><p>你搖了 {n} 下。</p></div>
    : <p style="margin:0">{phase === 'final' ? '名次在大螢幕上！' : '遊戲結束，謝謝你一起玩！'}</p>;
  else body = <p style="margin:0">時間到！你搖了 {n} 下，看大螢幕公布名次。</p>;
  return (
    <section class="card stack quiz-card" data-testid="attendee-party" data-phase={phase}>
      <p class="muted" style="margin:0">{PARTY_NAMES.shake}</p>
      {body}
    </section>
  );
}
