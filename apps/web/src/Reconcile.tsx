import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './supabase';
import { useAsync } from './hooks';
import { Help } from './Help';

type Kind = 'removed_winner' | 'double_win' | 'over_quota' | 'stale_epoch' | 'chain_gap' | 'walkin_dup' | 'offline_check';
interface Item {
  id: string; kind: Kind; status: 'open' | 'kept' | 'voided' | 'cleared'; at: string; decidedAt: string | null; seq: number | null;
  detail: { quantity?: number; valid?: number; reason?: 'gap' | 'hash' | 'apply' | 'different' | 'stale' | 'epoch' | 'team'; kind?: string; epoch?: number; now?: number; reasons?: string[] };
  /** 作廢時會作廢幾位、其中幾位已經領獎 */
  affected: number; claimed: number;
  /** 其中還沒揭曉的有幾輪（作廢時整輪取消） */
  pending: number;
  /** 作廢會動到的內容的代碼：按下作廢時帶回去，和伺服器現在的不一樣就要重新確認 */
  sight?: string;
  /** 哪一台控台（裝置代號） */
  device: string | null;
  /** 可能重複的現場新增：作廢時會取消報到的那一位 */
  cancels: string | null;
  winner: { name: string | null; employeeNo: string | null; department: string | null; prize: string | null; voided: boolean; claimed: boolean } | null;
  draw: { prize: string | null; round: number; count: number; at: string; cancelled: boolean; valid: number } | null;
  people: { id: string; name: string; category: string | null; table: string | null; here: boolean }[];
}

const TITLES: Record<Kind, string> = {
  removed_winner: '得獎者已經不在名單上',
  double_win: '不可重複中獎的獎項，同一人另外還有得獎',
  over_quota: '獎項的名額超出',
  stale_epoch: '主控被別台接手之後才上傳的離線抽獎',
  chain_gap: '離線紀錄不連續',
  walkin_dup: '可能重複的現場新增',
  offline_check: '離線抽獎和名單或設定對不起來',
};
const GAP: Record<string, string> = {
  gap: '前面少了一筆（沒有傳上來或被拿掉）',
  hash: '這一筆的內容和它的檢查碼對不上（可能被改過），沒有入帳',
  apply: '這一筆接不上伺服器現在的資料（例如那一輪抽獎已經不在），沒有入帳',
  different: '同一個序號傳來兩份不同的內容，只留先收到的那一份',
  stale: '這一筆要改的得獎者不是那一台離線時抽出的，而且前面的紀錄不完整，沒有入帳',
  epoch: '這一台在那個主控世代沒有當過主控，沒有入帳',
  team: '離線問答有幾步接不上，分數只算到接得上的地方',
};
const CHECKS: Record<string, string> = {
  ineligible: '照名單上的資格，這位不能抽這個獎',
  uncheckedin: '抽的時候，這位的報到已經取消',
  rules: '離線抽的時候用的抽獎規則，和獎項現在的設定不一樣',
  name: '得獎者的姓名或員工編號，和名單上的不一樣',
  prize_deleted: '這個獎項在離線期間被刪除，已經照當時的內容補回來',
  no_offline: '那段時間沒有切換離線的紀錄（控台電腦的時間不準也會這樣）',
};
const RECORD_KINDS: Record<string, string> = {
  draw: '抽獎', reveal: '揭曉', cancel: '整輪取消', void: '作廢', bonus: '加碼獎項', claim: '領取', unclaim: '取消領取', team_start: '問答開始', team: '問答計分',
};
const time = (iso: string) => new Date(iso).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
/** 控台的裝置代號只顯示末 4 碼，夠分辨是哪一台 */
const deviceName = (d: string | null) => (d ? `控台 …${d.slice(-4)} 的` : '');
const person = (w: NonNullable<Item['winner']>) => [w.name ?? '（姓名已清除）', w.employeeNo, w.department].filter(Boolean).join('・');

