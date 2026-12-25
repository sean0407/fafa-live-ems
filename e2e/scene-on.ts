import type { Page } from '@playwright/test';
import config from '../playwright.config';

/** 給 test.use：打開立體場景（playwright.config.ts 預設關掉） */
export const SCENE_ON = { launchOptions: { ...config.use!.launchOptions, args: process.env.SCENE_ARGS?.split(' ') ?? [] } };

/** 雲端的電腦沒有顯示卡：把「太慢就不畫」的條件拿掉，用軟體慢慢畫，確定程式本身沒有錯 */
export const drawAnyway = (page: Page) => page.addInitScript(() => {
  const real = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, o?: object) { return real.call(this, kind as '2d', { ...o, failIfMajorPerformanceCaveat: false } as object); } as typeof real;
});

/**
 * 一直當作畫得夠快：要量「動畫演到一半」的版面時用。沒有顯示卡的電腦畫幾秒就會照設計退回平面版，量到的就不是立體版。
 * 每一張都說只過了 16 毫秒。
 */
export const neverSlow = (page: Page) => page.addInitScript(() => {
  const real = window.requestAnimationFrame.bind(window);
  let last = 0, shown = 0;
  window.requestAnimationFrame = (f) => real((now) => { if (now !== last) { last = now; shown = shown ? shown + 16 : now; } f(shown); });
});
