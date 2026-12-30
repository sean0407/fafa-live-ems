/**
 * 大螢幕自己排位置（AC-CUS-06、07、08）：待機、歡迎牆、出場頁上每一塊放在哪裡、多大、靠哪一邊。
 * 位置是畫框寬高的百分比，和螢幕多大沒有關係，所以後台預覽、控台、舞台都一樣。
 */
export const LAYOUT_ITEMS = {
  standby: { title: '大標題', sub: '小標', logo: 'Logo' },
  welcome: { title: '標題', count: '已報到人數與姓名', qr: '報到 QR', logo: 'Logo' },
  intro: { photo: '照片', text: '名稱與介紹', logo: 'Logo' },
} as const;
export type LayoutView = keyof typeof LAYOUT_ITEMS;
export const LAYOUT_VIEWS = Object.keys(LAYOUT_ITEMS) as LayoutView[];
export type LayoutItem<V extends LayoutView = LayoutView> = V extends LayoutView ? keyof (typeof LAYOUT_ITEMS)[V] & string : never;
export type Align = 'l' | 'c' | 'r';
/** x：靠左時是左緣、置中時是中線、靠右時是右緣；y：上下的中線。s：大小（100 是原本的） */
export interface Place { x: number; y: number; s: number; a: Align }
export type ViewLayout = Record<string, Place>;
/** 沒有的畫面照主題排 */
export type StageLayout = Partial<Record<LayoutView, ViewLayout>>;

/** 大小的範圍：QR 不能縮小（遠處掃不到） */
export const sizeRange = (view: LayoutView, item: string): [number, number] => (view === 'welcome' && item === 'qr' ? [100, 140] : view === 'intro' && item === 'photo' ? [50, 130] : [50, 200]);

/** 剛切到「自己排」時的位置：彼此不重疊 */
export const LAYOUT_START: Record<LayoutView, ViewLayout> = {
  standby: { logo: { x: 50, y: 20, s: 100, a: 'c' }, title: { x: 50, y: 50, s: 100, a: 'c' }, sub: { x: 50, y: 80, s: 100, a: 'c' } },
  welcome: { logo: { x: 95, y: 12, s: 100, a: 'r' }, title: { x: 44, y: 30, s: 100, a: 'l' }, count: { x: 44, y: 62, s: 100, a: 'l' }, qr: { x: 8, y: 55, s: 100, a: 'l' } },
  intro: { logo: { x: 95, y: 12, s: 100, a: 'r' }, photo: { x: 8, y: 54, s: 100, a: 'l' }, text: { x: 46, y: 54, s: 100, a: 'l' } },
};

const one = (n: number) => Math.round(n * 10) / 10;
const num = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
function place(view: LayoutView, item: string, raw: unknown): Place | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { x, y, s, a, ...rest } = raw as Record<string, unknown>;
  const [lo, hi] = sizeRange(view, item);
  if (Object.keys(rest).length || !num(x, 0, 100) || !num(y, 0, 100) || !num(s, lo, hi) || (a !== 'l' && a !== 'c' && a !== 'r')) return undefined;
  return { x: one(x), y: one(y), s: Math.round(s), a };
}
/** 給伺服器收資料用：有一格不對、不認得、或缺了哪一塊，就整份不收 */
export function parseStageLayout(raw: unknown): StageLayout | undefined {
  if (raw === null) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: StageLayout = {};
  for (const [k, v] of Object.entries(raw)) {
    const view = LAYOUT_VIEWS.find((x) => x === k);
    if (!view || !v || typeof v !== 'object') return undefined;
    const items = Object.keys(LAYOUT_ITEMS[view]);
    if (Object.keys(v).some((i) => !items.includes(i))) return undefined;
    const to: ViewLayout = {};
    for (const i of items) { const p = place(view, i, (v as Record<string, unknown>)[i]); if (!p) return undefined; to[i] = p; }
    out[view] = to;
  }
  return out;
}
/** 從存著的資料讀：壞掉的那個畫面照主題排，其他照用 */
export function readStageLayout(raw: unknown): StageLayout {
  const from = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const out: StageLayout = {};
  for (const view of LAYOUT_VIEWS) if (Object.hasOwn(from, view)) Object.assign(out, parseStageLayout({ [view]: from[view] }) ?? {});
  return out;
}

/** 畫框裡的一塊（百分比） */
export interface Box { l: number; t: number; r: number; b: number }
/** 離畫面邊緣至少這麼多（百分比）；投影機常會切掉一點邊 */
export const EDGE = 2;
const push = (a: number, b: number): number => (b - a > 100 - 2 * EDGE ? 50 - (a + b) / 2 : a < EDGE ? EDGE - a : b > 100 - EDGE ? 100 - EDGE - b : 0);
/** 超出畫面的話，要推回來多少 */
export const nudge = (b: Box): { x: number; y: number } => ({ x: push(b.l, b.r), y: push(b.t, b.b) });
/** 兩塊有沒有疊到（剛好碰到邊不算） */
export const overlaps = (a: Box, b: Box): boolean => a.l < b.r - 0.2 && b.l < a.r - 0.2 && a.t < b.b - 0.2 && b.t < a.b - 0.2;

/** 靠近中線、邊界（5%）就吸過去：回傳要再移多少，以及吸到哪一條線 */
export function snapTo(b: Box, near = 1.2): { x: number; y: number; v: number | null; h: number | null } {
  const best = (edges: [number, number][]) => edges.map(([at, line]) => ({ d: line - at, line })).filter((e) => Math.abs(e.d) <= near).sort((p, q) => Math.abs(p.d) - Math.abs(q.d))[0];
  const v = best([[(b.l + b.r) / 2, 50], [b.l, 5], [b.r, 95]]);
  const h = best([[(b.t + b.b) / 2, 50], [b.t, 5], [b.b, 95]]);
  return { x: v?.d ?? 0, y: h?.d ?? 0, v: v?.line ?? null, h: h?.line ?? null };
}
/** 換靠左、置中、靠右時，東西留在原地 */
export const realign = (p: Place, a: Align, b: Box): Place => ({ ...p, a, x: one(a === 'l' ? b.l : a === 'r' ? b.r : (b.l + b.r) / 2) });
export const movePlace = (p: Place, dx: number, dy: number): Place => ({ ...p, x: one(Math.min(100, Math.max(0, p.x + dx))), y: one(Math.min(100, Math.max(0, p.y + dy))) });
