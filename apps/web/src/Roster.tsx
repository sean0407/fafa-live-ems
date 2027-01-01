import { Fragment, useEffect, useState, type FormEvent } from 'react';
import { CATEGORY_LABELS, type Category } from '@fafa/core';
import { api } from './supabase';
import { useAsync } from './hooks';
import { useUnsaved } from './unsaved';
import { RosterImport } from './RosterImport';

// 名單：匯入、復原、個別新增與刪除、搜尋。後台的名單頁和控台的「準備」用同一份。

export interface Attendee { id: string; name: string; employeeNo: string | null; department: string | null; table: string | null; seat?: string | null; nickname?: string | null; onStage?: boolean; category: Category; source: 'import' | 'manual' | 'walk_in'; hasVerifyCode: boolean; link: string }
export interface Usage { trial: boolean; limit: number; roster: number; total: number }
export interface LastImport { batch: string; appliedAt: string; summary: { added: number; updated: number; removed: number }; canUndo: boolean }
/** 名單頁要的那幾樣（GET /api/events/:id） */
export interface RosterData { usage: Usage; lastImport: LastImport | null; /** 有沒有連名單一起給（總覽不拿姓名） */ listed: boolean; attendees: Attendee[]; search: string }

const SOURCE_LABELS = { import: '', manual: '個別新增', walk_in: '現場新增' } as const;
const taipeiDateTime = (iso: string) => new Date(iso).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

