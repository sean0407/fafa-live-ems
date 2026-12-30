import { SEAT_MARK_SIZE, SEAT_MARKS, SEAT_W, seatShort, type SeatMap } from '@fafa/core/seats';

// 座位圖（AC-SEA-01、03）：後台、手機、報到站、大螢幕都用這一份畫。手機頁是 Preact、其他是 React，所以由外面給 h。
// 樣子在 seat-map.css；屬性只用兩邊寫法相同的。

export interface SeatMapProps {
  map: SeatMap;
  /** 亮起哪一桌（第幾個）；-1 是沒有 */ mine?: number;
  /** 同時亮起好幾桌（大螢幕歡迎）；和 mine 不同，沒有標籤 */ lit?: readonly number[];
  /** 亮起那桌上面的標籤 */ tag?: string;
  /** 墊在下面的平面圖 */ image?: string | null;
  /** 給看不到畫面的人聽的說明 */ label: string;
  /** 正在調整的那一個，與疊到的桌子（後台） */ picked?: string | null; bad?: readonly number[];
  /** 空著或不放桌子的格子（後台） */ slots?: readonly { i: number; x: number; y: number; off: boolean }[];
  /** 放手會到哪裡：一格上面，或兩格中間（後台） */ drop?: { x: number; y: number; insert: boolean } | null;
}
/** 短名越長字越小，圓圈裡才放得下 */
const fontSize = (text: string, r: number) => Math.round(Math.min(r * 1.05, (r * 1.6) / Math.max(1, [...text].reduce((n, c) => n + (c.charCodeAt(0) < 256 ? 0.62 : 1), 0))));
const TAG_W = 230, TAG_H = 66;

type Node = unknown;
export const seatMapWith = <N>(h: (type: string, props: Record<string, unknown> | null, ...children: Node[]) => N) => function SeatMapView({ map, mine = -1, lit = [], tag = '你在這裡', image, label, picked, bad = [], slots = [], drop }: SeatMapProps): N {
  const rOf = (i: number) => Math.round(map.r * (lit.includes(i) ? 1.55 : i === mine ? 1.3 : map.tables[i]!.head ? 1.15 : 1));
  const table = (i: number) => {
    const t = map.tables[i]!, r = rOf(i), text = seatShort(t.n);
    return h('g', { key: `t-${i}`, className: 'seat', transform: `translate(${t.x} ${t.y})`, 'data-seat': `t${i}`, ...(t.head ? { 'data-head': '' } : {}), ...(i === mine ? { 'data-mine': '' } : {}), ...(lit.includes(i) ? { 'data-lit': '' } : {}), ...(picked === `t${i}` ? { 'data-picked': '' } : {}), ...(bad.includes(i) ? { 'data-bad': '' } : {}) },
      i === mine || lit.includes(i) ? h('circle', { key: 'p', className: 'seat-pulse', r }) : null,
      h('circle', { key: 'c', r }), h('text', { key: 'n', dy: '.35em', style: { fontSize: `${fontSize(text, r)}px` } }, text));
  };
  const me = map.tables[mine];
  // 標籤放在桌子上面；太靠上就放下面，不超出左右
  const above = me ? me.y - rOf(mine) - TAG_H - 14 >= 0 : true;
  const tagX = me ? Math.min(SEAT_W - TAG_W / 2 - 4, Math.max(TAG_W / 2 + 4, me.x)) : 0;
  const tagY = me ? (above ? me.y - rOf(mine) - TAG_H / 2 - 14 : me.y + rOf(mine) + TAG_H / 2 + 14) : 0;
  return h('svg', { className: 'seat-map', viewBox: `0 0 ${SEAT_W} ${map.h}`, role: 'img', 'aria-label': label },
    map.bg && image ? h('image', { key: 'bg', href: image, x: 0, y: 0, width: SEAT_W, height: map.h, preserveAspectRatio: 'none' }) : null,
    ...slots.map((s) => h('g', { key: `c-${s.i}`, className: 'seat-slot', transform: `translate(${s.x} ${s.y})`, 'data-seat': `c${s.i}`, ...(s.off ? { 'data-off': '' } : {}), ...(picked === `c${s.i}` ? { 'data-picked': '' } : {}) },
      h('circle', { key: 'c', r: map.r }), s.off ? h('path', { key: 'x', d: `M${-map.r * 0.4} ${-map.r * 0.4}L${map.r * 0.4} ${map.r * 0.4}M${map.r * 0.4} ${-map.r * 0.4}L${-map.r * 0.4} ${map.r * 0.4}` }) : null)),
    ...map.marks.map((m, i) => {
      const [w, k] = SEAT_MARK_SIZE[m.k];
      return h('g', { key: `m-${i}`, className: 'seat-mark', transform: `translate(${m.x} ${m.y})`, 'data-seat': `m${i}`, 'data-kind': m.k, ...(picked === `m${i}` ? { 'data-picked': '' } : {}) },
        h('rect', { key: 'r', x: -w / 2, y: -k / 2, width: w, height: k, rx: 10 }), h('text', { key: 'n', dy: '.35em' }, SEAT_MARKS[m.k]));
    }),
    ...map.tables.map((_, i) => (i === mine || lit.includes(i) ? null : table(i))),
    drop ? (drop.insert ? h('rect', { key: 'drop', className: 'seat-drop', x: drop.x - 6, y: drop.y - map.r * 1.2, width: 12, height: map.r * 2.4, rx: 6 }) : h('circle', { key: 'drop', className: 'seat-drop', 'data-ring': '', cx: drop.x, cy: drop.y, r: map.r * 1.15 })) : null,
    // 自己那桌最後畫，不會被旁邊的蓋住
    me ? table(mine) : null,
    ...[...new Set(lit)].filter((i) => map.tables[i]).map(table),
    me ? h('g', { key: 'tag', className: 'seat-tag', transform: `translate(${tagX} ${tagY})` },
      h('rect', { key: 'r', x: -TAG_W / 2, y: -TAG_H / 2, width: TAG_W, height: TAG_H, rx: TAG_H / 2 }), h('text', { key: 'n', dy: '.35em' }, tag)) : null);
};
