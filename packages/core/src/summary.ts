import { CANCEL_REASON_LABELS, parseRules, VOID_REASON_LABELS, type PrizeRules } from './draw.js';
import { CATEGORY_LABELS, type Category } from './roster.js';

/**
 * 活動成果與抽獎說明（後台另開的一頁，給老闆與員工看）：伺服器給的資料長什麼樣子、怎麼用白話寫出來。
 * 只有統計與規則，沒有姓名、員工編號。
 */

export interface SummaryDraw {
  /** 這一場的第幾次抽獎或頒獎（照開始時間），和抽獎稽核紀錄的「抽獎序號」一樣 */
  n: number;
  at: string; prize: string; prizeId: string;
  /** 獎項的種類：normal 一般、bonus 加碼、assigned 指定頒獎、contest 問答頒獎 */
  type: string;
  round: number; redraw: boolean;
  /** 抽出幾位、當時符合資格幾人 */
  count: number; pool: number;
  offline: boolean; rules: unknown;
  /** 離線時怎麼算「已報到」：all 是名單上的人都算 */
  attendance: string | null;
  state: 'revealed' | 'cancelled' | 'pending'; cancelReason: string | null;
  /** 作廢的原因 → 幾位 */
  voids: Record<string, number>;
  /** 還有效的得獎者裡，沒有報到紀錄的、已不在名單上的；還沒揭曉或名單已刪除時是 null */
  absent: number | null; gone: number | null;
  /** 補傳後發現與資格不符、主辦決定保留的幾位；還沒揭曉是 null */
  accepted: number | null;
  /** 補傳後發現超出名額、主辦決定保留的幾位；還沒揭曉是 null */
  over: number | null;
  /** 這一輪開始時，獎池用到了哪些另外的規則；不是抽獎的頒獎是 null */
  basis: PoolBasis | null;
  /** skipped：前幾名裡沒有頒的，各是第幾名（同名次好幾位就重複） */
  quiz: { name: string; top: number; skipped: number[] } | null;
}
/** 名單上的資格以外，會影響誰在獎池裡的事（規則在 app.prize_pool、offlinePool） */
export interface PoolBasis {
  /** 中過獎的不再抽，而之前有過指定頒獎、問答頒獎（不算中過獎） */
  assigned: boolean; contest: boolean;
  /** 中過獎的不再抽，而別的獎項有作廢後放回獎池的、沒放回的 */
  returned: boolean; kept: boolean;
  /** 同一個獎項有作廢過的人：不能再抽中；mistake 是操作錯誤又放回獎池的，可以 */
  barred: boolean; mistake: boolean;
}
export interface SummaryGame {
  name: string; mode: 'solo' | 'stage'; running: boolean; questions: number;
  /** 舞台模式才有 */
  teams: number | null;
  /** 個人模式才有；名單已刪除時是 null */
  players: number | null; answers: number | null; correct: number | null;
}
export interface EventSummary {
  name: string; date: string; status: string; rehearsal: boolean; purgedAt: string | null;
  /** 還沒決定的離線紀錄幾筆 */
  reconcile: number;
  /** 名單已刪除時是 null：報到紀錄跟著刪了，不是沒有人到 */
  checkin: { total: number; checkedIn: number; walkIns: number; departments: { name: string; total: number; checkedIn: number }[]; peak: { at: string; n: number } | null } | null;
  /** tracked：這場有沒有核銷過領獎 */
  prizes: { prizes: number; awarded: number; assigned: number; contest: number; claimed: number; tracked: boolean };
  draws: SummaryDraw[];
  quiz: { players: number | null; games: SummaryGame[] };
}

/** 百分比，一位小數。差一點點的不寫成 100%，有一點點的不寫成 0%；沒有分母回 null。 */
export function percentText(n: number, total: number): string | null {
  if (total <= 0) return null;
  if (n >= total) return '100%';
  if (n <= 0) return '0%';
  if (n / total < 0.001) return '不到 0.1%';
  return `${Math.min(Math.round((n / total) * 1000), 999) / 10}%`;
}

