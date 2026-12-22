import { useEffect, useState } from 'react';
import { FatalConnectError } from '@fafa/protocol/client';

/**
 * 舞台配對（AC-LIV-02）：沒有登入的電腦開舞台頁時，畫面顯示 6 碼配對碼，控台輸入後這台電腦才能顯示（只能顯示）。
 * 這台電腦記住的是配對編號與自己產生的通行碼（不是登入）；控台解除配對後就失效。
 */
interface Pair { id: string; secret: string }
const key = (eventId: string) => `fafa-stage-pair:${eventId}`;

const isPair = (v: Pair | null): v is Pair => !!v && typeof v.id === 'string' && typeof v.secret === 'string';
// 這一頁開著的期間記在記憶體：瀏覽器不給存（無痕視窗、儲存空間被關掉）時，配對好的舞台照樣能換憑證
const held = new Map<string, Pair>();

export function loadPair(eventId: string): Pair | null {
  const mine = held.get(eventId);
  if (mine) return mine;
  try {
    const v = JSON.parse(localStorage.getItem(key(eventId)) ?? 'null') as Pair | null;
    return isPair(v) ? v : null;
  } catch { return null; }
}
export function clearPair(eventId: string): void {
  held.delete(eventId);
  try { localStorage.removeItem(key(eventId)); } catch { /* 存不了的瀏覽器本來就沒有存 */ }
}
/** 記住配對。回傳瀏覽器有沒有存下來（沒有的話這一頁開著時照樣能用，重新整理就要再配對）。 */
function savePair(eventId: string, pair: Pair): boolean {
  held.set(eventId, pair);
  try {
    localStorage.setItem(key(eventId), JSON.stringify(pair));
    return localStorage.getItem(key(eventId)) !== null;
  } catch { return false; }
}

// 還在等控台輸入的那一組配對碼：重新整理這一頁時接著用，不必每次都跟伺服器要一組新的
interface Waiting extends Pair { code: string }
const waitKey = (eventId: string) => `fafa-stage-pairing:${eventId}`;
function loadWaiting(eventId: string): Waiting | null {
  try {
    const v = JSON.parse(sessionStorage.getItem(waitKey(eventId)) ?? 'null') as Waiting | null;
    return isPair(v) && /^[0-9]{6}$/.test(v.code) ? v : null;
  } catch { return null; }
}
function saveWaiting(eventId: string, w: Waiting | null): void {
  try {
    if (w) sessionStorage.setItem(waitKey(eventId), JSON.stringify(w));
    else sessionStorage.removeItem(waitKey(eventId));
  } catch { /* 存不了就每次要新的 */ }
}

const newSecret = (): string =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

type Status = { state: 'pending'; until?: string } | { state: 'paired'; token: string } | { state: 'void' | 'revoked' };
async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok || !json) throw Object.assign(new Error(json?.error ?? '連不上伺服器。'), { status: res.status });
  return json;
}
const status = (pair: Pair) => post<Status>('/api/stage/pair/status', pair);

/** 配對解除、作廢，或這台電腦還沒有配對：舞台要回到配對畫面。 */
export class NeedPairingError extends FatalConnectError {
  constructor(readonly reason: 'none' | 'revoked') { super(reason === 'revoked' ? '這台電腦的配對已經解除。' : '這台電腦還沒有配對。'); }
}

/** 已配對的舞台換連線憑證。配對失效就丟 NeedPairingError（並忘掉這組配對）。 */
export async function pairedToken(eventId: string, pair: Pair): Promise<string> {
  const s = await status(pair);
  if (s.state === 'paired') return s.token;
  clearPair(eventId);
  throw new NeedPairingError(s.state === 'revoked' ? 'revoked' : 'none');
}

const POLL_MS = 2000;

/** 配對畫面：顯示配對碼，等控台輸入。過期或被輸錯到作廢就自動換一組。 */
export function StagePairing({ eventId, revoked, onPaired }: { eventId: string; revoked: boolean; onPaired: () => void }) {
  const [code, setCode] = useState<string | null>(null);
  const [problem, setProblem] = useState('');
  /** 配對好了，但瀏覽器記不住 */
  const [volatile, setVolatile] = useState(false);

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const kept = loadWaiting(eventId);
    let pair: Pair | null = kept ? { id: kept.id, secret: kept.secret } : null;
    if (kept) setCode(kept.code);
    const later = (ms: number) => { timer = setTimeout(() => void step(), ms); };
    async function step() {
      if (stop) return;
      try {
        if (!pair) {
          const secret = newSecret();
          const made = await post<{ id: string; code: string }>('/api/stage/pair', { event: eventId, secret });
          if (stop) return;
          pair = { id: made.id, secret };
          saveWaiting(eventId, { ...pair, code: made.code });
          setCode(made.code);
          setProblem('');
          return later(POLL_MS);
        }
        const s = await status(pair);
        if (stop) return;
        if (s.state === 'paired') {
          saveWaiting(eventId, null);
          if (savePair(eventId, pair)) return onPaired();
          // 瀏覽器不給存：先說清楚，再開始顯示（這一頁開著的期間照樣能用）
          setCode(null);
          setVolatile(true);
          timer = setTimeout(onPaired, 8000);
          return;
        }
        if (s.state !== 'pending') {
          // 過期或作廢：換一組新的
          saveWaiting(eventId, null);
          pair = null;
          setCode(null);
          return later(0);
        }
        setProblem('');
        later(POLL_MS);
      } catch (e) {
        if (stop) return;
        const st = (e as { status?: number }).status;
        // 找不到這場活動（不存在或已結束，伺服器不分）：不顯示配對碼，久久再問一次
        if (st === 404 || st === 409) { saveWaiting(eventId, null); pair = null; setCode(null); setProblem((e as Error).message); return later(60_000); }
        // 這台電腦要配對碼要得太頻繁：等一下再要
        if (st === 429) { setProblem('配對碼要得太頻繁，請等一下，畫面會自己再試。'); return later(20_000); }
        setProblem('連不上伺服器，正在重試…');
        later(5000);
      }
    }
    void step();
    return () => { stop = true; clearTimeout(timer); };
  }, [eventId, onPaired]);

  return (
    <div className="stage">
      <div className="stage-frame stage-pairing" data-testid="stage-pairing">
        <div className="pair-box">
          {revoked && <p className="pair-note" data-testid="pair-revoked">這台電腦的配對已經解除。</p>}
          {volatile ? (
            <>
              <p className="pair-title">配對好了，馬上開始顯示</p>
              <p className="pair-note" role="status" data-testid="pair-volatile">這個瀏覽器不能記住配對（可能是無痕視窗）。這一頁開著的時候照常顯示；重新整理或關掉後要再配對一次。</p>
            </>
          ) : (
            <>
              <p className="pair-title">在控台輸入這組配對碼</p>
              <p className="pair-code" data-testid="pair-code" aria-live="polite">{code ? `${code.slice(0, 3)} ${code.slice(3)}` : '･･･ ･･･'}</p>
              <p className="pair-hint">配對後這台電腦只會顯示舞台畫面。配對碼 5 分鐘內有效，過期會自動換新的。</p>
            </>
          )}
          {problem && <p className="pair-note" role="status">{problem}</p>}
        </div>
      </div>
    </div>
  );
}
