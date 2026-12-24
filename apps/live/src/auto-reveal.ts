import { useCallback, useEffect, useRef, useState } from 'react';
import { anchoredNow, autoRevealStep, type AutoRevealStep, type ClockAnchor, type ManualReason } from '@fafa/core';
import type { DrawView } from '@fafa/protocol';

/** 改成手動時告訴操作者為什麼、接下來要做什麼。 */
export const MANUAL_TEXT: Record<ManualReason, string> = {
  stopped: '這一輪不會自動揭曉，準備好再按「揭曉」。',
  control: '主控換過手，這一輪不會自動揭曉，準備好再按「揭曉」。',
  stage: '舞台沒有收到這一輪的畫面，所以不自動揭曉。請先重送到舞台，再按「揭曉」。',
  late: '已經過了自動揭曉的時間（這台剛剛斷線或重新整理過），請自己按「揭曉」。',
  clock: '這台電腦睡眠過，或時間剛剛變動過，這一輪不會自動揭曉，準備好再按「揭曉」。',
};
/** 停用記不進這台瀏覽器（儲存空間被擋或滿了）：要讓操作者知道不能重新整理。 */
export const UNSAVED_TEXT = '這一輪先不自動揭曉，但這個瀏覽器記不住：重新整理後會恢復倒數。準備好再按「揭曉」。';

/** 現在的時間錨點（收到伺服器時間時叫一次）。 */
export const anchorAt = (server: number): ClockAnchor => ({ server, mono: performance.now(), wall: Date.now() });

/**
 * 這一輪不再自動揭曉的記號：stop 是操作者停的，sent 是已經送過揭曉（自己按的、自動送的都算，不管成功沒有）。
 * 同時寫 localStorage（同一台電腦的其他分頁也讀得到）與 sessionStorage（前者被擋或滿了時，這個分頁重新整理還記得）。
 */
type Mark = `${'stop' | 'sent'}:${string}`;
const storeKey = (eventId: string) => `fafa.autostop.${eventId}`;
const stores = (): Storage[] => [() => localStorage, () => sessionStorage].flatMap((get) => { try { return [get()]; } catch { return []; } });
const readMarks = (eventId: string): string[] => stores().flatMap((s) => { try { return s.getItem(storeKey(eventId)) ?? []; } catch { return []; } });
const writeMark = (eventId: string, mark: Mark): boolean =>
  stores().map((s) => { try { s.setItem(storeKey(eventId), mark); return s.getItem(storeKey(eventId)) === mark; } catch { return false; } }).includes(true);
const holds = (marks: readonly string[], id: string) => marks.includes(`stop:${id}`) || marks.includes(`sent:${id}`);

export interface AutoRevealInput {
  eventId: string; draw: DrawView | null; epoch: number | null;
  /** 伺服器時間的錨點；還沒收到過是 null（不倒數）。local：離線進行，用這台電腦自己的時間，每一輪重新取一次錨點 */
  clock: ClockAnchor | 'local' | null;
  unsynced: boolean; online: boolean;
  /** 大螢幕正在放救場畫面 */
  held: boolean;
  /** 救場持續多久才把這一輪改成手動（毫秒）；舞台回報的會慢一點到，等久一點才算 */
  settle: number;
  /** 現在可以送請求（沒有別的請求在跑、面板讀好了） */
  idle: boolean;
  /** still：真的要送出去的前一刻再問一次，回 false 就不送 */
  reveal: (id: string, still: () => boolean) => void;
}

/**
 * 自動揭曉的倒數（規則在 packages/core 的 auto-reveal.ts）。epoch 是 null 表示這台不是主控，不倒數。
 * 時間到了叫 reveal 一次，和按「揭曉」走同一條路；送出中、斷線時等一下，等太久就改成手動。
 */
