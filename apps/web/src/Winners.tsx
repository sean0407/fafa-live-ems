import { useCallback, useEffect, useRef, useState } from 'react';
import { api, download } from './supabase';
import { Help } from './Help';
import { useAsync } from './hooks';

interface Winner {
  id: string; prize: string; round: number; method: string; name: string | null; employeeNo: string | null; department: string | null;
  state: 'won' | 'claimed' | 'void'; status: string; claimedAt: string | null; station: string | null;
}
const PAGE = 50;
const STATES: [Winner['state'] | null, string][] = [[null, '全部'], ['won', '未領取'], ['claimed', '已領取'], ['void', '已作廢']];
const time = (iso: string) => new Date(iso).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

/** 活動成果（給老闆）與抽獎說明（給員工）：另開一頁，直接列印或存成 PDF。 */
export function ReportPanel({ eventId }: { eventId: string }) {
  return (
    <section className="card stack" data-testid="report-panel">
      <h2 style={{ margin: 0 }}>活動成果 <Help label="活動成果說明">活動成果是報到、得獎、問答的統計，可以直接給主管看。抽獎說明列出每一次抽獎的時間、人數、資格與作廢、重抽，可以給同仁看。兩份都沒有姓名，能列印或存成 PDF。</Help></h2>
      <div className="row">
        <a className="btn" href={`/app/summary/${eventId}`} target="_blank" rel="noopener">看活動成果</a>
        <a className="btn" href={`/app/summary/${eventId}?view=draws`} target="_blank" rel="noopener">看抽獎說明</a>
      </div>
    </section>
  );
}

/**
 * 得獎清冊（AC-DRW-09、10）：已經揭曉的每一筆得獎與領取狀態；匯出中獎清冊與抽獎稽核紀錄。
 * 活動結束後也看得到、匯得出來。
 */
export function WinnersPanel({ eventId, seen = 0 }: { eventId: string; /** 變了就重讀（搜尋與篩選留著） */ seen?: number }) {
  const [list, setList] = useState<Winner[] | null>(null);
  const [q, setQ] = useState('');
  const [only, setOnly] = useState<Winner['state'] | null>(null);
  const [shown, setShown] = useState(PAGE);
  const { error, busy, run } = useAsync();
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const load = useCallback(() => run(async () => {
    const next = await api<{ rows: Winner[] }>(`/events/${eventId}/winners`);
    if (alive.current) setList(next.rows);
  }), [eventId, run]);
  useEffect(() => { void load(); }, [load, seen]);

  const key = q.trim().toLowerCase();
  const hits = (list ?? []).filter((w) => (!only || w.state === only) && (!key || [w.prize, w.name, w.employeeNo, w.department, w.status].some((v) => v?.toLowerCase().includes(key))));
  const count = (state: Winner['state'] | null) => (list ?? []).filter((w) => !state || w.state === state).length;

  return (
    <section className="card stack" data-testid="winners-panel">
      <h2 style={{ margin: 0 }}>得獎清冊 <Help label="得獎清冊說明">清冊有每位得獎者的獎項、價值與領取狀態；稽核紀錄有每次抽獎的獎池人數、規則、操作人，以及每一筆作廢、重抽與取消。兩份都不含身分證字號。</Help></h2>
      {list && list.length > 0 && (
        <div className="chips" role="group" aria-label="只看哪一種" data-testid="winners-summary">
          {STATES.map(([k, t]) => <button key={t} type="button" aria-pressed={only === k} data-testid={`winners-${k ?? 'all'}`} onClick={() => { setOnly(k); setShown(PAGE); }}>{t} <strong>{count(k)}</strong></button>)}
        </div>
      )}
      <div className="row">
        <button disabled={busy} onClick={() => void load()}>重新整理</button>
        <button disabled={busy} onClick={() => void run(() => download(`/events/${eventId}/winners/export`, '中獎清冊.csv'))}>匯出中獎清冊</button>
        <button disabled={busy} onClick={() => void run(() => download(`/events/${eventId}/draws/export`, '抽獎稽核紀錄.csv'))}>匯出抽獎稽核紀錄</button>
      </div>
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      {!list && !error && <p className="muted" role="status" style={{ margin: 0 }}>載入中…</p>}
      {list && list.length === 0 && <p className="muted" style={{ margin: 0 }}>還沒有揭曉的得獎者。</p>}
      {list && list.length > 0 && (
        <>
          <label>找得獎者（姓名、員工編號、部門、獎項或狀態）
            <input type="search" value={q} maxLength={50} onChange={(e) => { setQ(e.target.value); setShown(PAGE); }} />
          </label>
          {hits.length === 0 ? <p className="muted" style={{ margin: 0 }}>沒有符合的得獎紀錄。</p> : (
            <ul className="list">
              {hits.slice(0, shown).map((w) => (
                <li key={w.id} data-testid="winner-row" data-state={w.state}>
                  <div className="list-main">
                    <strong>{w.name ?? '（姓名已刪除）'}<span className="tag">{w.status}</span></strong>
                    <span>{w.prize}・第 {w.round} 輪・{w.method}</span>
                    <span className="muted">{[w.employeeNo, w.department, w.claimedAt ? `${time(w.claimedAt)} 領取${w.station ? `（${w.station}）` : ''}` : null].filter(Boolean).join('・') || '—'}</span>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {hits.length > shown && <div className="row"><button onClick={() => setShown(shown + PAGE)}>再顯示 {Math.min(PAGE, hits.length - shown)} 筆（共 {hits.length} 筆）</button></div>}
        </>
      )}
    </section>
  );
}
