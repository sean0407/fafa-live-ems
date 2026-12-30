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
  const [data, setData] = useState<{ games: Game[]; saved: string[] }>({ games: [], saved: [] });
  const [open, setOpen] = useState(false);
  const [pick, setPick] = useState('');
  /** 操作者自己勾或取消的；其他人照預設（已經不在場、已經得過這一場的獎的不勾） */
  const [mine, setMine] = useState<Record<string, boolean>>({});
  const [name, setName] = useState('');
  const [provider, setProvider] = useState('');
  /** 正在確認的那批人：名單一變就不是同一批，要重新確認 */
  const [asked, setAsked] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  /** 要再送一次的那一份；lost：不知道伺服器收到了沒 */
  const [resend, setResend] = useState<{ what: Sent; lost: boolean } | null>(null);
  const [gaveUp, setGaveUp] = useState(false);
  /** 內容一模一樣再送用同一個編號：伺服器不會頒兩次 */
  const request = useRef<{ id: string; body: string } | null>(null);
  const alive = useRef(true), turn = useRef(0);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const load = useCallback(async (): Promise<string[]> => {
    const n = ++turn.current;
    try {
      const r = await livePost<{ games: Game[]; saved: string[] }>(eventId, 'award/party-winners', {}, getToken());
      if (alive.current && n === turn.current) setData(r);
      return r.saved;
    } catch { return []; }
  }, [eventId, getToken]);
  // 剛結束的那一場存好之前，每 5 秒再讀一次（房間寫不進資料庫時也是每 5 秒再試）；2 分鐘還沒好就改成人按
  const watch = useCallback(() => {
    let stop = false, timer: ReturnType<typeof setTimeout> | undefined, tries = 0;
    setGaveUp(false);
    const go = async () => {
      const saved = await load();
      if (stop || !ended || saved.includes(ended)) return;
      if (++tries >= 25) { setGaveUp(true); return; }
      timer = setTimeout(() => void go(), tries === 1 ? 1_500 : 5_000);
    };
    void go();
    return () => { stop = true; clearTimeout(timer); };
  }, [ended, load]);
  const cancel = useRef(() => undefined as void);
  const start = useCallback(() => { cancel.current(); cancel.current = watch(); }, [watch]);
  useEffect(() => { if (!online) return; start(); return () => cancel.current(); }, [online, start]);
  const { games, saved } = data;
  const game = games.find((g) => g.id === pick) ?? games[0];
  const saving = ended !== null && !saved.includes(ended);
  const wait = saving && <div className="row"><span className="muted" role="status" data-testid="party-award-saving">{gaveUp ? '剛結束的那一場還沒存好，不能頒獎。' : '正在存剛結束的那一場…'}</span>{gaveUp && <button type="button" disabled={!online} onClick={start}>再讀一次</button>}</div>;
  if (!game) return wait || null;
  const title = (g: Game) => `${PARTY_NAMES[g.kind] ?? '遊戲'}（${at(g.at)} 結束）`;
  const choose = (id: string) => { setPick(id); setMine({}); setAsked(''); };
  if (!open) return <>{wait}{!saving && <div className="row"><button type="button" disabled={!online || epoch === null} onClick={() => { choose(games[0]!.id); setDone(''); setError(''); setOpen(true); }} data-testid="party-award-open">頒獎給贏家<small className="muted">{title(games[0]!)}</small></button></div>}</>;

  const got = (r: Row) => r.won.some((w) => !w.v);
  const picked = (r: Row) => !r.gone && (mine[r.id] ?? !got(r));
  const chosen = game.rows.filter(picked), prize = name.trim(), disabled = !online || busy || epoch === null;
  const mark = `${game.id}:${prize}:${provider.trim()}:${chosen.map((r) => r.id).join()}`;
  const confirming = asked === mark;
  const who = (r: Row) => r.name ?? '（已從名單刪除）';
  const send = async (again?: Sent) => {
    if (busy || epoch === null) return;
    setBusy(true); setError('');
    let what = again;
    try {
      if (!what) {
        const body = { game: game.id, exclude: game.rows.filter((r) => !picked(r)).map((r) => r.id), confirm: await poolFingerprint(chosen.map((r) => r.id)), name: prize, provider: provider.trim() || null };
        const text = JSON.stringify(body);
        if (request.current?.body !== text) request.current = { id: crypto.randomUUID(), body: text };
        what = { epoch, request: request.current.id, ...body };
      }
      const r = await livePost<{ view: DrawView; stage: boolean }>(eventId, 'award/party', { ...what, epoch }, getToken());
      if (!alive.current) return;
      request.current = null;
      setResend(r.stage ? null : { what, lost: false });
      setDone(`已經把「${what.name}」頒給 ${r.view.phase === 'revealed' ? r.view.winners.filter((w) => !w.v).length : r.view.count} 位${r.stage ? '，舞台正在公布。' : '，但舞台沒有收到畫面。'}`);
      if (!again) { setName(''); setProvider(''); }
      setMine({}); setAsked('');
      await load();
    } catch (e) {
      const f = e as Failure;
      if (!alive.current) return;
      const lost = !f.code || f.code === 'network';
      if (lost && what) setResend({ what, lost: true }); else { request.current = null; if (again) setResend(null); }
      setAsked('');
      setError(lost ? `${f.message}這一次可能已經頒了：按「再送一次」確認，不會頒兩次。` : f.message);
      if (!lost) void load();
    } finally { if (alive.current) setBusy(false); }
  };
  return (
    <section className="draw-form stack quiz-award" aria-label="頒獎給贏家" data-testid="party-award">
      <div className="row" style={{ justifyContent: 'space-between' }}><strong>頒獎給贏家</strong><button type="button" disabled={busy} onClick={() => setOpen(false)}>關閉</button></div>
      {done && <p className="notice" role="status" style={{ margin: 0 }} data-testid="party-award-done">{done}</p>}
      {resend && <div className="row"><button type="button" disabled={disabled} onClick={() => void send(resend.what)} data-testid="party-award-again">{resend.lost ? '再送一次' : '重送到舞台'}：{resend.what.name}</button></div>}
      {wait}
      {games.length > 1
        ? <label>哪一場<select value={game.id} disabled={busy} onChange={(e) => choose(e.target.value)} data-testid="party-award-game">{games.map((g) => <option key={g.id} value={g.id}>{title(g)}</option>)}</select></label>
        : <p className="muted" style={{ margin: 0 }}>{title(game)}</p>}
      <div className="draw-fields">
        <label>獎項名稱<input maxLength={60} value={name} disabled={busy} onChange={(e) => setName(e.target.value)} placeholder="例如：猜拳王獎" data-testid="party-award-name" /></label>
        <label>提供者（可不填）<input maxLength={60} value={provider} disabled={busy} onChange={(e) => setProvider(e.target.value)} /></label>
      </div>
      <ul className="team-list" data-testid="party-award-rows">
        {game.rows.map((r) => (
          <li key={r.id}>
            <label className="team-pick">
              <input type="checkbox" checked={picked(r)} disabled={disabled || r.gone} onChange={() => setMine((m) => ({ ...m, [r.id]: !picked(r) }))} />
              <span className="team-name"><strong>{who(r)}</strong>{(r.department || r.employeeNo) && <span className="muted">（{[r.department, r.employeeNo].filter(Boolean).join('・')}）</span>}</span>
            </label>
            {(r.gone || r.won.length > 0) && <span className="muted quiz-won">{r.gone ? '已經取消報到，不能頒' : r.won.map((w) => `${w.v ? '已作廢' : '已得'}「${w.prize}」`).join('、')}</span>}
          </li>
        ))}
      </ul>
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      {confirming ? (
        <div className="warn stack" data-testid="party-award-confirm">
          <span>要把「{prize}」頒給{title(game)}的這 <strong>{chosen.length}</strong> 位：{chosen.slice(0, NAMES_MAX).map(who).join('、')}{chosen.length > NAMES_MAX ? '…（完整名單在上面）' : ''}？大螢幕會馬上公布。</span>
          <div className="row"><button type="button" className="primary" disabled={disabled} onClick={() => void send()} data-testid="party-award-yes">確定頒獎</button><button type="button" disabled={busy} onClick={() => setAsked('')}>先不要</button></div>
        </div>
      ) : (
        <div className="row">
          <button type="button" className="primary" disabled={disabled || resend?.lost || chosen.length === 0 || !prize} onClick={() => { setDone(''); setAsked(mark); }} data-testid="party-award-ask">頒給 {chosen.length} 位</button>
          {!prize && <span className="muted">先填獎項名稱</span>}
        </div>
      )}
    </section>
  );
}
