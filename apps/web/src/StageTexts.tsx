import { useEffect, useRef, useState } from 'react';
import { CHEER_COUNT, normalizeStageText, FONT_FILE_MAX_BYTES, FONT_PROBLEMS, fontName, OWN_FONT_FAMILY, readFontFile, STAGE_FONT_KEYS, STAGE_FONTS, type StageFont, STAGE_TEXT_KEYS, STAGE_TEXTS, type Look, type StageTextKey, type StageTexts } from '@fafa/core';
import { ownFace } from '@fafa/ui/company-font';
import { api, upload } from './supabase';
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

/** 大字的字體（AC-CUS-03）：點了就存，預覽當場換。字樣是只有幾個字的小檔，選了才下載整套。 */
export function StageFontPicker({ eventId, look, readOnly, fontReady, onChanged }: { /** 公司字型載好了沒 */ fontReady: boolean; eventId: string; look: Look; readOnly: boolean; onChanged: (look: Look) => void }) {
  const { error, run } = useAsync();
  /** 點了先換過去，存不進去再跳回原本的。連著按方向鍵時一次只送一筆，最後那一個一定存到；不停用，焦點才不會掉 */
  const [want, setWant] = useState<StageFont | null | undefined>(undefined);
  const on = want === undefined ? look.font : want;
  const last = useRef<StageFont | null | undefined>(undefined);
  const pick = (font: StageFont | null) => {
    setWant(font);
    const sending = last.current !== undefined;
    last.current = font;
    if (sending) return;
    void run(async () => {
      for (let sent: StageFont | null | undefined; last.current !== sent;) {
        sent = last.current;
        onChanged((await api<{ look: Look }>(`/events/${eventId}/look`, { method: 'PUT', body: JSON.stringify({ font: sent }) })).look);
      }
    }).finally(() => { last.current = undefined; setWant(undefined); });
  };
  return (
    <fieldset className="font-picker" disabled={readOnly} data-testid="font-picker">
      <legend>大字的字體</legend>
      <div className="font-options">
        {[null, ...STAGE_FONT_KEYS, ...(look.fontHash ? ['own' as const] : [])].map((k) => (
          <label key={k ?? 'theme'} className="font-option">
            <input type="radio" name={`font-${eventId}`} checked={on === k} onChange={() => pick(k)} data-testid={`font-${k ?? 'theme'}`} />
            <span className="font-name">{k === 'own' ? look.fontName ?? '公司字型' : k ? STAGE_FONTS[k].label : '照主題'}</span>
            {k && <span className="font-sample" aria-hidden="true" style={{ fontFamily: k === 'own' ? `"${OWN_FONT_FAMILY}"` : `"FaFa Sample ${k}"` }}>{k === 'own' && !fontReady ? '載入中…' : '年終尾牙'}</span>}
          </label>
        ))}
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {!readOnly && !look.rehearsal && <CompanyFont eventId={eventId} look={look} onChanged={onChanged} />}
    </fieldset>
  );
}

/** 上傳自己公司的字型（AC-CUS-04）：要先確認授權。檔案有問題在這裡就擋下，原本的設定不動。 */
function CompanyFont({ eventId, look, onChanged }: { eventId: string; look: Look; onChanged: (look: Look) => void }) {
  const { error, busy, run } = useAsync();
  const [open, setOpen] = useState(false);
  const [licensed, setLicensed] = useState(false);
  const [removing, setRemoving] = useState(false);
  const has = !!look.fontHash;
  const send = (file: File) => run(async () => {
    if (file.size > FONT_FILE_MAX_BYTES) throw new Error(FONT_PROBLEMS.large);
    const bytes = await file.arrayBuffer();
    const got = readFontFile(new Uint8Array(bytes));
    if ('problem' in got) throw new Error(FONT_PROBLEMS[got.problem]);
    // 真的讓瀏覽器載一次：檔頭對、內容壞掉的在這裡會失敗
    await ownFace(bytes).load().catch(() => { throw new Error(FONT_PROBLEMS.broken); });
    onChanged((await upload<{ look: Look }>(`/events/${eventId}/font`, file, { 'x-font-licensed': 'yes', 'x-font-name': encodeURIComponent(fontName(file.name)) })).look);
    setOpen(false);
    setLicensed(false);
  });
  const remove = () => run(async () => {
    onChanged((await api<{ look: Look }>(`/events/${eventId}/font`, { method: 'DELETE' })).look);
    setRemoving(false);
  });
  return (
    <div className="stack company-font" data-testid="company-font">
      <div className="row">
        <button type="button" disabled={busy} aria-expanded={open} onClick={() => { setOpen(!open); setRemoving(false); }} data-testid="own-font-open">{has ? '換公司字型' : '上傳公司字型'}</button>
        {has && !removing && <button type="button" disabled={busy} onClick={() => { setRemoving(true); setOpen(false); }} data-testid="own-font-remove">移除公司字型</button>}
        {busy && <span className="muted" role="status">處理中…</span>}
      </div>
      {removing && (
        <div className="row" role="group" aria-label="確認移除公司字型">
          <span>移除後大字會照主題。</span>
          <button type="button" className="danger" disabled={busy} onClick={() => void remove()} data-testid="own-font-remove-yes">確定移除</button>
          <button type="button" disabled={busy} onClick={() => setRemoving(false)}>取消</button>
        </div>
      )}
      {open && (
        <div className="stack">
          <label className="check"><input type="checkbox" checked={licensed} disabled={busy} onChange={(e) => setLicensed(e.target.checked)} data-testid="own-font-licensed" /> <span>我們有權在這場活動使用這套字型</span></label>
          <label className="stack" style={{ gap: 4 }}>字型檔（WOFF2、TTF、OTF，10 MB 以內）
            <input type="file" accept=".woff2,.ttf,.otf" disabled={busy || !licensed} data-testid="own-font-file"
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void send(f); }} />
          </label>
        </div>
      )}
      {error && <p className="error" role="alert" data-testid="own-font-error">{error}</p>}
    </div>
  );
}
