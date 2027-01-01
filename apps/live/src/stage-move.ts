import { useEffect, useRef, useState } from 'react';

// 設定、彩排、正式之間換的時候，這台電腦上的舞台視窗一起換過去（AC-ONE-07）。
// 控台換場會重新載入，記不得自己開過哪些視窗，所以用同一台電腦的頻道互相認：舞台在，就會回應。

type Message = { t: 'who' } | { t: 'here'; id: string } | { t: 'bye'; id: string } | { t: 'move'; to: string; tk: string };
const open = (eventId: string): BroadcastChannel | null => {
  try { return new BroadcastChannel(`fafa-stage:${eventId}`); } catch { return null; }
};
const ASK_MS = 2_000;
/** 這麼久沒回應就當它關了。視窗被擋住時瀏覽器會放慢計時，但收訊息不受影響 */
const GONE_MS = 7_000;
export const stageUrl = (eventId: string, token: string) => `/live/stage/${eventId}#tk=${encodeURIComponent(token)}`;

/** 舞台這一頭：說自己在；叫它換就換 */
export function useStageFollows(eventId: string): void {
  useEffect(() => {
    const ch = open(eventId);
    if (!ch) return;
    const id = crypto.randomUUID();
    const here: Message = { t: 'here', id };
    // 關掉或重新整理就說一聲：不然同一個視窗會被算成兩個
    const bye = () => ch.postMessage({ t: 'bye', id } satisfies Message);
    window.addEventListener('pagehide', bye);
    ch.onmessage = (e: MessageEvent<Message>) => {
      if (e.data?.t === 'who') ch.postMessage(here);
      if (e.data?.t === 'move') location.href = stageUrl(e.data.to, e.data.tk);
    };
    ch.postMessage(here);
    return () => { window.removeEventListener('pagehide', bye); bye(); ch.close(); };
  }, [eventId]);
}

/** 控台這一頭：這台電腦上開著幾個舞台、叫它們換到另一場 */
export function useStageWindows(eventId: string): { count: () => number; move: (to: string, token: string) => void } {
  const seen = useRef(new Map<string, number>());
  const channel = useRef<BroadcastChannel | null>(null);
  /** 多一個、少一個要重畫，不等下一次剛好重畫 */
  const [, redraw] = useState(0);
  useEffect(() => {
    const ch = open(eventId);
    if (!ch) return;
    channel.current = ch;
    const found = seen.current;
    ch.onmessage = (e: MessageEvent<Message>) => {
      const before = found.size;
      if (e.data?.t === 'here') found.set(e.data.id, Date.now());
      if (e.data?.t === 'bye') found.delete(e.data.id);
      if (found.size !== before) redraw((n) => n + 1);
    };
    const ask = () => ch.postMessage({ t: 'who' } satisfies Message);
    ask();
    const timer = setInterval(ask, ASK_MS);
    return () => { clearInterval(timer); channel.current = null; found.clear(); ch.close(); };
  }, [eventId]);
  return {
    count: () => [...seen.current.values()].filter((at) => Date.now() - at < GONE_MS).length,
    move: (to, tk) => channel.current?.postMessage({ t: 'move', to, tk } satisfies Message),
  };
}
