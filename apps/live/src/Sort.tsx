import { useEffect, useRef, useState, type ReactNode } from 'react';
import { byOrder, useReorder } from '@fafa/ui/reorder';

/** 存好了、清單還沒重讀回來：最多先照新的順序顯示多久 */
const SETTLE_MS = 8000;

/**
 * 控台的「調整順序」：平常清單是用來選要播什麼的，打開才出現拖拉的把手與上下移，免得現場手一滑換了順序。
 * 每移一次就存；連續移很多次時一次只送一個，最後送出的一定是最後的順序。
 */
export function useSort(ids: string[], put: (ids: string[], was: string[]) => Promise<void>) {
  const [open, setOpen] = useState(false);
  const [want, setWant] = useState<string[] | null>(null);
  const [error, setError] = useState('');
  const work = useRef<{ next: string[] | null; running: boolean }>({ next: null, running: false });
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef(put);
  latest.current = put;
  /** 清單現在的順序（還沒算這次換的） */
  const shown = useRef(ids);
  shown.current = ids;
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; clearTimeout(timer.current); }; }, []);
  const order = byOrder(ids.map((id) => ({ id })), want).map((x) => x.id);
  const save = async (to: string[]) => {
    const w = work.current;
    clearTimeout(timer.current);
    setWant(to); setError('');
    w.next = to;
    if (w.running) return;
    w.running = true;
    while (w.next) {
      const next: string[] = w.next;
      w.next = null;
      try { await latest.current(next, shown.current); } catch (e) {
        // 後面等著的那一次是接著這一次排的：一起作廢，說清楚，請他看過現在的順序再排
        w.next = null;
        if (alive.current) { setWant(null); setError((e as Error).message); }
      }
    }
    w.running = false;
    if (alive.current) timer.current = setTimeout(() => setWant(null), SETTLE_MS);
  };
  const drag = useReorder(order, (to) => void save(to));
  const on = open && ids.length > 1;
  const move = (id: string, by: -1 | 1) => {
    const at = order.indexOf(id);
    const to = [...order];
    [to[at], to[at + by]] = [to[at + by]!, to[at]!];
    void save(to);
  };
  return {
    on,
    /** 照（還在存的）新順序排好的編號 */
    order,
    item: (id: string) => ({ ...drag.item(id), 'data-sorting': on || undefined }),
    /** 放在那一列最前面 */
    grip: (id: string): ReactNode => on && drag.grip(id),
    /** 放在那一列最後面 */
    arrows: (id: string, name: string): ReactNode => on && (
      <span className="sort-arrows">
        <button type="button" aria-disabled={order[0] === id} onClick={() => { if (order[0] !== id) move(id, -1); }} aria-label={`${name} 往前移`}>↑</button>
        <button type="button" aria-disabled={order.at(-1) === id} onClick={() => { if (order.at(-1) !== id) move(id, 1); }} aria-label={`${name} 往後移`}>↓</button>
      </span>
    ),
    toggle: (testid: string, disabled = false): ReactNode => ids.length > 1 && (
      <button type="button" data-testid={testid} disabled={disabled} onClick={() => setOpen(!on)}>{on ? '排好了' : '調整順序'}</button>
    ),
    problem: error ? <p className="error" role="alert" style={{ margin: 0 }}>順序沒有存成：{error}</p> : null,
  };
}
