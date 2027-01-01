import { useCallback, useEffect, useRef, useState } from 'react';
import { wallPhotoUrl, type PhotoWall } from '@fafa/protocol';
import { PHOTO_LIMITS, PHOTO_SHAPES, type PhotoSetup, type PhotoShape } from '@fafa/core/photo-wall';
import { tableText } from '@fafa/core/seats';
import { CueSlot, useDesk } from './Desk';
import { livePost } from './token';

const SHAPES: Record<PhotoShape, string> = { heart: '愛心', square: '正方形', circle: '圓形', star: '星星', text: '文字', logo: 'Logo' };
interface Row { id: string; hash: string; wait: boolean; who: string; name: string; table: string | null }
interface Board extends PhotoSetup { epoch: number; status: string; on: boolean; photos: Row[]; blocked: { who: string; name: string; table: string | null }[] }
const START: PhotoSetup = { shape: 'heart', words: '', per: 5, review: false, open: false };
const setupOf = (b: PhotoSetup): PhotoSetup => ({ shape: b.shape, words: b.words, per: b.per, review: b.review, open: b.open });

export const PhotoArt = () => <svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor" aria-hidden="true"><path d="M3 3h8v8H3zM13 3h8v8h-8zM3 13h8v8H3z" /><path d="M14 14h6v6h-6z" fill="none" stroke="currentColor" strokeWidth="2" /></svg>;

/** 照片牆的資料：牆有變就重讀一次（名字不經過房間） */
export function usePhotoDesk(eventId: string, online: boolean, wall: PhotoWall | null, active: boolean, getToken: () => Promise<string>) {
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const alive = useRef(true), turn = useRef(0);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const load = useCallback(async () => {
    const n = ++turn.current;
    try { const b = await livePost<Board>(eventId, 'photos/board', {}, getToken()); if (alive.current && n === turn.current) setBoard(b); } catch (e) { if (alive.current && n === turn.current) setError((e as Error).message); }
  }, [eventId, getToken]);
  // 主控換手、開放報到、別台恢復了某個人：牆本身沒變，定時重讀才會知道
  useEffect(() => { if (!online || !active) return; const t = setInterval(() => void load(), 15_000); return () => clearInterval(t); }, [online, active, load]);
  // 大螢幕上的和資料庫對不上（通知沒送到）：等一下還是一樣就請房間重讀，拿掉的照片不能留著
  useEffect(() => {
    if (!online || !active || !board) return;
    const on = board.photos.filter((p) => !p.wait), has = new Set(wall?.list.map(([id]) => id));
    if (on.length === has.size && on.every((p) => has.has(p.id)) && board.open === !!wall?.open) return;
    const t = setTimeout(() => void livePost(eventId, 'photos/board', { again: true }, getToken()).catch(() => undefined), 5_000);
    return () => clearTimeout(t);
  }, [online, active, board, wall, eventId, getToken]);
  const mark = wall ? `${wall.per}:${wall.review}:${wall.wait}:${wall.open}:${wall.shape}:${wall.words}:${wall.list.length}:${wall.list.at(-1)?.[0] ?? ''}` : '';
  useEffect(() => { if (online && active) void load(); }, [online, active, load, mark]);
  /** 回傳有沒有成功 */
  const send = async (path: string, body: Record<string, unknown>): Promise<boolean> => {
    setBusy(true); setError('');
    try { await livePost(eventId, `photos/${path}`, body, getToken()); await load(); return true; } catch (e) {
      if (alive.current) setError((e as Error).message);
      void load();
      return false;
    } finally { if (alive.current) setBusy(false); }
  };
  return { board, error, busy, send };
}
export type PhotoDeskState = ReturnType<typeof usePhotoDesk>;

/** 牆上的照片：拿掉、通過、停止某個人上傳。玩別的遊戲時也看得到，因為來賓還是可以傳 */
export function PhotoList({ eventId, desk, online }: { eventId: string; desk: PhotoDeskState; online: boolean }) {
  const [picked, setPicked] = useState<string | null>(null);
  const { board, busy, send } = desk;
  if (!board || (board.photos.length === 0 && board.blocked.length === 0)) return null;
  const wait = board.photos.filter((p) => p.wait), row = board.photos.find((p) => p.id === picked) ?? null, off = !online || busy;
  const who = (p: { name: string; table: string | null }) => `${p.table ? `${tableText(p.table)} ` : ''}${p.name}`;
  const act = (a: string, ...ids: string[]) => { setPicked(null); void send('act', { act: a, ids }); };
  return (
    <section className="stack photo-list" aria-label="照片">
      <div className="row"><strong>{board.photos.length} 張照片</strong>
        {wait.length > 0 && <><span className="tag" data-testid="photo-wait">等你看 {wait.length} 張</span><button type="button" disabled={off} onClick={() => act('ok', ...wait.map((p) => p.id))} data-testid="photo-ok-all">全部放上牆</button></>}
      </div>
      {row && (
        <div className="photo-pick" data-testid="photo-pick">
          <img src={wallPhotoUrl(eventId, row.id, row.hash)} alt={`${who(row)} 傳的照片`} />
          <div className="stack">
            <strong>{who(row)}</strong>
            {row.wait && <button type="button" className="primary" disabled={off} onClick={() => act('ok', row.id)} data-testid="photo-ok">放上牆</button>}
            <button type="button" className="danger" disabled={off} onClick={() => act('off', row.id)} data-testid="photo-off">拿掉這張</button>
            <button type="button" className="danger" disabled={off} onClick={() => act('block', row.who)} data-testid="photo-block">拿掉並停止這個人上傳</button>
            <button type="button" onClick={() => setPicked(null)}>關閉</button>
          </div>
        </div>
      )}
      <ul className="photo-grid" data-testid="photo-grid">
        {board.photos.map((p) => <li key={p.id}><button type="button" aria-pressed={picked === p.id} data-wait={p.wait || undefined} aria-label={`${who(p)}${p.wait ? '，還沒上牆' : ''}`} onClick={() => setPicked(picked === p.id ? null : p.id)}><img src={wallPhotoUrl(eventId, p.id, p.hash)} alt="" loading="lazy" decoding="async" />{p.wait && <span>待看</span>}</button></li>)}
      </ul>
      {board.blocked.length > 0 && <ul className="photo-blocked" data-testid="photo-blocked">{board.blocked.map((b) => <li key={b.who} className="row"><span>已停止 {who(b)} 上傳</span><button type="button" disabled={off} onClick={() => act('unblock', b.who)}>恢復</button></li>)}</ul>}
    </section>
  );
}

