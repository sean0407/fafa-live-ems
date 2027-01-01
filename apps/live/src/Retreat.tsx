import { useEffect, useRef, useState } from 'react';
import { hostPost } from './token';

/** 會清掉多少（伺服器算的）；any 是一筆都沒有時為 false */
export interface RoundCounts { checkins: number; winners: number; claims: number; games: number; photos: number; any: boolean }
interface Look { name: string; counts: RoundCounts; /** 這個人能不能清掉正式紀錄 */ may: boolean }

/** 清掉的每一項怎麼說；0 筆的不列 */
export const countLines = (c: Partial<RoundCounts>): string[] => ([[c.checkins, '人的報到'], [c.winners, '位得獎者'], [c.claims, '筆領獎'], [c.games, '場問答與遊戲'], [c.photos, '張照片']] as const)
  .filter(([n]) => n).map(([n, t]) => `${Number(n).toLocaleString()} ${t}`);

/**
 * 正式開始之後要退回（AC-ONE-10）：沒有正式紀錄只確認一次；有就整個畫面變紅，列出會清掉什麼，打對活動名稱才按得下去。
 * 數字在這裡打開時讀一次；按下去時伺服器再核對，變了就不做，換成新的數字重新確認。
 */
export function Retreat({ event, to, stop, done, close }: { event: string; to: 'setup' | 'rehearsal'; /** 現在不能退的原因（斷線、別台主控、還在轉動） */ stop: string | null; /** 退回成功了 */ done: () => Promise<void>; close: () => void }) {
  const [look, setLook] = useState<Look | null>(null);
  const [error, setError] = useState('');
  const [typed, setTyped] = useState('');
  const [sending, setSending] = useState(false);
  const alive = useRef(true);
  const load = useRef(async () => {
    try { const v = await hostPost<Look>(`/events/${event}/retreat`, null, 'GET'); if (alive.current) setLook(v); }
    catch (e) { if (alive.current) setError((e as Error).message); }
  });
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // 中間斷線、別台接手又恢復：數字重讀，名稱重新打
  useEffect(() => { if (stop) { setTyped(''); setLook(null); } else void load.current(); }, [!stop]);
  const box = useRef<HTMLDialogElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const red = !!look?.counts.any;
  const big = red && !!look?.may;
  useEffect(() => { if (big && !box.current?.open) box.current?.showModal(); keep.current?.focus(); }, [look, big, !stop]);

  const go = async () => {
    setSending(true); setError('');
    try {
      await hostPost(`/events/${event}/retreat`, { counts: look!.counts, ...(red ? { name: typed } : {}) });
      await done();
    } catch (e) {
      if (!alive.current) return;
      setError((e as Error).message);
      setSending(false);
      // 數字變了（剛好有人報到）：換成現在的，名稱要重新打
      if ((e as { code?: string }).code === 'round_changed') { setTyped(''); await load.current(); }
    }
  };
  const where = to === 'setup' ? '設定' : '彩排';
  const no = (text: string) => <button type="button" ref={keep} disabled={sending} onClick={close} data-testid="retreat-no">{text}</button>;
  const why = error && <p className="error" role="alert" data-testid="retreat-error">{error}</p>;

  if (stop || !look || (red && !look.may)) {
    return (
      <div className="card stack start-ask" role="alertdialog" aria-label={`退回${where}`} data-testid="retreat-stop">
        {stop ? <p>{stop}</p> : look ? (
          <div><h2>已經有正式紀錄，你不能退回</h2><p>退回會清掉 {countLines(look.counts).join('、')}。請擁有者操作，或請擁有者到後台「成員」頁打開「退回並清除」。</p></div>
        ) : why || <p className="muted" role="status">檢查中…</p>}
        <div className="row">{no('知道了')}</div>
      </div>
    );
  }
  if (!red) {
    return (
      <div className="card stack start-ask" role="alertdialog" aria-label={`退回${where}`} data-testid="retreat-ask">
        <div><h2>要退回{where}嗎？</h2><p>還沒有人報到，也沒有抽獎，不會清掉任何東西。來賓會先不能報到，定時開始的時間也會取消。</p></div>
        {why}
        <div className="row">
          <button type="button" className="primary" disabled={sending} onClick={() => void go()} data-testid="retreat-go">{sending ? '退回中…' : `退回${where}`}</button>
          {no('先不要')}
        </div>
      </div>
    );
  }
  return (
    <dialog ref={box} className="retreat-red" aria-labelledby="retreat-title" onCancel={(e) => { e.preventDefault(); if (!sending) close(); }} data-testid="retreat-red">
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void go(); }}>
        <h2 id="retreat-title">退回{where}，會清掉這些正式紀錄</h2>
        <ul>{countLines(look.counts).map((t) => <li key={t}>{t}</li>)}</ul>
        <p>來賓手機上的得獎會消失，大家要重新報到。名單、獎項、題目和座位不會動。清掉的紀錄保留 7 天，這段時間擁有者可以復原。</p>
        <label className="stack">要清掉，請輸入活動名稱「{look.name}」
          <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" disabled={sending} data-testid="retreat-name" />
        </label>
        {why}
        <div className="row">
          {no('不要退回，繼續活動')}
          <button type="submit" className="retreat-go" disabled={sending || typed.trim() !== look.name.trim()} data-testid="retreat-go">{sending ? '清除中…' : '退回並清除'}</button>
        </div>
      </form>
    </dialog>
  );
}
