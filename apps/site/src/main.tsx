import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import type { ComponentType } from 'react';
import { Hero, Log } from './hero';
import { Offline } from './offline';
import { Keep, Price } from './numbers';
import { Run, Score, Stations } from './planner';
import { startStage } from './stage';

// 官網的互動。網頁先由伺服器輸出完整的文字與圖片，這裡只把有 data-play 的區塊換成能操作的；
// 載不到這支程式時，原本的內容都還在。首屏先接上，大螢幕與手機的示範捲到附近才載入。

function mount(name: string, View: ComponentType) {
  const el = document.querySelector<HTMLElement>(`[data-play="${name}"]`);
  if (!el) return;
  el.textContent = '';
  el.dataset.on = '';
  const at = createRoot(el);
  flushSync(() => at.render(<View />));
}
mount('hero', Hero);
mount('log', Log);
mount('offline', Offline);
mount('price', Price);
mount('keep', Keep);
mount('stations', Stations);
mount('score', Score);
mount('run', Run);
startStage();

/** 剛按過的頁內連結（看價格）：平滑捲動的終點在按下去那一刻就算好了，中途換上示範會停在錯的地方 */
let jump: { to: Element; at: number } | null = null;
document.addEventListener('click', (e) => {
  const link = e.target instanceof Element ? e.target.closest('a[href*="#"]') : null;
  const to = link && document.getElementById(new URL((link as HTMLAnchorElement).href).hash.slice(1));
  jump = to ? { to, at: Date.now() } : null;
});
addEventListener('wheel', () => { jump = null; }, { passive: true });
addEventListener('touchmove', () => { jump = null; }, { passive: true });

/** 換上去的示範比原本的圖片高或矮：把畫面固定在正在看的那一段。多數瀏覽器自己會做，不會的才在這裡做，兩邊都做反而會跳 */
function hold(change: () => void) {
  const auto = CSS.supports('overflow-anchor', 'auto');
  const seen = [...document.querySelectorAll('main > *')].find((el) => el.getBoundingClientRect().bottom > 80);
  const top = () => seen?.getBoundingClientRect().top ?? 0;
  const before = top();
  change();
  if (!auto) window.scrollBy({ top: top() - before, behavior: 'instant' });
  if (jump && Date.now() - jump.at < 2000) jump.to.scrollIntoView();
}

const demos = ['show', 'look'].map((n) => document.querySelector(`[data-play="${n}"]`)).filter((x) => x !== null);
const load = () => {
  near.disconnect();
  import('./demos').then((m) => hold(() => { mount('show', m.Show); mount('look', m.LookPicker); }), () => { /* 載不到：圖片與文字都還在，重新整理才會再試 */ });
};
// 離畫面還有一段距離就先載，捲到時已經能操作
const near = new IntersectionObserver((all) => { if (all.some((e) => e.isIntersecting)) load(); }, { rootMargin: '1200px' });
demos.forEach((el) => near.observe(el));
