import { useCallback, useEffect, useState } from 'react';
import type { EventSummary } from '@fafa/core';
import './admin.css';
import { ControlImport, ReconcilePanel } from './Reconcile';
import { api } from './supabase';
import { EventResult } from './Summary';
import { WinnersPanel } from './Winners';

type Tab = 'winners' | 'result' | 'reconcile';
const TABS: [Tab, string][] = [['winners', '清冊'], ['result', '成果'], ['reconcile', '對帳']];

/** 控台的結束階段（AC-ONE-15）：得獎清冊、成果、對帳。和後台用同一份元件，用到才下載。 */
export function EndPanels({ eventId, readOnly }: { eventId: string; /** 過了使用期限：只能查看 */ readOnly: boolean }) {
  const [tab, setTab] = useState<Tab>('winners');
  const [data, setData] = useState<EventSummary | null>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(0);
  const [round, setRound] = useState(0);
  // 切到「成果」時重讀：剛核銷、剛對完帳的數字要是新的
  const load = useCallback(() => { setError(''); api<EventSummary>(`/events/${eventId}/summary`).then(setData, (e: Error) => setError(e.message)); }, [eventId]);
  useEffect(() => { if (tab === 'result') load(); }, [tab, load]);
  /** 在「對帳」作廢、在報到站核銷之後回到清冊：數字要是新的 */
  const [seen, setSeen] = useState(0);
  const pick = (k: Tab) => { if (k === 'winners' && tab !== k) setSeen((n) => n + 1); setTab(k); };
  return (
    <div className="adm con-edit con-end">
      <div className="seg" role="group" aria-label="活動結束後">
        {TABS.map(([k, t]) => <button key={k} type="button" aria-pressed={tab === k} onClick={() => pick(k)} data-testid={`end-tab-${k}`}>{t}{k === 'reconcile' && open > 0 && ` ${open}`}</button>)}
      </div>
      <div hidden={tab !== 'winners'}><WinnersPanel key={round} eventId={eventId} seen={seen} /></div>
      <div hidden={tab !== 'result'}>
        {error ? <div className="card stack"><p className="error" role="alert" style={{ margin: 0 }}>{error}</p><div className="row"><button type="button" onClick={load}>再試一次</button></div></div>
          : data ? <EventResult eventId={eventId} data={data} /> : <p className="muted" role="status">載入中…</p>}
      </div>
      <div hidden={tab !== 'reconcile'}>
        <ReconcilePanel key={round} eventId={eventId} closed={readOnly} empty="沒有要對的紀錄。" onOpen={setOpen} />
        <ControlImport eventId={eventId} closed={readOnly} onDone={() => setRound((n) => n + 1)} />
      </div>
    </div>
  );
}