/** 這一筆是什麼事（一句話） */
function describe(i: Item): string {
  if (i.kind === 'walkin_dup') return i.people.map((p) => `${p.name}${p.table ? `（${p.table}）` : ''}${p.here ? '' : '（已取消報到）'}${p.id === i.cancels ? '［比較晚新增］' : ''}`).join(' 與 ');
  if (i.kind === 'stale_epoch') return i.draw ? `${i.draw.prize ?? '獎項'} 第 ${i.draw.round} 輪，${i.draw.count} 位（還有效 ${i.draw.valid} 位）` : '這一輪抽獎';
  if (i.kind === 'offline_check') {
    const what = i.winner ? `${person(i.winner)}｜${i.winner.prize ?? '獎項'}` : i.draw ? `${i.draw.prize ?? '獎項'} 第 ${i.draw.round} 輪，${i.draw.count} 位（還有效 ${i.draw.valid} 位）` : '這一輪抽獎';
    return `${what}：${(i.detail.reasons ?? []).map((r) => CHECKS[r] ?? r).join('；')}`;
  }
  if (i.kind === 'chain_gap') {
    return `${deviceName(i.device)}第 ${i.seq ?? '?'} 筆${i.detail.kind ? `（${RECORD_KINDS[i.detail.kind] ?? i.detail.kind}）` : ''}：${GAP[i.detail.reason ?? 'gap'] ?? GAP.gap}`;
  }
  const who = i.winner ? `${person(i.winner)}｜${i.winner.prize ?? '獎項'}` : '這位得獎者';
  return i.kind === 'over_quota' ? `${who}（名額 ${i.detail.quantity ?? '?'} 個，有效得獎 ${i.detail.valid ?? '?'} 位）` : who;
}
/** 作廢會發生什麼（按之前先講清楚） */
function voidEffect(i: Item): string {
  if (i.kind === 'walkin_dup') {
    const late = i.people.find((p) => p.id === i.cancels);
    return `「${late?.name ?? '比較晚新增的那一位'}」${late?.table ? `（${late.table}）` : ''}取消報到（名單上的資料留著，可以在名單再處理）。`;
  }
  const n = i.affected;
  if (i.pending > 0) return `還沒揭曉的 ${i.pending} 輪會整輪取消${n > 0 ? `，已揭曉、還有效的 ${n} 位得獎者會作廢` : ''}：名額空出來，可以到控台再抽。`;
  if (n === 0) return '沒有還有效的得獎者要作廢，只記下這個決定。';
  if (i.kind === 'chain_gap') return `作廢${deviceName(i.device)}從第 ${i.seq ?? '?'} 筆起（含這一筆）離線抽出、還有效的 ${n} 位得獎者：名額空出來，可以到控台重抽。`;
  if (i.kind === 'stale_epoch' || (i.kind === 'offline_check' && !i.winner)) return `作廢這一輪還有效的 ${n} 位得獎者：名額空出來，可以到控台重抽。`;
  return '作廢這位得獎者：名額空出來，可以到控台重抽。';
}

/**
 * 對帳（AC-OFF-06）：離線紀錄回線入帳時，這七種情況系統不自動處理，由主辦逐筆決定保留或作廢。
 * 保留什麼都不會動，只記下決定；作廢之前先說明會發生什麼並再確認一次。
 */
