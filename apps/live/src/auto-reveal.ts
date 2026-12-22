import { useCallback, useEffect, useRef, useState } from 'react';
import { autoRevealStep, type AutoRevealStep, type ManualReason } from '@fafa/core';
import type { DrawView } from '@fafa/protocol';

/** 改成手動時告訴操作者為什麼、接下來要做什麼。 */
export const MANUAL_TEXT: Record<ManualReason, string> = {
  stopped: '這一輪不會自動揭曉，準備好再按「揭曉」。',
  control: '主控換過手，這一輪不會自動揭曉，準備好再按「揭曉」。',
  stage: '舞台沒有收到這一輪的畫面，所以不自動揭曉。請先重送到舞台，再按「揭曉」。',
  late: '已經過了自動揭曉的時間（這台剛剛斷線或重新整理過），請自己按「揭曉」。',
  clock: '這台電腦的時間剛剛變動過，這一輪不會自動揭曉，準備好再按「揭曉」。',
};

/** 停下自動揭曉的是哪一輪：記在這台電腦，重新整理、同一台開兩個控台視窗都算數。存不了就只算這個視窗。 */
const storeKey = (eventId: string) => `fafa.autostop.${eventId}`;
const readStopped = (eventId: string): string | null => { try { return localStorage.getItem(storeKey(eventId)); } catch { return null; } };

/**
 * 自動揭曉的倒數（規則在 packages/core 的 auto-reveal.ts）。epoch 是 null 表示這台不是主控，不倒數。
 * 時間到了叫 reveal 一次，和按「揭曉」走同一條路；ready 是 false（送出中、斷線）時等一下，等太久就改成手動。
 */
export function useAutoReveal({ eventId, draw, epoch, skew, unsynced, ready, reveal }: {
  eventId: string; draw: DrawView | null; epoch: number | null;
  /** 伺服器時間減這台電腦的時間（毫秒） */
  skew: number; unsynced: boolean; ready: boolean; reveal: (id: string) => void;
}): { step: AutoRevealStep; stop: (id: string) => void } {
  const spinning = draw?.phase === 'spinning' ? draw : null;
  const id = spinning?.id ?? null;
  const [stopped, setStopped] = useState<string | null>(() => readStopped(eventId));
  /** 這個視窗已經送過揭曉的那一輪（自己按的也算）：不管成功沒有，都不再自動送第二次 */
  const sent = useRef<string | null>(null);
  const [, setTick] = useState(0);
  const step = autoRevealStep(spinning?.auto, { now: Date.now() + skew, epoch, stopped: id !== null && (stopped === id || sent.current === id), unsynced });

  const counting = step.do === 'wait' || step.do === 'reveal';
  useEffect(() => {
    if (!counting) return;
    const t = setInterval(() => setTick((n) => n + 1), 200);
    return () => clearInterval(t);
  }, [counting, id]);

  // 同一台電腦的另一個控台視窗按了「先不要自動揭曉」
  useEffect(() => {
    const on = (e: StorageEvent) => { if (e.key === storeKey(eventId)) setStopped(e.newValue); };
    window.addEventListener('storage', on);
    return () => window.removeEventListener('storage', on);
  }, [eventId]);

  const due = step.do === 'reveal' && ready ? id : null;
  useEffect(() => {
    if (due === null || sent.current === due) return;
    // 送出前再看一次：另一個視窗剛按了停，通知可能還沒到
    if (readStopped(eventId) === due) { setStopped(due); return; }
    sent.current = due;
    reveal(due);
  }, [due]);

  const stop = useCallback((which: string) => {
    sent.current = which;
    setStopped(which);
    try { localStorage.setItem(storeKey(eventId), which); } catch { /* 存不了就只算這個視窗 */ }
  }, [eventId]);
  return { step, stop };
}