const TAIPEI = 8 * 3600_000;
const local = (ms: number) => new Date(ms + TAIPEI).toISOString();
const clockAt = (ms: number) => local(ms).slice(11, 16);
/** 時間（台北）。不是活動當天的加上日期。date：活動日期 YYYY-MM-DD */
export function summaryTime(iso: string, date: string): string {
  const ms = Date.parse(iso);
  const day = local(ms).slice(0, 10);
  return day === date ? clockAt(ms) : `${Number(day.slice(5, 7))}/${Number(day.slice(8))} ${clockAt(ms)}`;
}
/** 從這個時間起的 15 分鐘 */
export const quarterText = (iso: string, date: string): string => `${summaryTime(iso, date)}–${clockAt(Date.parse(iso) + 15 * 60_000)}`;

/**
 * 抽獎資格用一句白話說出來。full：給員工看的，多寫名單上不參加抽獎的人；
 * attendance：離線抽的那一輪怎麼算已報到（all 是名單上的人都算）。
 */
export function prizeRulesText(r: PrizeRules, o: { full?: boolean; attendance?: string | null } = {}): string {
  return [
    !r.requireCheckedIn ? '不必在場' : o.attendance === 'all' ? '這輪把名單上的人都當作已報到' : '要已報到',
    r.excludeWinners ? '中過獎的不再抽' : '可以重複中獎',
    ...(r.requireEligible ? (o.full ? ['不含名單上不參加抽獎的人'] : []) : ['包含名單上不參加抽獎的人']),
    ...(r.categories.length ? [`只限${r.categories.map((c) => CATEGORY_LABELS[c as Category] ?? c).join('、')}`] : []),
    ...(r.departments.length ? [`只限${r.departments.join('、')}`] : []),
    ...(r.tags.length ? [`標籤：${r.tags.join('、')}`] : []),
    ...(r.hiredOnOrBefore ? [`${r.hiredOnOrBefore}（含）以前到職`] : []),
  ].join('；');
}

/** 指定頒獎、問答頒獎不是抽獎 */
export const isAward = (d: Pick<SummaryDraw, 'type'>): boolean => d.type === 'assigned' || d.type === 'contest';

const sum = (v: Record<string, number>) => Object.values(v).reduce((a, b) => a + b, 0);

/** 這一輪要另外說明的事；一般抽完、揭曉的沒有。 */
export function roundNotes(d: SummaryDraw): string[] {
  const notes: string[] = [];
  if (d.quiz) {
    notes.push(`問答「${d.quiz.name}」的前 ${d.quiz.top} 名`);
    // 同名次可能只有一部分沒頒，所以寫幾位
    const by = new Map<number, number>();
    for (const rank of d.quiz.skipped ?? []) by.set(rank, (by.get(rank) ?? 0) + 1);
    if (by.size > 0) notes.push(`${[...by].sort((a, b) => a[0] - b[0]).map(([rank, n]) => `第 ${rank} 名有 ${n} 位`).join('、')}沒有頒`);
  }
  if (d.redraw) notes.push('重抽，補作廢空出來的名額');
  if (d.offline) notes.push('這輪用離線模式，由主控電腦抽出');
  if (d.state === 'pending') notes.push('還沒揭曉');
  if (d.state === 'cancelled') notes.push(d.cancelReason ? `沒有揭曉就取消：${CANCEL_REASON_LABELS[d.cancelReason] ?? d.cancelReason}` : '沒有揭曉就取消，沒有記錄原因');
  const voided = Object.entries(d.voids);
  if (voided.length > 0) {
    const label = (r: string) => VOID_REASON_LABELS[r] ?? r;
    notes.push(`作廢 ${sum(d.voids)} 位：${voided.length === 1 ? label(voided[0]![0]) : voided.map(([r, n]) => `${label(r)} ${n} 位`).join('、')}`);
  }
  if (d.accepted) notes.push(`有 ${d.accepted} 位與資格不符，主辦決定保留`);
  if (d.over) notes.push(`有 ${d.over} 位超出名額，主辦決定保留`);
  if (d.absent) notes.push(`${d.absent} 位得獎者沒有報到紀錄`);
  if (d.gone) notes.push(`${d.gone} 位得獎者已不在名單上，查不到有沒有報到`);
  return notes;
}

