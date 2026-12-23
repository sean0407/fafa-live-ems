import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { claimWebFont, lookColors, normalizeHex, showVars, THEME_LABELS, THEME_PRIMARY, THEMES, titleSize, type Look, type Theme } from '@fafa/core';
import { upload, api } from './supabase';
import { useAsync } from './hooks';
import { IMAGE_ACCEPT, makeBackground, makeLogo } from './image';
import { Help } from './Help';
import { StageHall } from '@fafa/ui/stage-hall';

/** 主視覺設定與預覽（AC-PLT-09）。預覽用的樣式和舞台、參加者頁是同一套。 */
export function LookEditor({ eventId, eventName, look, readOnly, onChanged }: {
  eventId: string; eventName: string; look: Look; readOnly: boolean; onChanged: (look: Look) => void;
}) {
  // 還沒儲存的主題與顏色也即時反映在預覽上
  const [theme, setTheme] = useState<Theme>(look.theme);
  const [picked, setPicked] = useState<string | null>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const { error, busy, run } = useAsync();
  const logoInput = useRef<HTMLInputElement>(null);
  const bgInput = useRef<HTMLInputElement>(null);
  // 存好的那一項才重設：存主題不會把還沒存的主色清掉，反過來也一樣
  useEffect(() => { setTheme(look.theme); }, [look.theme]);
  // 沒有自己選主色的活動，換主題時 look.primary 會跟著變成新主題的預設色：那不算「主色存好了」
  const savedColor = look.custom ? look.primary : null;
  useEffect(() => { setPicked(null); setTyped(null); }, [savedColor]);

  // 沒有自己選主色的活動，主色跟著主題的預設走
  const saved = look.custom ? look.primary : THEME_PRIMARY[theme];
  const shown = lookColors(picked ?? saved, theme);
  const text = typed ?? saved;
  const dirty = shown.primary !== saved;
  const themeDirty = theme !== look.theme;
  /** 畫一個舞台畫框要的顏色與標示（縮圖一律用系統字型，不為了縮圖多抓字型檔）。 */
  const frame = (t: Theme, fonts: 'web' | 'system') => {
    const primary = t === theme ? shown.primary : look.custom ? look.primary : null;
    const c = lookColors(primary, t);
    return { 'data-theme': t, 'data-fonts': fonts, style: { ...showVars(t, primary), '--primary': c.primary, '--primary-text': c.onPrimary } as CSSProperties };
  };
  const fonts = claimWebFont(theme) ? 'web' : 'system';

  const save = (primary: string | null) => run(async () => {
    onChanged((await api<{ look: Look }>(`/events/${eventId}/look`, { method: 'PUT', body: JSON.stringify({ primary }) })).look);
  });
  const saveTheme = () => run(async () => {
    onChanged((await api<{ look: Look }>(`/events/${eventId}/look`, { method: 'PUT', body: JSON.stringify({ theme }) })).look);
  });
  const remove = (kind: 'logo' | 'bg') => run(async () => {
    onChanged((await api<{ look: Look }>(`/events/${eventId}/assets/${kind}`, { method: 'DELETE' })).look);
  });

  function pickLogo(file: File | undefined) {
    if (!file) return;
    void run(async () => {
      try { onChanged((await upload<{ look: Look }>(`/events/${eventId}/assets/logo`, await makeLogo(file))).look); } finally { if (logoInput.current) logoInput.current.value = ''; }
    });
  }
  function pickBackground(file: File | undefined) {
    if (!file) return;
    void run(async () => {
      try {
        const { bg, small } = await makeBackground(file);
        // 大螢幕用的大圖和手機用的小圖一次送出、一起寫入：失敗的話原本的背景原封不動
        const form = new FormData();
        form.set('bg', bg, 'bg.jpg');
        form.set('small', small, 'small.jpg');
        onChanged((await api<{ look: Look }>(`/events/${eventId}/background`, { method: 'PUT', body: form })).look);
      } finally {
        if (bgInput.current) bgInput.current.value = '';
      }
    });
  }

  return (
    <section className="card stack" data-testid="look-editor">
      <h2 style={{ margin: 0 }}>主視覺 <Help label="主視覺說明">會套用到舞台、參加者的手機、控台與報到站。文字會自動換成看得清楚的顏色。</Help></h2>

      {!readOnly && (
        <>
          <fieldset className="theme-picker" data-testid="theme-picker" disabled={busy}>
            <legend>主題</legend>
            <div className="theme-options">
              {THEMES.map((t) => (
                <label key={t} className="theme-option" data-testid={`theme-${t}`}>
                  <input type="radio" name={`theme-${eventId}`} value={t} checked={theme === t} onChange={() => setTheme(t)} />
                  <span className="theme-thumb stage-frame" aria-hidden="true" data-view="standby" {...frame(t, 'system')}>
                    <StandbySheet name={eventName} hall={t === 'roundtable'} />
                  </span>
                  <span className="theme-name">{THEME_LABELS[t]}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <div className="row">
            <button className="primary" disabled={busy || !themeDirty} onClick={() => void saveTheme()}>儲存主題</button>
            {themeDirty && <span className="muted" role="status" data-testid="theme-unsaved">預覽是「{THEME_LABELS[theme]}」，還沒儲存。</span>}
          </div>

          <div className="row">
            <label>主色
              <input type="color" value={shown.primary} disabled={busy} onChange={(e) => { setPicked(e.target.value); setTyped(e.target.value); }} />
            </label>
            <label style={{ flex: '1 1 140px' }}>色碼
              <input
                value={text} maxLength={9} disabled={busy} spellCheck={false} inputMode="text" placeholder="#RRGGBB"
                aria-invalid={normalizeHex(text) === null} aria-describedby={normalizeHex(text) === null ? 'look-color-error' : undefined}
                onChange={(e) => { const v = e.target.value.trim(); setTyped(v); const ok = normalizeHex(v); if (ok) setPicked(ok); }}
              />
            </label>
            <button className="primary" style={{ alignSelf: 'end' }} disabled={busy || !dirty || normalizeHex(text) === null} onClick={() => void save(shown.primary)}>儲存主色</button>
            {look.custom && <button style={{ alignSelf: 'end' }} disabled={busy} onClick={() => void save(null)}>改回預設</button>}
          </div>
          {normalizeHex(text) === null && <p className="error" id="look-color-error" role="alert" style={{ margin: 0 }}>色碼請用 #RRGGBB，例如 {THEME_PRIMARY[theme]}。</p>}

          <div className="fields">
            <div className="stack">
              <label>Logo（PNG、JPEG 或 WebP）
                <input ref={logoInput} type="file" accept={IMAGE_ACCEPT} disabled={busy} onChange={(e) => pickLogo(e.target.files?.[0])} />
              </label>
              {look.logo && <div className="row"><img className="thumb" src={look.logo} alt="目前的 logo" /><button disabled={busy} onClick={() => void remove('logo')}>移除 logo</button></div>}
            </div>
            <div className="stack">
              <label>背景圖（建議 1920×1080 的橫式圖）
                <input ref={bgInput} type="file" accept={IMAGE_ACCEPT} disabled={busy} onChange={(e) => pickBackground(e.target.files?.[0])} />
              </label>
              {look.bg && <div className="row"><img className="thumb" src={look.bgSmall ?? look.bg} alt="目前的背景圖" /><button disabled={busy} onClick={() => void remove('bg')}>移除背景圖</button></div>}
            </div>
          </div>
          {busy && <p className="muted" role="status" style={{ margin: 0 }}>處理中…</p>}
          {error && <p className="error" role="alert">{error}</p>}
        </>
      )}

      <div className="look-preview" data-testid="look-preview" data-theme={theme} data-fonts="system" role="group" aria-label="主視覺預覽">
        <div>
          <p className="muted" style={{ margin: '0 0 4px' }}>舞台</p>
          <div className="stage-frame" data-testid="preview-stage" data-view="standby" data-bg={look.bg ? '' : undefined} {...frame(theme, fonts)}
            style={{ ...frame(theme, fonts).style, ...(look.bg ? { backgroundImage: `url("${look.bg}")` } : {}) }}>
            <span className="stage-marks">{look.trial && <span className="trial-mark">試用</span>}</span>
            <StandbySheet name={eventName} logo={look.logo} hall={theme === 'roundtable'} testid="preview-panel" />
          </div>
          {fonts === 'system' && <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }} data-testid="preview-font-note">這個預覽用電腦內建的字型；舞台上會用這個主題自己的字型。</p>}
        </div>
        <div>
          <p className="muted" style={{ margin: '0 0 4px' }}>參加者的手機</p>
          {/* 和參加者手機頁同一份樣式（packages/ui 的 phone.css）：報到完成的那張卡 */}
          <div className="look-phone att" data-testid="preview-phone" data-theme={theme} data-fonts="system" style={{ ...frame(theme, 'system').style, ...(look.bgSmall ? { backgroundImage: `url("${look.bgSmall}")` } : {}) }}>
            <div className="look-band">
              {look.logo && <img className="logo-chip" src={look.logo} alt="" />}
              <p>{eventName}</p>
            </div>
            <div className="pass" data-checked="true">
              <div className="pass-a">
                <div className="pass-status"><p className="checked"><span aria-hidden="true">✓ </span>已報到</p></div>
                <p className="pass-name">王小明，你好</p>
              </div>
              <div className="pass-b">
                <p className="pass-label">桌次</p>
                <p className="big pass-table" style={{ '--u': '1.2' } as CSSProperties}>12</p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

/**
 * 舞台的待機畫面（預覽與主題縮圖用）。結構和舞台那一份（apps/live 的 Stage）一樣，樣式是同一個檔。
 * 用 span 是因為縮圖放在 label 裡面。
 */
function StandbySheet({ name, logo, hall, testid }: { name: string; logo?: string | null; /** 圓桌主題的宴會廳 */ hall: boolean; testid?: string }) {
  return (
    <span className="stage-sheet">
      {hall && <StageHall seated={0.7} />}
      <span className="stage-top"><span className="stage-top-left" /></span>
      <span className="stage-panel standby" data-testid={testid}>
        <span className="stage-card" data-band="預告">
          <span className="card-stub" data-backdrop="--stub-bg">
            {logo && <img className="logo-chip" src={logo} alt="" />}
            <span className="stage-sub">活動即將開始</span>
          </span>
          <span className="card-body"><span className="stage-title" data-size={titleSize(name)}>{name}</span></span>
        </span>
      </span>
    </span>
  );
}
