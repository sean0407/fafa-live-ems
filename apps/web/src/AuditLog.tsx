import { useCallback, useEffect, useState } from 'react';
import { api, download } from './supabase';
import { useAsync } from './hooks';

interface Entry { id: string; at: string; label: string; actor: string; target: string | null }

const when = (iso: string) => new Date(iso).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false });

/** 操作紀錄（AC-PLT-08）：誰、何時、對誰做了什麼，可匯出 CSV。只有擁有者看得到。 */
export function AuditLog() {
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [more, setMore] = useState(false);
  const { error, busy, run } = useAsync();

  const load = useCallback((before?: string) => run(async () => {
    const r = await api<{ entries: Entry[]; more: boolean }>(`/audit${before ? `?before=${before}` : ''}`);
    setEntries((old) => (before ? [...(old ?? []), ...r.entries] : r.entries));
    setMore(r.more);
  }), [run]);
  useEffect(() => { void load(); }, [load]);

  return (
    <section className="card stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0 }}>操作紀錄</h2>
        <div className="row">
          <button disabled={busy} onClick={() => void run(async () => { await download('/audit/export', '操作紀錄.csv'); await load(); })}>匯出 CSV</button>
          {/* AC-PLT-06：自動與提早刪除的紀錄（什麼時候、刪了哪場、幾筆），沒有個資 */}
          <button disabled={busy} data-testid="deletions-export" onClick={() => void run(() => download('/deletions/export', '刪除紀錄.csv'))}>刪除紀錄 CSV</button>
        </div>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {!entries ? (error && !busy ? <div className="row"><button onClick={() => void load()}>再試一次</button></div> : <p className="muted" role="status">載入中…</p>) : entries.length === 0 ? <p className="muted">還沒有紀錄。</p> : (
        <ul className="list">
          {entries.map((e) => (
            <li key={e.id} data-testid="audit-row">
              <div className="list-main">
                <span>{e.label}{e.target && `：${e.target}`}</span>
                <span className="muted">{when(e.at)}・{e.actor}</span>
              </div>
            </li>
          ))}
        </ul>
      )}
      {more && entries && <button disabled={busy} onClick={() => void load(entries[entries.length - 1]!.id)}>載入更多</button>}
    </section>
  );
}