export function useAutoReveal(input: AutoRevealInput): { step: AutoRevealStep; unsaved: boolean; stop: (id: string) => void; sending: (id: string) => void } {
  const { eventId } = input;
  const spin = input.draw?.phase === 'spinning' ? input.draw : null;
  const id = spin?.id ?? null;
  // 計時器、effect 真的執行時（分頁可能被降速、電腦可能睡過）用的是最新的這一份，不是當時畫面算好的
  const latest = useRef({ ...input, spin });
  latest.current = { ...input, spin };
  const marks = useRef<string[] | null>(null);
  marks.current ??= readMarks(eventId);
  const [unsavedFor, setUnsavedFor] = useState<string | null>(null);
  const [, setTick] = useState(0);
  const redraw = useCallback(() => setTick((n) => n + 1), []);

  const local = useRef<{ id: string; anchor: ClockAnchor } | null>(null);
  const judge = (stopped: boolean): AutoRevealStep => {
    const p = latest.current;
    if (!p.spin || p.clock === null) return { do: 'none' };
    let anchor = p.clock;
    if (anchor === 'local') {
      if (local.current?.id !== p.spin.id) local.current = { id: p.spin.id, anchor: anchorAt(Date.now()) };
      anchor = local.current.anchor;
    }
    return autoRevealStep(p.spin.auto, { now: anchoredNow(anchor, performance.now(), Date.now()), epoch: p.epoch, stopped, unsynced: p.unsynced });
  };
  const step = judge(id !== null && holds(marks.current, id));

  const channel = useRef<BroadcastChannel | null>(null);
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const ch = new BroadcastChannel(storeKey(eventId));
    ch.onmessage = (e: MessageEvent<string>) => { marks.current = [...(marks.current ?? []), String(e.data)].slice(-20); redraw(); };
    channel.current = ch;
    return () => { channel.current = null; ch.close(); };
  }, [eventId, redraw]);

  const put = useCallback((mark: Mark) => {
    marks.current = [...(marks.current ?? []), mark].slice(-20);
    setUnsavedFor(writeMark(eventId, mark) ? null : mark.slice(5));
    channel.current?.postMessage(mark);
    redraw();
  }, [eventId, redraw]);
  const stop = useCallback((which: string) => put(`stop:${which}`), [put]);
  const sending = useCallback((which: string) => put(`sent:${which}`), [put]);

  // 轉動到一半按了救場：這一輪改成手動揭曉，免得名字在救場時跑出來、把救場畫面換掉（AC-RES-08）
  const { held, settle } = input;
  // 隔一下才記：在救場時按「開始」，房間會先說「轉動了」再說「換到抽獎」，那一輪不算在救場裡。這段時間 due 與 still 一樣不會送
  useEffect(() => {
    if (!held || id === null) return;
    const t = setTimeout(() => { if (!(marks.current ?? []).includes(`stop:${id}`)) stop(id); }, settle);
    return () => clearTimeout(t);
  }, [held, settle, id, stop]);

  const counting = step.do === 'wait' || step.do === 'reveal';
  useEffect(() => {
    if (!counting) return;
    const t = setInterval(redraw, 200);
    return () => clearInterval(t);
  }, [counting, id, redraw]);

  const due = step.do === 'reveal' && input.online && input.idle && !held ? id : null;
  useEffect(() => {
    if (due === null) return;
    // 另一個分頁剛停、通知還沒到：直接看存下來的記號
    marks.current = [...new Set([...(marks.current ?? []), ...readMarks(eventId)])];
    const p = latest.current;
    if (p.spin?.id !== due || !p.online || !p.idle || p.held || judge(holds(marks.current, due)).do !== 'reveal') { redraw(); return; }
    sending(due);
    p.reveal(due, () => {
      const now = latest.current;
      return now.spin?.id === due && now.online && !now.held && ![...(marks.current ?? []), ...readMarks(eventId)].includes(`stop:${due}`) && judge(false).do === 'reveal';
    });
  }, [due]);

  return { step, unsaved: unsavedFor !== null && unsavedFor === id, stop, sending };
}
