import { useEffect, useRef, useState } from 'react';
import { STAGE_IMAGE_LIMIT, STAGE_IMAGE_NAME_MAX } from '@fafa/core';
import { api } from './supabase';
import { useAsync } from './hooks';
import { IMAGE_ACCEPT, makeStageImage } from '@fafa/ui/image';
import { Help } from './Help';

interface StageImage { id: string; name: string; image: string }
interface ImageList { images: StageImage[] }

/** 上傳時先用檔名當名稱（去掉副檔名），之後可以改。 */
const nameFromFile = (file: File): string => [...file.name.replace(/\.[^.]*$/, '').trim()].slice(0, STAGE_IMAGE_NAME_MAX).join('').trim() || '圖片';

/** 全螢幕圖片（AC-LIV-01）：上傳、改名、排順序、刪除。活動當天在控台一鍵切到舞台。 */
export function StageImagesPanel({ eventId, closed }: { eventId: string; closed: boolean }) {
  const [images, setImages] = useState<StageImage[] | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const { error, busy, run } = useAsync();
  const input = useRef<HTMLInputElement>(null);
  const base = `/events/${eventId}/stage-images`;

  const load = () => run(async () => setImages((await api<ImageList>(base)).images));
  useEffect(() => { void load(); }, [eventId]);

  const save = (path: string, init: RequestInit) => run(async () => {
    setImages((await api<ImageList>(`${base}${path}`, init)).images);
    setRenaming(null);
    setRemoving(null);
  });
  function add(file: File | undefined) {
    if (!file) return;
    void run(async () => {
      try {
        const form = new FormData();
        form.set('name', nameFromFile(file));
        form.set('image', await makeStageImage(file), 'image.jpg');
        setImages((await api<ImageList>(base, { method: 'POST', body: form })).images);
      } finally { if (input.current) input.current.value = ''; }
    });
  }
  function move(index: number, by: -1 | 1) {
    const ids = images!.map((i) => i.id);
    [ids[index], ids[index + by]] = [ids[index + by]!, ids[index]!];
    void save('/order', { method: 'PUT', body: JSON.stringify({ ids }) });
  }

  const list = images ?? [];
  return (
    <section className="card stack" data-testid="stage-images">
      <h2 style={{ margin: 0 }}>全螢幕圖片（{list.length}／{STAGE_IMAGE_LIMIT}） <Help label="全螢幕圖片說明">贊助商、菜單、節目表這類圖片。活動當天在控台的「大螢幕放」按一下就會放上大螢幕，整張都看得到，不會裁切。賓客的手機不會顯示。</Help></h2>
      {images && list.length === 0 && <p className="muted" style={{ margin: 0 }}>還沒有圖片。</p>}
      {list.length > 0 && (
        <ul className="prize-list" data-testid="stage-image-list">
          {list.map((i, n) => (
            <li key={i.id} data-testid="stage-image-row">
              <div className="prize-head">
                <img className="thumb" src={i.image} alt="" />
                <div className="prize-text"><strong>{i.name}</strong></div>
              </div>
              {!closed && (removing === i.id ? (
                <div className="warn stack" role="alertdialog" aria-label="確認刪除全螢幕圖片">
                  <span>確定刪除「{i.name}」？舞台正在顯示它的話會回到待機。</span>
                  <div className="row">
                    <button className="danger" disabled={busy} onClick={() => void save(`/${i.id}`, { method: 'DELETE' })}>確定刪除</button>
                    <button disabled={busy} onClick={() => setRemoving(null)}>先不要</button>
                  </div>
                </div>
              ) : renaming?.id === i.id ? (
                <form className="stack" onSubmit={(e) => { e.preventDefault(); void save(`/${i.id}`, { method: 'PUT', body: JSON.stringify({ name: renaming.name }) }); }}>
                  <label>圖片名稱<input value={renaming.name} maxLength={STAGE_IMAGE_NAME_MAX} required autoFocus onChange={(e) => setRenaming({ id: i.id, name: e.target.value })} /></label>
                  <div className="row">
                    <button className="primary" disabled={busy}>儲存名稱</button>
                    <button type="button" disabled={busy} onClick={() => setRenaming(null)}>取消</button>
                  </div>
                </form>
              ) : (
                <div className="row">
                  <button disabled={busy} onClick={() => { setRemoving(null); setRenaming({ id: i.id, name: i.name }); }} aria-label={`改名 ${i.name}`}>改名</button>
                  <button disabled={busy || n === 0} onClick={() => move(n, -1)} aria-label={`${i.name} 往前移`}>↑</button>
                  <button disabled={busy || n === list.length - 1} onClick={() => move(n, 1)} aria-label={`${i.name} 往後移`}>↓</button>
                  <button disabled={busy} onClick={() => { setRenaming(null); setRemoving(i.id); }} aria-label={`刪除 ${i.name}`}>刪除</button>
                </div>
              ))}
            </li>
          ))}
        </ul>
      )}
      {!closed && images && (list.length < STAGE_IMAGE_LIMIT
        ? (
          <label>新增全螢幕圖片（PNG、JPEG 或 WebP）
            <input ref={input} type="file" accept={IMAGE_ACCEPT} disabled={busy} aria-describedby="stage-image-note" onChange={(e) => add(e.target.files?.[0])} />
          </label>
        )
        : <p className="muted" style={{ margin: 0 }}>已經 {STAGE_IMAGE_LIMIT} 張了，要換請先刪除一張。</p>)}
      {!closed && <p className="muted" id="stage-image-note" style={{ margin: 0 }}>圖片網址是公開的，請不要放名單、電話這類個資。透明的地方會變成白色。</p>}
      {busy && <p className="muted" role="status" style={{ margin: 0 }}>處理中…</p>}
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      {error && !images && <div className="row"><button disabled={busy} onClick={() => void load()}>再試一次</button></div>}
    </section>
  );
}
