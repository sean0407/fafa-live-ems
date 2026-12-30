import { useEffect, useRef, useState } from 'preact/hooks';
import { wallPhotoUrl } from '@fafa/protocol';

interface Mine { open: boolean; per: number; used: number; blocked: boolean; photos: { id: string; hash: string; wait: boolean }[] }
type Failure = Error & { status?: number };
const ACCEPT = 'image/jpeg,image/png,image/webp';

/**
 * 傳照片到大螢幕（AC-GAM-15）：選好先看一眼再送。照片在手機裡縮小、重存，拍攝地點等資訊不會送出去。
 * per：現在每人可以傳幾張，0 是沒在收。沒在收但傳過照片的人，還是可以刪自己的。
 */
export function PhotoCard({ eventId, per, online, token, renew }: { eventId: string; per: number; online: boolean; token: string; /** 憑證過期：重新換一張 */ renew: () => Promise<{ token: string }> }) {
  const open = per > 0;
  const [mine, setMine] = useState<Mine | null>(null);
  const [pick, setPick] = useState<{ blob: Blob; url: string } | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [asking, setAsking] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const last = useRef(token);
  last.current = token;

  const call = async (method: string, path: string, body?: BodyInit): Promise<Mine> => {
    const go = (t: string) => fetch(`/api/a/photos${path}`, { method, headers: { authorization: `Room ${t}`, ...(typeof body === 'string' ? { 'content-type': 'application/json' } : body ? { 'content-type': 'image/jpeg' } : {}) }, ...(body ? { body } : {}) });
    let res: Response, json: Mine & { error?: string };
    try {
      res = await go(last.current);
      if (res.status === 401) res = await go((await renew()).token);
      json = (await res.json()) as typeof json;
    } catch { throw new Error('連不上網路，請再試一次。'); }
    if (!res.ok) throw Object.assign(new Error(json.error ?? '現在沒辦法處理，請再試一次。'), { status: res.status });
    return json;
  };
  const load = () => void call('POST', '').then(setMine, () => undefined);
  useEffect(() => { if (online) load(); }, [online, per]);
  // 有照片在等主辦看：看著這一頁的時候偶爾問一次
  const waiting = !!mine?.photos.some((p) => p.wait) || !!mine?.blocked;
  useEffect(() => { if (!online || !waiting) return; const t = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 30_000); return () => clearInterval(t); }, [online, waiting]);
  // 看回這一頁時更新：照片可能剛通過或被拿掉
  useEffect(() => { const on = () => { if (document.visibilityState === 'visible') load(); }; document.addEventListener('visibilitychange', on); return () => document.removeEventListener('visibilitychange', on); }, []);
  useEffect(() => () => { if (pick) URL.revokeObjectURL(pick.url); }, [pick]);

  const choose = async (f: File | undefined) => {
    if (!f) return;
    setError(''); setNote(''); setBusy('照片處理中…');
    try { const { makeWallPhoto } = await import('@fafa/ui/image'); const blob = await makeWallPhoto(f); setPick({ blob, url: URL.createObjectURL(blob) }); } catch (e) { setError((e as Error).message || '這張照片打不開，請換一張。'); } finally { setBusy(''); if (file.current) file.current.value = ''; }
  };
  const send = async () => {
    if (!pick) return;
    setError(''); setBusy('傳送中…');
    try {
      const v = await call('PUT', '', pick.blob);
      setMine(v); setPick(null); setNote(v.photos[0]?.wait ? '傳好了，主辦看過就會上牆。' : '傳好了，請看大螢幕！');
    } catch (e) { setError((e as Failure).message); if ((e as Failure).status) load(); } finally { setBusy(''); }
  };
  const drop = async (id: string) => { setAsking(null); setError(''); setNote(''); setBusy('刪除中…'); try { setMine(await call('POST', '/drop', JSON.stringify({ id }))); } catch (e) { setError((e as Failure).message); } finally { setBusy(''); } };

  if (!open && !mine?.photos.length) return null;
  const left = mine ? Math.max(0, mine.per - mine.used) : null, off = !online || busy !== '';
  return (
    <section class="card stack photo-card" data-testid="photo-card">
      <h2 style="margin:0">{open ? '傳照片到大螢幕' : '我傳的照片'}</h2>
      {open && mine?.blocked && <p style="margin:0">主辦單位已經停止這支手機上傳照片。有問題請找現場工作人員。</p>}
      {open && !mine?.blocked && (pick ? (
        <>
          <img class="photo-preview" src={pick.url} alt="要傳的照片" data-testid="photo-preview" />
          <button class="primary" style="min-height:56px" disabled={off} onClick={() => void send()} data-testid="photo-send">{busy || '送出'}</button>
          <button disabled={busy !== ''} onClick={() => setPick(null)}>換一張</button>
        </>
      ) : (
        <>
          <p style="margin:0">照片會出現在大螢幕，全場都看得到。</p>
          <input ref={file} class="sr" type="file" accept={ACCEPT} tabIndex={-1} aria-hidden="true" onChange={(e) => void choose(e.currentTarget.files?.[0])} data-testid="photo-file" />
          <button class="primary" style="min-height:56px" disabled={off || left === 0} onClick={() => file.current?.click()} data-testid="photo-choose">{busy || (left === 0 ? '張數用完了' : '拍照或選照片')}</button>
          {left !== null && <p class="muted" style="margin:0" data-testid="photo-left">{left === 0 ? `每人最多 ${mine!.per} 張。${mine!.photos.length ? '想換一張，先刪掉自己傳過的。' : '謝謝你的照片。'}` : `還可以傳 ${left} 張`}</p>}
        </>
      ))}
      {!online && <p class="muted" role="status" style="margin:0">連線中斷，恢復後就能傳。</p>}
      {note && <p role="status" style="margin:0" data-testid="photo-note"><strong>{note}</strong></p>}
      {error && <p class="error" role="alert" style="margin:0">{error}</p>}
      {!!mine?.photos.length && (
        <ul class="photo-mine" data-testid="photo-mine">
          {mine.photos.map((p, i) => (
            <li key={p.id}>
              <img src={wallPhotoUrl(eventId, p.id, p.hash)} alt={`我傳的第 ${mine.photos.length - i} 張`} loading="lazy" decoding="async" />
              {p.wait && <span>等主辦看過</span>}
              {asking === p.id ? <button class="danger" disabled={off} onClick={() => void drop(p.id)}>確定刪除</button> : <button disabled={off} onClick={() => setAsking(p.id)} aria-label={`刪除第 ${mine.photos.length - i} 張`}>刪除</button>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
