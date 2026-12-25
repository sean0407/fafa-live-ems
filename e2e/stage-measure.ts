import type { Page } from '@playwright/test';

// 量一個舞台畫面的版面：平面版（t02-stage-gallery）和立體場景（t36-stage-scenes）用同一把尺。

export interface Measure { out: string[]; clipped: string[]; squeezed: string[]; ellipsis: string[]; outside: string[]; cutNames: string[]; nameSize: number | null; scroll: boolean }
/** 量一個畫面：有沒有東西跑出畫框、字有沒有被框切到、有沒有被擠成直排、有沒有被刪節號截掉。 */
export const measure = (page: Page): Promise<Measure> => page.evaluate(() => {
  const frameEl = document.querySelector('.stage-frame')!;
  const frame = frameEl.getBoundingClientRect();
  const label = (el: Element) => `${el.className || el.tagName}「${(el.textContent ?? '').trim().slice(0, 12)}」`;
  // 「剛報到的人」放不下的整排收起來，看不到：不量
  // 部門放不下時整個換到被切掉的第二行，也看不到
  const hiddenName = (el: Element) => { const box = el.closest('.welcome-recent, .reel-dept'); return !!box && el !== box && el.getBoundingClientRect().top >= box.getBoundingClientRect().bottom - 1; };
  const all = Array.from(frameEl.querySelectorAll('.stage-sheet *, .stage-marks *')).filter((el) => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0 && !el.closest('svg') && !hiddenName(el); });
  const out = all.filter((el) => { const b = el.getBoundingClientRect(); return b.left < frame.left - 1 || b.right > frame.right + 1 || b.top < frame.top - 1 || b.bottom > frame.bottom + 1; });
  const clipped: Element[] = [];
  const ellipsis: Element[] = [];
  const squeezed: Element[] = [];
  for (const el of all) {
    const s = getComputedStyle(el);
    const clamps = s.webkitLineClamp !== 'none' && s.webkitLineClamp !== '';
    const html = el as HTMLElement;
    if (clamps) {
      // 多行截斷：把行數上限拿掉再量一次，變高了就是有字被截掉
      const before = html.clientHeight;
      html.style.setProperty('-webkit-line-clamp', 'unset');
      const full = html.scrollHeight;
      html.style.removeProperty('-webkit-line-clamp');
      if (full > before + parseFloat(s.fontSize) * 0.5) ellipsis.push(el);
      // 截斷後的框至少要有「行數 × 字高 × 1.15」那麼高，最後一行的下緣才不會被切到
      if (before + 1 < Math.round(before / parseFloat(s.lineHeight)) * parseFloat(s.fontSize) * 1.15) clipped.push(el);
      // 框被別的東西擠矮，最後一行只剩半行（例如票根上有照片又有加碼標示）：不讓它縮的話會變高，就是被擠到了
      html.style.setProperty('flex-shrink', '0');
      const natural = html.clientHeight;
      html.style.removeProperty('flex-shrink');
      if (natural > before + 2) clipped.push(el);
    } else {
      // 上下會裁切的框，內容比框高：下緣被切到（「剛報到的人」整排收起來是故意的）
      if ((s.overflowY === 'hidden' || s.overflowY === 'clip') && !el.matches('.welcome-recent, .reel-dept') && el.scrollHeight > el.clientHeight + 1) clipped.push(el);
      // 名字旁邊的部門是次要資訊，位置不夠時可以截掉；名字本身不行
      if (s.textOverflow === 'ellipsis' && s.overflowX !== 'visible' && el.scrollWidth > el.clientWidth + 1 && !el.matches('.reel small')) ellipsis.push(el);
    }
    // 一行只剩一兩個字、排成好幾行：被擠成直排
    const own = Array.from(el.childNodes).filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent ?? '').join('').trim();
    const box = el.getBoundingClientRect();
    if (own.length >= 4 && s.writingMode === 'horizontal-tb' && box.width < parseFloat(s.fontSize) * 2.2 && box.height > parseFloat(s.fontSize) * 3) squeezed.push(el);
  }
  // 票根、內容、底下那一行裡面的東西，不能超出自己那一塊的上下緣（超出去就會疊到別的東西）
  const outside: Element[] = [];
  for (const box of Array.from(frameEl.querySelectorAll('.stage-panel, .card-stub, .card-body, .stage-foot, .quiz-opt'))) {
    const b = box.getBoundingClientRect();
    for (const el of Array.from(box.querySelectorAll('*'))) {
      // 行內的字（數字放大那種）量到的是字型的行高範圍，不是字本身：看它所在的那一塊就好
      const cs = getComputedStyle(el);
      if (cs.display === 'inline' || hiddenName(el)) continue;
      const e = el.getBoundingClientRect();
      if (e.width > 0 && e.height > 0 && (e.top < b.top - 1 || e.bottom > b.bottom + 1)) outside.push(el);
    }
  }
  // 試用、彩排、離線的標示不能蓋到刊頭的活動名稱、logo、大標、名字與 QR
  for (const mark of Array.from(frameEl.querySelectorAll('.stage-marks > *'))) {
    const m = mark.getBoundingClientRect();
    for (const top of Array.from(frameEl.querySelectorAll('.stage-top-left, .stage-meta, .stage-title, .draw-prize, .reel span, .welcome-qr-code'))) {
      const t = top.getBoundingClientRect();
      if (t.width > 0 && m.left < t.right - 1 && m.right > t.left + 1 && m.top < t.bottom - 1 && m.bottom > t.top + 1) outside.push(mark);
    }
  }
  // 抽獎的面板：內容（含裝飾）不能比面板高
  const draw = frameEl.querySelector('.stage-panel.draw');
  if (draw && draw.scrollHeight > draw.clientHeight + 1) outside.push(draw);
  const name = frameEl.querySelector('.reel span');
  return {
    out: out.map(label).slice(0, 5), clipped: clipped.map(label).slice(0, 5), squeezed: squeezed.map(label).slice(0, 5), ellipsis: ellipsis.map(label).slice(0, 5),
    outside: [...new Set(outside.map(label))].slice(0, 5),
    cutNames: Array.from(frameEl.querySelectorAll('.reel span')).filter((el) => el.scrollWidth > el.clientWidth + 1).map(label).slice(0, 5),
    nameSize: name ? parseFloat(getComputedStyle(name).fontSize) / frame.height : null,
    scroll: document.documentElement.scrollWidth > document.documentElement.clientWidth,
  };
});