/** 獎池另外的規則，用短句說；只列這場真的用到的。 */
export function poolNotes(draws: readonly SummaryDraw[]): string[] {
  const used = (k: keyof PoolBasis) => draws.some((d) => d.basis?.[k]);
  const awards = [used('assigned') && '指定頒獎', used('contest') && '問答頒獎'].filter(Boolean).join('、');
  return [
    ...(awards ? [`${awards}不算中過獎，得獎者還是可以抽獎。`] : []),
    ...(used('returned') ? ['作廢後放回獎池的人，可以再抽別的獎項。'] : []),
    ...(used('kept') ? ['作廢後沒有放回獎池的人，當作中過獎。'] : []),
    ...(used('barred') ? [`作廢的人不會再抽中同一個獎項${used('mistake') ? '；因操作錯誤作廢又放回獎池的例外' : ''}。`]
      : used('mistake') ? ['因操作錯誤作廢又放回獎池的人，可以再抽同一個獎項。'] : []),
  ];
}

export interface DrawGroup {
  /** prize：最後一輪的名稱；renamed：中途改過名，每一輪要各自寫當時的名稱 */
  prizeId: string; prize: string; type: string; renamed: boolean;
  /** 每一輪的資格都一樣時的那一句；中途改過是 null，要每一輪各自寫 */
  rules: string | null;
  rounds: SummaryDraw[];
}
/** 這一輪當時的資格 */
export const roundRules = (d: SummaryDraw): string => {
  const rules = d.rules ? parseRules(d.rules) : null;
  return rules ? prizeRulesText(rules, { full: true, attendance: d.attendance }) : '沒有記錄';
};
/** 抽獎照獎項分組（先抽的在前）；不是抽獎的頒獎另外放。 */
export function drawGroups(draws: readonly SummaryDraw[]): { prizes: DrawGroup[]; awards: SummaryDraw[] } {
  const by = new Map<string, SummaryDraw[]>();
  const awards: SummaryDraw[] = [];
  for (const d of [...draws].sort((a, b) => a.n - b.n)) {
    if (isAward(d)) awards.push(d);
    else by.set(d.prizeId, [...(by.get(d.prizeId) ?? []), d]);
  }
  const prizes = [...by].map(([prizeId, rounds]): DrawGroup => {
    const texts = new Set(rounds.map(roundRules));
    return { prizeId, prize: rounds.at(-1)!.prize, type: rounds[0]!.type, renamed: new Set(rounds.map((r) => r.prize)).size > 1, rules: texts.size === 1 ? [...texts][0]! : null, rounds };
  });
  return { prizes, awards };
}

/** 好幾個獎項的資格都一樣時只寫一次：最多獎項共用的那一句。沒有兩個以上一樣的是 null。離線時「這輪把名單上的人都當作已報到」只說那一輪，不拉出來。 */
export function commonRules(groups: readonly DrawGroup[]): string | null {
  const count = new Map<string, number>();
  for (const g of groups) if (g.rules !== null && !g.rounds.some((r) => r.attendance === 'all')) count.set(g.rules, (count.get(g.rules) ?? 0) + 1);
  const [top] = [...count].sort((a, b) => b[1] - a[1]);
  return top && top[1] > 1 ? top[0] : null;
}

export interface DrawTotals { rounds: number; revealed: number; cancelled: number; pending: number; voided: number; redraws: number; offline: number }
/** 整場抽獎的次數（不含指定頒獎、問答頒獎） */
export function drawTotals(draws: readonly SummaryDraw[]): DrawTotals {
  const list = draws.filter((d) => !isAward(d));
  const count = (f: (d: SummaryDraw) => boolean) => list.filter(f).length;
  return {
    rounds: list.length, revealed: count((d) => d.state === 'revealed'), cancelled: count((d) => d.state === 'cancelled'), pending: count((d) => d.state === 'pending'),
    voided: list.reduce((n, d) => n + sum(d.voids), 0), redraws: count((d) => d.redraw), offline: count((d) => d.offline),
  };
}
/** 沒有取消、沒有作廢也寫明：員工要看的就是這件事。 */
export const drawTotalsText = (t: DrawTotals): string =>
  `共抽獎 ${t.rounds} 次，揭曉 ${t.revealed} 次，${t.cancelled ? `取消 ${t.cancelled} 次` : '沒有取消'}。`
  + `${t.voided ? `作廢 ${t.voided} 位得獎者` : '沒有作廢'}，${t.redraws ? `重抽 ${t.redraws} 次` : '沒有重抽'}。`
  + `${t.pending ? `${t.pending} 次還沒揭曉。` : ''}${t.offline ? `離線模式抽的 ${t.offline} 次。` : ''}`;
