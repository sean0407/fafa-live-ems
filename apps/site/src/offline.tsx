import { useState } from 'react';
import { OFFLINE_SCOPE } from '@fafa/core/offline-scope';
import { cue } from './cues';

const ITEMS = OFFLINE_SCOPE;

export function Offline() {
  const [on, setOn] = useState(true);
  // 整段的燈跟著關：底色寫在外面那個 section 上，後面的場景也一起變
  const flip = (next: boolean) => { setOn(next); document.getElementById('offline')?.closest('section')?.toggleAttribute('data-cut', !next); cue({ cut: !next }); };
  return (
    <>
      <button type="button" role="switch" aria-checked={on} className="plug" data-testid="offline-switch" onClick={() => flip(!on)}>
        <i aria-hidden="true" /><b>會場網路</b><span aria-hidden="true">{on ? '連線中' : '斷了'}</span>
      </button>
      <ul className="works" data-testid="offline-list">
        {ITEMS.map(([t, keeps]) => <li key={t} data-ok={on || keeps}><b>{t}</b>{!on && <span>{keeps ? '照樣能用' : '等網路恢復'}</span>}</li>)}
      </ul>
      <p className="sr" role="status">{on ? '' : `網路斷了：${ITEMS.filter((x) => x[1]).length} 項照樣能用，${ITEMS.filter((x) => !x[1]).length} 項等網路恢復。`}</p>
    </>
  );
}
