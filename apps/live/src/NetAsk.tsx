import { useState } from 'react';
import type { OfflineSource } from '@fafa/protocol';

/**
 * 斷線超過 10 秒，主控台最上面的一整條提醒（AC-CON-05、06）：按一下就改成離線繼續，不用換分頁。不會自己切。
 * 每一次斷線重新掛一次（key），所以「再等一下」只算這一次。
 */
export function NetAsk({ here, total, saved, whole, quiz, busy, held, go, rescue }: {
  /** 這台存的報到與名單人數 */ here: number; total: number;
  /** 這台有沒有活動資料：沒有就不能離線抽獎，只能先救場 */ saved: boolean;
  /** 圖片、音樂都存好了 */ whole: boolean;
  /** 線上正在玩的手機問答 */ quiz: string | null;
  busy: boolean; /** 大螢幕已經是救場畫面 */ held: boolean;
  go: (source: OfflineSource) => void; rescue: () => void;
}) {
  const [later, setLater] = useState(false);
  const [source, setSource] = useState<OfflineSource>('synced');
  if (later) {
    return (
      <section className="net-ask" data-small="" aria-label="網路斷了" data-testid="net-ask">
        <strong>網路還沒恢復，持續重連中</strong>
        <button type="button" onClick={() => setLater(false)} data-testid="net-again">{saved ? '改成離線…' : '看怎麼處理'}</button>
      </section>
    );
  }
  return (
    <section className="net-ask" aria-label="網路斷了" data-testid="net-ask">
      <div className="net-say">
        <strong className="net-title" role="alert" data-testid="net-title">{saved ? '網路斷了，要不要改成離線繼續？' : '網路斷了，這台電腦不能離線抽獎'}</strong>
        {saved ? (
          <>
            <span>抽獎照常在這台電腦進行，參加者的手機會顯示「請看大螢幕」。{quiz && `手機問答「${quiz}」會停在這裡，回到線上可以接著玩。`}{!whole && '有些圖片或音樂還沒存到這台，可能放不出來。'}</span>
            <label className="net-who">可以抽的人
              <select value={source} disabled={busy} onChange={(e) => setSource(e.target.value as OfflineSource)} data-testid="net-source">
                <option value="synced">已同步的報到（{here} 人）</option>
                <option value="all">全部名單都算已到（{total} 人）</option>
              </select>
            </label>
            {source === 'all' ? <span data-testid="net-note">沒報到的人也抽得到，會記進抽獎規則與操作紀錄。</span>
              : here === 0 && <span data-testid="net-note">這台還沒有任何報到紀錄，要報到才能抽的獎項會抽不到人。</span>}
          </>
        ) : <span>活動資料還沒存到這台。先放救場畫面，再檢查網路線，或改用手機熱點。</span>}
      </div>
      <div className="net-do">
        {saved
          ? <button type="button" className="net-go" disabled={busy} onClick={() => go(source)} data-testid="net-go">{busy ? '切換中…' : '切換離線，繼續活動'}</button>
          : !held && <button type="button" className="net-go" onClick={rescue} data-testid="net-rescue">救場</button>}
        <button type="button" disabled={busy} onClick={() => setLater(true)} data-testid="net-wait">再等一下</button>
      </div>
    </section>
  );
}
