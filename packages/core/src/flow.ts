/**
 * 節目流程表（AC-CON-19）：整場的順序。後台排、控台照著一路按「投放大螢幕」，兩邊共用這一份規則。
 * 存的只有編號；名稱從獎項、題庫、出場頁、圖片現在的清單查，改了名字流程自己跟著變。
 */
export const FLOW_KINDS = ['welcome', 'standby', 'rules', 'winners', 'intro', 'prize', 'quiz', 'image'] as const;
export type FlowKind = (typeof FLOW_KINDS)[number];
export const FLOW_LABELS: Record<FlowKind, string> = { welcome: '報到', standby: '待機', rules: '規則', winners: '得獎者', intro: '出場', prize: '抽獎', quiz: '問答', image: '圖片' };
/** 不指到特定項目的畫面 */
const SCREENS = { welcome: '歡迎牆', standby: '待機畫面', rules: '抽獎規則', winners: '得獎者總覽' } as const;
export interface FlowItem { id: string; k: FlowKind; ref?: string }
/** 可以排進流程的節目 */
export interface FlowSource {
  intros: { id: string; name: string }[];
  prizes: { id: string; name: string; quantity: number; /** 還沒抽的名額；不知道就不給 */ left?: number }[];
  quizzes: { id: string; name: string; count: number }[];
  images: { id: string; name: string }[];
}
export interface FlowRow extends FlowItem { name: string; note: string; /** 獎項已經抽完：下一步不會停在這裡 */ spent?: boolean }
export const FLOW_LIMIT = 200;

const item = (k: FlowKind, ref?: string): FlowItem => (ref ? { id: `${k}-${ref}`, k, ref } : { id: k, k });
/** 沒排過的活動先照常見順序排好：報到 → 出場 → 抽獎（照獎項清單的順序）→ 問答 → 得獎者總覽 */
export function defaultFlow(s: FlowSource): FlowItem[] {
  return [item('welcome'), ...s.intros.map((x) => item('intro', x.id)), ...s.prizes.map((x) => item('prize', x.id)), ...s.quizzes.filter((x) => x.count > 0).map((x) => item('quiz', x.id)), item('winners')];
}

function describe(i: FlowItem, s: FlowSource): { name: string; note: string; spent?: boolean } | null {
  if (i.k === 'prize') { const p = s.prizes.find((x) => x.id === i.ref); return p ? { name: p.name, note: `${p.quantity} 個`, ...(p.left !== undefined && p.left <= 0 ? { spent: true } : {}) } : null; }
  if (i.k === 'quiz') { const z = s.quizzes.find((x) => x.id === i.ref); return z ? { name: z.name, note: z.count > 0 ? `${z.count} 題` : '還沒有題目' } : null; }
  if (i.k === 'intro' || i.k === 'image') { const x = (i.k === 'intro' ? s.intros : s.images).find((y) => y.id === i.ref); return x ? { name: x.name, note: '' } : null; }
  return { name: SCREENS[i.k], note: '' };
}
/** 流程一列一列的樣子；指到的東西已經刪掉的略過。null 是還沒排過，照常見順序 */
export function flowRows(items: readonly FlowItem[] | null, s: FlowSource): FlowRow[] {
  return (items ?? defaultFlow(s)).flatMap((i) => { const d = describe(i, s); return d ? [{ ...i, ...d }] : []; });
}
/** 還沒排進去的節目；待機、規則、得獎者這類畫面可以放很多次，一直都在 */
export function flowRest(rows: readonly FlowRow[], s: FlowSource): FlowRow[] {
  const used = new Set(rows.map((r) => r.ref));
  const things: FlowItem[] = [...s.intros.map((x) => item('intro', x.id)), ...s.prizes.map((x) => item('prize', x.id)), ...s.quizzes.map((x) => item('quiz', x.id)), ...s.images.map((x) => item('image', x.id))];
  return flowRows([...things.filter((x) => !used.has(x.ref)), item('welcome'), item('standby'), item('rules'), item('winners')], s);
}
/** 加一列進去；after 是接在哪一列後面，null 是最後。同一個畫面放第二次時換一個編號 */
export function flowAdd(rows: readonly FlowItem[], add: FlowItem, after: string | null = null): FlowItem[] {
  let id = add.id;
  for (let n = 2; rows.some((r) => r.id === id); n += 1) id = `${add.id}-${n}`;
  const at = after === null ? -1 : rows.findIndex((r) => r.id === after);
  const to = at < 0 ? rows.length : at + 1;
  return bare([...rows.slice(0, to), { id, k: add.k, ...(add.ref ? { ref: add.ref } : {}) }, ...rows.slice(to)]);
}
/** 要存的樣子：只留編號 */
export const bare = (rows: readonly FlowItem[]): FlowItem[] => rows.map(({ id, k, ref }) => (ref ? { id, k, ref } : { id, k }));

