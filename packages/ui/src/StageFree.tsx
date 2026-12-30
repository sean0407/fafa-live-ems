import { useLayoutEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { titleSize } from '@fafa/core/color';
import { EDGE, LAYOUT_ITEMS, nudge, overlaps, type Box, type LayoutView, type ViewLayout } from '@fafa/core/stage-layout';

/** 不能被蓋到的東西 */
export const SOLID = ['qr', 'count', 'photo'];

/** 一塊東西在畫框裡的位置（百分比） */
export function boxIn(el: Element, frame: Element): Box {
  const f = frame.getBoundingClientRect(), r = el.getBoundingClientRect();
  return { l: ((r.left - f.left) / f.width) * 100, r: ((r.right - f.left) / f.width) * 100, t: ((r.top - f.top) / f.height) * 100, b: ((r.bottom - f.top) / f.height) * 100 };
}

export interface FreeEdit {
  /** 後台編輯時：現在選的、不能這樣放的（可以選、可以用鍵盤移） */ edit?: { picked: string; bad: string[] } | undefined;
  /** 每次量完：每一塊現在的位置 */ onBoxes?: ((boxes: Record<string, Box>) => void) | undefined;
}

/**
 * 主辦自己排的畫面（AC-CUS-06、07、08）：每一塊照百分比定位。後台預覽、控台預覽、舞台都用這一個，位置才會一樣。
 * 量過之後才定案：太大就縮、超出畫面就推回來。舞台上名字變長、照片換了尺寸，也不會跑出去或蓋到 QR、人數、照片。
 */
export function StageFree({ view, place, items, attrs, edit, onBoxes }: {
  view: LayoutView; place: ViewLayout; items: Partial<Record<string, ReactNode>>; attrs?: Record<string, string | undefined>;
} & FreeEdit) {
  const root = useRef<HTMLDivElement>(null);
  const report = useRef(onBoxes);
  report.current = onBoxes;
  const editing = !!edit;
  const names: Record<string, string> = LAYOUT_ITEMS[view];
  const keys = Object.keys(names).filter((k) => items[k] && place[k]);
  const sig = JSON.stringify([place, keys]);
  useLayoutEffect(() => {
    const at = root.current, frame = at?.closest('.stage-frame');
    if (!at || !frame) return;
    const els = [...at.querySelectorAll<HTMLElement>(':scope > .free-item')];
    const settle = () => {
      if (!frame.getBoundingClientRect().width) return;
      const boxes: Record<string, Box> = {};
      const put = (el: HTMLElement, fit: number): Box => {
        for (const k of ['--nx', '--ny']) el.style.setProperty(k, '0');
        el.style.setProperty('--fit', String(fit));
        const b = boxIn(el, frame), n = nudge(b);
        el.style.setProperty('--nx', String(n.x));
        el.style.setProperty('--ny', String(n.y));
        return { l: b.l + n.x, r: b.r + n.x, t: b.t + n.y, b: b.b + n.y };
      };
      const whole = (el: HTMLElement): [Box, number] => {
        const b = put(el, 1), room = 100 - 2 * EDGE;
        const fit = Math.min(1, room / (b.r - b.l), room / (b.b - b.t));
        return [fit < 1 ? put(el, fit) : b, fit];
      };
      // 先放不能被蓋到的，其他的疊到它們就縮小
      const solidFirst = [...els].sort((a, b) => Number(SOLID.includes(b.dataset.item!)) - Number(SOLID.includes(a.dataset.item!)));
      for (const el of solidFirst) {
        const key = el.dataset.item!;
        let [box, fit] = whole(el);
        const hits = () => Object.entries(boxes).some(([k, o]) => SOLID.includes(k) && overlaps(box, o));
        while (!editing && fit > 0.45 && hits()) { fit *= 0.94; box = put(el, fit); }
        boxes[key] = box;
      }
      report.current?.(boxes);
    };
    settle();
    const watch = new ResizeObserver(settle);
    watch.observe(frame);
    for (const el of els) watch.observe(el);
    return () => watch.disconnect();
  }, [sig, editing]);
  return (
    <div ref={root} className={`stage-panel free ${view}`} data-testid={view === 'intro' ? 'stage-intro' : 'stage-panel'} {...attrs}>
      {keys.map((k) => {
        const p = place[k]!;
        return (
          <div key={k} className="free-item" data-item={k} data-a={p.a} data-picked={edit?.picked === k ? '' : undefined} data-bad={edit?.bad.includes(k) ? '' : undefined}
            {...(edit ? { tabIndex: 0, role: 'button', 'aria-pressed': edit.picked === k, 'aria-label': `${names[k]}：拖拉或按方向鍵移動` } : {})}
            style={{ '--x': p.x, '--y': p.y, '--s': p.s / 100 } as CSSProperties}>{items[k]}</div>
        );
      })}
    </div>
  );
}

/** 待機：自己排的版本 */
export const FreeStandby = ({ place, title, sub, logo, ...rest }: { place: ViewLayout; title: string; sub: string; logo: string | null } & FreeEdit) => (
  <StageFree view="standby" place={place} {...rest} attrs={{ 'data-state': 'before' }} items={{
    title: <p className="stage-title" data-size={titleSize(title)}>{title}</p>, sub: <p className="stage-sub" data-testid="stage-sub">{sub}</p>,
    logo: logo && <img className="logo-chip" src={logo} alt="" data-testid="stage-logo" />,
  }} />
);
