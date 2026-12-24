import type { Page } from '@playwright/test';
import config from '../playwright.config';

/** 給 test.use：打開立體場景（playwright.config.ts 預設關掉） */
export const SCENE_ON = { launchOptions: { ...config.use!.launchOptions, args: process.env.SCENE_ARGS?.split(' ') ?? [] } };

/** 雲端的電腦沒有顯示卡：把「太慢就不畫」的條件拿掉，用軟體慢慢畫，確定程式本身沒有錯 */
export const drawAnyway = (page: Page) => page.addInitScript(() => {
  const real = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, o?: object) { return real.call(this, kind as '2d', { ...o, failIfMajorPerformanceCaveat: false } as object); } as typeof real;
});