/** 送來的流程對不對；不對回 null */
export function toFlow(v: unknown): FlowItem[] | null {
  if (!Array.isArray(v) || v.length > FLOW_LIMIT) return null;
  const out: FlowItem[] = [];
  for (const x of v as Partial<FlowItem>[]) {
    if (!x || typeof x !== 'object' || typeof x.id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(x.id) || !FLOW_KINDS.includes(x.k as FlowKind)) return null;
    const needs = x.k === 'intro' || x.k === 'prize' || x.k === 'quiz' || x.k === 'image';
    if (needs ? typeof x.ref !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(x.ref) : x.ref !== undefined) return null;
    out.push(needs ? { id: x.id, k: x.k!, ref: x.ref } : { id: x.id, k: x.k! });
  }
  return new Set(out.map((x) => x.id)).size === out.length ? out : null;
}

/** 現場走到哪裡：at 是最後播出的那一列，done 是播過的，skip 是按過「跳過」的 */
export interface FlowAt { at: string | null; done: string[]; skip: string[] }
export const FLOW_START: FlowAt = { at: null, done: [], skip: [] };
/** 大螢幕現在放的是什麼（抽獎、出場、圖片帶編號；問答只知道名稱） */
export interface FlowShown { k: FlowKind; ref?: string; name?: string }
/**
 * 大螢幕上的是流程的哪一列：先看預覽中的那一列，再看走到的那一列與它後面的，最後才是前面的。
 * 待機、得獎者總覽這類隨時會臨時換上去的畫面，只認預覽中的和正在走的，不會因為中場按了待機就跳到最後。
 */
export function flowMatch(rows: readonly FlowRow[], shown: FlowShown | null, cued: string | null, v: FlowAt): string | null {
  if (!shown) return null;
  const same = (r: FlowRow) => r.k === shown.k && (shown.ref !== undefined ? r.ref === shown.ref : shown.name !== undefined ? r.name === shown.name : r.ref === undefined);
  const near = rows.filter((r) => r.id === cued || r.id === v.at);
  const from = Math.max(0, rows.findIndex((r) => r.id === v.at));
  const named = shown.ref !== undefined || shown.name !== undefined;
  const all = named ? [...rows.slice(from), ...rows] : v.at === null && shown.k === 'welcome' ? rows : [];
  return [...near.filter((r) => r.id === cued), ...near, ...all].find(same)?.id ?? null;
}
/** 大螢幕換成了 id 這一列。這台第一次知道走到哪裡（換了主控的電腦、清過資料）：前面的當作都播過了 */
export function flowGo(rows: readonly FlowRow[], v: FlowAt, id: string): FlowAt {
  const before = v.at === null && v.done.length === 0 ? rows.slice(0, Math.max(0, rows.findIndex((r) => r.id === id))).map((r) => r.id).filter((x) => !v.skip.includes(x)) : v.done;
  return { at: id, done: [...new Set([...before, id])], skip: v.skip.filter((x) => x !== id) };
}
/** 下一步是哪一列：走到的那一列後面第一個還沒播、沒跳過的；後面都走完了，再回頭補前面漏掉的。都沒有是 null */
export function flowNext(rows: readonly FlowRow[], v: FlowAt): FlowRow | null {
  const from = rows.findIndex((r) => r.id === v.at) + 1;
  return [...rows.slice(from), ...rows.slice(0, from)].find((r) => !r.spent && !v.skip.includes(r.id) && !v.done.includes(r.id)) ?? null;
}
