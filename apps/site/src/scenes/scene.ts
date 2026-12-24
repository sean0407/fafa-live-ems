// 三種場景共用的約定。場景只是背景：畫不出來、還沒載到、或電腦跑不動時，文字和按鈕都照常。

export type Spot = 'hero' | 'draw' | 'offline' | 'price' | 'end';
export interface Scene {
  /** 看到哪一段了 */
  at(spot: Spot): void;
  /** 開始抽：還不知道是誰，ms 之後會叫 won */
  spin(ms: number): void;
  won(name: string, department: string, seq: number): void;
  people(n: number, total: string): void;
  cut(on: boolean): void;
  /** 場景在畫面上才要動，被內容蓋住就停 */
  run(on: boolean): void;
}
export interface Setup { /** 不做動畫，直接畫結果：開了減少動態，或這台電腦跑不動 */ still: boolean; phone: boolean; spots: HTMLElement[]; /** 第一個畫面畫好了 */ ready: () => void }

export const canvas = (host: HTMLElement) => {
  const el = document.createElement('canvas');
  el.className = 'scene';
  el.setAttribute('aria-hidden', 'true');
  host.prepend(el);
  return el;
};

/** 固定的亂數：只用在擺設（衣服顏色、彩紙），抽獎不用這個 */
export const seeded = (seed: number) => { let s = seed; return () => (s = (s * 16807) % 2147483647) / 2147483647; };
export const damp = (a: number, b: number, speed: number, dt: number) => a + (b - a) * (1 - Math.exp(-speed * dt));

/**
 * 一直畫，但是：分頁在背景、場景被蓋住時停；減少動態時只在有變化後畫一小段；
 * 連續 24 張都慢於 45 毫秒（慢於 90 的算四張，慢於 400 的算十二張）就叫 slow 降一級，降到底還慢就改成有變化才畫、直接跳到結果（顯示卡不夠力的電腦，捲動和按鈕不能跟著卡）。
 */
export function ticker(frame: (dt: number, now: number) => void, setup: Setup, slow: (level: number) => boolean) {
  let on = false;
  let until = 0;
  let id = 0;
  let last = 0;
  let late = 0;
  let level = 0;
  /** 跑不動的電腦：有變化時只畫兩三張，馬上還給捲動和按鈕 */
  let heavy = false;
  const loop = (now: number) => {
    id = 0;
    const gap = now - last;
    last = now;
    frame(Math.min(0.05, Math.max(0.001, gap / 1000)), now);
    // 一張要畫一秒以上的電腦也算（停下來再開始時 last 會重設，不會把休息的時間算進來）
    late = gap > 45 ? late + (gap > 400 ? 12 : gap > 90 ? 4 : 1) : 0;
    if (late >= 24 && !heavy) {
      late = 0;
      // 本來就不做動畫的（減少動態）沒有等級可降，直接改成只畫兩三張
      // 慢成這樣（用處理器硬畫）降一級也救不回來，直接降到底
      if (!setup.still && gap > 150 && level === 0) slow((level += 1));
      if (setup.still || !slow((level += 1))) { setup.still = true; heavy = true; until = now + 300; }
    }
    next();
  };
  const next = () => {
    if (id || !on || document.hidden || (setup.still && performance.now() > until)) return;
    id = requestAnimationFrame(loop);
  };
  document.addEventListener('visibilitychange', () => { last = performance.now(); next(); });
  return {
    /** 重新看得到時一定補畫：被蓋住的時候可能換過人 */
    run(v: boolean) { if (v && !on) { last = performance.now(); until = Math.max(until, last + (heavy ? 300 : 1200)); } on = v; next(); },
    /** 有變化：減少動態時也要畫到新的樣子 */
    wake(ms = 1200) { until = performance.now() + (heavy ? 300 : ms); if (!id) last = performance.now(); next(); },
  };
}