export function ReconcilePanel({ eventId, closed, empty, onOpen }: { eventId: string; closed: boolean; /** 沒有要對的紀錄時寫什麼；沒給就整塊不出現 */ empty?: string; /** 還有幾筆要決定 */ onOpen?: (n: number) => void }) {
  const [items, setItems] = useState<Item[] | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ id: string; message: string } | null>(null);
  const { error, busy: loading, run } = useAsync();
  const [deciding, setDeciding] = useState(false);
  const busy = loading || deciding;
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const load = useCallback(() => run(async () => {
    const next = await api<{ items: Item[] }>(`/events/${eventId}/reconcile`);
    if (alive.current) setItems(next.items);
  }), [eventId, run]);
  useEffect(() => { void load(); }, [load]);
  // 從控台的連結過來（#reconcile:<活動>）：捲到這裡
  const box = useRef<HTMLElement>(null);
  useEffect(() => { if (items && window.location.hash === `#reconcile:${eventId}`) box.current?.scrollIntoView(); }, [items === null]);

  const decide = async ({ id, sight }: Item, keep: boolean) => {
    if (deciding) return;
    setDeciding(true);
    setFailed(null);
    try {
      await api(`/events/${eventId}/reconcile/${id}`, { method: 'POST', body: JSON.stringify({ keep, sight }) });
      setAsking(null);
    } catch (e) {
      // 錯誤顯示在那一筆底下；別人可能剛決定過，重讀一次
      setFailed({ id, message: e instanceof Error ? e.message : '沒有成功，請再試一次。' });
    } finally {
      setDeciding(false);
    }
    await load();
  };
  // 打開作廢確認時，焦點移到「先不要」（不會誤按到作廢）
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (asking) cancelRef.current?.focus(); }, [asking]);
  const open = (items ?? []).filter((i) => i.status === 'open');
  const decided = (items ?? []).filter((i) => i.status !== 'open');
  const tell = useRef(onOpen);
  tell.current = onOpen;
  useEffect(() => { if (items) tell.current?.(items.filter((i) => i.status === 'open').length); }, [items]);
  if (empty && items?.length === 0) return <section className="card stack" data-testid="reconcile-none"><h2 style={{ margin: 0 }}>離線紀錄對帳</h2><p className="muted" style={{ margin: 0 }}>{empty}</p></section>;
  // 沒有任何對帳紀錄時不佔版面（大多數活動用不到）
  if (!items || items.length === 0) return <section id="reconcile" ref={box} data-testid="reconcile-panel" data-open="0" data-loaded={items ? '1' : '0'} hidden>{error && <p className="error" role="alert">{error}</p>}</section>;

  return (
    <section className="card stack" id="reconcile" ref={box} data-testid="reconcile-panel" data-open={open.length}>
      <h2 style={{ margin: 0 }}>離線紀錄對帳 <Help label="對帳說明">現場離線時的抽獎與報到，回線後照當時的結果入帳；下面這些情況系統不會自動處理。</Help></h2>
      <p className="muted" style={{ margin: 0 }}>請逐筆決定：「保留」不更動資料，「作廢」前會再確認。</p>
      {items && <p style={{ margin: 0 }} data-testid="reconcile-summary">{open.length > 0 ? <>還有 <strong>{open.length}</strong> 筆要決定</> : '都決定好了'}{decided.length > 0 && `，已決定 ${decided.length} 筆`}。</p>}
      <div className="row"><button disabled={busy} onClick={() => void load()}>重新整理</button></div>
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      {open.length > 0 && (
        <ul className="list" data-testid="reconcile-open">
          {open.map((i) => (
            <li key={i.id} data-testid="reconcile-item" data-kind={i.kind} aria-label={TITLES[i.kind]}>
              <div className="list-main">
                <strong>{TITLES[i.kind]}</strong>
                <span style={{ overflowWrap: 'anywhere' }}>{describe(i)}</span>
                {i.kind !== 'walkin_dup' && i.affected > 1 && <span className="muted" data-testid="reconcile-affected">作廢會影響 {i.affected} 位得獎者</span>}
                {i.claimed > 0 && <span className="muted" data-testid="reconcile-claimed">{i.affected > 1 ? `其中 ${i.claimed} 位` : '這位'}已經領獎：要作廢請先在報到站或控台取消領取。</span>}
                {failed?.id === i.id && <span className="error" role="alert" data-testid="reconcile-error">{failed.message}</span>}
                {asking === i.id && (
                  <div className="warn stack" data-testid="reconcile-confirm" role="group" aria-label={`確認作廢：${TITLES[i.kind]}`}>
                    <span>{voidEffect(i)}確定要作廢嗎？</span>
                    <div className="row">
                      <button className="danger" disabled={busy} onClick={() => void decide(i, false)}>確定作廢</button>
                      <button ref={cancelRef} disabled={busy} onClick={() => setAsking(null)}>先不要</button>
                    </div>
                  </div>
                )}
              </div>
              {!closed && asking !== i.id && (
                <div className="row">
                  <button disabled={busy} onClick={() => void decide(i, true)}>保留</button>
                  <button disabled={busy || i.claimed > 0} onClick={() => setAsking(i.id)}>作廢…</button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {decided.length > 0 && (
        <details data-testid="reconcile-decided">
          <summary>已決定的 {decided.length} 筆</summary>
          <ul className="list">
            {decided.map((i) => (
              <li key={i.id} data-testid="reconcile-done" data-status={i.status}>
                <div className="list-main">
                  <strong>{TITLES[i.kind]}</strong>
                  <span style={{ overflowWrap: 'anywhere' }}>{describe(i)}</span>
                  <span className="muted">{i.status === 'kept' ? '保留' : i.status === 'cleared' ? '自動結案（狀況已經排除）' : '作廢'}{i.decidedAt ? `・${time(i.decidedAt)}` : ''}</span>
                </div>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

/**
 * 匯入控台的備份檔（AC-OFF-06）：離線那台控台不能用了（壞了、沒電、帶不回來），用它匯出的備份檔補進伺服器。
 * 重複匯入不會重複入帳；入帳後有要決定的會出現在上面的對帳。
 */
export function ControlImport({ eventId, closed, onDone }: { eventId: string; closed: boolean; onDone: () => void }) {
  const { error, busy, run } = useAsync();
  const [done, setDone] = useState<{ added: number; records: number; open: number } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const pick = (file: File | undefined) => {
    if (!file) return;
    void run(async () => {
      setDone(null);
      if (file.size > 20_000_000) throw new Error('這個檔案太大了，不是控台的備份檔。');
      const text = await file.text();
      const r = await api<{ added: number; records: number; open: number }>(`/events/${eventId}/control-import`, { method: 'POST', body: JSON.stringify({ file: text }) });
      setDone(r);
      onDone();
    }).finally(() => { if (input.current) input.current.value = ''; });
  };
  if (closed) return null;
  return (
    <details className="card" data-testid="control-import">
      <summary>匯入控台的離線備份檔</summary>
      <div className="stack" style={{ marginTop: 8 }}>
        <p className="muted" style={{ margin: 0 }}>那台電腦連不上網路時才需要。 <Help label="匯入備份說明">用它在「備份」匯出的檔案補進來。重複匯入不會重複入帳。</Help></p>
        <label className="stack">
          <span>選擇備份檔</span>
          <input ref={input} type="file" accept=".json,application/json" disabled={busy} onChange={(e) => pick(e.target.files?.[0])} data-testid="control-import-file" />
        </label>
        {busy && <p className="muted" role="status" style={{ margin: 0 }}>匯入中…</p>}
        {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
        {done && (
          <p role="status" style={{ margin: 0 }} data-testid="control-import-done">
            檔案裡有 {done.records} 筆，這次新入帳 {done.added} 筆{done.open > 0 ? `；有 ${done.open} 筆要決定，請看上面的離線紀錄對帳。` : '。'}
          </p>
        )}
      </div>
    </details>
  );
}
