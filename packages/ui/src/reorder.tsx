import { useEffect, useRef, useState } from 'react';

/** 清單外面最近的、自己會捲的那一塊；沒有就是整頁（null） */
function scroller(el: Element): Element | null {
  for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
    if (p.scrollHeight > p.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(p).overflowY)) return p;
  }
  return null;
}

/**
 * 拖拉換順序：抓著把手上下拖，放開才存。拖的時候只換顯示的位置（CSS order），不搬動元素，手指拖到一半才不會斷掉。
 * 不能拖的人（鍵盤、報讀軟體）用旁邊的 ↑↓。
 */
export function useReorder(ids: string[], onDrop: (ids: string[]) => void) {
  const [drag, setDrag] = useState<{ id: string; order: string[] } | null>(null);
  const now = useRef(drag);
  now.current = drag;
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);
  const latest = useRef(ids);
  latest.current = ids;
  const drop = useRef(onDrop);
  drop.current = onDrop;
  // 拖到一半清單變了（別人刪了一個、新增了一個）：以現在的清單為準，不會弄丟也不會多出來
  const settle = (order: string[]) => [...order.filter((x) => latest.current.includes(x)), ...latest.current.filter((x) => !order.includes(x))];
  const order = drag ? settle(drag.order) : ids;
  function start(id: string, e: React.PointerEvent<HTMLElement>) {
    if (e.button !== 0 || stop.current) return;
    e.preventDefault();
    const list = e.currentTarget.closest('[data-reorder]')!;
    const pane = scroller(list);
    setDrag({ id, order: ids });
    // 只跟著按下去的那一根手指；另一根手指或手掌碰到不算
    const { pointerId, clientY: from } = e;
    let y = from;
    let moved = false;
    /** 什麼時候碰到邊緣的；0 是不在邊緣 */
    let since = 0;
    const place = () => {
      const cur = now.current;
      if (!cur) return;
      // 清單收起來了（按了上一頁、換了分頁）：不換
      if (list.getClientRects().length === 0) { cancel(); return; }
      const boxes = Array.from(list.children).map((el) => ({ id: (el as HTMLElement).dataset.id!, box: el.getBoundingClientRect() })).filter((x) => x.id !== id);
      // 手指在哪幾個的中線以下，就排在它們後面
      const before = boxes.filter((x) => y > x.box.top + x.box.height / 2).map((x) => x.id);
      const rest = cur.order.filter((x) => x !== id);
      const next = [...rest.filter((x) => before.includes(x)), id, ...rest.filter((x) => !before.includes(x))];
      if (next.join() !== cur.order.join()) setDrag({ id, order: next });
    };
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      y = ev.clientY;
      // 真的動了才算拖：按著靠邊的把手不動，畫面不會自己捲
      moved ||= Math.abs(y - from) > 4;
      if (moved) place();
    };
    // 拖到上下緣時自動捲動，清單比畫面長也拖得到。清單放在自己會捲的一塊裡時，捲那一塊
    const scroll = setInterval(() => {
      const box = pane?.getBoundingClientRect();
      const top = Math.max(0, box?.top ?? 0), bottom = Math.min(innerHeight, box?.bottom ?? innerHeight);
      const edge = Math.min(90, (bottom - top) / 4);
      // 只往手指拖的方向捲：從最上面那一個開始往下拖，不能先往上捲
      // 剛碰到邊緣時慢慢捲，停住一秒內加到全速，越靠邊也越快：
      // 想放在最下面看得到的那一列，不會一下就滑過頭；要拖過很長的清單也不用等
      const deep = !moved ? 0 : y < top + edge && y < from ? y - top - edge : y > bottom - edge && y > from ? y - bottom + edge : 0;
      if (!deep) since = 0; else since ||= performance.now();
      const speed = 12 * Math.min(1, (1.5 * Math.abs(deep)) / edge) * Math.min(1, (performance.now() - since) / 1000);
      const by = deep && Math.sign(deep) * Math.max(1, Math.round(speed));
      if (by) { (pane ?? window).scrollBy(0, by); place(); }
    }, 16);
    const end = (keep: boolean) => () => {
      stop.current?.();
      const cur = now.current;
      setDrag(null);
      const next = keep && cur ? settle(cur.order) : null;
      if (next && next.join() !== latest.current.join()) drop.current(next);
    };
    const cancel = end(false), finish = end(true);
    const up = (ev: PointerEvent) => { if (ev.pointerId === pointerId) finish(); };
    const lost = (ev: PointerEvent) => { if (ev.pointerId === pointerId) cancel(); };
    const esc = (ev: KeyboardEvent) => { if (ev.key === 'Escape') cancel(); };
    stop.current = () => {
      clearInterval(scroll);
      removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', lost); removeEventListener('popstate', cancel); removeEventListener('keydown', esc);
      stop.current = null;
    };
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', lost); addEventListener('popstate', cancel); addEventListener('keydown', esc);
  }
  return {
    item: (id: string) => ({ 'data-id': id, 'data-dragging': drag?.id === id || undefined, style: { order: order.indexOf(id) } }),
    grip: (id: string) => <span className="grip" aria-hidden="true" data-testid="grip" title="拖動換順序" onPointerDown={(e) => start(id, e)} />,
  };
}

/** 照記下來的順序排：記得的在前面，沒記到的（後來新增的）照原本的順序接在後面；已經不在的略過。 */
export function byOrder<T extends { id: string }>(list: readonly T[], ids: readonly string[] | null | undefined): T[] {
  if (!ids) return [...list];
  const left = new Map(list.map((x) => [x.id, x]));
  const first = ids.flatMap((id) => { const x = left.get(id); left.delete(id); return x ? [x] : []; });
  return [...first, ...left.values()];
}
