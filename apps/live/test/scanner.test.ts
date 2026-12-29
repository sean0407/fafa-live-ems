import { describe, expect, it } from 'vitest';
import { inAppBrowser } from '@fafa/core';
import { CAMERA_TEXT, cameraProblem } from '../src/camera-problem';
import { visibleRegion } from '../src/Scanner';

describe('App 內建的瀏覽器（AC-UXD-07）', () => {
  it('LINE、Facebook、Instagram、Android WebView 認得出來；Safari、Chrome 不會誤認', () => {
    for (const ua of [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari Line/14.9.0',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/21F79 [FBAN/FBIOS;FBAV/470.0]',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/21F79 Instagram 335.0.0',
      'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/125.0 Mobile Safari/537.36',
    ]) expect(inAppBrowser(ua), ua).toBe(true);
    for (const ua of [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
      'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
    ]) expect(inAppBrowser(ua), ua).toBe(false);
  });
});

describe('相機只辨識畫面上看得到的範圍', () => {
  it('橫的影片放進直的框：左右被裁掉的部分不辨識', () => {
    // 1280×720 的影片用 cover 放進 300×400 的框：高度塞滿，寬度只看得到中間 540
    expect(visibleRegion(1280, 720, 300, 400)).toEqual({ x: 370, y: 0, w: 540, h: 720 });
  });
  it('直的影片放進橫的框：上下被裁掉的部分不辨識', () => {
    expect(visibleRegion(720, 1280, 400, 300)).toEqual({ x: 0, y: 370, w: 720, h: 540 });
  });
  it('比例一樣：整個畫面', () => {
    expect(visibleRegion(1280, 960, 320, 240)).toEqual({ x: 0, y: 0, w: 1280, h: 960 });
  });
  it('還不知道大小時不會算出奇怪的數字', () => {
    expect(visibleRegion(0, 0, 300, 400)).toEqual({ x: 0, y: 0, w: 0, h: 0 });
    expect(visibleRegion(1280, 720, 0, 0)).toEqual({ x: 0, y: 0, w: 1280, h: 720 });
  });
});

describe('相機打不開的原因（AC-CON-23）', () => {
  const chrome = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';
  const of = (name: string, ua = chrome) => cameraProblem(Object.assign(new Error('x'), { name }), ua);
  it('沒有相機、沒允許、被占用、辨識程式載不下來，各是不同的說明', () => {
    expect(of('NotFoundError')).toBe('none');
    expect(of('NotAllowedError')).toBe('denied');
    expect(of('NotReadableError')).toBe('busy');
    expect(of('ReaderFailed')).toBe('reader');
    expect(of('CameraUnsupported')).toBe('unsupported');
    expect(of('TypeError')).toBe('other');
    expect(cameraProblem(null, chrome)).toBe('other');
    expect(new Set(Object.values(CAMERA_TEXT)).size).toBe(Object.keys(CAMERA_TEXT).length);
  });
  it('聊天軟體裡打開的：先請他換瀏覽器，不管錯誤是哪一種', () => {
    expect(of('NotAllowedError', `${chrome} Line/14.9.0`)).toBe('in-app');
  });
});
