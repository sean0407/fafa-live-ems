import { useRef } from 'react';
import { OWN_LIMIT, ownName } from '@fafa/core/music';
import { ListenButton, type Listen } from '@fafa/ui/listen';
import { useFocusBack } from './Clips';
import type { MediaShelf } from './local-media';
import { lengthLabel, sizeLabel } from './rescue-store';

/** 自己的音樂（AC-BGM-08）：控台的「音樂」與舞台右下角用同一塊。 */
export function SongCard({ shelf, listen }: { shelf: MediaShelf; /** 控台才有試聽（和曲目列共用，一次只響一個）；舞台沒有 */ listen?: Listen }) {
  const input = useRef<HTMLInputElement>(null);
  const { items, busy, error } = shelf;
  const box = useFocusBack(busy);
  const full = (items?.length ?? 0) >= OWN_LIMIT;
  return (
    <div ref={box} className="stack clip-card" data-testid="song-card">
      <p className="sr-only" role="status">{busy !== null ? '正在檢查音樂' : ''}</p>
      <input ref={input} type="file" accept="audio/*" multiple hidden data-testid="song-file" onChange={(e) => { const f = [...e.target.files ?? []]; e.target.value = ''; if (f.length > 0) void shelf.add(f); }} />
      {items && items.length > 0 && (
        <ul className="clip-list">
          {items.map((s) => (
            <li key={s.id} data-testid="song-row">
              <div className="clip-text"><strong>{ownName(s.name)}</strong><span className="muted">{[s.seconds > 0 ? lengthLabel(s.seconds) : '', sizeLabel(s.size)].filter(Boolean).join('・')}</span></div>
              <div className="row">
                {listen && <ListenButton listen={listen} file={s.url} name={ownName(s.name)} />}
                <button type="button" disabled={busy !== null} aria-label={`移除 ${ownName(s.name)}`} onClick={() => { listen?.stop(); void shelf.remove(s.id); }}>移除</button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <div className="row"><button type="button" data-back="" disabled={busy !== null || !items || full} data-testid="song-add" onClick={() => input.current?.click()}>{busy !== null ? '處理中…' : full ? `最多 ${OWN_LIMIT} 首` : '加音樂…'}</button></div>
      {error && <p className="error song-error" role="alert" style={{ margin: 0 }}>{error.text}</p>}
      <p className="muted" style={{ margin: 0 }}>{listen ? '檔案只存在這台電腦。舞台是另一台電腦時，開場前在那一台的舞台畫面右下角加；開場後按鍵盤 S 才會出現。' : '檔案只存在這台電腦，沒有網路也能播。'}公開播放的授權由主辦負責。</p>
    </div>
  );
}

/** 舞台右下角：加自己的音樂的視窗。 */
export function SongControls({ shelf }: { shelf: MediaShelf }) {
  const box = useRef<HTMLDialogElement>(null);
  const n = shelf.items?.length ?? 0;
  return (
    <>
      <button type="button" data-testid="stage-song-open" onClick={() => box.current?.showModal()}>自己的音樂：{n ? `${n} 首` : '沒有'}</button>
      <dialog ref={box} className="rescue-dialog" aria-label="自己的音樂" data-testid="song-dialog">
        <h2 style={{ margin: '0 0 12px' }}>自己的音樂</h2>
        <SongCard shelf={shelf} />
        <button type="button" onClick={() => box.current?.close()}>關閉</button>
      </dialog>
    </>
  );
}
