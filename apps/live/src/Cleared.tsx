import { useCallback, useEffect, useRef, useState } from 'react';
import { countLines, type RoundCounts } from './Retreat';
import { hostFile, hostPost } from './token';

interface Round { id: string; at: string; by: string | null; until: string; counts: RoundCounts; /** 不能復原的原因；null 是可以 */ why: 'closed' | 'taken' | 'changed' | null }
interface Late { at: string; from: 'station' | 'console'; kind: string; who: string | null; prize: string | null }
interface View { checkins: { name: string; employeeNo: string | null; at: string }[]; winners: { name: string | null; employeeNo: string | null; prize: string; at: string; state: 'won' | 'claimed' | 'void' }[]; quiz?: { game: string; name: string; employeeNo: string | null; points: number }[] }

const WHY = { closed: '活動已經結束，只能查看和匯出。', taken: '退回之後已經有新的正式紀錄，只能查看和匯出。', changed: '退回之後名單或獎項少了東西，放不回去，只能查看和匯出。' };
const STATE = { won: '未領取', claimed: '已領取', void: '作廢' };
const KIND: Record<string, string> = { checkin: '報到', cancel: '取消報到', walk_in: '現場新增', claim: '領獎', claim_cancel: '取消領獎', unclaim: '取消領獎', draw: '抽獎', void: '作廢', team_start: '分組' };
const when = (iso: string) => new Date(iso).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

/** 退回時清掉的每一輪：查看、匯出、7 天內復原；以及退回之前就斷線、後來才傳上來的紀錄（AC-ONE-12、13）。只有擁有者看得到，沒有就什麼都不顯示。 */
export function Cleared({ event, online, blocked, restored }: { event: string; online: boolean; /** 現在不能復原的原因 */ blocked: string | null; restored: () => Promise<void> }) {
  const [data, setData] = useState<{ rounds: Round[]; late: Late[] } | null>(null);
  const [view, setView] = useState<{ id: string; v: View } | null>(null);
  const [ask, setAsk] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const load = useCallback(async () => {
    try { const v = await hostPost<{ rounds: Round[]; late: Late[] }>(`/events/${event}/cleared`, null, 'GET'); if (alive.current) setData(v); }
    catch { /* 讀不到就不顯示：不影響控場 */ }
  }, [event]);
  useEffect(() => { if (online) void load(); }, [online, load]);
  const keep = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (ask) keep.current?.focus(); }, [ask]);
  const run = async (work: () => Promise<void>) => {
    setBusy(true); setError('');
    try { await work(); } catch (e) { if (alive.current) { setError((e as Error).message); void load(); } } finally { if (alive.current) setBusy(false); }
  };
  if (!data || (data.rounds.length === 0 && data.late.length === 0)) return null;
  return (
    <details className="card cleared" data-testid="cleared">
      <summary>{data.rounds.length > 0 ? '退回時清掉的紀錄' : '退回之前斷線的電腦補傳的紀錄'}</summary>
      <div className="stack">
        {data.rounds.map((r) => (
          <section key={r.id} className="stack" data-testid="cleared-round">
            <div><strong>{when(r.at)} 清掉的</strong><p>{countLines(r.counts).join('、')}。{r.why ? WHY[r.why] : ''}保留到 {when(r.until)}，之後自動刪除。</p></div>
            <div className="row">
              <button type="button" disabled={busy || !online} aria-expanded={view?.id === r.id} onClick={() => view?.id === r.id ? setView(null) : void run(async () => { const v = await hostPost<View>(`/events/${event}/cleared/${r.id}`, null, 'GET'); if (alive.current) setView({ id: r.id, v }); })} data-testid="cleared-view">{view?.id === r.id ? '收起來' : '查看'}</button>
              <button type="button" disabled={busy || !online} onClick={() => void run(() => hostFile(`/events/${event}/cleared/${r.id}/export`, '退回時清掉的紀錄.csv'))} data-testid="cleared-export">匯出</button>
              {!r.why && <button type="button" disabled={busy || !online} aria-expanded={ask === r.id} onClick={() => { setError(''); setAsk(r.id); }} data-testid="cleared-restore">復原</button>}
            </div>
            {ask === r.id && !r.why && (
              <div className="warn row con-alert" role="alertdialog" aria-label="復原清掉的紀錄">
                <span>{blocked ?? '要復原嗎？報到、得獎、領獎都會回到清掉之前的樣子，活動回到正式進行中。'}</span>
                <button type="button" ref={keep} disabled={busy} onClick={() => setAsk(null)}>先不要</button>
                {!blocked && <button type="button" className="primary" disabled={busy || !online} onClick={() => void run(async () => { await hostPost(`/events/${event}/cleared/${r.id}/restore`, {}); await restored(); })} data-testid="cleared-go">{busy ? '復原中…' : '復原，回到正式'}</button>}
              </div>
            )}
            {view?.id === r.id && (
              <div className="cleared-list" tabIndex={0} role="region" aria-label="清掉的紀錄內容" data-testid="cleared-list">
                {view.v.winners.length > 0 && <><h3>得獎</h3><ul>{view.v.winners.map((w, i) => <li key={i}><span>{w.name ?? '（已刪除）'}{w.employeeNo && ` ${w.employeeNo}`}</span><span>{w.prize}，{STATE[w.state]}</span></li>)}</ul></>}
                {!!view.v.quiz?.length && <><h3>問答</h3><ul>{view.v.quiz.map((p, i) => <li key={i}><span>{p.name}{p.employeeNo && ` ${p.employeeNo}`}</span><span>{p.game}，{p.points} 分</span></li>)}</ul></>}
                {view.v.checkins.length > 0 && <><h3>報到</h3><ul>{view.v.checkins.map((p, i) => <li key={i}><span>{p.name}{p.employeeNo && ` ${p.employeeNo}`}</span><span>{when(p.at)}</span></li>)}</ul></>}
              </div>
            )}
          </section>
        ))}
        {data.late.length > 0 && (
          <section className="stack" data-testid="cleared-late">
            <div><strong>退回之後才傳上來的</strong><p>這些電腦在退回之前就斷線，紀錄屬於上一輪，沒有放進現在的活動。</p></div>
            <div className="cleared-list" tabIndex={0} role="region" aria-label="退回之後才傳上來的紀錄"><ul>{data.late.map((l, i) => <li key={i}><span>{l.from === 'station' ? '報到站' : '控台'}，{KIND[l.kind] ?? '其他'}{l.prize && ` ${l.prize}`}</span><span>{[l.who, when(l.at)].filter(Boolean).join('，')}</span></li>)}</ul></div>
          </section>
        )}
        {error && <p className="error" role="alert">{error}</p>}
      </div>
    </details>
  );
}
