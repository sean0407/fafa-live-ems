import { useEffect, useState } from 'react';
import { DEMO_ROSTER } from '@fafa/core/demo';

// 首屏的抽獎與「按下開始，結果就定了」那一段的紀錄是同一份：在哪裡抽，紀錄都看得到。
// 只在這個瀏覽器的這一頁裡，不送出任何資料；名字是虛構的。

export type Person = (typeof DEMO_ROSTER)[number];
export interface Entry { id: number; at: string; text: string; note: string }
export interface Draws { phase: 'ready' | 'spin' | 'done'; winner: Person | null; log: Entry[]; seq: number }

let spinMs = 1700;
/** 各風格的場景揭曉要多久：聚光燈掃完全場、券落下來、燈牆停下來 */
export const setSpin = (ms: number) => { spinMs = ms; };
let state: Draws = { phase: 'ready', winner: null, log: [], seq: 0 };
/** 已經抽中過的（含作廢的）：和產品一樣不再抽到 */
let used = new Set<string>();
const subs = new Set<() => void>();
export const drawsNow = () => state;
export const watchDraws = (f: (s: Draws) => void) => { subs.add(() => f(state)); };
const set = (next: Partial<Draws>) => { state = { ...state, ...next }; subs.forEach((f) => f()); };

export function useDraws(): Draws {
  const [, tick] = useState(0);
  useEffect(() => { const f = () => tick((n) => n + 1); subs.add(f); return () => { subs.delete(f); }; }, []);
  return state;
}

const clock = () => new Date().toLocaleTimeString('zh-TW', { hour12: false });
let ids = 0;
const line = (text: string, note: string): Entry => ({ id: (ids += 1), at: clock(), text, note });

function random(n: number): number {
  // 丟掉尾端湊不滿的那一段，每個人機會一樣
  const max = Math.floor(0x1_0000_0000 / n) * n;
  const buf = new Uint32Array(1);
  do crypto.getRandomValues(buf); while (buf[0]! >= max);
  return buf[0]! % n;
}

export function draw(redo = false) {
  if (state.phase === 'spin') return;
  const before = state.phase === 'done' ? state.winner : null;
  if (redo && !before) return;
  const add: Entry[] = [];
  if (redo) add.push(line(`作廢：${before!.name}`, '原因：不在場。原本那一筆還在'));
  let pool = DEMO_ROSTER.filter((p) => !used.has(p.employeeNo));
  // 示範名單抽完了：說清楚是重新開始，原本的紀錄留著（剛作廢的那一位這次先不算）
  if (pool.length === 0) {
    used = new Set(redo ? [before!.employeeNo] : []);
    pool = DEMO_ROSTER.filter((p) => !used.has(p.employeeNo));
    add.push(line('示範名單重新開始', `${DEMO_ROSTER.length} 人都抽過了`));
  }
  add.push(redo ? line('重抽頭獎 1 名', `標明是補抽，${pool.length} 人參加`) : line('抽出頭獎 1 名', `${pool.length} 人參加，結果已經決定，還沒公布`));
  const winner = pool[random(pool.length)]!;
  used.add(winner.employeeNo);
  const seq = state.seq + 1;
  set({ phase: 'spin', winner: null, log: [...state.log, ...add], seq });
  setTimeout(() => set({ phase: 'done', winner, log: [...state.log, line(`揭曉：${winner.name}`, winner.department)] }), matchMedia('(prefers-reduced-motion: reduce)').matches ? 300 : spinMs);
}
