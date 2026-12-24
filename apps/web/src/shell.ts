/**
 * 後台的程式存在這台電腦上（/app/sw.js，做法見 sw.template.js）：再次打開不必等網路。
 * 有新版時在背景裝好就換；使用者還沒碰過這一頁就直接重新載入成新版，已經在操作的不打斷，下次打開才是新版。
 * hold：這一次不能被重新載入打斷（正在換登入憑證）。
 */
export function startShell(hold: boolean): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  const sw = navigator.serviceWorker;
  // 第一次安裝後接手不算換版
  let controlled = !!sw.controller;
  let touched = false;
  for (const k of ['pointerdown', 'keydown', 'wheel', 'touchstart']) window.addEventListener(k, () => { touched = true; }, { capture: true, passive: true, once: true });
  sw.addEventListener('controllerchange', () => {
    if (controlled && !hold && !touched) location.reload();
    controlled = true;
  });
  // 等這一頁讀完再裝，不和畫面要用的檔案搶網路
  const start = () => { sw.register('/app/sw.js', { scope: '/app/' }).catch(() => undefined); };
  if (document.readyState === 'complete') start(); else window.addEventListener('load', start, { once: true });
}
