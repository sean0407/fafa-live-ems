import { useState } from 'react';
import { SITE_STYLES, type SiteStyle } from '@fafa/core/site-style';
import { api } from './supabase';
import hall from './site-style/hall.webp';
import box from './site-style/box.webp';
import wall from './site-style/wall.webp';

// 平台後台的「官網風格」：三種外觀，內容和價格都一樣。換了之後官網 10 秒內跟上，不必重新部署。

const THUMBS: Record<SiteStyle, string> = { hall, box, wall };

export function PlatformSite({ style, busy, act }: { style: SiteStyle; busy: boolean; act: (fn: () => Promise<string>) => Promise<void> }) {
  const [picked, setPicked] = useState<SiteStyle | null>(null);
  const now = picked ?? style;
  const label = SITE_STYLES.find((s) => s.key === now)!.label;
  return (
    <section className="card stack" data-testid="platform-site">
      <h2 style={{ margin: 0 }}>官網風格</h2>
      <fieldset className="theme-picker" disabled={busy}>
        <legend className="muted">內容和價格都一樣，只換外觀。</legend>
        <div className="theme-options" data-wide="">
          {SITE_STYLES.map((s) => (
            <label key={s.key} className="theme-option" data-testid={`site-${s.key}`}>
              <input type="radio" name="site-style" value={s.key} checked={now === s.key} onChange={() => setPicked(s.key)} />
              <img className="theme-thumb" src={THUMBS[s.key]} width={480} height={300} alt="" />
              <span className="theme-name">{s.label}{s.key === style ? '（使用中）' : ''}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="row">
        <button className="primary" disabled={busy || now === style} onClick={() => void act(async () => {
          await api('/platform/site-style', { method: 'POST', body: JSON.stringify({ style: now }) });
          setPicked(null);
          return `官網已換成「${label}」，10 秒內會更新。`;
        })}>換成這個</button>
        <a className="tap" href={`/?style=${now}`} target="_blank" rel="noreferrer">預覽「{label}」</a>
      </div>
    </section>
  );
}
