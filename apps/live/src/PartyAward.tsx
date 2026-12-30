import { useCallback, useEffect, useRef, useState } from 'react';
import { poolFingerprint } from '@fafa/core';
import { PARTY_NAMES, type PartyKind } from '@fafa/core/party';
import type { DrawView } from '@fafa/protocol';
import { livePost } from './token';

interface Row { id: string; name: string | null; department: string | null; employeeNo: string | null; gone: boolean; won: { prize: string; v: boolean }[] }
interface Game { id: string; kind: PartyKind; at: string; rows: Row[] }
interface Sent { epoch: number; request: string; game: string; exclude: string[]; confirm: string; name: string; provider: string | null }
type Failure = Error & { code?: string };
const NAMES_MAX = 20;
const at = (t: string) => new Date(t).toLocaleTimeString('zh-TW', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hour12: false });

/**
 * 頒獎給遊戲的贏家（AC-GAM-10）：贏家是誰由伺服器的遊戲紀錄決定，這裡只能選不頒給誰、頒什麼獎。
 * 送出時帶上確認的那批人的指紋；伺服器上的不是同一批人就不頒，這裡重讀名單請操作者再確認。
 * ended：剛結束的那一場（伺服器記好要一點時間，晚一點再讀一次）。
 */
export function PartyAward({ eventId, epoch, online, ended, getToken }: { eventId: string; epoch: number | null; online: boolean; ended: string | null; getToken: () => Promise<string> }) {
  const [games, setGames] = useState<Game[]>([]);
  const [open, setOpen] = useState(false);
  const [pick, setPick] = useState('');
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  const [name, setName] = useState('');
  const [provider, setProvider] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [resend, setResend] = useState<Sent | null>(null);
  /** 內容一模一樣再送用同一個編號：伺服器不會頒兩次 */
  const request = useRef<{ id: string; body: string } | null>(null);
  const alive = useRef(true), turn = useRef(0);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const load = useCallback(async () => {
    const n = ++turn.current;
    try {
      const r = await livePost<{ games: Game[] }>(eventId, 'award/party-winners', {}, getToken());
      if (alive.current && n === turn.current) { setGames(r.games); setConfirming(false); }
    } catch (e) { if (alive.current && n === turn.current && open) setError((e as Error).message); }
  }, [eventId, getToken, open]);
  useEffect(() => {
    if (!online) return;
    void load();
    if (!ended) return;
    const t = [1_500, 5_000].map((ms) => setTimeout(() => void load(), ms));
    return () => t.forEach(clearTimeout);
  }, [online, ended, load]);
  const game = games.find((g) => g.id === pick) ?? games[0];
  // 換一場、名單變了：已經得過這一場的獎、已經不在場的預設不勾
  const mark = game ? `${game.id}:${game.rows.map((r) => `${r.id}${r.gone}${r.won.length}`).join()}` : '';
  useEffect(() => { setOff(new Set(game?.rows.filter((r) => r.gone || r.won.length > 0).map((r) => r.id))); setConfirming(false); }, [mark]);
  if (!game) return null;
  if (!open) return <div className="row"><button type="button" disabled={!online || epoch === null} onClick={() => { setDone(''); setError(''); setOpen(true); }} data-testid="party-award-open">頒獎給贏家</button></div>;

  const chosen = game.rows.filter((r) => !off.has(r.id)), prize = name.trim(), disabled = !online || busy || epoch === null;
  const who = (r: Row) => r.name ?? '（已從名單刪除）';
  const send = async (again?: Sent) => {
    if (busy || epoch === null) return;
    setBusy(true); setError('');
    try {
      const what = again ?? await (async () => {
        const body = { game: game.id, exclude: game.rows.filter((r) => off.has(r.id)).map((r) => r.id), confirm: await poolFingerprint(chosen.map((r) => r.id)), name: prize, provider: provider.trim() || null };
        const text = JSON.stringify(body);
        if (request.current?.body !== text) request.current = { id: crypto.randomUUID(), body: text };
        return { epoch, request: request.current.id, ...body };
      })();
      const r = await livePost<{ view: DrawView; stage: boolean }>(eventId, 'award/party', what, getToken());
      if (!alive.current) return;
      request.current = null;
      setResend(r.stage ? null : what);
      setDone(`已經把「${what.name}」頒給 ${r.view.phase === 'revealed' ? r.view.winners.filter((w) => !w.v).length : r.view.count} 位${r.stage ? '，舞台正在公布。' : '，但舞台沒有收到畫面。'}`);
      if (!again) { setName(''); setProvider(''); }
      await load();
    } catch (e) {
      const f = e as Failure;
      if (!alive.current) return;
      if (f.code === 'quiz_award_voided') request.current = null;
      setError(f.code === 'network' ? `${f.message}這一次可能已經頒了：不要改內容，直接再按一次，不會頒兩次。` : f.message);
      if (f.code !== 'network') void load();
    } finally { if (alive.current) setBusy(false); }
  };
  const edit = (f: () => void) => { f(); setConfirming(false); };
  return (
    <section className="draw-form stack quiz-award" aria-label="頒獎給贏家" data-testid="party-award">
      <div className="row" style={{ justifyContent: 'space-between' }}><strong>頒獎給贏家</strong><button type="button" disabled={busy} onClick={() => setOpen(false)}>關閉</button></div>
      {done && <p className="notice" role="status" style={{ margin: 0 }} data-testid="party-award-done">{done}</p>}
      {resend && <div className="row"><button type="button" disabled={disabled} onClick={() => void send(resend)}>重送到舞台</button></div>}
      {games.length > 1
        ? <label>哪一場<select value={game.id} disabled={busy} onChange={(e) => setPick(e.target.value)} data-testid="party-award-game">{games.map((g) => <option key={g.id} value={g.id}>{PARTY_NAMES[g.kind] ?? '遊戲'}（{at(g.at)} 結束，{g.rows.length} 位）</option>)}</select></label>
        : <p className="muted" style={{ margin: 0 }}>{PARTY_NAMES[game.kind] ?? '遊戲'}（{at(game.at)} 結束）</p>}
      <div className="draw-fields">
        <label>獎項名稱<input maxLength={60} value={name} disabled={busy} onChange={(e) => edit(() => setName(e.target.value))} placeholder="例如：猜拳王獎" data-testid="party-award-name" /></label>
        <label>提供者（可不填）<input maxLength={60} value={provider} disabled={busy} onChange={(e) => edit(() => setProvider(e.target.value))} /></label>
      </div>
      <ul className="team-list" data-testid="party-award-rows">
        {game.rows.map((r) => (
          <li key={r.id}>
            <label className="team-pick">
              <input type="checkbox" checked={!off.has(r.id)} disabled={disabled || r.gone} onChange={() => edit(() => setOff((s) => { const n = new Set(s); if (n.has(r.id)) n.delete(r.id); else n.add(r.id); return n; }))} />
              <span className="team-name"><strong>{who(r)}</strong>{(r.department || r.employeeNo) && <span className="muted">（{[r.department, r.employeeNo].filter(Boolean).join('・')}）</span>}</span>
            </label>
            {(r.gone || r.won.length > 0) && <span className="muted quiz-won">{r.gone ? '已經取消報到，不能頒' : r.won.map((w) => `${w.v ? '已作廢' : '已得'}「${w.prize}」`).join('、')}</span>}
          </li>
        ))}
      </ul>
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      {confirming ? (
        <div className="warn stack" data-testid="party-award-confirm">
          <span>要把「{prize}」頒給這 <strong>{chosen.length}</strong> 位：{chosen.slice(0, NAMES_MAX).map(who).join('、')}{chosen.length > NAMES_MAX ? '…（完整名單在上面）' : ''}？大螢幕會馬上公布。</span>
          <div className="row"><button type="button" className="primary" disabled={disabled} onClick={() => void send()} data-testid="party-award-yes">確定頒獎</button><button type="button" disabled={busy} onClick={() => setConfirming(false)}>先不要</button></div>
        </div>
      ) : (
        <div className="row">
          <button type="button" className="primary" disabled={disabled || chosen.length === 0 || !prize} onClick={() => { setDone(''); setConfirming(true); }} data-testid="party-award-ask">頒給 {chosen.length} 位</button>
          {!prize && <span className="muted">先填獎項名稱</span>}
        </div>
      )}
    </section>
  );
}