export function RosterPanel({ eventId, data, closed, active, failed, onNotice, reload }: {
  eventId: string; data: RosterData; closed: boolean; /** 現在看得到；換頁時把開到一半的確認收起來 */ active: boolean;
  /** 剛剛沒讀到：不再寫「讀取中」 */ failed: boolean; onNotice: (message: string) => void; reload: (q?: string) => Promise<void>;
}) {
  const [query, setQuery] = useState('');
  /** 名單上正要刪除、等著確認的那一位 */
  const [removing, setRemoving] = useState<string | null>(null);
  /** 按下「復原」時畫面上是哪一次匯入：確認時就復原那一次 */
  const [undoBatch, setUndoBatch] = useState<string | null>(null);
  const { error, busy, run } = useAsync();
  // 最近一次匯入換了（別人又匯入了一次）：關掉還開著的復原確認，請主辦看過新的再決定
  const lastBatch = data.lastImport?.batch ?? null;
  useEffect(() => { if (undoBatch && undoBatch !== lastBatch) setUndoBatch(null); }, [lastBatch, undoBatch]);
  useEffect(() => { if (!active) setUndoBatch(null); }, [active]);
  const undoing = undoBatch !== null;
  const { usage } = data;
  const walkIns = usage.total - usage.roster;
  const act = (fn: () => Promise<string>) => run(async () => {
    onNotice('');
    const message = await fn();
    setUndoBatch(null);
    onNotice(message);
    await reload(query);
  });
  return (
    <>
      {error && <p className="error" role="alert">{error}</p>}
      <p style={{ margin: '0 0 12px' }} data-testid="usage">
        名單 {usage.roster} 人{walkIns > 0 ? `＋現場新增 ${walkIns} 人` : ''}／上限 {usage.limit} 人
        {usage.trial && <span className="muted">（試用活動最多 {usage.limit} 人，開通後依購買的人數級距）</span>}
      </p>
      {!closed && <RosterImport eventId={eventId} onDone={(message) => { onNotice(message); void reload(query); }} />}

      {data.lastImport && (
        <section className="card stack" data-testid="last-import">
          <p style={{ margin: 0 }}>
            最近一次匯入：{taipeiDateTime(data.lastImport.appliedAt)}，新增 {data.lastImport.summary.added} 人、更新 {data.lastImport.summary.updated} 人、移除 {data.lastImport.summary.removed} 人。
          </p>
          {data.lastImport.canUndo && !closed && !undoing && <div className="row"><button onClick={() => { setUndoBatch(data.lastImport!.batch); }}>復原這次匯入</button></div>}
          {undoing && (
            <div className="warn stack">
              <span>復原後，這次新增的人會從名單移除、被移除的人會放回來、被更新的資料會改回去。匯入之後另外新增的人不受影響。</span>
              <div className="row">
                <button className="danger" disabled={busy} onClick={() => void act(async () => {
                  const r = await api<{ summary: { removed: number; restored: number; reverted: number; total: number } }>(`/events/${eventId}/imports/undo`, { method: 'POST', body: JSON.stringify({ batch: undoBatch }) });
                  return `已復原：移除 ${r.summary.removed} 人、放回 ${r.summary.restored} 人、改回 ${r.summary.reverted} 人。名單現在共 ${r.summary.total} 人。`;
                })}>確定復原</button>
                <button disabled={busy} onClick={() => setUndoBatch(null)}>先不要</button>
              </div>
            </div>
          )}
        </section>
      )}

      {!closed && <AddAttendee eventId={eventId} onAdded={() => void reload(query)} />}
      <section className="card stack" data-testid="roster-list">
        <h2 style={{ margin: 0 }}>名單（{usage.total} 人）</h2>
        <form role="search" className="row" onSubmit={(e) => { e.preventDefault(); void reload(query); }}>
          <label style={{ flex: '1 1 200px' }}>搜尋姓名或員工編號
            <input type="search" value={query} maxLength={50} onChange={(e) => setQuery(e.target.value)} />
          </label>
          <button style={{ alignSelf: 'end' }}>搜尋</button>
          {data.search && <button type="button" style={{ alignSelf: 'end' }} onClick={() => { setQuery(''); void reload(''); }}>清除</button>}
        </form>
        {data.search && <p className="muted" style={{ margin: 0 }}>「{data.search}」找到 {data.attendees.length} 位{data.attendees.length >= 200 ? '以上（只顯示前 200 位）' : ''}。</p>}
        {data.listed && !data.search && usage.total > data.attendees.length && <p className="muted" style={{ margin: 0 }}>只顯示前 {data.attendees.length} 位，其他人請用搜尋。</p>}
        {!data.listed && !failed && <p className="muted" role="status" style={{ margin: 0 }}>名單讀取中⋯</p>}
        <div className="table-wrap">
          {/* 手機上一人一張卡片（admin.css），欄位名稱寫在 data-label；寬螢幕是一般的表格 */}
          <table className="roster-table">
            <thead style={{ whiteSpace: 'nowrap' }}><tr><th style={{ minWidth: 120 }}>姓名</th><th style={{ minWidth: 110 }}>員工編號</th><th style={{ minWidth: 110 }}>部門</th><th style={{ minWidth: 110 }}>桌次</th><th>身分</th><th>驗證碼</th><th>個人連結</th>{!closed && <th><span className="sr-only">刪除</span></th>}</tr></thead>
            <tbody>
              {data.attendees.map((a) => (
                <Fragment key={a.id}>
                <tr data-testid="attendee-row">
                  <td>{a.name}{a.nickname && <span className="muted">（{a.nickname}）</span>}{SOURCE_LABELS[a.source] && <span className="tag">{SOURCE_LABELS[a.source]}</span>}{a.onStage === false && <span className="tag">不上大螢幕</span>}</td>
                  <td data-label="員工編號">{a.employeeNo ?? '—'}</td><td data-label="部門">{a.department ?? '—'}</td><td data-label="桌次">{a.table ?? '—'}{a.seat && <span className="muted">・座位 {a.seat}</span>}</td><td data-label="身分">{CATEGORY_LABELS[a.category] ?? a.category}</td><td data-label="驗證碼">{a.hasVerifyCode ? '有' : '—'}</td>
                  <td className="link" data-label="個人連結"><a href={a.link} data-testid="personal-link">{a.link}</a></td>
                  {!closed && <td className="act"><button type="button" className="quiet" aria-label={`刪除 ${a.name}`} aria-expanded={removing === a.id} onClick={() => setRemoving(removing === a.id ? null : a.id)}>刪除</button></td>}
                </tr>
                {removing === a.id && !closed && <RemoveAttendee eventId={eventId} who={a} onCancel={() => setRemoving(null)} onRemoved={() => { setRemoving(null); onNotice(`已刪除 ${a.name}。`); void reload(query); }} />}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

function RemoveAttendee({ eventId, who, onCancel, onRemoved }: { eventId: string; who: Attendee; onCancel: () => void; onRemoved: () => void }) {
  const { error, busy, run } = useAsync();
  return (
    <tr data-testid="remove-attendee">
      <td colSpan={8} className="link">
        <div className="warn stack" role="alertdialog" aria-label={`確認刪除 ${who.name}`}>
          <span>把 {who.name} 從名單刪除？刪除後不能復原，他的個人 QR 也會失效。</span>
          <div className="row">
            <button type="button" className="danger" disabled={busy} onClick={() => void run(async () => { await api(`/events/${eventId}/attendees/${who.id}`, { method: 'DELETE', body: JSON.stringify({ name: who.name, employeeNo: who.employeeNo }) }); onRemoved(); })}>確定刪除</button>
            <button type="button" autoFocus disabled={busy} onClick={onCancel}>先不要</button>
          </div>
          {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
        </div>
      </td>
    </tr>
  );
}

function AddAttendee({ eventId, onAdded }: { eventId: string; onAdded: () => void }) {
  const empty = { name: '', employeeNo: '', department: '', table: '', category: 'employee' as Category, verifyCode: '', seatNo: '', nickname: '', onStage: true };
  const [v, setV] = useState(empty);
  const { error, busy, run } = useAsync();
  useUnsaved('新增一位參加者', JSON.stringify(v) !== JSON.stringify(empty));
  function add(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      await api(`/events/${eventId}/attendees`, { method: 'POST', body: JSON.stringify(v) });
      setV(empty);
      onAdded();
    });
  }
  return (
    <form className="card stack" onSubmit={add}>
      <h2 style={{ margin: 0 }}>新增一位參加者</h2>
      <div className="fields">
        <label>姓名<input required maxLength={100} value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} /></label>
        <label>員工編號（選填）<input maxLength={40} value={v.employeeNo} onChange={(e) => setV({ ...v, employeeNo: e.target.value })} /></label>
        <label>部門（選填）<input maxLength={60} value={v.department} onChange={(e) => setV({ ...v, department: e.target.value })} /></label>
        <label>桌次（選填）<input maxLength={20} value={v.table} onChange={(e) => setV({ ...v, table: e.target.value })} /></label>
        <label>座位號（選填）<input maxLength={10} value={v.seatNo} onChange={(e) => setV({ ...v, seatNo: e.target.value })} /></label>
        <label>暱稱（選填，大螢幕歡迎用）<input maxLength={20} value={v.nickname} onChange={(e) => setV({ ...v, nickname: e.target.value })} /></label>
        <label>身分類別
          <select value={v.category} onChange={(e) => setV({ ...v, category: e.target.value as Category })}>
            {(Object.keys(CATEGORY_LABELS) as Category[]).map((c) => <option key={c} value={c}>{CATEGORY_LABELS[c]}</option>)}
          </select>
        </label>
        <label>驗證碼（選填，自助報到用）<input maxLength={20} autoComplete="off" value={v.verifyCode} onChange={(e) => setV({ ...v, verifyCode: e.target.value })} /></label>
        <label className="check"><input type="checkbox" checked={v.onStage} onChange={(e) => setV({ ...v, onStage: e.target.checked })} />可以上大螢幕歡迎</label>
      </div>
      <div className="row"><button className="primary" disabled={busy}>新增</button></div>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}
