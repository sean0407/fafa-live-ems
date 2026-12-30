import { useEffect, useState } from 'react';
import { checkQuestion, MAX_QUESTIONS, TASK_TEXT_MAX, TEAM_GAME_NAMES, type AnyKind, type PointMode, type TeamGame } from '@fafa/core/quiz';
import { useReorder } from '@fafa/ui/reorder';
import { api } from './supabase';
import { useAsync } from './hooks';
import { useUnsaved } from './unsaved';

interface Saved { id: string; kind: AnyKind; text: string; limit: number; points: PointMode }
export interface TaskBank { id: string; version: number; questions: Saved[] }
interface Row { key: string; id?: string; text: string; limit: number; points: PointMode }
const SECONDS = [30, 45, 60, 90, 120];
let seq = 0;
const rows = (b: TaskBank): Row[] => b.questions.map((q) => ({ key: q.id, id: q.id, text: q.text, limit: q.limit, points: q.points }));

/** 支援前線的清單（AC-GAM-07）：一行一樣東西，照順序出在大螢幕上。 */
export function TaskList({ eventId, bank, closed, saved }: { eventId: string; bank: TaskBank & { game: TeamGame }; closed: boolean; saved: () => Promise<void> }) {
  const [list, setList] = useState<Row[]>(() => rows(bank));
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState('');
  /** 錯誤講的是上一次按儲存時的內容：改了就收起來 */
  const [edited, setEdited] = useState(false);
  const { error, busy, run } = useAsync();
  const name = `${TEAM_GAME_NAMES[bank.game]}的清單`;
  useUnsaved(name, dirty);
  useEffect(() => { if (!dirty) setList(rows(bank)); }, [bank.id, bank.version]);
  const edit = (next: Row[]) => { setList(next); setDirty(true); setNotice(''); setEdited(true); };
  const set = (key: string, patch: Partial<Row>) => edit(list.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const drag = useReorder(list.map((r) => r.key), (keys) => edit(keys.flatMap((k) => list.find((r) => r.key === k) ?? [])));
  const save = () => void run(async () => {
    setEdited(false);
    const questions = list.map((r, i) => {
      const c = checkQuestion({ ...(r.id ? { id: r.id } : {}), kind: 'task', text: r.text, limit: r.limit, points: r.points });
      if (!c.ok) throw new Error(`第 ${i + 1} 項：${r.text.trim() ? c.error : '還沒填，不要的請按「刪除」。'}`);
      return c.q;
    });
    await api(`/events/${eventId}/quizzes/${bank.id}/questions`, { method: 'PUT', body: JSON.stringify({ version: bank.version, questions }) });
    setDirty(false);
    await saved();
    setNotice('已儲存。');
  });
  return (
    <div className="stack" data-testid="task-list">
      <h3 style={{ margin: 0 }}>{name}（{list.length} 項）</h3>
      {list.length === 0 && <p className="muted" style={{ margin: 0 }}>清單是空的，控台不能開始這個遊戲。</p>}
      <ol className="task-rows">
        {list.map((r, i) => (
          <li key={r.key} data-testid="task-row" {...drag.item(r.key)}>
            {!closed && list.length > 1 && !busy ? drag.grip(r.key) : <span />}
            <input value={r.text} maxLength={TASK_TEXT_MAX} disabled={closed || busy} aria-label={`第 ${i + 1} 項`} placeholder="例如：一支口紅" onChange={(e) => set(r.key, { text: e.target.value })} />
            <select value={r.limit} disabled={closed || busy} aria-label={`第 ${i + 1} 項的秒數`} onChange={(e) => set(r.key, { limit: Number(e.target.value) })}>
              {[...new Set([...SECONDS, r.limit])].sort((a, b) => a - b).map((s) => <option key={s} value={s}>{s} 秒</option>)}
            </select>
            {!closed && <button type="button" disabled={busy} aria-label={`刪除第 ${i + 1} 項`} onClick={() => edit(list.filter((x) => x.key !== r.key))}>刪除</button>}
          </li>
        ))}
      </ol>
      {!closed && (
        <div className="row">
          <button type="button" disabled={busy || list.length >= MAX_QUESTIONS} onClick={() => edit([...list, { key: `new${++seq}`, text: '', limit: 60, points: 'standard' }])}>加一項</button>
          <button type="button" className="primary" disabled={busy || !dirty} onClick={save}>儲存清單</button>
        </div>
      )}
      {error && !edited && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      {notice && <p className="notice" role="status" style={{ margin: 0 }}>{notice}</p>}
    </div>
  );
}
