import { byOrder } from '@fafa/ui/reorder';
import { hostPost } from './token';

/** 離線時改過、還沒送給伺服器的順序 */
export interface LocalOrders { intros?: string[]; prizes?: string[]; quizzes?: Record<string, string[]> }

export interface BankQuestion { id?: string; kind: 'single' | 'truefalse'; text: string; options: string[]; answer: number; limit: number; points: 'standard' | 'double' | 'none'; image: string | null }
export interface Bank { id: string; name: string; version: number; questions: BankQuestion[] }

export const getBanks = async (eventId: string): Promise<Bank[]> => (await hostPost<{ quizzes: Bank[] }>(`/events/${eventId}/quizzes`, undefined, 'GET')).quizzes;
/** 整份題目一次存；version 是讀到的那一份，別人改過就不會存 */
export const putBank = async (eventId: string, bank: Bank, questions: BankQuestion[]): Promise<Bank[]> =>
  (await hostPost<{ quizzes: Bank[] }>(`/events/${eventId}/quizzes/${bank.id}/questions`, { version: bank.version, questions: questions.map(({ image, ...q }) => q) }, 'PUT')).quizzes;

const sameOrder = (a: readonly { id: string }[], b: readonly { id: string }[]) => a.every((x, i) => x.id === b[i]?.id);
/** 伺服器明白說不行、再送也一樣（活動結束、被刪掉）：這一筆不必再留。連不上、題庫正在用、剛好有人改過的要再送。 */
const hopeless = (e: unknown) => { const { status, code } = e as { status?: number; code?: string }; return status === 404 || status === 403 || code === 'event_closed'; };

/**
 * 回到線上後補傳離線時改的順序。先讀伺服器現在的清單再排：這段期間別人新增的接在後面，刪掉的不會回來。
 * 回傳還沒送成的（下次再送）；全部送好是 null。
 */
export async function sendOrders(eventId: string, orders: LocalOrders): Promise<LocalOrders | null> {
  const left: LocalOrders = {};
  const base = `/events/${eventId}`;
  for (const kind of ['intros', 'prizes'] as const) {
    const ids = orders[kind];
    if (!ids) continue;
    try {
      const now = (await hostPost<Record<typeof kind, { id: string }[]>>(`${base}/${kind}`, undefined, 'GET'))[kind];
      const to = byOrder(now, ids);
      if (!sameOrder(now, to)) await hostPost(`${base}/${kind}/order`, { ids: to.map((x) => x.id) }, 'PUT');
    } catch (e) { if (!hopeless(e)) left[kind] = ids; }
  }
  const quizzes = Object.entries(orders.quizzes ?? {});
  if (quizzes.length > 0) {
    const keep: Record<string, string[]> = {};
    let banks: Bank[] | null = null;
    try { banks = await getBanks(eventId); } catch (e) { if (hopeless(e)) banks = []; }
    for (const [id, ids] of quizzes) {
      const bank = banks?.find((z) => z.id === id);
      if (banks && !bank) continue;
      if (!bank) { keep[id] = ids; continue; }
      const now = bank.questions.map((q) => ({ ...q, id: q.id ?? '' }));
      const to = byOrder(now, ids);
      if (sameOrder(now, to)) continue;
      try { banks = await putBank(eventId, bank, to); } catch (e) { if (!hopeless(e)) keep[id] = ids; }
    }
    if (Object.keys(keep).length > 0) left.quizzes = keep;
  }
  return Object.keys(left).length > 0 ? left : null;
}

/** 送出的期間又改了別的：只拿掉已經送好的那幾筆 */
export function ordersLeft(now: LocalOrders | undefined, sent: LocalOrders, left: LocalOrders | null): LocalOrders | undefined {
  if (!now) return undefined;
  const out: LocalOrders = {};
  for (const kind of ['intros', 'prizes'] as const) if (now[kind] && (now[kind] !== sent[kind] && now[kind]!.join() !== sent[kind]?.join() || left?.[kind])) out[kind] = now[kind];
  const quizzes = Object.fromEntries(Object.entries(now.quizzes ?? {}).filter(([id, ids]) => ids.join() !== sent.quizzes?.[id]?.join() || left?.quizzes?.[id]));
  if (Object.keys(quizzes).length > 0) out.quizzes = quizzes;
  return Object.keys(out).length > 0 ? out : undefined;
}
