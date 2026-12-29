import { byOrder } from '@fafa/ui/reorder';
import { hostPost } from './token';

/** 一份清單離線時換的順序：ids 是要的順序，was 是第一次換之前的（用來看這段期間別人有沒有也換過） */
export interface LocalOrder { ids: string[]; was: string[]; /** 別人也換過，等操作的人選：那時伺服器上的順序 */ now?: string[] }
/** 離線時改過、還沒送給伺服器的順序 */
export interface LocalOrders { intros?: LocalOrder; prizes?: LocalOrder; quizzes?: Record<string, LocalOrder> }
/** 一份清單在哪裡：出場、獎項，或哪一份題庫 */
export type OrderOf = 'intros' | 'prizes' | { quiz: string };

const get = (o: LocalOrders | undefined, of: OrderOf) => (typeof of === 'string' ? o?.[of] : o?.quizzes?.[of.quiz]);
/** 換掉（null 是拿掉）其中一份；都空了回 undefined */
function put(o: LocalOrders | undefined, of: OrderOf, v: LocalOrder | null): LocalOrders | undefined {
  const out: LocalOrders = { ...o };
  if (typeof of === 'string') { if (v) out[of] = v; else delete out[of]; } else {
    const quizzes = { ...out.quizzes };
    if (v) quizzes[of.quiz] = v; else delete quizzes[of.quiz];
    if (Object.keys(quizzes).length > 0) out.quizzes = quizzes; else delete out.quizzes;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
export const allOrders = (o: LocalOrders | undefined): OrderOf[] => [...(['intros', 'prizes'] as const).filter((k) => o?.[k]), ...Object.keys(o?.quizzes ?? {}).map((quiz) => ({ quiz }))];
/** 離線時換了一次：第一次換的時候記下原本的順序 */
export const noteOrder = (o: LocalOrders | undefined, of: OrderOf, ids: string[], was: string[]) => put(o, of, { ids, was: get(o, of)?.was ?? was });
/** 線上又排過、或選了用後台的：這台等著送的那一份作廢 */
export const dropOrder = (o: LocalOrders | undefined, of: OrderOf) => put(o, of, null);
/** 選了用這台的：他看過、要蓋掉的是那時的順序；送出之前後台又換了，會再問一次 */
export const forceOrder = (o: LocalOrders | undefined, of: OrderOf) => { const v = get(o, of); return v ? put(o, of, { ids: v.ids, was: v.now ?? v.was }) : o; };
export const clashes = (o: LocalOrders | undefined) => allOrders(o).filter((of) => get(o, of)!.now);

export interface BankQuestion { id?: string; kind: 'single' | 'truefalse'; text: string; options: string[]; answer: number; limit: number; points: 'standard' | 'double' | 'none'; image: string | null }
export interface Bank { id: string; name: string; version: number; questions: BankQuestion[] }

export const getBanks = async (eventId: string): Promise<Bank[]> => (await hostPost<{ quizzes: Bank[] }>(`/events/${eventId}/quizzes`, undefined, 'GET')).quizzes;
/** 整份題目一次存；version 是讀到的那一份，別人改過就不會存 */
export const putBank = async (eventId: string, bank: Bank, questions: BankQuestion[]): Promise<Bank[]> =>
  (await hostPost<{ quizzes: Bank[] }>(`/events/${eventId}/quizzes/${bank.id}/questions`, { version: bank.version, questions: questions.map(({ image, ...q }) => q) }, 'PUT')).quizzes;

/** 兩邊都有的那幾項，前後順序一不一樣 */
function sameWay(a: readonly string[], b: readonly string[]) {
  const inA = new Set(a), inB = new Set(b);
  return a.filter((x) => inB.has(x)).join() === b.filter((x) => inA.has(x)).join();
}
/** 再送也一樣不行（沒有權限、活動結束或刪掉、題庫刪掉）：不必再留。其他的（連不上、題庫正在用、清單剛好變了）要再送。 */
const hopeless = (e: unknown) => { const { status, code } = e as { status?: number; code?: string }; return status === 403 || ['event_closed', 'event_not_found', 'quiz_not_found'].includes(code ?? ''); };

/**
 * 回到線上後補傳離線時改的順序。先讀伺服器現在的清單再排：這段期間別人新增的接在後面，刪掉的不會回來。
 * 別人也換過順序、又和這台要的不一樣：不蓋掉，記下伺服器的順序（now），讓操作的人選。
 * 回傳還沒送成的；全部送好是 undefined。
 */
export async function sendOrders(eventId: string, orders: LocalOrders): Promise<LocalOrders | undefined> {
  let left: LocalOrders | undefined;
  const base = `/events/${eventId}`;
  const send = async (of: OrderOf, now: { id: string }[], save: (to: { id: string }[]) => Promise<unknown>) => {
    const o = get(orders, of)!;
    const ids = now.map((x) => x.id);
    if (sameWay(ids, o.ids)) return;
    if (!sameWay(ids, o.was)) { left = put(left, of, { ...o, now: ids }); return; }
    await save(byOrder(now, o.ids));
  };
  for (const of of allOrders(orders)) {
    const o = get(orders, of)!;
    let read = o.was;
    if (o.now) { left = put(left, of, o); continue; }
    try {
      if (typeof of === 'string') {
        const now = (await hostPost<Record<typeof of, { id: string }[]>>(`${base}/${of}`, undefined, 'GET'))[of];
        read = now.map((x) => x.id);
        await send(of, now, (to) => hostPost(`${base}/${of}/order`, { ids: to.map((x) => x.id), was: now.map((x) => x.id) }, 'PUT'));
      } else {
        const bank = (await getBanks(eventId)).find((z) => z.id === of.quiz);
        if (bank) await send(of, bank.questions.map((q) => ({ ...q, id: q.id ?? '' })), (to) => putBank(eventId, bank, to as BankQuestion[]));
      }
    } catch (e) {
      if (hopeless(e)) continue;
      // 讀完到寫入之間別人剛換過：記下這次看到的完整順序，下一次一比就知道換過，會問人，不會默默蓋掉
      left = put(left, of, (e as { code?: string }).code === 'sort_changed' ? { ...o, was: read } : o);
    }
  }
  return left;
}

/** 送完之後這台還要留什麼：送的期間又改過的照新的留，其他的換成還沒送成的那幾份 */
export function ordersLeft(now: LocalOrders | undefined, sent: LocalOrders, left: LocalOrders | undefined): LocalOrders | undefined {
  let out: LocalOrders | undefined;
  for (const of of allOrders(now)) {
    const v = get(now, of)!;
    const same = JSON.stringify(v) === JSON.stringify(get(sent, of));
    const keep = same ? get(left, of) : v;
    if (keep) out = put(out, of, keep);
  }
  return out;
}
