import { useEffect, useMemo, useState } from 'react';
import { bare, FLOW_LABELS, flowAdd, flowRest, flowRows, type FlowItem, type FlowSource } from '@fafa/core/flow';
import { useReorder } from '@fafa/ui/reorder';
import { api } from './supabase';
import { useAsync } from './hooks';
import { Help } from './Help';

type Reply = FlowSource & { items: FlowItem[] | null };

/**
 * 節目流程（AC-CON-19）：整場的順序。沒排過的先照常見順序排好，拖一下或按 ↑↓ 就存。
 * active 變成 true 就重讀：在別的分頁新增的獎項、題庫，這裡要看得到。
 */
export function FlowEditor({ eventId, active, closed }: { eventId: string; active: boolean; closed: boolean }) {
  const [data, setData] = useState<Reply | null>(null);
  const [asking, setAsking] = useState(false);
  const { error, busy, run } = useAsync();
  const path = `/events/${eventId}/flow`;
  const load = () => run(async () => setData(await api<Reply>(path)));
  useEffect(() => { if (active) void load(); }, [eventId, active]);
  const rows = useMemo(() => (data ? flowRows(data.items, data) : []), [data]);
  const rest = useMemo(() => (data ? flowRest(rows, data) : []), [data, rows]);
  const save = (items: FlowItem[]) => void run(async () => {
    const before = data!;
    setData({ ...before, items });
    try {
      setData(await api<Reply>(path, { method: 'PUT', body: JSON.stringify({ items, was: before.items }) }));
    } catch (e) {
      // 沒存成：換成伺服器上現在的樣子（可能是別人剛改過），請他看過再排
      setData(await api<Reply>(path).catch(() => before));
      throw e;
    }
  });
  const order = (ids: string[]) => save(bare(ids.map((id) => rows.find((r) => r.id === id)!)));
  const move = (n: number, by: -1 | 1) => { const ids = rows.map((r) => r.id); [ids[n], ids[n + by]] = [ids[n + by]!, ids[n]!]; order(ids); };
  const drag = useReorder(rows.map((r) => r.id), order);
  const things = rest.filter((r) => r.ref), screens = rest.filter((r) => !r.ref);
  const chip = (r: (typeof rest)[number]) => <button key={r.id} type="button" disabled={busy} data-testid="flow-add" onClick={() => save(flowAdd(rows, r))}>＋ {FLOW_LABELS[r.k]}：{r.name}</button>;
  return (
    <div className="flow-page">
      <section className="card stack" data-testid="flow-editor" data-planned={data ? data.items !== null : undefined}>
        <h2 style={{ margin: 0 }}>今晚流程 <Help label="流程說明">現場在控台照這個順序，播出一項之後，預覽會自動準備好下一項，一路按「投放大螢幕」就好。當天在控台也能插入、跳過、換順序。</Help></h2>
        {data && rows.length === 0 && <p className="muted" style={{ margin: 0 }}>流程是空的，從旁邊加進來。</p>}
        <ol className="flow-rows" data-testid="flow-rows" data-reorder="">
          {rows.map((r, n) => (
            <li key={r.id} data-testid="flow-row" {...drag.item(r.id)}>
              {!closed && rows.length > 1 && !busy && drag.grip(r.id)}
              <span className="muted flow-kind">{FLOW_LABELS[r.k]}</span>
              <span className="flow-name"><strong>{r.name}</strong>{r.note && <span className="muted">{r.note}</span>}</span>
              {!closed && <span className="flow-tools">
                <button type="button" disabled={busy || n === 0} onClick={() => move(n, -1)} aria-label={`${r.name} 往前移`}>↑</button>
                <button type="button" disabled={busy || n === rows.length - 1} onClick={() => move(n, 1)} aria-label={`${r.name} 往後移`}>↓</button>
                <button type="button" disabled={busy} onClick={() => save(bare(rows.filter((x) => x.id !== r.id)))} aria-label={`從流程拿掉 ${r.name}`}>拿掉</button>
              </span>}
            </li>
          ))}
        </ol>
        {!data && !error && <p className="muted" role="status" style={{ margin: 0 }}>讀取中⋯</p>}
        {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
        {error && !data && <div className="row"><button disabled={busy} onClick={() => void load()}>再試一次</button></div>}
      </section>
      {!closed && data && (
        <section className="card stack" data-testid="flow-rest">
          <h2 style={{ margin: 0 }}>加進流程</h2>
          {things.length > 0 && <><span className="muted">還沒排進去的節目，按一下加到最後</span><div className="flow-chips">{things.map(chip)}</div></>}
          <span className="muted">畫面可以放很多次</span>
          <div className="flow-chips">{screens.map(chip)}</div>
          {asking ? (
            <div className="warn stack" role="alertdialog" aria-label="確認重新排">
              <span>現在的順序會換掉，照報到、出場、抽獎、問答、得獎者總覽重新排。</span>
              <div className="row"><button type="button" className="primary" disabled={busy} onClick={() => { setAsking(false); save(bare(flowRows(null, data))); }}>重新排</button><button type="button" onClick={() => setAsking(false)}>先不要</button></div>
            </div>
          ) : <div className="row"><button type="button" disabled={busy} data-testid="flow-reset" onClick={() => setAsking(true)}>重新照常見順序排</button></div>}
        </section>
      )}
    </div>
  );
}
