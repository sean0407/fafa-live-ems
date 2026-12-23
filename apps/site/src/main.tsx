import { createRoot } from 'react-dom/client';
import type { ComponentType } from 'react';
import { Hero, Log } from './hero';
import { Offline } from './offline';
import { Keep, Price } from './numbers';

// 官網的互動。網頁先由伺服器輸出完整的文字與圖片，這裡只把有 data-play 的區塊換成能操作的；
// 載不到這支程式時，原本的內容都還在。首屏先接上，大螢幕與手機的示範捲到附近才載入。

function mount(name: string, View: ComponentType) {
  const el = document.querySelector<HTMLElement>(`[data-play="${name}"]`);
  if (!el) return;
  el.textContent = '';
  el.dataset.on = '';
  createRoot(el).render(<View />);
}
mount('hero', Hero);
mount('log', Log);
mount('offline', Offline);
mount('price', Price);
mount('keep', Keep);

const demos = ['show', 'look'].map((n) => document.querySelector(`[data-play="${n}"]`)).filter((x) => x !== null);
let loading = false;
const load = () => {
  if (loading) return;
  loading = true;
  import('./demos').then((m) => { mount('show', m.Show); mount('look', m.LookPicker); }, () => { loading = false; /* 載不到：圖片與文字都還在，下次捲到再試 */ });
};
// 沒有等到使用者捲動就先載：網路閒下來時也載，捲到時已經能操作
const near = new IntersectionObserver((all) => { if (all.some((e) => e.isIntersecting)) load(); }, { rootMargin: '1200px' });
demos.forEach((el) => near.observe(el));
