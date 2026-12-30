import { useEffect, useState } from 'react';
import { autoDrawRules, CLAIM_NOTE_MAX, DRAW_RULES_MAX_CHARS, DRAW_RULES_MAX_LINES, normalizeClaimNote, normalizeDrawRules, WINNER_SHOW_LABELS, WINNER_SHOWS, type Look, type PrizeRules, type RulePrize, type StageFont, type Theme, type WinnerShow } from '@fafa/core';
import { checkChars, type FontCheck } from './font-check';
import { api } from './supabase';
import { useAsync } from './hooks';
import { useUnsaved } from './unsaved';
import { Help } from './Help';

/** 顯示不出來的字畫面上是空白或方框，附上字碼才知道是哪個字（可以拿去查、或請對方確認）。 */
const withCode = (ch: string) => `${ch}（U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}）`;

/** 舞台上得獎者怎麼顯示（AC-DRW-12）：姓名、部門、員工編號末三碼，要不要遮名。控台一律看全名。 */
export function WinnerDisplayEditor({ eventId, look, readOnly, onChanged, onDraft }: {
  eventId: string; look: Look; readOnly: boolean; onChanged: (look: Look) => void; /** 還沒存的也要在預覽上看得到 */ onDraft: (d: Look['winner']) => void;
}) {
  const [show, setShow] = useState<WinnerShow>(look.winner.show);
  const [mask, setMask] = useState(look.winner.mask);
  const { error, busy, run } = useAsync();
  useEffect(() => { setShow(look.winner.show); setMask(look.winner.mask); }, [look.winner.show, look.winner.mask]);
  const dirty = show !== look.winner.show || mask !== look.winner.mask;
  useUnsaved('舞台上的得獎者', dirty && !readOnly);
  useEffect(() => { onDraft({ show, mask }); }, [show, mask]);

  const save = () => run(async () => {
    onChanged((await api<{ look: Look }>(`/events/${eventId}/look`, { method: 'PUT', body: JSON.stringify({ winner: { show, mask } }) })).look);
  });

  return (
    <section className="stack" data-testid="winner-display">
      <h3 style={{ margin: 0 }}>舞台上的得獎者 <Help label="得獎者顯示說明">只影響舞台。控台與匯出的清冊一律是全名。名單沒有員工編號的人，就不顯示末三碼。</Help></h3>
      <div className="row">
        <label style={{ flex: '1 1 260px' }}>顯示
          <select value={show} disabled={busy || readOnly} onChange={(e) => setShow(e.target.value as WinnerShow)} data-testid="winner-show">
            {WINNER_SHOWS.map((s) => <option key={s} value={s}>{WINNER_SHOW_LABELS[s]}</option>)}
          </select>
        </label>
        <label className="check" style={{ alignSelf: 'end' }}>
          <input type="checkbox" checked={mask} disabled={busy || readOnly} onChange={(e) => setMask(e.target.checked)} data-testid="winner-mask" />
          遮名
        </label>
      </div>
      {!readOnly && (
        <div className="row">
          <button className="primary" disabled={busy || !dirty} onClick={() => void save()}>儲存</button>
          {dirty && <span className="muted" role="status">還沒儲存。</span>}
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

/** 名單字型檢查（AC-DRW-12）：列出這台電腦顯示不出來、或舞台字型沒有的字。要在接舞台的那台電腦上按。 */
export function FontCheckCard({ eventId, theme, font }: { eventId: string; theme: Theme; font: StageFont | null }) {
  const [result, setResult] = useState<(FontCheck & { total: number }) | null>(null);
  const { error, busy, run } = useAsync();
  useEffect(() => { setResult(null); }, [theme, font]);
  const check = () => run(async () => {
    const { chars } = await api<{ chars: string }>(`/events/${eventId}/roster/chars`);
    const list = [...chars];
    setResult({ ...(await checkChars(list, theme, font)), total: list.length });
  });
  return (
    <section className="card stack" data-testid="font-check">
      <h2 style={{ margin: 0 }}>名單字型檢查 <Help label="名單字型檢查說明">在接舞台的那台電腦上按。會把名單裡姓名、部門用到的字都畫一次，列出這台電腦顯示不出來的字。</Help></h2>
      <div className="row">
        <button disabled={busy} onClick={() => void check()} data-testid="font-check-run">{result ? '再檢查一次' : '開始檢查'}</button>
        {busy && <span className="muted" role="status">檢查中…</span>}
      </div>
      {result && (
        <div className="stack" role="status" data-testid="font-check-result">
          {result.missing.length === 0
            ? <p style={{ margin: 0 }} data-testid="font-check-ok">名單用到的 {result.total} 個字，這台電腦都顯示得出來。</p>
            : <p className="error" style={{ margin: 0 }}>這台電腦顯示不出來（{result.missing.length} 個）：<span className="font-check-chars" data-testid="font-check-missing">{result.missing.map(withCode).join('、')}</span>。請改用常見字，或在名單備註寫出正確的字。</p>}
          {result.stageFont && result.fallback.length > 0 && (
            <p className="muted" style={{ margin: 0 }}>舞台字型裡沒有、會改用電腦內建字型（看起來和其他字不太一樣）：<span className="font-check-chars" data-testid="font-check-fallback">{result.fallback.join(' ')}</span></p>
          )}
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

/**
 * 領獎說明（AC-DRW-13）：去哪裡領、幾點前領，一行寫完，選填。
 * 顯示在舞台自動產生的「抽獎規則」最後一條，以及得獎者手機的兌獎 QR 下面。
 */
export function ClaimNoteEditor({ eventId, look, readOnly, onChanged, onDraft }: {
  eventId: string; look: Look; readOnly: boolean; onChanged: (look: Look) => void; onDraft: (claim: string | null) => void;
}) {
  const [text, setText] = useState(look.claim ?? '');
  const { error, busy, run } = useAsync();
  useEffect(() => { setText(look.claim ?? ''); }, [look.claim]);
  const cleaned = normalizeClaimNote(text);
  const chars = [...text.trim().replace(/\s+/g, ' ')].length;
  const dirty = (cleaned ?? null) !== look.claim;
  useUnsaved('領獎說明', (dirty || cleaned === undefined) && !readOnly); // 太長還不能存的也算
  // 太長的還不能用：預覽留著上一個能用的
  useEffect(() => { if (cleaned !== undefined) onDraft(cleaned); }, [cleaned]);

  const save = () => run(async () => {
    onChanged((await api<{ look: Look }>(`/events/${eventId}/look`, { method: 'PUT', body: JSON.stringify({ claim: cleaned }) })).look);
  });

  return (
    <section className="stack" data-testid="claim-editor">
      <h3 style={{ margin: 0 }}>領獎說明 <Help label="領獎說明的說明">會出現在兩個地方：舞台「抽獎規則」自動產生的最後一條，和得獎者手機的兌獎 QR 下面。舞台規則改成自己寫時，舞台只顯示你寫的那幾則。</Help></h3>
      <label className="stack" style={{ gap: 4 }}>去哪裡領、幾點前領（選填，一行）
        <input value={text} disabled={busy || readOnly} onChange={(e) => setText(e.target.value)} placeholder="例如：請到舞台左側服務台，九點半前領獎" data-testid="claim-text" />
        <span className={cleaned === undefined ? 'error' : 'muted'} data-testid="claim-count">{chars}／{CLAIM_NOTE_MAX} 字{chars === 0 ? '・沒寫就用系統的說明' : ''}</span>
      </label>
      {!readOnly && (
        <div className="row">
          <button className="primary" disabled={busy || !dirty || cleaned === undefined} onClick={() => void save()} data-testid="claim-save">儲存</button>
          {dirty && <span className="muted" role="status">還沒儲存。</span>}
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

/**
 * 舞台「抽獎規則」畫面的文字（AC-DRW-13）：預設依獎項設定自動產生（要不要在場、能不能重複中獎、怎麼領獎），也可以自己寫。
 * 自動產生的文字跟著獎項變；自己寫的就固定用寫的。
 */
export function DrawRulesEditor({ eventId, look, claim, active, readOnly, onChanged, onDraft }: {
  eventId: string; look: Look; /** 領獎說明（還沒存的也算） */ claim: string | null; /** 正在看這一塊：每次打開都重讀獎項，自動產生的才是最新的 */ active: boolean;
  readOnly: boolean; onChanged: (look: Look) => void; onDraft: (lines: string[] | undefined, own: boolean) => void;
}) {
  const [prizes, setPrizes] = useState<RulePrize[] | null>(null);
  const [own, setOwn] = useState(look.rules !== null);
  const [text, setText] = useState(look.rules ?? '');
  const { error, busy, run } = useAsync();
  const load = useAsync();
  const reload = () => load.run(async () => {
    const v = await api<{ prizes: { name: string; kind: string; rules: PrizeRules }[] }>(`/events/${eventId}/prizes`);
    setPrizes(v.prizes.filter((p) => p.kind === 'normal').map((p) => ({ name: p.name, here: p.rules.requireCheckedIn, once: p.rules.excludeWinners })));
  });
  useEffect(() => { if (active) void reload(); }, [eventId, active]);
  useEffect(() => { setOwn(look.rules !== null); setText(look.rules ?? ''); }, [look.rules]);
  const auto = prizes ? autoDrawRules(prizes, claim) : null;
  const cleaned = normalizeDrawRules(text);
  const lines = text.split(/\r?\n/).filter((l) => l.trim()).length;
  const chars = [...text.replace(/\s/g, '')].length;
  const bad = own && (cleaned === undefined || cleaned === null);
  const dirty = own ? (cleaned ?? null) !== look.rules : look.rules !== null;
  useUnsaved('抽獎規則', (dirty || (own && cleaned === undefined)) && !readOnly);

  // 預覽跟著打的字走；太長或太多行時留著上一個能用的
  const shownLines = own ? (typeof cleaned === 'string' ? cleaned.split('\n') : undefined) : auto ?? undefined;
  useEffect(() => { onDraft(shownLines, own); }, [JSON.stringify(shownLines), own]);

  const pick = (custom: boolean) => {
    setOwn(custom);
    // 改成自己寫：從自動產生的那幾句開始改
    if (custom && !text.trim() && auto) setText(auto.join('\n'));
  };
  const save = () => run(async () => {
    onChanged((await api<{ look: Look }>(`/events/${eventId}/look`, { method: 'PUT', body: JSON.stringify({ rules: own ? cleaned : null }) })).look);
  });

  return (
    <section className="stack" data-testid="rules-editor">
      <h3 style={{ margin: 0 }}>抽獎規則 <Help label="抽獎規則說明">控台按「抽獎規則」時舞台顯示這幾句。自動產生的會跟著獎項設定變；自己寫的就固定用寫的。</Help></h3>
      <div className="row" role="radiogroup" aria-label="規則文字">
        <label className="check"><input type="radio" name={`rules-${eventId}`} checked={!own} disabled={busy || readOnly} onChange={() => pick(false)} data-testid="rules-mode-auto" />依獎項設定自動產生</label>
        <label className="check"><input type="radio" name={`rules-${eventId}`} checked={own} disabled={busy || readOnly} onChange={() => pick(true)} data-testid="rules-mode-custom" />自己寫</label>
      </div>
      {own ? (
        <label className="stack" style={{ gap: 4 }}>一行一則
          <textarea rows={6} value={text} disabled={busy || readOnly} onChange={(e) => setText(e.target.value)} data-testid="rules-text" />
          <span className={bad ? 'error' : 'muted'} data-testid="rules-count">{lines}／{DRAW_RULES_MAX_LINES} 行・{chars}／{DRAW_RULES_MAX_CHARS} 字{bad && cleaned === null ? '・請至少寫一則' : ''}</span>
        </label>
      ) : null}
      {!readOnly && (
        <div className="row">
          <button className="primary" disabled={busy || !dirty || bad} onClick={() => void save()} data-testid="rules-save">儲存</button>
          {dirty && <span className="muted" role="status">還沒儲存。</span>}
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      {load.error && <div className="row"><p className="error" role="alert" style={{ margin: 0 }}>{load.error}</p><button disabled={load.busy} onClick={() => void reload()}>再試一次</button></div>}
    </section>
  );
}
