import { useEffect, useRef, useState, type FormEvent } from 'react';
import { cutDept, cutName } from '@fafa/core/winner';
import { VOID_REASONS, type DrawWinner, type VoidReason } from '@fafa/protocol';

export const VOID_REASON_LABELS: Record<VoidReason, string> = { absent: '不在場', declined: '放棄', ineligible: '資格不符', mistake: '操作錯誤' };

/**
 * 已揭曉的得獎者名單，每一位可以作廢（AC-DRW-05）。
 * 作廢要選原因與要不要放回獎池；原本的得獎紀錄會留著，只是標成作廢。
 */
/** onRedraw：剛揭曉的這一輪才給。作廢之後直接準備重抽，補這一位的名額 */
export function WinnerList({ winners, disabled, error, onVoid, onRedraw }: {
  winners: DrawWinner[]; disabled: boolean; error?: string; onVoid: (winner: string, reason: VoidReason, returnToPool: boolean) => void; onRedraw?: (winner: string, reason: VoidReason, returnToPool: boolean) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  // 名單很長時表單開在會捲動的框裡：打開就捲到看得到「確定作廢」
  const form = useRef<HTMLDivElement>(null);
  useEffect(() => { if (open) form.current?.scrollIntoView?.({ block: 'nearest' }); }, [open]);
  const others = winners.filter((w) => !w.v && w.id !== open).length > 0;
  const [reason, setReason] = useState<VoidReason>('absent');
  const [back, setBack] = useState(false);
  const begin = (id: string) => { setOpen(id); setReason('absent'); setBack(false); };
  return (
    <ol className="draw-winners" data-testid="draw-winners">
      {winners.map((w) => (
        <li key={w.id} data-voided={w.v ? 'true' : undefined}>
          <strong>{cutName(w.n)}</strong>{w.d && <span className="muted">{cutDept(w.d)}</span>}
          {w.v ? <span className="draw-tag" data-testid="draw-voided">已作廢</span>
            : open !== w.id && <button className="draw-small" disabled={disabled} onClick={() => begin(w.id)} aria-label={`${onRedraw ? '作廢並重抽' : '作廢'} ${w.n}${w.d ? `（${w.d}）` : ''}`}>{onRedraw ? '作廢並重抽' : '作廢'}</button>}
          {open === w.id && !w.v && (
            <div className="warn stack draw-void" data-testid="draw-void-form">
              <label className="stack">
                <span>作廢「{cutName(w.n)}」的原因</span>
                <select value={reason} onChange={(e) => setReason(e.target.value as VoidReason)}>
                  {VOID_REASONS.map((r) => <option key={r} value={r}>{VOID_REASON_LABELS[r]}</option>)}
                </select>
              </label>
              <label className="row draw-check">
                <input type="checkbox" checked={back} onChange={(e) => setBack(e.target.checked)} />
                <span>放回獎池（這個人之後還可以抽中別的獎）</span>
              </label>
              {error && <p className="error" style={{ margin: 0 }} data-testid="draw-void-error">{error}</p>}
              {onRedraw && others && <p className="muted" style={{ margin: 0 }}>還有別人也不在：先都按「只作廢」，最後一位再重抽，一次補齊。</p>}
              <div className="row" ref={form}>
                <strong>{cutName(w.n)}</strong>
                {/* 作廢成功（這一位變成已作廢）表單才會消失；失敗時表單留著，原因寫在上面 */}
                {onRedraw && <button className="primary" disabled={disabled} onClick={() => onRedraw(w.id, reason, back)} aria-label={`確定作廢並重抽 ${w.n}`}>確定作廢並重抽</button>}
                <button className={onRedraw ? undefined : 'primary'} disabled={disabled} onClick={() => onVoid(w.id, reason, back)} aria-label={`${onRedraw ? '只作廢' : '確定作廢'} ${w.n}`}>{onRedraw ? '只作廢' : '確定作廢'}</button>
                <button onClick={() => setOpen(null)}>先不要</button>
              </div>
            </div>
          )}
        </li>
      ))}
    </ol>
  );
}

export interface BonusInput { name: string; quantity: number; provider: string; repeat: boolean; /** 馬上換到大螢幕；false 是只加到清單 */ stage: boolean }

/** 現場加碼的快速表單（AC-DRW-06）：名稱、數量、提供者，送出後舞台直接出現加碼公告。 */
export function BonusForm({ disabled, error, onSubmit, onCancel }: { disabled: boolean; error?: string; onSubmit: (v: BonusInput) => void; onCancel: () => void }) {
  const [name, setName] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [provider, setProvider] = useState('');
  const [repeat, setRepeat] = useState(false);
  const n = Number(quantity);
  const ok = name.trim().length > 0 && Number.isInteger(n) && n >= 1 && n <= 5000;
  const send = (stage: boolean) => { if (ok && !disabled) onSubmit({ name: name.trim(), quantity: n, provider: provider.trim(), repeat, stage }); };
  const submit = (e: FormEvent) => { e.preventDefault(); send(true); };
  return (
    <form className="draw-form stack" onSubmit={submit} data-testid="draw-bonus-form">
      <strong>現場加碼</strong>
      <div className="draw-fields">
        <label className="stack"><span>獎項名稱</span><input autoFocus required maxLength={60} value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：董事長加碼紅包" /></label>
        <label className="stack"><span>數量</span><input required type="number" inputMode="numeric" min={1} max={5000} value={quantity} onChange={(e) => setQuantity(e.target.value)} /></label>
        <label className="stack"><span>提供者（可不填）</span><input maxLength={60} value={provider} onChange={(e) => setProvider(e.target.value)} placeholder="例如：董事長" /></label>
      </div>
      <label className="row draw-check">
        <input type="checkbox" checked={repeat} onChange={(e) => setRepeat(e.target.checked)} />
        <span>中過獎的人也可以抽</span>
      </label>
      <p className="muted" style={{ margin: 0 }}>已報到、可以抽獎的人才會被抽到。「只加到清單」不會動到大螢幕，輪到它時再播出。</p>
      {error && <p className="error" role="alert" style={{ margin: 0 }} data-testid="draw-tool-error">{error}</p>}
      <div className="row">
        <button className="primary" type="submit" disabled={disabled || !ok}>加碼並顯示在舞台</button>
        <button type="button" disabled={disabled || !ok} onClick={() => send(false)} data-testid="draw-bonus-quiet">只加到清單</button>
        <button type="button" onClick={onCancel}>取消</button>
      </div>
    </form>
  );
}

export interface Person { id: string; name: string; department: string | null; employeeNo: string | null }
export interface AssignInput { name: string; provider: string; attendee: string }

/**
 * 指定頒獎（AC-DRW-07）：把一個獎直接頒給指定的人。這不是抽獎，舞台與清冊都會標明「指定」。
 * 要先搜尋、選定一個人，再確認一次才會送出。
 */
export function AssignForm({ disabled, error, search, onSubmit, onCancel }: {
  disabled: boolean; error?: string; search: (q: string) => Promise<{ rows: Person[]; more: boolean }>; onSubmit: (v: AssignInput) => void; onCancel: () => void;
}) {
  const [name, setName] = useState('');
  const [provider, setProvider] = useState('');
  const [q, setQ] = useState('');
  const [found, setFound] = useState<{ rows: Person[]; more: boolean } | null>(null);
  const [searching, setSearching] = useState(false);
  const [note, setNote] = useState('');
  const [picked, setPicked] = useState<Person | null>(null);
  const find = async (e: FormEvent) => {
    e.preventDefault();
    if (!q.trim() || searching) return;
    setSearching(true);
    setNote('');
    // 重新搜尋：之前選的人不算數，要從新的結果裡再選一次
    setPicked(null);
    setFound(null);
    try {
      setFound(await search(q.trim()));
    } catch (err) {
      setNote((err as Error).message);
    } finally {
      setSearching(false);
    }
  };
  const ok = name.trim().length > 0 && picked !== null && !searching;
  /** 改了搜尋的字：畫面上的結果和選的人都不再對應，清掉 */
  const retype = (v: string) => { setQ(v); if (v.trim() !== q.trim()) { setPicked(null); setFound(null); } };
  return (
    <div className="draw-form stack" data-testid="draw-assign-form">
      <strong>指定頒獎</strong>
      <p className="muted" style={{ margin: 0 }}>這不是抽獎：獎直接頒給你選的人，舞台與得獎清冊都會標明「指定頒獎」。</p>
      <div className="draw-fields">
        <label className="stack"><span>獎項名稱</span><input required maxLength={60} value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：年度特別貢獻獎" /></label>
        <label className="stack"><span>提供者（可不填）</span><input maxLength={60} value={provider} onChange={(e) => setProvider(e.target.value)} /></label>
      </div>
      <form className="row draw-search" onSubmit={(e) => void find(e)}>
        <label className="stack" style={{ flex: '1 1 180px', minWidth: 0 }}><span>頒給誰（姓名、員工編號或部門）</span><input maxLength={50} value={q} onChange={(e) => retype(e.target.value)} /></label>
        <button type="submit" disabled={searching || !q.trim()}>搜尋</button>
      </form>
      {note && <p className="error" role="alert" style={{ margin: 0 }}>{note}</p>}
      {found && found.rows.length === 0 && <p className="muted" style={{ margin: 0 }}>找不到符合的人。</p>}
      {found && found.rows.length > 0 && (
        <ul className="draw-people" data-testid="draw-assign-people">
          {found.rows.map((p) => (
            <li key={p.id}>
              <button type="button" aria-pressed={picked?.id === p.id} onClick={() => setPicked(p)}>
                <strong>{p.name}</strong>
                <span className="muted">{[p.department, p.employeeNo].filter(Boolean).join('・')}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {found?.more && <p className="muted" style={{ margin: 0 }}>符合的人超過 10 位，請輸入更完整的姓名或員工編號。</p>}
      {picked && <p style={{ margin: 0 }} data-testid="draw-assign-picked">要把「{name.trim() || '（還沒填獎項名稱）'}」頒給 <strong>{picked.name}</strong>{[picked.department, picked.employeeNo].some(Boolean) ? `（${[picked.department, picked.employeeNo].filter(Boolean).join('・')}）` : ''}。</p>}
      {error && <p className="error" role="alert" style={{ margin: 0 }} data-testid="draw-tool-error">{error}</p>}
      <div className="row">
        <button className="primary" type="button" disabled={disabled || !ok} onClick={() => picked && onSubmit({ name: name.trim(), provider: provider.trim(), attendee: picked.id })}>確定頒獎並顯示在舞台</button>
        <button type="button" onClick={onCancel}>取消</button>
      </div>
    </div>
  );
}