/** 控台的照片牆（AC-GAM-14、15）：選圖案、看預覽、投放大螢幕就開始收照片。換到別的畫面還是繼續收，直到按「停止收照片」。 */
export function PhotoConsole({ eventId, online, wall, state, picker, logo, why }: { eventId: string; online: boolean; wall: PhotoWall | null; state: PhotoDeskState; picker: React.ReactNode; /** 有沒有上傳 Logo */ logo: boolean; why: string | null }) {
  const desk = useDesk();
  const { board, busy, send, error } = state;
  const [draft, setDraft] = useState<Partial<PhotoSetup>>({});
  const now: PhotoSetup = board ? setupOf(board) : START, setup = { ...now, ...draft };
  const words = setup.words.trim();
  const put = async () => { if (!board) return; if (await send('set', { epoch: board.epoch, setup: { ...setup, words, open: true } })) { setDraft({}); desk.put('photos'); } };
  const set = (o: Partial<PhotoSetup>) => { desk.open('party'); setDraft((d) => ({ ...d, ...o })); };
  /** 張數、先看過、收不收：已經在收的時候馬上生效，不必重新投放。圖案還是照大螢幕上的 */
  const live = (o: Partial<PhotoSetup>) => { if (board && (now.open || 'open' in o)) void send('set', { epoch: board.epoch, setup: { ...now, ...o } }); else set(o); };
  const off = !online || busy || !board;
  const stop = !board ? '讀取中⋯' : board.status === 'draft' ? '開放報到後才能開始' : setup.shape === 'text' && !words ? '先打上要拼的字' : setup.shape === 'logo' && !logo ? '先到「準備」的「外觀」上傳 Logo' : why;
  const changed = setup.shape !== now.shape || words !== now.words;
  return (
    <>
      <CueSlot id={`photo:${setup.shape}:${words}`} tab="party" testid="party-console" button="party-start" name="照片牆" why={stop} disabled={off} onPut={() => void put()}
        note={<>{wall?.list.length ?? 0} 張在牆上{now.open ? '・正在收照片' : ''}{changed && desk.scene === 'photos' ? '・換圖案後要再投放一次' : ''}</>}
        view={{ scene: 'photos', wall: { shape: setup.shape, words, per: setup.per, review: setup.review, open: true, wait: 0, list: wall?.list ?? [] } }}>
        {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      </CueSlot>
      <div className="side stack party-side">
        {picker}
        <div className="photo-shapes" role="group" aria-label="拼成什麼圖案">
          {PHOTO_SHAPES.map((s) => <button key={s} type="button" aria-pressed={setup.shape === s} onClick={() => set({ shape: s })} data-testid={`photo-shape-${s}`}>{SHAPES[s]}</button>)}
        </div>
        {setup.shape === 'text' && <label>要拼的字（最多 {PHOTO_LIMITS.words} 個，越少越清楚）<input value={setup.words} onChange={(e) => set({ words: [...e.target.value].slice(0, PHOTO_LIMITS.words).join('') })} placeholder="春酒" data-testid="photo-words" /></label>}
        <div className="party-opts">
          <label>每人最多幾張<select value={setup.per} disabled={off} onChange={(e) => live({ per: Number(e.target.value) })} data-testid="photo-per">{Array.from({ length: PHOTO_LIMITS.per }, (_, i) => <option key={i} value={i + 1}>{i + 1} 張</option>)}</select></label>
          <label>照片上牆<select value={setup.review ? '1' : '0'} disabled={off} onChange={(e) => live({ review: e.target.value === '1' })} data-testid="photo-review"><option value="0">馬上上牆</option><option value="1">我先看過</option></select></label>
        </div>
        {(now.open || (wall?.list.length ?? 0) > 0) && <div className="row"><button type="button" disabled={off} onClick={() => live({ open: !now.open })} data-testid="photo-open">{now.open ? '停止收照片' : '繼續收照片'}</button></div>}
        <PhotoList eventId={eventId} desk={state} online={online} />
      </div>
    </>
  );
}
