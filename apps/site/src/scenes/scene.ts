import type { Still } from '@fafa/scenes/kit';

// 官網三種場景共用的約定。場景只是背景：畫不出來、還沒載到、或電腦跑不動時，文字和按鈕都照常。
// 會動的模型本身在 packages/scenes，和現場大螢幕用的是同一份。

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
export interface Setup extends Still { phone: boolean; spots: HTMLElement[]; /** 第一個畫面畫好了 */ ready: () => void }
