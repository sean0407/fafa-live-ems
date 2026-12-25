import { useCallback, useEffect, useState } from 'react';
import { livePost } from './token';

interface PairedStage { id: string; pairedAt: string; seenAt: string | null }
const clock = (iso: string) => new Date(iso).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });

/**
 * 控台：讓另一台電腦當舞台（AC-LIV-02）。那台電腦開舞台網址會看到 6 碼配對碼，在這裡輸入後它才能顯示；
 * 配對的舞台只能顯示。配對與解除都要這台是主控；不是主控時只看得到清單。
 */
export function StagePairs({ eventId, online, mine, getToken }: { eventId: string; online: boolean; mine: boolean; getToken: () => Promise<string> }) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [stages, setStages] = useState<PairedStage[] | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const url = `${location.origin}/live/stage/${eventId}`;

  const load = useCallback(async () => {
    try { setStages((await livePost<{ stages: PairedStage[] }>(eventId, 'stage/list', {}, getToken())).stages); } catch { /* 讀不到就留著原本的 */ }
  }, [eventId, getToken]);
  // 開著的時候每 30 秒重讀一次：哪一台多久沒連線了，看得出來（認不得的那一台可以解除）
  useEffect(() => {
    if (!open || !online) return;
    void load();
    const timer = setInterval(() => void load(), 30_000);
    return () => clearInterval(timer);
  }, [open, online, load]);

  async function pair(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      await livePost(eventId, 'stage/pair', { code }, getToken());
      setCode('');
      setMessage({ ok: true, text: '配對好了，那台電腦現在會顯示舞台畫面。' });
      await load();
    } catch (err) {
      setMessage({ ok: false, text: (err as Error).message });
    } finally { setBusy(false); }
  }
  async function unpair(id: string) {
    setBusy(true);
    setMessage(null);
    try {
      await livePost(eventId, 'stage/unpair', { id }, getToken());
      setAsking(null);
      setMessage({ ok: true, text: '已解除配對，那台電腦不再顯示。' });
      await load();
    } catch (err) {
      setMessage({ ok: false, text: (err as Error).message });
    } finally { setBusy(false); }
  }

  if (!open) return <button onClick={() => setOpen(true)} data-testid="pair-open">用另一台電腦當舞台…</button>;
  return (
    <div className="stack" data-testid="pair-panel" style={{ width: '100%' }}>
      <p style={{ margin: 0 }}>在另一台電腦的瀏覽器開這個網址，畫面會出現 6 碼配對碼：</p>
      <p style={{ margin: 0, overflowWrap: 'anywhere' }}><code data-testid="pair-url">{url}</code></p>
      <form className="pair-form" onSubmit={(e) => void pair(e)}>
        <label className="stack" style={{ gap: 4 }}>
          <span>配對碼</span>
          <input inputMode="numeric" autoComplete="off" maxLength={7} value={code} placeholder="000000"
            onChange={(e) => setCode(e.target.value.replace(/[^0-9]/g, '').slice(0, 6))} />
        </label>
        <button className="primary" disabled={busy || !online || !mine || code.length !== 6}>配對</button>
      </form>
      {!mine && <p className="muted" style={{ margin: 0 }} data-testid="pair-view-only">這台不是主控，取得主控後才能配對或解除。</p>}
      {message && <p className={message.ok ? 'muted' : 'error'} role={message.ok ? 'status' : 'alert'} style={{ margin: 0 }}>{message.text}</p>}
      {stages && stages.length > 0 && (
        <ul className="pair-list" data-testid="pair-list">
          {stages.map((s, i) => (
            <li key={s.id}>
              <span>配對的舞台 {i + 1}（{clock(s.pairedAt)} 配對；{s.seenAt ? `最後連線 ${clock(s.seenAt)}` : '還沒連線過'}）</span>
              {asking === s.id ? (
                <span className="row">
                  <button className="danger" disabled={busy || !mine} onClick={() => void unpair(s.id)}>確定解除</button>
                  <button disabled={busy} onClick={() => setAsking(null)}>先不要</button>
                </span>
              ) : <button disabled={busy || !mine} onClick={() => setAsking(s.id)}>解除配對</button>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
