import { useEffect, useState } from 'react';
import { CHEER_COUNT, normalizeStageText, STAGE_TEXT_KEYS, STAGE_TEXTS, type Look, type StageTextKey, type StageTexts } from '@fafa/core';
import { api } from './supabase';
import { useAsync } from './hooks';
import { useUnsaved } from './unsaved';
import { Help } from './Help';

type Draft = Record<StageTextKey, string>;
const draftOf = (t: StageTexts): Draft => Object.fromEntries(STAGE_TEXT_KEYS.map((k) => [k, t[k] ?? ''])) as Draft;
const same = (a: StageTexts, b: StageTexts) => STAGE_TEXT_KEYS.every((k) => a[k] === b[k]);

/** 大螢幕的標題文字（AC-CUS-01、02）：一處一格，留空就用預設。改哪一格，預覽就換到那個畫面。 */
export function StageTextsEditor({ eventId, eventName, look, readOnly, onChanged, onDraft, onSpot }: {
  eventId: string; eventName: string; look: Look; readOnly: boolean; onChanged: (look: Look) => void;
  /** 還沒存的也要在預覽上看得到 */ onDraft: (t: StageTexts) => void; /** 正在改哪一處 */ onSpot: (k: StageTextKey) => void;
}) {
  const [draft, setDraft] = useState(() => draftOf(look.texts));
  const { error, busy, run } = useAsync();
  const stored = JSON.stringify(look.texts);
  useEffect(() => { setDraft(draftOf(look.texts)); }, [stored]);
  const clean = STAGE_TEXT_KEYS.map((k) => [k, normalizeStageText(k, draft[k])] as const);
  const bad = clean.some(([, v]) => v === undefined);
  // 太長的還不能用：預覽上那一處先用存著的
  const usable = Object.fromEntries(clean.flatMap(([k, v]) => { const x = v === undefined ? look.texts[k] : v; return x ? [[k, x]] : []; })) as StageTexts;
  const dirty = bad || !same(usable, look.texts);
  useUnsaved('大螢幕的文字', dirty && !readOnly);
  const shown = JSON.stringify(usable);
  useEffect(() => { onDraft(usable); }, [shown]);

  const save = () => run(async () => {
    onChanged((await api<{ look: Look }>(`/events/${eventId}/look`, { method: 'PUT', body: JSON.stringify({ texts: usable }) })).look);
  });

  return (
    <section className="stack" data-testid="texts-editor">
      <h3 style={{ margin: 0 }}>大螢幕的文字 <Help label="大螢幕文字說明">留空就用預設。掃碼說明、倒數這類會影響報到和作答的字是固定的。</Help></h3>
      {STAGE_TEXT_KEYS.map((k) => {
        const t = STAGE_TEXTS[k];
        const n = [...draft[k].trim().replace(/\s+/g, ' ')].length;
        const over = n > t.max;
        return (
          <label key={k} className="stack" style={{ gap: 4 }}>{t.label}
            <input value={draft[k]} disabled={busy || readOnly} placeholder={k === 'title' ? eventName : t.was} data-testid={`text-${k}`} aria-invalid={over || undefined}
              onFocus={() => onSpot(k)} onChange={(e) => { onSpot(k); const v = e.target.value; setDraft((d) => ({ ...d, [k]: v })); }} />
            <span className={over ? 'error' : 'muted'} data-testid={`text-${k}-count`}>{n}／{t.max} 字{k === 'cheer' ? `・${CHEER_COUNT} 會換成人數。LED 牆只抽一位時不顯示這一句` : ''}</span>
          </label>
        );
      })}
      {!readOnly && (
        <div className="row">
          <button className="primary" disabled={busy || bad || !dirty} onClick={() => void save()} data-testid="texts-save">儲存文字</button>
          {STAGE_TEXT_KEYS.some((k) => draft[k]) && <button disabled={busy} onClick={() => setDraft(draftOf({}))} data-testid="texts-reset">全部改回預設</button>}
          {dirty && <span className="muted" role="status">還沒儲存。</span>}
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}
